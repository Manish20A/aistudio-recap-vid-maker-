"""
Fast Local OCR Service for Manga Video Recap Studio
Uses EasyOCR to rapidly extract speech bubbles, sound effects, chapter titles,
and scanlator watermarks from manga/manhwa panels without heavy VLM overhead.
"""

import sys
import os
import re
import json
import base64
import io
import shutil
import warnings

# Suppress PyTorch quantization warnings for clean JSON stdout
warnings.filterwarnings("ignore")

_reader = None

# Webtoon pages are single 800x12000 strips. Scaling the longest side down to
# 1200px turned them into 80x1200 thumbnails, so EasyOCR found nothing and the
# scriptwriter got an empty transcript for most of the chapter. Tall images are
# now read in horizontal bands at near-native resolution instead.
BAND_HEIGHT = 1800
BAND_OVERLAP = 120
MAX_BANDS = 60
SINGLE_PASS_MAX_DIM = 1600

def get_reader():
    global _reader
    if _reader is None:
        import easyocr
        _reader = easyocr.Reader(['en'], gpu=False, verbose=False)
    return _reader


def _run_reader_detailed(img):
    """Runs EasyOCR and keeps each box's y/x/height for page text mapping."""
    reader = get_reader()
    buf = io.BytesIO()
    img.convert('RGB').save(buf, format='JPEG', quality=88)
    results = reader.readtext(buf.getvalue())
    out = []
    for bbox, text, conf in results:
        clean_text = (text or '').strip()
        if conf <= 0.15 or len(clean_text) <= 1:
            continue
        try:
            ys = [float(pt[1]) for pt in bbox]
            xs = [float(pt[0]) for pt in bbox]
            out.append({
                "y": min(ys),
                "x": min(xs),
                "h": max(ys) - min(ys),
                "text": clean_text,
                "conf": float(conf),
            })
        except Exception:
            out.append({
                "y": 0.0,
                "x": 0.0,
                "h": 0.0,
                "text": clean_text,
                "conf": float(conf),
            })
    return out


def _run_reader(img):
    """Runs EasyOCR on a PIL image and returns [(y, x, text, conf)]."""
    return [(r["y"], r["x"], r["text"], r["conf"]) for r in _run_reader_detailed(img)]


_TESSERACT_PATH = None
_TESSERACT_CHECKED = False


def _tesseract_available() -> bool:
    """True only when the Tesseract *binary* exists. pytesseract alone is not
    enough: importable without the engine is the common Windows setup, and it
    used to raise on every call. Checked once and cached."""
    global _TESSERACT_PATH, _TESSERACT_CHECKED
    if _TESSERACT_CHECKED:
        return bool(_TESSERACT_PATH)
    _TESSERACT_CHECKED = True
    try:
        import pytesseract  # noqa: F401
    except Exception:
        _TESSERACT_PATH = None
        return False
    candidate = shutil.which("tesseract")
    if not candidate:
        for probe in (
            r"C:\Program Files\Tesseract-OCR\tesseract.exe",
            r"C:\Program Files (x86)\Tesseract-OCR\tesseract.exe",
            os.path.expanduser(r"~\AppData\Local\Tesseract-OCR\tesseract.exe"),
        ):
            if os.path.exists(probe):
                candidate = probe
                break
    _TESSERACT_PATH = candidate
    return bool(candidate)


