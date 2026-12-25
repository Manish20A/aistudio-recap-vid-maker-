#!/usr/bin/env python3
"""
Agent Mode artifact builder for Manga Video Recap Studio.

Two deterministic, local-only commands:

  prepare --session-dir <dir>
      Reads <dir>/prepare_input.json (written by Node), stitches split pages,
      slices vertical strips into panels using the same rules as
      src/utils/panelSlicer.ts, runs the panel quality gate, exports panel
      JPEGs and reads each panel with the local EasyOCR helper, then writes
      <dir>/artifacts.json.

  sheets --session-dir <dir> [--plan <file>]
      Reads the sheet plan written by Node and composes numbered 3x3 contact
      sheets (same 420x600 cells and crimson badges as storyboardGrid.ts).

Progress is emitted on stdout as single-line JSON events prefixed with
`@@PROGRESS `. Node parses those lines; all other logs go to stderr.
"""

from __future__ import annotations

import argparse
import io
import json
import math
import os
import sys
import time
from collections import deque
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFont

# Constants mirrored from src/utils/panelSlicer.ts, panelQuality.ts, aspectPolicy.ts
STEP = 3
MIN_GUTTER_THICKNESS = 24
UNUSABLE_WIDE_ASPECT = 2.30
PANEL_QUALITY_THRESHOLDS = {
    "minArtDensity": 0.16,
    "minLargestArtMass": 0.10,
    "maxBlankHoleRatio": 0.34,
    "minEdgeDensity": 0.015,
    "maxAspect": UNUSABLE_WIDE_ASPECT,
    "duplicateHashDistance": 6,
    "maxTextCardColorBins": 40,
    "maxTextCardEdgeDensity": 0.09,
    "bubbleHoleRatio": 0.20,
    "bubbleMaxColorBins": 100,
    "minDarkArtDensity": 0.10,
    "minDarkEdgeDensity": 0.04,
    "minDarkDetailColorBins": 41,
    "darkSceneMinDarkRatio": 0.55,
    "darkSceneMaxPaperRatio": 0.05,
    "bubbleMinDarkRatio": 0.45,
    "bubbleMaxPaperRatio": 0.05,
    "bubbleMinLargestArtMass": 0.25,
    "bubbleMaxBubbleColorBins": 90,
}
GRID_WIDTH = 72
MAX_STITCH_HEIGHT = 16000


def js_round(value: float) -> int:
    """JavaScript Math.round for positive values (half rounds up)."""
    return int(math.floor(float(value) + 0.5))


def emit_progress(phase: str, current: int, total: int, message: str, **extra: Any) -> None:
    payload = {
        "phase": phase,
        "current": int(current),
        "total": int(total),
        "message": message,
    }
    payload.update(extra)
    print("@@PROGRESS " + json.dumps(payload, separators=(",", ":")), flush=True)


def log(message: str) -> None:
    print(f"[agent_artifacts] {message}", file=sys.stderr, flush=True)


def load_rgb(path: Path) -> np.ndarray:
    with Image.open(path) as img:
        img.load()
        return np.asarray(img.convert("RGB"), dtype=np.uint8)


# ---------------------------------------------------------------------------
# Gutter / filler / trimming (ports of src/utils/panelSlicer.ts helpers)
# ---------------------------------------------------------------------------


def is_row_gutter(row: np.ndarray) -> bool:
    """Exact port of isRowGutter in src/utils/panelSlicer.ts."""
    if row.ndim == 1:
        row = row.reshape(-1, 3)
    width = int(row.shape[0])
    if width <= 0:
        return False
    r = row[:, 0].astype(np.int16)
    g = row[:, 1].astype(np.int16)
    b = row[:, 2].astype(np.int16)
    white = (r > 218) & (g > 218) & (b > 218)
    dark = (r < 40) & (g < 40) & (b < 40)

    flank_w = max(2, int(math.floor(width * 0.12)))
    left_white = float(white[:flank_w].sum()) / flank_w
    right_white = float(white[-flank_w:].sum()) / flank_w
    left_dark = float(dark[:flank_w].sum()) / flank_w
    right_dark = float(dark[-flank_w:].sum()) / flank_w

    x0 = int(math.floor(width * 0.15))
    x1 = int(math.floor(width * 0.85)) + 1
    center_dark = ((r < 85) & (g < 85) & (b < 85))[x0:x1].sum()
    has_interior_text_or_strokes = (float(center_dark) / width) > 0.02

    white_ratio = float(white.sum()) / width
    dark_ratio = float(dark.sum()) / width

    left_is_white = left_white >= 0.82
    right_is_white = right_white >= 0.82
    left_is_dark = left_dark >= 0.82
    right_is_dark = right_dark >= 0.82

    if white_ratio >= 0.90 and left_is_white and right_is_white and not has_interior_text_or_strokes:
        return True
    if dark_ratio >= 0.90 and left_is_dark and right_is_dark:
        return True
    return False


def is_slice_filler_or_empty(slice_arr: np.ndarray) -> bool:
    """Port of isSliceFillerOrEmpty (sampled grid, identical thresholds)."""
    height, width = slice_arr.shape[:2]
    if height < 40:
        return True
    step_x = max(1, int(math.floor(width / 32)))
    step_y = max(1, int(math.floor(height / 32)))
    xs = np.arange(0, width, step_x)
    ys = np.arange(0, height, step_y)
    grid = slice_arr[np.ix_(ys, xs)].astype(np.float32)
    if grid.size == 0:
        return True

    r = grid[:, :, 0]
    g = grid[:, :, 1]
    b = grid[:, :, 2]
    lum = 0.299 * r + 0.587 * g + 0.114 * b
    sampled = int(lum.size)
    dark_count = int(((r < 40) & (g < 40) & (b < 40)).sum())
    white_count = int(((r > 228) & (g > 228) & (b > 228)).sum())
    total_lum = float(lum.sum())
    lum_sq = float((lum * lum).sum())

    sharp_edges = 0
    total_horiz_diff = 0.0
    horiz_pairs = 0
    # Horizontal pairs where x + stepX < width.
    nx = int(lum.shape[1])
    if nx >= 2:
        col_mask = (xs[:-1] + step_x) < width
        if bool(col_mask.any()):
            dx = np.abs(lum[:, :-1] - lum[:, 1:])[:, col_mask]
            total_horiz_diff += float(dx.sum())
            horiz_pairs += int(dx.size)
            sharp_edges += int((dx > 28).sum())
    # Vertical pairs where y + stepY < height.
    ny = int(lum.shape[0])
    if ny >= 2:
        row_mask = (ys[:-1] + step_y) < height
        if bool(row_mask.any()):
            dy = np.abs(lum[:-1, :] - lum[1:, :])[row_mask, :]
            sharp_edges += int((dy > 28).sum())

    mean_lum = total_lum / sampled
    variance = (lum_sq / sampled) - (mean_lum * mean_lum)
    std_dev = math.sqrt(max(0.0, variance))
    dark_ratio = dark_count / sampled
    white_ratio = white_count / sampled
    avg_horiz_diff = (total_horiz_diff / horiz_pairs) if horiz_pairs > 0 else 0.0
    sharp_edge_ratio = sharp_edges / (sampled * 2.0)

    if std_dev < 10:
        return True
    if dark_ratio >= 0.70 and sharp_edge_ratio < 0.04:
        return True
    if white_ratio >= 0.70 and sharp_edge_ratio < 0.04:
        return True
    if avg_horiz_diff < 3.8 and sharp_edge_ratio < 0.015:
        return True
    if sharp_edge_ratio < 0.008 and (avg_horiz_diff < 4.5 or std_dev < 30):
        return True
    return False


