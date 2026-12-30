#!/usr/bin/env python
"""Cloned-voice TTS server for manga-video-recap-studio.

OpenAI-compatible: `POST /v1/audio/speech` on http://localhost:8880

Synthesises with the enrolled Kokoro clone voice (voices/cloned_voice.pt) and runs
the approved preset chain (noise remover -> voice enhancer -> movie trailer voice)
via ffmpeg, so the output matches the auditioned sound exactly.

Run with the project venv:
    .\\start-cloned-tts.ps1          (preferred - sets the D: caches)
    .venv\\Scripts\\python.exe voice_server.py --port 8880
"""
import argparse
import gc
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

if hasattr(sys.stdout, "reconfigure"):
    # line_buffering: when stdout is redirected to a log file Python would
    # otherwise hold lines in a block buffer, so the log lagged behind reality
    # and the last requests before an error were missing from it.
    sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)

HERE = os.path.dirname(os.path.abspath(__file__))
TMP_DIR = os.path.join(HERE, ".server-tmp")
os.makedirs(TMP_DIR, exist_ok=True)
tempfile.tempdir = TMP_DIR

# Keep every cache off C: (it has no free space on this machine).
os.environ.setdefault("TMP", TMP_DIR)
os.environ.setdefault("TEMP", TMP_DIR)
os.environ.setdefault("HF_HOME", os.path.join(HERE, "..", ".hf-cache"))

import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402
import torch  # noqa: E402

from voice_chain import V2_FULL  # noqa: E402

DEFAULT_PACK = os.path.join(HERE, "voices", "cloned_voice.pt")
SAMPLE_RATE = 24000
TARGET_I = -16.0
TARGET_TP = -1.5

# Kokoro is ~2x realtime on CPU; a long narration line can take 8-10s.
FFMPEG_TIMEOUT = 120
# At most this many ffmpeg preset chains at once. The studio keeps 6 requests in
# flight to hide the slow audio tail, but running 6 loudnorm/filter graphs at the
# same time was what pushed the host into OOM when the browser/render was busy.
# Three overlaps the tail of two syntheses with the next line's inference while
# peak memory stays flat.
FFMPEG_MAX_CONCURRENT = max(1, int(os.environ.get("VOICE_FFMPEG_CONCURRENCY", "3")))
FFMPEG_SEM = threading.BoundedSemaphore(FFMPEG_MAX_CONCURRENT)

# How many lines may run Kokoro inference at the same time. Kokoro is a small
# 82M model; a single CPU inference leaves several cores idle (and the old
# single lock made the studio's 6 parallel requests queue one by one at ~7-13 s
# per line). The model forward pass is read-only eval/no_grad, so two lines can
# safely infer in parallel on a 6-core/12-thread CPU. Set VOICE_SYNTH_CONCURRENCY=1
# on low-memory machines. G2P (text -> phonemes) is NOT thread-safe (espeak
# fallback), so it stays behind its own lock (see _LockedG2P).
SYNTH_MAX_CONCURRENT = max(1, int(os.environ.get("VOICE_SYNTH_CONCURRENCY", "2")))
SYNTH_SEM = threading.BoundedSemaphore(SYNTH_MAX_CONCURRENT)
G2P_LOCK = threading.Lock()

# A host-memory spike makes PyTorch's CPU allocator throw RuntimeError("...
# DefaultCPUAllocator: not enough memory ..."). It is transient: free caches,
# collect garbage, let whatever else was using RAM finish, and try again instead
# of failing the scene (and, before, pausing the whole voice run).
SYNTH_OOM_RETRIES = 3
OOM_HINTS = (
    "not enough memory",
    "defaultcpuallocator",
    "out of memory",
    "bad_alloc",
    "cannot allocate memory",
)

STATE = {"pack": None, "pipe": None, "ready": False, "error": None}