def _run_tesseract_detailed(img):
    """Optional second engine. Groups words into lines and returns the same
    row shape as EasyOCR so the two can be reconciled. No-ops when the binary is
    missing, so the free EasyOCR pipeline is unaffected."""
    if not _tesseract_available():
        return []
    try:
        import pytesseract
        from pytesseract import Output

        if _TESSERACT_PATH and os.path.basename(_TESSERACT_PATH).lower().startswith("tesseract"):
            try:
                pytesseract.pytesseract.tesseract_cmd = _TESSERACT_PATH
            except Exception:
                pass
        gray = img.convert("L")
        data = pytesseract.image_to_data(
            gray, output_type=Output.DICT, config="--psm 11"
        )
    except Exception:
        return []

    groups = {}
    count = len(data.get("text", []))
    for i in range(count):
        text = (data["text"][i] or "").strip()
        try:
            conf = float(data.get("conf", [0])[i])
        except Exception:
            conf = 0.0
        if not text or conf < 40:
            continue
        key = (
            data.get("block_num", [0])[i],
            data.get("par_num", [0])[i],
            data.get("line_num", [0])[i],
        )
        left = float(data["left"][i])
        top = float(data["top"][i])
        width = float(data["width"][i])
        height = float(data["height"][i])
        entry = groups.get(key)
        if entry is None:
            groups[key] = {
                "y": top,
                "x": left,
                "h": height,
                "bottom": top + height,
                "right": left + width,
                "words": [text],
                "conf": conf,
            }
        else:
            entry["words"].append(text)
            entry["y"] = min(entry["y"], top)
            entry["x"] = min(entry["x"], left)
            entry["bottom"] = max(entry["bottom"], top + height)
            entry["right"] = max(entry["right"], left + width)
            entry["conf"] = max(entry["conf"], conf)

    rows = []
    for entry in groups.values():
        rows.append({
            "y": entry["y"],
            "x": entry["x"],
            "h": max(1.0, entry["bottom"] - entry["y"]),
            "text": " ".join(entry["words"]).strip(),
            "conf": entry["conf"] / 100.0,
        })
    return rows


def _norm_text(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (value or "").lower()).strip()


def _merge_rows(*row_lists):
    """Reconciles rows from several engines/passes.

    A row is the same printed line as an earlier one when the normalised text
    matches and the boxes sit at the same height. If two engines disagree on the
    text of the same box, the earlier (EasyOCR) reading wins unless it was very
    unsure; the conflicting reading is dropped instead of duplicating the bubble.
    """
    merged = []
    for list_index, rows in enumerate(row_lists):
        for row in rows or []:
            key = _norm_text(row.get("text", ""))
            if not key:
                continue
            if len(key) < 2 and float(row.get("conf", 0)) < 0.6:
                continue

            same = None
            same_box = None
            for existing in merged:
                existing_h = float(existing.get("h", 0) or 0)
                row_h = float(row.get("h", 0) or 0)
                y_close = abs(float(existing.get("y", 0)) - float(row.get("y", 0))) < max(
                    16.0, 0.55 * max(existing_h, row_h)
                )
                if not y_close:
                    continue
                if _norm_text(existing.get("text", "")) == key:
                    same = existing
                    break
                if same_box is None and abs(
                    float(existing.get("x", 0)) - float(row.get("x", 0))
                ) < 90:
                    same_box = existing

            if same is not None:
                if float(row.get("conf", 0)) > float(same.get("conf", 0)):
                    same.update(row)
                continue
            if same_box is not None:
                # Same box, different reading. Upgrade only a very poor first
                # read with a confident later one; otherwise keep the first.
                if (
                    list_index > 0
                    and float(row.get("conf", 0)) > float(same_box.get("conf", 0)) + 0.2
                    and float(same_box.get("conf", 0)) < 0.35
                ):
                    same_box.update(row)
                continue
            merged.append(dict(row))
    return merged


def _contrast_variant(img):
    """Same size, so coordinates need no rescaling. Autocontrast + a light
    sharpen rescues low-contrast bubble text that EasyOCR misses on the raw
    JPEG (grey-on-grey scanlation bubbles are common)."""
    try:
        from PIL import ImageOps, ImageFilter
        base = img.convert("RGB")
        gray = ImageOps.autocontrast(base.convert("L"), cutoff=1)
        sharp = gray.filter(ImageFilter.SHARPEN)
        return sharp.convert("RGB")
    except Exception:
        return img


def _ocr_rows(img):
    """Multi-pass OCR for one image: EasyOCR, a contrast rescue pass when the
    first pass is weak, and Tesseract when its binary is installed. Every
    detected line survives reconciliation."""
    primary = _run_reader_detailed(img)
    groups = [primary]

    best_conf = max((float(r.get("conf", 0)) for r in primary), default=0.0)
    # Rescue a weak/partial read. A tall band with no detections at all is almost
    # always pure artwork, so it is not re-run (that would double the page cost
    # for no text); a small crop with no detections is retried because bubbles
    # are common there.
    should_retry = (
        (len(primary) > 0 and best_conf < 0.55)
        or (len(primary) == 0 and max(img.size) <= SINGLE_PASS_MAX_DIM)
    )
    if should_retry:
        try:
            groups.append(_run_reader_detailed(_contrast_variant(img)))
        except Exception:
            pass

    try:
        groups.append(_run_tesseract_detailed(img))
    except Exception:
        pass

    merged = _merge_rows(*groups)
    return merged if merged else primary