def trim_border_gutters(arr: np.ndarray) -> tuple[np.ndarray, dict[str, int] | None]:
    """Port of detectPanelContentBounds + trimBorderGuttersDetailed."""
    height, width = arr.shape[:2]
    if width < 60 or height < 60:
        return arr, None

    ring_step = max(1, int(math.floor(min(width, height) / 120)))
    ring: list[np.ndarray] = []
    for x in range(0, width, ring_step):
        ring.append(arr[0, x])
        ring.append(arr[height - 1, x])
    for y in range(0, height, ring_step):
        ring.append(arr[y, 0])
        ring.append(arr[y, width - 1])
    ring_arr = np.asarray(ring, dtype=np.float32)
    bg = np.median(ring_arr, axis=0)
    tolerance = 22.0

    def is_bg(r: np.ndarray, g: np.ndarray, b: np.ndarray) -> np.ndarray:
        return (
            ((r > 238) & (g > 238) & (b > 238))
            | ((r < 20) & (g < 20) & (b < 20))
            | (
                (np.abs(r - bg[0]) <= tolerance)
                & (np.abs(g - bg[1]) <= tolerance)
                & (np.abs(b - bg[2]) <= tolerance)
            )
        )

    uniform_ratio = 0.92
    x_step = max(1, int(math.floor(width / 64)))
    y_step = max(1, int(math.floor(height / 64)))
    xs = np.arange(0, width, x_step)
    ys = np.arange(0, height, y_step)

    # Precompute which sampled pixels are background on the sampled grid.
    sampled = arr[np.ix_(ys, xs)].astype(np.float32)
    bg_mask = is_bg(sampled[:, :, 0], sampled[:, :, 1], sampled[:, :, 2])

    # Each sampled row corresponds to y value ys[j]; width samples at xs.
    row_bg = bg_mask.mean(axis=1) >= uniform_ratio  # indexed by sampled y
    col_bg = bg_mask.mean(axis=0) >= uniform_ratio  # indexed by sampled x

    def row_is_bg(y: int) -> bool:
        # JS samples every x = 0, step, ... < width; nearest sampled y row is y
        # only when y is a sample; rows are scanned one pixel at a time, so
        # sample the actual row for exactness.
        row = arr[y].astype(np.float32)
        vals = is_bg(row[xs, 0], row[xs, 1], row[xs, 2])
        return bool(vals.mean() >= uniform_ratio)

    def col_is_bg(x: int) -> bool:
        col = arr[:, x].astype(np.float32)
        vals = is_bg(col[ys, 0], col[ys, 1], col[ys, 2])
        return bool(vals.mean() >= uniform_ratio)

    max_side_trim = 0.40
    top = 0
    max_top = int(math.floor(height * max_side_trim))
    while top < max_top and row_is_bg(top):
        top += 1

    bottom = 0
    max_bottom = int(math.floor(height * max_side_trim))
    while bottom < max_bottom and row_is_bg(height - 1 - bottom):
        bottom += 1

    left = 0
    max_left = int(math.floor(width * max_side_trim))
    while left < max_left and col_is_bg(left):
        left += 1

    right = 0
    max_right = int(math.floor(width * max_side_trim))
    while right < max_right and col_is_bg(width - 1 - right):
        right += 1

    inset_x = min(10, js_round(width * 0.012))
    inset_y = min(10, js_round(height * 0.012))
    left = max(0, left - inset_x)
    right = max(0, right - inset_x)
    top = max(0, top - inset_y)
    bottom = max(0, bottom - inset_y)

    crop_w = width - left - right
    crop_h = height - top - bottom
    if crop_w < max(64, width * 0.40) or crop_h < max(64, height * 0.40):
        return arr, None
    if crop_w == width and crop_h == height:
        return arr, None
    cropped = np.ascontiguousarray(arr[top : top + crop_h, left : left + crop_w])
    return cropped, {"x": left, "y": top, "width": crop_w, "height": crop_h}


def measure_panel_ink(slice_arr: np.ndarray) -> dict[str, Any]:
    height, width = slice_arr.shape[:2]
    if width < 8 or height < 8:
        return {"inkRatio": 0.0, "isNearBlank": True}
    step_x = max(1, int(math.floor(width / 40)))
    step_y = max(1, int(math.floor(height / 40)))
    xs = np.arange(0, width, step_x)
    ys = np.arange(0, height, step_y)
    grid = slice_arr[np.ix_(ys, xs)].astype(np.float32)
    r = grid[:, :, 0]
    g = grid[:, :, 1]
    b = grid[:, :, 2]
    lum = 0.299 * r + 0.587 * g + 0.114 * b
    dark = (r < 45) & (g < 45) & (b < 45)
    ink = (~dark) & (lum <= 232)
    sampled = int(lum.size)
    ink_ratio = float(ink.sum()) / sampled
    dark_ratio = float(dark.sum()) / sampled
    return {
        "inkRatio": round(ink_ratio, 3),
        "isNearBlank": bool(ink_ratio < 0.015 and dark_ratio < 0.02),
    }