class _LockedG2P:
    """Serialise text->phoneme conversion (espeak fallback is not thread-safe)
    while letting the heavy model inference run concurrently."""

    def __init__(self, inner, lock):
        self._inner = inner
        self._lock = lock

    def __call__(self, *args, **kwargs):
        with self._lock:
            return self._inner(*args, **kwargs)

    def __getattr__(self, name):
        return getattr(self._inner, name)

# Rendered-line cache. Re-running a chapter, re-rendering after an edit that did
# not change a line, or clicking "regenerate" twice should not re-run the model.
# Keyed by text + speed + format + chain version.
CACHE = {}
CACHE_BYTES = [0]
CACHE_MAX_BYTES = 256 * 1024 * 1024
CACHE_LOCK = threading.Lock()
# If another line is still rendering, wait this long — then fail fast. Without
# this, aborted client requests pile up behind the lock and a 2 minute job turns
# into 45 minutes.
QUEUE_WAIT_SECONDS = 120


def _cache_key(text, speed, fmt):
    import hashlib
    return hashlib.sha256(f"{text}|{speed:.4f}|{fmt}|v2full".encode("utf-8")).hexdigest()


def _cache_get(key):
    with CACHE_LOCK:
        return CACHE.get(key)


def _cache_trim_to(max_bytes):
    with CACHE_LOCK:
        while CACHE_BYTES[0] > max_bytes and CACHE:
            oldest = next(iter(CACHE))
            dropped = CACHE.pop(oldest)
            CACHE_BYTES[0] -= len(dropped[0])


def _cache_put(key, data, duration):
    with CACHE_LOCK:
        if key in CACHE:
            return
        CACHE[key] = (data, duration)
        CACHE_BYTES[0] += len(data)
        while CACHE_BYTES[0] > CACHE_MAX_BYTES and CACHE:
            oldest = next(iter(CACHE))
            dropped = CACHE.pop(oldest)
            CACHE_BYTES[0] -= len(dropped[0])


# --------------------------------------------------------------------------- #
# model
# --------------------------------------------------------------------------- #
def load_model(pack_path):
    from inno_kokoro.enroll import Tuner, enroll, read  # noqa: F401
    from kokoro import KPipeline

    if os.path.exists(pack_path):
        print(f"[*] Loading voice pack {pack_path}")
        pack = torch.load(pack_path, map_location="cpu", weights_only=False)
    else:
        ref = os.path.join(HERE, "inputs", "reference_voice.wav")
        print(f"[*] No pack at {pack_path}; enrolling from {ref}")
        tuner = Tuner(device="cpu", backend="torch")
        audio, sr = read(ref)
        pack, _ = enroll(audio, sr, tuner, return_pt=True)
        os.makedirs(os.path.dirname(pack_path), exist_ok=True)
        torch.save(pack, pack_path)
        print(f"[+] Saved voice pack {pack_path}")

    print("[*] Loading Kokoro pipeline...")
    pipe = KPipeline(lang_code="a", device="cpu")
    # g2p is shared by concurrent requests; wrap it so only one call at a time
    # runs (the model inference itself stays parallel).
    pipe.g2p = _LockedG2P(pipe.g2p, G2P_LOCK)
    STATE.update(pack=pack, pipe=pipe, ready=True)
    print(f"[+] Ready - voice pack {tuple(pack.shape)} (concurrent syntheses: {SYNTH_MAX_CONCURRENT})")


def synthesize_raw(text, speed):
    """Return float32 mono audio at 24 kHz."""
    segments = []
    for result in STATE["pipe"](text, voice=STATE["pack"], speed=float(speed)):
        if result.audio is not None:
            segments.append(result.audio)
    if not segments:
        raise RuntimeError("Kokoro returned no audio")

    tensors = [s if isinstance(s, torch.Tensor) else torch.as_tensor(s) for s in segments]
    audio = torch.cat(tensors, dim=0).detach().cpu().numpy().astype(np.float32)
    return audio


def _is_oom(exc):
    if isinstance(exc, MemoryError):
        return True
    msg = str(exc).lower()
    return any(hint in msg for hint in OOM_HINTS)