def _safe_row(row, y=None, x=None, h=None):
    return {
        "y": round(float(row["y"] if y is None else y), 1),
        "x": round(float(row["x"] if x is None else x), 1),
        "h": round(float(row["h"] if h is None else h), 1),
        "text": row["text"],
        "conf": round(float(row["conf"]), 3),
    }


def extract_text_from_bytes(img_bytes: bytes) -> dict:
    try:
        from PIL import Image
    except Exception:
        # No PIL: fall back to a single pass, whatever the size.
        try:
            rows = _run_reader_bytes(img_bytes)
        except Exception as e:
            return {"text": "", "lines": [], "rows": [], "error": str(e)}
        return {
            "text": " ".join(r[2] for r in rows).strip(),
            "lines": [r[2] for r in rows],
            "rows": [
                {"y": round(float(r[0]), 1), "x": round(float(r[1]), 1), "h": 0.0,
                 "text": r[2], "conf": round(float(r[3]), 3)}
                for r in rows
            ],
            "avgConfidence": sum(r[3] for r in rows) / max(1, len(rows)),
        }

    try:
        img = Image.open(io.BytesIO(img_bytes))
        img.load()
        w, h = img.size
        rows = []

        # Short/wide images: one pass. Anything taller than a screen is read in
        # bands at native width, because shrinking a 800x2800 panel to fit a
        # 1600px long side halves the bubble text and EasyOCR starts missing it.
        if h <= 1700 and max(w, h) <= SINGLE_PASS_MAX_DIM:
            rows = _ocr_rows(img)
        elif h <= 1700:
            scale = SINGLE_PASS_MAX_DIM / float(w)
            resized = img.resize(
                (max(1, int(w * scale)), max(1, int(h * scale))),
                Image.Resampling.LANCZOS,
            )
            inv = 1.0 / scale
            for r in _ocr_rows(resized):
                rows.append(_safe_row(r, r["y"] * inv, r["x"] * inv, r["h"] * inv))
        else:
            # Tall strip: read band by band at native width so bubble text stays legible.
            band = BAND_HEIGHT
            overlap = BAND_OVERLAP
            y = 0
            band_count = 0
            while y < h and band_count < MAX_BANDS:
                bottom = min(h, y + band)
                crop = img.crop((0, y, w, bottom))
                cw, ch = crop.size
                if cw > SINGLE_PASS_MAX_DIM:
                    scale = SINGLE_PASS_MAX_DIM / float(cw)
                    crop = crop.resize(
                        (max(1, int(cw * scale)), max(1, int(ch * scale))),
                        Image.Resampling.LANCZOS,
                    )
                    scale_y = ch / float(crop.size[1])
                else:
                    scale_y = 1.0
                for r in _ocr_rows(crop):
                    rows.append(_safe_row(
                        r,
                        y + r["y"] * scale_y,
                        r["x"] * scale_y,
                        r["h"] * scale_y,
                    ))
                if bottom >= h:
                    break
                y = bottom - overlap
                band_count += 1

        # Reading order: top to bottom, then left to right. Duplicate lines that
        # straddle the band overlap are dropped.
        rows.sort(key=lambda r: (round(r["y"] / 24.0), r["x"]))
        lines = []
        confidences = []
        safe_rows = []
        last_y = -10000.0
        seen = set()
        for row in rows:
            key = row["text"].lower()
            if key in seen and abs(row["y"] - last_y) < BAND_OVERLAP * 2:
                continue
            seen.add(key)
            lines.append(row["text"])
            confidences.append(row["conf"])
            safe_rows.append(_safe_row(row))
            last_y = row["y"]

        return {
            "text": " ".join(lines).strip(),
            "lines": lines,
            "rows": safe_rows,
            "width": w,
            "height": h,
            "avgConfidence": sum(confidences) / max(1, len(confidences)),
        }
    except Exception as e:
        return {
            "text": "",
            "lines": [],
            "rows": [],
            "error": str(e)
        }