def _largest_component(mask: np.ndarray) -> tuple[int, bool]:
    """Largest 4-connected component in a small boolean grid."""
    h, w = mask.shape
    seen = np.zeros((h, w), dtype=bool)
    best_size = 0
    best_touches = False
    for sy in range(h):
        for sx in range(w):
            if not mask[sy, sx] or seen[sy, sx]:
                continue
            seen[sy, sx] = True
            stack = [(sy, sx)]
            size = 0
            touches = False
            while stack:
                y, x = stack.pop()
                size += 1
                if x == 0 or y == 0 or x == w - 1 or y == h - 1:
                    touches = True
                if x > 0 and mask[y, x - 1] and not seen[y, x - 1]:
                    seen[y, x - 1] = True
                    stack.append((y, x - 1))
                if x < w - 1 and mask[y, x + 1] and not seen[y, x + 1]:
                    seen[y, x + 1] = True
                    stack.append((y, x + 1))
                if y > 0 and mask[y - 1, x] and not seen[y - 1, x]:
                    seen[y - 1, x] = True
                    stack.append((y - 1, x))
                if y < h - 1 and mask[y + 1, x] and not seen[y + 1, x]:
                    seen[y + 1, x] = True
                    stack.append((y + 1, x))
            if size > best_size:
                best_size = size
                best_touches = touches
    return best_size, best_touches