def synthesize_with_retry(text, speed):
    """Run Kokoro, retrying transient host-OOM failures. Caller holds a SYNTH_SEM slot."""
    for attempt in range(1, SYNTH_OOM_RETRIES + 1):
        try:
            return synthesize_raw(text, speed)
        except Exception as exc:
            if attempt >= SYNTH_OOM_RETRIES or not _is_oom(exc):
                raise
            print(
                f"[!] Synthesis hit host OOM (attempt {attempt}/{SYNTH_OOM_RETRIES}); "
                "freeing caches and retrying..."
            )
            # Give the memory back before retrying: drop older rendered-line
            # cache entries (they are re-renderable) and collect any garbage.
            _cache_trim_to(CACHE_MAX_BYTES // 2)
            gc.collect()
            time.sleep(0.75 * attempt)


# --------------------------------------------------------------------------- #
# processing
# --------------------------------------------------------------------------- #
def run_ffmpeg(args):
    with FFMPEG_SEM:
        proc = subprocess.run(
            ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"] + args,
            capture_output=True,
            text=True,
            timeout=FFMPEG_TIMEOUT,
        )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip()[-800:] or "ffmpeg failed")


def process(audio, fmt="mp3"):
    """Apply the approved chain + loudness normalisation. Returns (bytes, seconds)."""
    tag = uuid.uuid4().hex
    src = os.path.join(TMP_DIR, f"in_{tag}.wav")
    dst = os.path.join(TMP_DIR, f"out_{tag}.{fmt}")
    try:
        sf.write(src, audio, SAMPLE_RATE, subtype="PCM_16")

        af = ",".join(
            part
            for part in [
                V2_FULL,
                "aresample=48000",
                f"loudnorm=I={TARGET_I}:TP={TARGET_TP}:LRA=11",
                "aresample=44100",
            ]
            if part
        )
        codec = ["-c:a", "libmp3lame", "-b:a", "192k"] if fmt == "mp3" else ["-c:a", "pcm_s16le"]
        run_ffmpeg(["-i", src, "-af", af, "-ac", "1"] + codec + [dst])

        with open(dst, "rb") as fh:
            data = fh.read()
        dur = float(
            subprocess.run(
                ["ffprobe", "-v", "error", "-show_entries", "format=duration",
                 "-of", "csv=p=0", dst],
                capture_output=True, text=True, timeout=30,
            ).stdout.strip() or 0.0
        )
        return data, dur
    finally:
        for path in (src, dst):
            try:
                os.remove(path)
            except OSError:
                pass