def _run_reader_bytes(img_bytes: bytes):
    from PIL import Image
    img = Image.open(io.BytesIO(img_bytes))
    img.load()
    return _run_reader(img)


def process_image_input(item: dict) -> dict:
    idx = item.get("index", 0)
    img_data = item.get("imageUrl") or item.get("path") or item.get("base64")
    
    if not img_data:
        return {"index": idx, "text": "", "lines": []}
    
    # 1. File path on disk
    if isinstance(img_data, str) and os.path.exists(img_data):
        try:
            with open(img_data, "rb") as f:
                b = f.read()
                res = extract_text_from_bytes(b)
                res["index"] = idx
                return res
        except Exception as e:
            return {"index": idx, "text": "", "lines": [], "error": str(e)}

    # 2. Remote or Local HTTP/HTTPS URL
    if isinstance(img_data, str) and (img_data.startswith("http://") or img_data.startswith("https://")):
        try:
            import urllib.request
            req = urllib.request.Request(img_data, headers={'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'})
            with urllib.request.urlopen(req, timeout=45) as resp:
                b = resp.read()
                res = extract_text_from_bytes(b)
                res["index"] = idx
                return res
        except Exception as e:
            return {"index": idx, "text": "", "lines": [], "error": f"URL fetch error: {str(e)}"}

    # 3. Base64 data URI or raw base64 string
    clean_b64 = img_data
    if "base64," in clean_b64:
        clean_b64 = clean_b64.split("base64,")[1]
    
    # Remove any whitespace or newline characters
    clean_b64 = clean_b64.strip().replace("\n", "").replace("\r", "")
    
    # Pad if needed
    missing_padding = len(clean_b64) % 4
    if missing_padding:
        clean_b64 += "=" * (4 - missing_padding)

    try:
        raw_bytes = base64.b64decode(clean_b64)
        res = extract_text_from_bytes(raw_bytes)
        res["index"] = idx
        return res
    except Exception as e:
        return {"index": idx, "text": "", "lines": [], "error": f"Base64 decode error: {str(e)}"}

def run_http_server(port=5055):
    from http.server import HTTPServer, BaseHTTPRequestHandler
    
    print(f"Pre-warming EasyOCR reader for persistent microservice...")
    get_reader()
    print(f"EasyOCR reader ready on http://127.0.0.1:{port}!")
    
    class OCRHandler(BaseHTTPRequestHandler):
        def do_POST(self):
            content_len = int(self.headers.get('Content-Length', 0))
            post_body = self.rfile.read(content_len)
            try:
                payload = json.loads(post_body.decode('utf-8'))
                items = payload if isinstance(payload, list) else payload.get("panels", [])
                results = [process_image_input(it) for it in items]
                
                resp = json.dumps({"results": results}).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)
            except Exception as e:
                err_resp = json.dumps({"error": str(e)}).encode('utf-8')
                self.send_response(500)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(err_resp)

        def do_GET(self):
            if self.path == '/health':
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({"status": "ready"}).encode('utf-8'))
            else:
                self.send_response(404)
                self.end_headers()

        def log_message(self, format, *args):
            return

    server = HTTPServer(('127.0.0.1', port), OCRHandler)
    server.serve_forever()

def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--serve":
        port = int(sys.argv[2]) if len(sys.argv) > 2 else 5055
        run_http_server(port)
        return

    if len(sys.argv) > 1 and sys.argv[1] == "--test":
        print("Initializing EasyOCR reader...")
        get_reader()
        print("EasyOCR initialized successfully!")
        return

    # Read batch from stdin or file
    if len(sys.argv) > 1 and os.path.exists(sys.argv[1]):
        with open(sys.argv[1], "r", encoding="utf-8") as f:
            payload = json.load(f)
    else:
        raw_input = sys.stdin.read()
        if not raw_input.strip():
            print(json.dumps({"error": "No input provided"}))
            return
        payload = json.loads(raw_input)

    items = payload if isinstance(payload, list) else payload.get("panels", [])
    results = []
    for item in items:
        results.append(process_image_input(item))

    print(json.dumps({"results": results}))

if __name__ == "__main__":
    main()