def analyze_panel_pixels(arr: np.ndarray) -> dict[str, Any]:
    """Port of analyzePanelPixels (72px-wide grid, same metrics/hash)."""
    height, width = arr.shape[:2]
    gw = min(GRID_WIDTH, width)
    gh = max(2, js_round((height / float(width)) * gw)) if width > 0 else 2
    img = Image.fromarray(arr).resize((gw, gh), Image.Resampling.BILINEAR)
    grid = np.asarray(img, dtype=np.float32)
    total = gw * gh

    r = grid[:, :, 0]
    g = grid[:, :, 1]
    b = grid[:, :, 2]
    lum = 0.299 * r + 0.587 * g + 0.114 * b
    chroma = grid.max(axis=2) - grid.min(axis=2)

    dark = lum <= 34
    paper = (lum >= 232) & (chroma <= 20)
    art = (~paper) & (~dark)

    art_density = float(art.sum()) / total
    paper_ratio = float(paper.sum()) / total
    dark_ratio = float(dark.sum()) / total

    color_bins = int(
        np.unique(
            ((grid[:, :, 0].astype(np.int32) >> 4) << 8)
            | ((grid[:, :, 1].astype(np.int32) >> 4) << 4)
            | (grid[:, :, 2].astype(np.int32) >> 4)
        ).size
    )

    edges = 0
    if gw > 1:
        edges += int((np.abs(lum[:, :-1] - lum[:, 1:]) > 26).sum())
    if gh > 1:
        edges += int((np.abs(lum[:-1, :] - lum[1:, :]) > 26).sum())
    edge_density = edges / float(max(1, total * 2))

    largest_art, _ = _largest_component(art)
    # Port largestComponent for paper, keeping interior components (not touching border).
    interior_hole = 0
    h, w = gh, gw
    seen = np.zeros((h, w), dtype=bool)
    for sy in range(h):
        for sx in range(w):
            if not paper[sy, sx] or seen[sy, sx]:
                continue
            seen[sy, sx] = True
            stack = [(sy, sx)]
            size = 0
            touches = False
            while stack:
                y, x = stack.pop()
                size += 1
                if x == 0 or y == 0 or x == w - 1 or y == h - 1:
                    touches = True
                for ny, nx in ((y, x - 1), (y, x + 1), (y - 1, x), (y + 1, x)):
                    if 0 <= ny < h and 0 <= nx < w and paper[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True
                        stack.append((ny, nx))
            if not touches and size > interior_hole:
                interior_hole = size

    # averageHash: average-pool grid down to 8x8, compare cell means to global mean.
    cells: list[float] = []
    for cy in range(8):
        for cx in range(8):
            x0 = int(math.floor((cx * gw) / 8))
            x1 = max(x0 + 1, int(math.floor(((cx + 1) * gw) / 8)))
            y0 = int(math.floor((cy * gh) / 8))
            y1 = max(y0 + 1, int(math.floor(((cy + 1) * gh) / 8)))
            x1 = min(x1, gw)
            y1 = min(y1, gh)
            cell = lum[y0:y1, x0:x1]
            cells.append(float(cell.mean()) if cell.size else 0.0)
    cell_mean = sum(cells) / len(cells)
    hash_hex = ""
    for i in range(0, 64, 4):
        nibble = 0
        for j in range(4):
            nibble = (nibble << 1) | (1 if cells[i + j] > cell_mean else 0)
        hash_hex += format(nibble, "x")

    return {
        "aspect": (width / float(height)) if height else 0.0,
        "artDensity": art_density,
        "largestArtMass": float(largest_art) / total,
        "blankHoleRatio": float(interior_hole) / total,
        "darkRatio": dark_ratio,
        "paperRatio": paper_ratio,
        "edgeDensity": edge_density,
        "colorBins": color_bins,
        "hash": hash_hex,
    }


def hamming_distance_hex(a: str | None, b: str | None) -> int:
    if not a or not b or len(a) != len(b):
        return 64
    distance = 0
    for ca, cb in zip(a, b):
        try:
            x = int(ca, 16) ^ int(cb, 16)
        except ValueError:
            return 64
        distance += ((x >> 0) & 1) + ((x >> 1) & 1) + ((x >> 2) & 1) + ((x >> 3) & 1)
    return distance


def classify_panel_quality(metrics: dict[str, Any], previous_hash: str | None = None) -> dict[str, Any]:
    t = PANEL_QUALITY_THRESHOLDS
    aspect = float(metrics["aspect"])
    aspect_warning = None
    if aspect >= t["maxAspect"]:
        aspect_warning = f"wide frame at {aspect:.2f}:1 (>= {t['maxAspect']}:1 reference) — kept as a warning"

    def result(verdict: str, reason: str) -> dict[str, Any]:
        out: dict[str, Any] = {"verdict": verdict, "reason": reason}
        if aspect_warning:
            out["aspectWarning"] = aspect_warning
        return out

    if metrics["edgeDensity"] < t["minEdgeDensity"]:
        return result("flat", f"flat frame (edge density {metrics['edgeDensity']:.3f})")
    if metrics["blankHoleRatio"] > t["maxBlankHoleRatio"]:
        return result(
            "blank-hole",
            f"{metrics['blankHoleRatio'] * 100:.0f}% of the frame is a blanked balloon / caption hole",
        )
    if (
        metrics["colorBins"] <= t["maxTextCardColorBins"]
        and metrics["edgeDensity"] < t["maxTextCardEdgeDensity"]
    ) or (
        metrics["blankHoleRatio"] >= t["bubbleHoleRatio"]
        and metrics["colorBins"] <= t["bubbleMaxColorBins"]
    ):
        return result(
            "text-card",
            f"bubble / flat card ({metrics['colorBins']} colour bins, {metrics['blankHoleRatio'] * 100:.0f}% blank hole)",
        )
    bubble_only = (
        metrics["darkRatio"] >= t["bubbleMinDarkRatio"]
        and metrics["paperRatio"] <= t["bubbleMaxPaperRatio"]
        and metrics["largestArtMass"] >= t["bubbleMinLargestArtMass"]
        and metrics["colorBins"] <= t["bubbleMaxBubbleColorBins"]
    )
    dark_scene_art = (
        not bubble_only
        and metrics["darkRatio"] >= t["darkSceneMinDarkRatio"]
        and metrics["paperRatio"] <= t["darkSceneMaxPaperRatio"]
        and metrics["edgeDensity"] >= t["minDarkEdgeDensity"]
        and metrics["colorBins"] >= t["minDarkDetailColorBins"]
    )
    min_art_density = t["minDarkArtDensity"] if dark_scene_art else t["minArtDensity"]
    if metrics["artDensity"] < min_art_density:
        return result(
            "text-card",
            f"only {metrics['artDensity'] * 100:.0f}% artwork — balloon, sign or scanlator card",
        )
    if metrics["largestArtMass"] < t["minLargestArtMass"]:
        return result(
            "text-card",
            f"largest artwork mass is {metrics['largestArtMass'] * 100:.0f}% — sticker on a blank page",
        )
    if previous_hash and hamming_distance_hex(metrics["hash"], previous_hash) <= t["duplicateHashDistance"]:
        return result("duplicate", "near-identical to the previous panel")
    if bubble_only:
        out = result(
            "keep",
            "speech bubble on a dark background — kept for dialogue; prefer the adjacent artwork panel",
        )
        out["bubbleOnly"] = True
        return out
    return result("keep", "ok")


def inspect_panel_quality(arr: np.ndarray, previous_hash: str | None = None) -> dict[str, Any]:
    metrics = analyze_panel_pixels(arr)
    verdict = classify_panel_quality(metrics, previous_hash)
    return {"metrics": metrics, **verdict}


def apply_panel_quality_gate(panels: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """Port of applyPanelQualityGate."""
    if not panels:
        return [], {}

    graded: list[dict[str, Any]] = []
    previous_hash: str | None = None
    for order, panel in enumerate(panels):
        verdict = panel.get("qualityVerdict") or "keep"
        reason = panel.get("qualityReason") or ""
        score = float(panel.get("artDensity") or 0.0)
        phash = panel["metrics"]["hash"]
        if verdict == "keep" and previous_hash and hamming_distance_hex(phash, previous_hash) <= 6:
            verdict = "duplicate"
            reason = "near-identical to the previous panel"
        dropped = verdict != "keep"
        if not dropped:
            previous_hash = phash
        graded.append(
            {
                "panel": panel,
                "order": order,
                "score": score,
                "dropped": dropped,
                "verdict": verdict,
                "reason": reason,
            }
        )

    kept = sum(1 for g in graded if not g["dropped"])
    if len(graded) >= 3 and kept < len(graded) * 0.45:
        need = int(math.ceil(len(graded) * 0.45)) - kept
        rescue = sorted(
            [g for g in graded if g["dropped"] and g["verdict"] == "duplicate"],
            key=lambda g: g["score"],
            reverse=True,
        )[: max(0, need)]
        for entry in rescue:
            entry["dropped"] = False
            entry["verdict"] = "keep"
            entry["reason"] = "rescued: page needed coverage"

    survivors = sorted([g for g in graded if not g["dropped"]], key=lambda g: g["order"])
    dropped_reasons: dict[str, int] = {}
    for g in graded:
        if g["dropped"]:
            dropped_reasons[g["verdict"]] = dropped_reasons.get(g["verdict"], 0) + 1

    out: list[dict[str, Any]] = []
    for g in survivors:
        panel = g["panel"]
        panel["qualityVerdict"] = "keep"
        panel["qualityReason"] = g["reason"] if g["reason"] and g["verdict"] == "keep" else "ok"
        if g["reason"] == "rescued: page needed coverage":
            panel["qualityReason"] = g["reason"]
        out.append(panel)
    return out, dropped_reasons


# ---------------------------------------------------------------------------
# Seam stitching + slicing (ports of processAndSliceImages + sliceVerticalStrip)
# ---------------------------------------------------------------------------


def stitch_pages(page_records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Stitch consecutive split pages when neither seam edge is a gutter.

    Mirrors processAndSliceImages step 2: bottom of current and top of next are
    tested with isRowGutter; same width and combined height < 16000 required.
    Each consolidated strip remembers its source page files, offsets and heights.
    """
    strips: list[dict[str, Any]] = []
    idx = 0
    n = len(page_records)
    while idx < n:
        rec = page_records[idx]
        arr = load_rgb(Path(rec["absPath"]))
        width = int(arr.shape[1])
        height = int(arr.shape[0])
        pages = [{"file": rec["file"], "sourceUrl": rec.get("sourceUrl") or "", "offset": 0, "height": height}]
        composite = arr

        can_stitch_next = idx + 1 < n
        while can_stitch_next:
            nxt_rec = page_records[idx + 1]
            nxt = load_rgb(Path(nxt_rec["absPath"]))
            nxt_h, nxt_w = int(nxt.shape[0]), int(nxt.shape[1])
            is_seam_split = False
            if nxt_w == width:
                # JS samples bottom row at current height-5 and top row at next y=5.
                bottom_row = composite[max(0, height - 5)]
                top_row = nxt[min(5, nxt_h - 1)]
                bottom_is_gutter = is_row_gutter(bottom_row)
                top_is_gutter = is_row_gutter(top_row)
                if not bottom_is_gutter and not top_is_gutter:
                    is_seam_split = True
            if is_seam_split and height + nxt_h < MAX_STITCH_HEIGHT:
                composite = np.vstack([composite, nxt])
                pages.append(
                    {
                        "file": nxt_rec["file"],
                        "sourceUrl": nxt_rec.get("sourceUrl") or "",
                        "offset": height,
                        "height": nxt_h,
                    }
                )
                height += nxt_h
                idx += 1
                can_stitch_next = idx + 1 < n
                continue
            can_stitch_next = False

        strips.append(
            {
                "arr": composite,
                "width": width,
                "height": height,
                "pages": pages,
            }
        )
        idx += 1
    return strips


def find_quiet_cut_y(
    gutter_rows: list[bool],
    row_ink: list[float],
    start_y: float,
    end_y: float,
    step: int,
    band_px: float = 48.0,
) -> int | None:
    half = max(1, js_round(band_px / step))
    i0 = max(0, int(math.ceil(start_y / step)))
    i1 = min(len(row_ink) - 1, int(math.floor(end_y / step)))
    if i1 <= i0:
        return None
    best_y: int | None = None
    best_score = float("inf")
    for i in range(i0, i1 + 1):
        if gutter_rows[i]:
            return i * step
        a = max(0, i - half)
        b = min(len(row_ink) - 1, i + half)
        band_max = 0.0
        for j in range(a, b + 1):
            if row_ink[j] > band_max:
                band_max = row_ink[j]
        if band_max <= best_score:
            best_score = band_max
            best_y = i * step
    return best_y


def compute_strip_row_metrics(arr: np.ndarray) -> tuple[list[bool], list[float]]:
    height, width = arr.shape[:2]
    gutter_rows: list[bool] = []
    row_ink: list[float] = []
    for y in range(0, height, STEP):
        row = arr[y]
        gutter_rows.append(is_row_gutter(row))
        r = row[:, 0].astype(np.float32)
        g = row[:, 1].astype(np.float32)
        b = row[:, 2].astype(np.float32)
        lum = 0.299 * r + 0.587 * g + 0.114 * b
        ink = ((lum <= 235) & (lum >= 25)).sum()
        row_ink.append(float(ink) / width)
    return gutter_rows, row_ink


def resolve_page_provenance(strip_pages: list[dict[str, Any]], content_top: float, content_bottom: float) -> dict[str, Any]:
    """Port of resolvePageProvenance; returns page files, offsets and primary."""
    urls = [p.get("sourceUrl") or p["file"] for p in strip_pages]
    files = [p["file"] for p in strip_pages]
    offsets = [float(p["offset"]) for p in strip_pages]
    heights = [float(p["height"]) for p in strip_pages]

    overlapping: list[int] = []
    for i in range(len(urls)):
        page_top = offsets[i]
        page_bottom = page_top + heights[i]
        if content_bottom > page_top and content_top < page_bottom:
            overlapping.append(i)
    primary = overlapping[0] if overlapping else 0
    for i in overlapping:
        page_top = offsets[i]
        page_bottom = page_top + heights[i]
        if content_top >= page_top and content_top < page_bottom:
            primary = i
            break
    chosen = overlapping if overlapping else [primary]
    _ = urls  # source URLs kept by Node from prepare_input; files are enough here.
    return {
        "sourcePage": files[primary],
        "sourcePageFiles": [files[i] for i in chosen],
        "sourcePageOffsets": [round(offsets[i], 1) for i in chosen],
        "sourcePageUrls": [urls[i] for i in chosen],
    }


def slice_strip(strip: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    arr: np.ndarray = strip["arr"]
    height, width = int(arr.shape[0]), int(arr.shape[1])
    pages: list[dict[str, Any]] = strip["pages"]
    stats: dict[str, Any] = {
        "sliversBeforeGate": 0,
        "droppedByQuality": {},
        "width": width,
        "height": height,
    }

    def make_panel(slice_arr: np.ndarray, content_top: int, content_bottom: int) -> dict[str, Any]:
        arr_copy = np.ascontiguousarray(slice_arr)
        final_h, final_w = int(arr_copy.shape[0]), int(arr_copy.shape[1])
        ink = measure_panel_ink(arr_copy)
        quality = inspect_panel_quality(arr_copy)
        metrics = quality["metrics"]
        panel: dict[str, Any] = {
            "arr": arr_copy,
            "width": final_w,
            "height": final_h,
            "aspectRatio": final_w / float(final_h),
            "isVerticalStrip": (final_h / float(final_w)) > 1.4,
            "sliceTop": js_round(content_top),
            "sliceBottom": js_round(content_bottom),
            "inkRatio": round(float(ink["inkRatio"]) * 1000) / 1000,
            "isNearBlank": bool(ink["isNearBlank"]),
            "artDensity": round(float(metrics["artDensity"]) * 1000) / 1000,
            "blankHoleRatio": round(float(metrics["blankHoleRatio"]) * 1000) / 1000,
            "colorBins": int(metrics["colorBins"]),
            "qualityVerdict": quality["verdict"],
            "qualityReason": quality["reason"],
            "metrics": metrics,
            **resolve_page_provenance(pages, content_top, content_bottom),
        }
        if "aspectWarning" in quality:
            panel["aspectWarning"] = quality["aspectWarning"]
        if quality.get("bubbleOnly"):
            panel["bubbleOnly"] = True
        return panel

    # Wide frames are kept as one panel with a warning, not sliced/dropped.
    if height > 0 and width / float(height) >= UNUSABLE_WIDE_ASPECT:
        quality = inspect_panel_quality(arr)
        panel: dict[str, Any] = {
            "arr": arr,
            "width": width,
            "height": height,
            "aspectRatio": width / float(height),
            "isVerticalStrip": False,
            "sliceTop": 0,
            "sliceBottom": height,
            **measure_panel_ink(arr),
            "artDensity": round(float(quality["metrics"]["artDensity"]) * 1000) / 1000,
            "blankHoleRatio": round(float(quality["metrics"]["blankHoleRatio"]) * 1000) / 1000,
            "colorBins": int(quality["metrics"]["colorBins"]),
            "qualityVerdict": "keep",
            "qualityReason": quality["reason"],
            "metrics": quality["metrics"],
            "aspectWarning": quality.get(
                "aspectWarning",
                f"wide frame at {width / float(height):.2f}:1 ({UNUSABLE_WIDE_ASPECT}:1 reference) — kept as a warning",
            ),
            **resolve_page_provenance(pages, 0, height),
        }
        if quality.get("bubbleOnly"):
            panel["bubbleOnly"] = True
        return [panel], stats

    if height < 150:
        panel = make_panel(arr, 0, height)
        panel["qualityVerdict"] = "keep"
        panel["qualityReason"] = "ok"
        return [panel], stats

    gutter_rows, row_ink = compute_strip_row_metrics(arr)
    min_gutter = MIN_GUTTER_THICKNESS
    min_panel_height = max(120, int(math.floor(width * 0.18)))
    cut_points: list[int] = [0]
    in_gutter = False
    gutter_start_y = 0
    for i, is_gutter in enumerate(gutter_rows):
        y = i * STEP
        if is_gutter and not in_gutter:
            in_gutter = True
            gutter_start_y = y
        elif not is_gutter and in_gutter:
            in_gutter = False
            gutter_height = y - gutter_start_y
            if gutter_height >= min_gutter:
                cut_y = js_round(gutter_start_y + gutter_height / 2.0)
                last_cut = cut_points[-1]
                if cut_y - last_cut >= min_panel_height:
                    cut_points.append(cut_y)
    if cut_points[-1] < height - min_panel_height:
        cut_points.append(height)
    else:
        cut_points[-1] = height

    max_panel_height = js_round(min(2600, max(1500, width * 2.4)))
    with_height_cuts: list[int] = [cut_points[0]]
    for i in range(1, len(cut_points)):
        seg_end = cut_points[i]
        cursor = with_height_cuts[-1]
        while seg_end - cursor > max_panel_height:
            window_end = cursor + max_panel_height
            window_start = max(cursor + min_panel_height, cursor + js_round(max_panel_height * 0.55))
            cut_y = find_quiet_cut_y(gutter_rows, row_ink, window_start, window_end, STEP)
            if cut_y is None or cut_y - cursor < min_panel_height:
                break
            with_height_cuts.append(cut_y)
            cursor = cut_y
        if seg_end > with_height_cuts[-1]:
            with_height_cuts.append(seg_end)
    cut_points = with_height_cuts

    filtered_cuts: list[int] = [cut_points[0]]
    for i in range(1, len(cut_points)):
        seg_h = cut_points[i] - filtered_cuts[-1]
        if i == len(cut_points) - 1:
            if seg_h < min_panel_height and len(filtered_cuts) > 1:
                filtered_cuts[-1] = cut_points[i]
            else:
                filtered_cuts.append(cut_points[i])
        elif seg_h >= min_panel_height:
            filtered_cuts.append(cut_points[i])

    candidates: list[dict[str, Any]] = []
    for i in range(len(filtered_cuts) - 1):
        start_y = filtered_cuts[i]
        end_y = filtered_cuts[i + 1]
        slice_h = end_y - start_y
        if slice_h < min_panel_height:
            continue
        slice_arr = arr[start_y:end_y, :, :]
        filler = is_slice_filler_or_empty(slice_arr)
        trimmed_arr, bounds = trim_border_gutters(slice_arr)
        final_h, final_w = int(trimmed_arr.shape[0]), int(trimmed_arr.shape[1])
        if final_h < min_panel_height * 0.5 or final_w < 40:
            continue
        content_top = start_y + (bounds["y"] if bounds else 0)
        content_bottom = start_y + (bounds["y"] + bounds["height"] if bounds else slice_h)
        candidates.append(
            {
                "arr": trimmed_arr,
                "filler": filler,
                "contentTop": content_top,
                "contentBottom": content_bottom,
            }
        )

    solid = [c for c in candidates if not c["filler"]]
    use_all = len(candidates) >= 3 and len(solid) < len(candidates) * 0.5
    chosen = candidates if use_all else solid

    merged: list[dict[str, Any]] = []
    for c in chosen:
        cv = c["arr"]
        cv_h, cv_w = int(cv.shape[0]), int(cv.shape[1])
        is_sliver = cv_h < width * 0.22
        if merged and is_sliver:
            prev = merged[-1]
            prev_arr = prev["arr"]
            prev_h, prev_w = int(prev_arr.shape[0]), int(prev_arr.shape[1])
            if prev_h + cv_h <= max_panel_height * 1.5:
                stitched_w = max(prev_w, cv_w)
                stitched_h = prev_h + cv_h
                stitched = np.full((stitched_h, stitched_w, 3), 255, dtype=np.uint8)
                stitched[:prev_h, :prev_w] = prev_arr
                stitched[prev_h : prev_h + cv_h, :cv_w] = cv
                merged[-1] = {
                    "arr": stitched,
                    "contentTop": prev["contentTop"],
                    "contentBottom": max(prev["contentBottom"], c["contentBottom"]),
                }
                stats["sliversBeforeGate"] += 1
                continue
        merged.append(c)

    if not merged:
        return [], stats

    result_panels = [
        make_panel(entry["arr"], entry["contentTop"], entry["contentBottom"]) for entry in merged
    ]
    survivors, dropped_reasons = apply_panel_quality_gate(result_panels)
    stats["droppedByQuality"] = dropped_reasons
    return survivors, stats


def compute_fingerprint(arr: np.ndarray) -> str:
    """Port of computePanelFingerprint: 8x8 top-left samples, brightness / 32."""
    height, width = arr.shape[:2]
    step_x = max(1, int(math.floor(width / 8)))
    step_y = max(1, int(math.floor(height / 8)))
    out = ""
    for gy in range(8):
        for gx in range(8):
            y = min(height - 1, gy * step_y)
            x = min(width - 1, gx * step_x)
            r, g, b = (int(arr[y, x, 0]), int(arr[y, x, 1]), int(arr[y, x, 2]))
            brightness = js_round((0.299 * r + 0.587 * g + 0.114 * b) / 32.0)
            out += format(min(15, max(0, brightness)), "x")
    return out


def fingerprints_similar(a: str, b: str) -> bool:
    if not a or not b or len(a) != len(b):
        return False
    matches = sum(1 for x, y in zip(a, b) if x == y)
    return matches / len(a) > 0.88


# ---------------------------------------------------------------------------
# prepare command
# ---------------------------------------------------------------------------


def command_prepare(session_dir: Path, no_ocr: bool = False) -> int:
    input_path = session_dir / "prepare_input.json"
    if not input_path.exists():
        log(f"missing {input_path}")
        return 2
    spec = json.loads(input_path.read_text(encoding="utf-8-sig"))
    pages_in = spec.get("pages") or []
    if not pages_in:
        log("prepare_input.json has no pages")
        return 2

    page_records: list[dict[str, Any]] = []
    for item in pages_in:
        rel = str(item.get("file") or "")
        abs_path = (session_dir / rel).resolve()
        try:
            abs_path.relative_to(session_dir.resolve())
        except ValueError:
            log(f"page path escapes session dir: {rel}")
            return 2
        if not abs_path.exists():
            log(f"page missing: {rel}")
            continue
        page_records.append(
            {
                "file": rel.replace("\\", "/"),
                "absPath": str(abs_path),
                "sourceUrl": item.get("sourceUrl") or "",
            }
        )
    if not page_records:
        log("no readable pages")
        return 2

    started = time.time()
    emit_progress("pages", 0, len(page_records), f"Loading {len(page_records)} source page(s)...")
    try:
        strips = stitch_pages(page_records)
    except Exception as exc:
        log(f"failed to load source pages: {exc}")
        return 1

    emit_progress(
        "slice",
        0,
        len(strips),
        f"Slicing {len(strips)} strip(s) from {len(page_records)} page(s)...",
    )

    all_panels: list[dict[str, Any]] = []
    strip_summaries: list[dict[str, Any]] = []
    total_dropped: dict[str, int] = {}
    total_slivers = 0
    total_seams = len(page_records) - len(strips)

    for si, strip in enumerate(strips):
        emit_progress(
            "slice",
            si + 1,
            len(strips),
            f"Slicing strip {si + 1} of {len(strips)} ({strip['width']}x{strip['height']})...",
        )
        try:
            panels, stats = slice_strip(strip)
        except Exception as exc:
            log(f"strip {si + 1} slicing failed: {exc}")
            continue
        all_panels.extend(panels)
        total_slivers += int(stats.get("sliversBeforeGate") or 0)
        for key, value in (stats.get("droppedByQuality") or {}).items():
            total_dropped[key] = total_dropped.get(key, 0) + int(value)
        strip_summaries.append(
            {
                "pages": [p["file"] for p in strip["pages"]],
                "width": strip["width"],
                "height": strip["height"],
                "panelCount": len(panels),
            }
        )

    # Global near-duplicate pass (processAndSliceImages step 4).
    deduped: list[dict[str, Any]] = []
    prev_fp = ""
    duplicates_across = 0
    for panel in all_panels:
        fp = compute_fingerprint(panel["arr"])
        if prev_fp and fingerprints_similar(prev_fp, fp):
            duplicates_across += 1
            continue
        prev_fp = fp
        deduped.append(panel)
    all_panels = deduped

    if not all_panels:
        log("slicing produced no usable panels")
        return 1

    panels_dir = session_dir / "panels"
    panels_dir.mkdir(parents=True, exist_ok=True)
    for old in panels_dir.glob("P*.jpg"):
        try:
            old.unlink()
        except OSError:
            pass

    ocr_module = None
    ocr_import_error = ""
    if not no_ocr:
        emit_progress("ocr", 0, len(all_panels), "Starting local OCR (EasyOCR)...")
        try:
            sys.path.insert(0, str(Path(__file__).resolve().parent))
            import ocr_service as ocr_module  # type: ignore
        except Exception as exc:  # pragma: no cover - environment dependent
            ocr_import_error = str(exc)
            log(f"OCR import unavailable; continuing with empty OCR: {ocr_import_error}")

    emit_progress("export", 0, len(all_panels), f"Exporting {len(all_panels)} panel image(s)...")
    output_panels: list[dict[str, Any]] = []
    for idx, panel in enumerate(all_panels):
        panel_id = f"P{idx + 1:03d}"
        rel_file = f"panels/{panel_id}.jpg"
        out_path = session_dir / rel_file
        img = Image.fromarray(panel["arr"])
        img.save(out_path, format="JPEG", quality=92, optimize=True)
        # Drop the numpy array before OCR so memory stays bounded.
        panel.pop("arr", None)
        panel["panelId"] = panel_id
        panel["sourceIndex"] = idx
        panel["file"] = rel_file

        ocr_text = ""
        ocr_conf: float | None = None
        ocr_err: str | None = None
        if ocr_module is not None:
            emit_progress(
                "ocr",
                idx + 1,
                len(all_panels),
                f"OCR {panel_id} ({idx + 1}/{len(all_panels)})...",
                panelId=panel_id,
            )
            try:
                with open(out_path, "rb") as fh:
                    ocr_bytes = fh.read()
                res = ocr_module.extract_text_from_bytes(ocr_bytes)
                raw_text = res.get("text") or ""
                ocr_text = " ".join(str(raw_text).split())
                conf = res.get("avgConfidence")
                if isinstance(conf, (int, float)) and math.isfinite(float(conf)):
                    ocr_conf = round(float(conf), 3)
                if res.get("error"):
                    ocr_err = str(res.get("error"))[:200]
            except Exception as exc:
                ocr_err = str(exc)[:200]
        elif ocr_import_error:
            ocr_err = ocr_import_error[:200]

        ocr_obj: dict[str, Any] = {"text": ocr_text}
        if ocr_conf is not None:
            ocr_obj["confidence"] = ocr_conf
        if ocr_err:
            ocr_obj["error"] = ocr_err
        panel["ocr"] = ocr_obj

        # Sanitize internal-only fields before writing artifacts.
        panel.pop("metrics", None)
        panel.pop("qualityVerdict", None)
        panel.pop("qualityReason", None)
        output_panels.append(panel)

        if (idx + 1) % 12 == 0:
            emit_progress("export", idx + 1, len(all_panels), f"Exported {idx + 1}/{len(all_panels)} panel(s)...")

    source_page_meta: list[dict[str, Any]] = []
    for rec in page_records:
        with Image.open(rec["absPath"]) as pim:
            pw, ph = pim.size
        source_page_meta.append(
            {
                "file": rec["file"],
                "sourceUrl": rec["sourceUrl"],
                "width": int(pw),
                "height": int(ph),
            }
        )

    artifacts = {
        "schemaVersion": 1,
        "generatedAt": int(time.time() * 1000),
        "elapsedMs": int((time.time() - started) * 1000),
        "ocrEnabled": not no_ocr and ocr_module is not None,
        "sourcePages": source_page_meta,
        "strips": strip_summaries,
        "stats": {
            "sourcePages": len(page_records),
            "strips": len(strips),
            "seamStitched": total_seams,
            "slicedPanels": len(output_panels),
            "qualityDropped": total_dropped,
            "duplicatesAcrossStrips": duplicates_across,
            "sliversMerged": total_slivers,
        },
        "panels": output_panels,
    }
    out_path = session_dir / "artifacts.json"
    tmp_path = session_dir / "artifacts.json.tmp"
    tmp_path.write_text(json.dumps(artifacts, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp_path, out_path)
    emit_progress(
        "done",
        len(output_panels),
        len(output_panels),
        f"Artifacts ready: {len(output_panels)} panel(s), {total_seams} seam stitch(es).",
    )
    print(
        "@@DONE "
        + json.dumps(
            {
                "artifacts": "artifacts.json",
                "panels": len(output_panels),
                "strips": len(strips),
                "ocrEnabled": bool(artifacts["ocrEnabled"]),
            },
            separators=(",", ":"),
        ),
        flush=True,
    )
    return 0


# ---------------------------------------------------------------------------
# sheets command
# ---------------------------------------------------------------------------


def _load_font(size: int) -> ImageFont.ImageFont:
    candidates = [
        "C:/Windows/Fonts/arialbd.ttf",
        "C:/Windows/Fonts/segoeuib.ttf",
        "arialbd.ttf",
        "DejaVuSans-Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ]
    for candidate in candidates:
        try:
            return ImageFont.truetype(candidate, size)
        except Exception:
            continue
    try:
        return ImageFont.load_default(size=size)  # Pillow >= 10.1
    except Exception:
        return ImageFont.load_default()


def _draw_fit(canvas: Image.Image, panel: Image.Image, cell_x: int, cell_y: int, cell_w: int, cell_h: int) -> float:
    pw, ph = panel.size
    img_aspect = pw / float(ph)
    cell_aspect = cell_w / float(cell_h)
    if img_aspect > cell_aspect:
        draw_w = cell_w
        draw_h = int(round(cell_w / img_aspect))
    else:
        draw_h = cell_h
        draw_w = int(round(cell_h * img_aspect))
    draw_w = max(1, min(cell_w, draw_w))
    draw_h = max(1, min(cell_h, draw_h))
    draw_x = cell_x + (cell_w - draw_w) // 2
    draw_y = cell_y + (cell_h - draw_h) // 2
    resized = panel.resize((draw_w, draw_h), Image.Resampling.LANCZOS)
    canvas.paste(resized, (draw_x, draw_y))
    return min(draw_w / float(pw), draw_h / float(ph))


def _draw_badge(draw: ImageDraw.ImageDraw, cell_x: int, cell_y: int, label: str, font: ImageFont.ImageFont) -> None:
    text = label
    try:
        bbox = draw.textbbox((0, 0), text, font=font)
        text_w = bbox[2] - bbox[0]
        text_h = bbox[3] - bbox[1]
    except Exception:
        text_w, text_h = len(text) * 14, 20
    badge_w = max(96, int(text_w) + 36)
    badge_h = 44
    badge_x = cell_x + 12
    badge_y = cell_y + 12
    draw.rounded_rectangle(
        (badge_x, badge_y, badge_x + badge_w, badge_y + badge_h),
        radius=8,
        fill=(220, 38, 38),
        outline=(255, 255, 255),
        width=2,
    )
    tx = badge_x + badge_w / 2.0
    ty = badge_y + badge_h / 2.0
    try:
        draw.text((tx, ty), text, font=font, fill=(255, 255, 255), anchor="mm")
    except Exception:
        draw.text((badge_x + 12, badge_y + 10), text, font=font, fill=(255, 255, 255))


def command_sheets(session_dir: Path, plan_path: Path | None = None) -> int:
    plan_file = plan_path or (session_dir / "sheet_plan.json")
    if not plan_file.exists():
        log(f"missing sheet plan: {plan_file}")
        return 2
    plan = json.loads(plan_file.read_text(encoding="utf-8-sig"))
    sheets = plan.get("sheets") or []
    cell_w = int(plan.get("cellWidth") or 420)
    cell_h = int(plan.get("cellHeight") or 600)
    sheets_dir = session_dir / "sheets"
    sheets_dir.mkdir(parents=True, exist_ok=True)
    for old in sheets_dir.glob("sheet-*.jpg"):
        try:
            old.unlink()
        except OSError:
            pass

    badge_font = _load_font(26)
    results: list[dict[str, Any]] = []
    total = len(sheets)
    for si, sheet in enumerate(sheets):
        sheet_id = str(sheet.get("sheetId") or f"sheet-{si + 1:02d}")
        cols = int(sheet.get("cols") or 3)
        rows = int(sheet.get("rows") or 3)
        cells = sheet.get("cells") or []
        canvas_w, canvas_h = cols * cell_w, rows * cell_h
        canvas = Image.new("RGB", (canvas_w, canvas_h), (11, 15, 25))
        draw = ImageDraw.Draw(canvas)
        scales: list[float] = []
        cell_scales: list[float | None] = []
        for ci, cell in enumerate(cells):
            col = ci % cols
            row = ci // cols
            cell_x = col * cell_w
            cell_y = row * cell_h
            draw.rectangle((cell_x, cell_y, cell_x + cell_w, cell_y + cell_h), fill=(17, 24, 39))
            rel = str(cell.get("file") or "")
            panel_path = (session_dir / rel).resolve()
            try:
                panel_path.relative_to(session_dir.resolve())
            except ValueError:
                cell_scales.append(None)
                continue
            if not panel_path.exists():
                cell_scales.append(None)
                continue
            try:
                with Image.open(panel_path) as pimg:
                    panel = pimg.convert("RGB")
                    scale = _draw_fit(canvas, panel, cell_x, cell_y, cell_w, cell_h)
                    scales.append(scale)
                    cell_scales.append(round(scale, 4))
            except Exception as exc:
                log(f"sheet {sheet_id}: failed to place {rel}: {exc}")
                cell_scales.append(None)
                continue
            draw.rectangle((cell_x, cell_y, cell_x + cell_w - 1, cell_y + cell_h - 1), outline=(55, 65, 81), width=4)
            _draw_badge(draw, cell_x, cell_y, str(cell.get("sceneId") or cell.get("panelId") or ""), badge_font)
        rel_out = f"sheets/{sheet_id}.jpg"
        out_path = session_dir / rel_out
        canvas.save(out_path, format="JPEG", quality=88, optimize=True)
        results.append(
            {
                "sheetId": sheet_id,
                "file": rel_out,
                "width": canvas_w,
                "height": canvas_h,
                "cols": cols,
                "rows": rows,
                "cells": len(cells),
                "cellScales": cell_scales,
                "minScale": round(min(scales), 4) if scales else None,
                "maxScale": round(max(scales), 4) if scales else None,
            }
        )
        emit_progress(
            "sheets",
            si + 1,
            total,
            f"Composed sheet {si + 1} of {total} ({len(cells)} scene(s))...",
            sheetId=sheet_id,
        )

    result = {
        "generatedAt": int(time.time() * 1000),
        "layout": {"cellWidth": cell_w, "cellHeight": cell_h, "cols": int(plan.get("cols") or 3), "rows": int(plan.get("rows") or 3)},
        "sheets": results,
    }
    out_path = session_dir / "sheets_result.json"
    tmp_path = session_dir / "sheets_result.json.tmp"
    tmp_path.write_text(json.dumps(result, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp_path, out_path)
    emit_progress("done", total, total, f"Composed {total} contact sheet(s).")
    print("@@DONE " + json.dumps({"sheets": len(results)}, separators=(",", ":")), flush=True)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Agent Mode artifact builder")
    sub = parser.add_subparsers(dest="command", required=True)
    p_prepare = sub.add_parser("prepare")
    p_prepare.add_argument("--session-dir", required=True)
    p_prepare.add_argument("--no-ocr", action="store_true")
    p_sheets = sub.add_parser("sheets")
    p_sheets.add_argument("--session-dir", required=True)
    p_sheets.add_argument("--plan", default=None)
    args = parser.parse_args()
    session_dir = Path(args.session_dir).resolve()
    if args.command == "prepare":
        return command_prepare(session_dir, no_ocr=bool(args.no_ocr))
    if args.command == "sheets":
        return command_sheets(session_dir, Path(args.plan).resolve() if args.plan else None)
    return 2


if __name__ == "__main__":
    sys.exit(main())