# --------------------------------------------------------------------------- #
# http
# --------------------------------------------------------------------------- #
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        print(f"[{self.log_date_time_string()}] {fmt % args}")

    def _json(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

    def _send_audio(self, data, duration, fmt, cached=False):
        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg" if fmt == "mp3" else "audio/wav")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Audio-Duration", f"{duration:.3f}")
        self.send_header("X-Voice", "cloned")
        self.send_header("X-Audio-Cached", "1" if cached else "0")
        self.send_header("Access-Control-Expose-Headers", "X-Audio-Duration, X-Voice, X-Audio-Cached")
        self._cors()
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self):
        path = self.path.split("?")[0]
        if path in ("/", "/health", "/v1/models"):
            return self._json(200, {
                "status": "ok" if STATE["ready"] else "loading",
                "engine": "Kokoro-82M + inno-kokoro clone tuner",
                "cloned_voice": True,
                "preset_chain": "noise remover + voice enhancer + movie trailer voice",
                "tts_available": STATE["ready"],
                "error": STATE["error"],
            })
        return self._json(404, {"error": "not found"})

    def do_POST(self):
        path = self.path.split("?")[0]
        if path != "/v1/audio/speech":
            return self._json(404, {"error": "not found"})

        try:
            length = int(self.headers.get("Content-Length", 0))
            payload = json.loads(self.rfile.read(length) or b"{}")
        except Exception as exc:
            return self._json(400, {"error": f"bad request body: {exc}"})

        text = (payload.get("input") or payload.get("prompt") or "").strip()
        if not text:
            return self._json(400, {"error": "no input text"})
        if not STATE["ready"]:
            return self._json(503, {"error": STATE["error"] or "model still loading"})

        speed = payload.get("speed", 1.0)
        try:
            speed = max(0.5, min(2.0, float(speed)))
        except (TypeError, ValueError):
            speed = 1.0

        fmt = (payload.get("response_format") or "mp3").lower()
        if fmt not in ("mp3", "wav"):
            fmt = "mp3"

        key = _cache_key(text, speed, fmt)
        cached = _cache_get(key)
        if cached is not None:
            data, duration = cached
            self._send_audio(data, duration, fmt, cached=True)
            print(f"[CACHE] {len(text)} chars -> {duration:.2f}s in {fmt}")
            return

        if not SYNTH_SEM.acquire(timeout=QUEUE_WAIT_SECONDS):
            return self._json(503, {
                "error": f"voice server busy: all {SYNTH_MAX_CONCURRENT} synthesis slots have been busy for over {QUEUE_WAIT_SECONDS}s"
            })

        # A duplicate request for the same line may have finished and cached its
        # audio while this one waited for a slot; serve that instead of paying
        # for a second inference. Release the slot before sending the response.
        cached = _cache_get(key)
        if cached is not None:
            SYNTH_SEM.release()
            data, duration = cached
            self._send_audio(data, duration, fmt, cached=True)
            print(f"[CACHE] {len(text)} chars -> {duration:.2f}s in {fmt}")
            return

        started = time.time()
        try:
            raw = synthesize_with_retry(text, speed)
        except Exception as exc:
            traceback.print_exc()
            return self._json(500, {"error": str(exc)})
        finally:
            SYNTH_SEM.release()
        synth_secs = time.time() - started

        try:
            data, duration = process(raw, fmt)
        except Exception as exc:
            traceback.print_exc()
            return self._json(500, {"error": str(exc)})

        _cache_put(key, data, duration)
        self._send_audio(data, duration, fmt)
        print(
            f"[OK] {len(text)} chars -> {duration:.2f}s audio in {fmt} "
            f"(synth {synth_secs:.2f}s, total {time.time() - started:.2f}s)"
        )


def prewarm():
    """Render one throwaway line so the first real request is not the slow one.

    Loading the pack only makes the model resident. The first synthesis still pays
    for torch thread setup, the first ffmpeg launch and the preset filter graph.
    Doing that at boot hides a multi-second stall behind the model load instead of
    putting it on scene 1 of the user's chapter.
    """
    text = "Warming up the cloned voice before the first line."
    started = time.time()
    try:
        with SYNTH_SEM:
            raw = synthesize_with_retry(text, 1.0)
        data, duration = process(raw, "mp3")
        _cache_put(_cache_key(text, 1.0, "mp3"), data, duration)
        print(f"[*] Prewarm complete in {time.time() - started:.1f}s")
    except Exception as exc:  # never fatal: a cold server still works
        print(f"[!] Prewarm failed (harmless, first line will be slower): {exc}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8880)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--pack", default=DEFAULT_PACK)
    ap.add_argument("--no-prewarm", action="store_true")
    args = ap.parse_args()

    print("=" * 66)
    print(" Cloned-voice TTS server  (Kokoro-82M + preset chain)")
    print("=" * 66)
    try:
        load_model(args.pack)
    except Exception as exc:
        STATE["error"] = f"{type(exc).__name__}: {exc}"
        traceback.print_exc()
        print("[!] Model failed to load; the server will report 503.")

    if STATE["ready"] and not args.no_prewarm:
        threading.Thread(target=prewarm, name="prewarm", daemon=True).start()

    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"[+] Listening on http://{args.host}:{args.port}/v1/audio/speech")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n[*] Shutting down")
        httpd.shutdown()


if __name__ == "__main__":
    main()
