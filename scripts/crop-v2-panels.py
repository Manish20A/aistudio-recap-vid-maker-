import json, math, os, sys
from concurrent.futures import ThreadPoolExecutor
from PIL import Image

ROOT = os.getcwd()
TASKS = json.load(open(os.path.join(ROOT, 'scratch', 'v2_panel_tasks.json'), encoding='utf-8'))
_cache = {}
_cache_order = []
CACHE_MAX = 4


def load_composite(pages):
    key = tuple(pages)
    if key in _cache:
        return _cache[key]
    imgs = [Image.open(p).convert('RGB') for p in pages]
    if len(imgs) == 1:
        comp = imgs[0]
    else:
        w = max(i.width for i in imgs)
        h = sum(i.height for i in imgs)
        comp = Image.new('RGB', (w, h))
        y = 0
        for i in imgs:
            comp.paste(i, (0, y))
            y += i.height
    _cache[key] = comp
    _cache_order.append(key)
    if len(_cache_order) > CACHE_MAX:
        _cache.pop(_cache_order.pop(0), None)
    return comp


def _js_round(x):
    """JS Math.round: nearest integer, ties toward +infinity."""
    return int(math.floor(x + 0.5))


def detect_bounds(im):
    """Exact port of detectPanelContentBounds from src/utils/panelSlicer.ts
    (same algorithm as trim_border_gutters in scripts/agent_artifacts.py).

    Rules:
      - page background = per-channel lower median of the outermost ring;
      - bg_lum = 0.299*bgR + 0.587*bgG + 0.114*bgB;
      - a pixel is background when all channels are within TOLERANCE=28 of the
        page background, or (only on light pages, bg_lum>180) pure white
        r,g,b>232, or (only on dark pages, bg_lum<75) pure black r,g,b<26;
      - an edge row/column is background when >=92% of samples (step
        max(1, floor(dim/128))) are background AND strong-foreground samples
        (any channel differing from bg by >90, not already background) are
        <=1.5%;
      - each side trims at most 55%, then a small inset (min(4, round(dim*0.005)))
        is added back, and the remaining box must keep >= max(64, 30%) per side.
    """
    width, height = im.size
    if width < 60 or height < 60:
        return None
    px = im.load()

    ring_step = max(1, int(math.floor(min(width, height) / 120)))
    ring_r = []
    ring_g = []
    ring_b = []
    x = 0
    while x < width:
        p0 = px[x, 0]
        p1 = px[x, height - 1]
        ring_r.append(p0[0]); ring_g.append(p0[1]); ring_b.append(p0[2])
        ring_r.append(p1[0]); ring_g.append(p1[1]); ring_b.append(p1[2])
        x += ring_step
    y = 0
    while y < height:
        p0 = px[0, y]
        p1 = px[width - 1, y]
        ring_r.append(p0[0]); ring_g.append(p0[1]); ring_b.append(p0[2])
        ring_r.append(p1[0]); ring_g.append(p1[1]); ring_b.append(p1[2])
        y += ring_step
    n = len(ring_r)
    mid = n // 2
    bgR = sorted(ring_r)[mid]
    bgG = sorted(ring_g)[mid]
    bgB = sorted(ring_b)[mid]
    bgLum = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB
    light_bg = bgLum > 180
    dark_bg = bgLum < 75

    TOLERANCE = 28
    STRONG_DIFF = 90
    UNIFORM_RATIO = 0.92
    STRONG_FG_CAP = 0.015

    def line_is_bg(pts):
        samples = 0
        background = 0
        strong_fg = 0
        for r, g, b in pts:
            samples += 1
            dr = r - bgR
            gr = g - bgG
            br = b - bgB
            if dr < 0: dr = -dr
            if gr < 0: gr = -gr
            if br < 0: br = -br
            is_bg = dr <= TOLERANCE and gr <= TOLERANCE and br <= TOLERANCE
            if not is_bg:
                if light_bg and r > 232 and g > 232 and b > 232:
                    is_bg = True
                elif dark_bg and r < 26 and g < 26 and b < 26:
                    is_bg = True
            if is_bg:
                background += 1
            elif dr > STRONG_DIFF or gr > STRONG_DIFF or br > STRONG_DIFF:
                strong_fg += 1
        return (
            samples > 0
            and background / samples >= UNIFORM_RATIO
            and strong_fg / samples <= STRONG_FG_CAP
        )

    x_step = max(1, width // 128)
    y_step = max(1, height // 128)
    xs = range(0, width, x_step)
    ys = range(0, height, y_step)

    def row_is_bg(yy):
        return line_is_bg([px[xx, yy] for xx in xs])

    def col_is_bg(xx):
        return line_is_bg([px[xx, yy] for yy in ys])

    MAX_SIDE_TRIM = 0.55
    top = 0
    max_top = int(math.floor(height * MAX_SIDE_TRIM))
    while top < max_top and row_is_bg(top):
        top += 1
    bottom = 0
    max_bottom = int(math.floor(height * MAX_SIDE_TRIM))
    while bottom < max_bottom and row_is_bg(height - 1 - bottom):
        bottom += 1
    left = 0
    max_left = int(math.floor(width * MAX_SIDE_TRIM))
    while left < max_left and col_is_bg(left):
        left += 1
    right = 0
    max_right = int(math.floor(width * MAX_SIDE_TRIM))
    while right < max_right and col_is_bg(width - 1 - right):
        right += 1

    # Keep a tiny sliver of margin so lineart sitting on the edge is never cut.
    inset_x = min(4, _js_round(width * 0.005))
    inset_y = min(4, _js_round(height * 0.005))
    left = max(0, left - inset_x)
    right = max(0, right - inset_x)
    top = max(0, top - inset_y)
    bottom = max(0, bottom - inset_y)

    crop_w = width - left - right
    crop_h = height - top - bottom
    if crop_w < max(64, width * 0.30) or crop_h < max(64, height * 0.30):
        return None
    if crop_w == width and crop_h == height:
        return None
    return (left, top, crop_w, crop_h)


def process(task):
    try:
        pages = [os.path.join(ROOT, p) for p in task['pages']]
        comp = load_composite(pages)
        off0 = (task.get('offsets') or [0])[0]
        top = int(task['sliceTop'] - off0)
        bottom = int(task['sliceBottom'] - off0)
        top = max(0, top)
        raw = comp.crop((0, top, comp.width, bottom))
        exp_w, exp_h = int(task['width']), int(task['height'])
        bounds = detect_bounds(raw)
        # Save exactly what detect_bounds returns — the same bounds the browser
        # (detectPanelContentBounds) and agent_artifacts.trim_border_gutters
        # produce. Recorded v2 dims (exp_w/exp_h) were made by the older trimmer,
        # so they are reported for comparison only and never override the crop.
        if bounds:
            x, y, w, h = bounds
            panel = raw.crop((x, y, x + w, y + h))
        else:
            panel = raw
        exact = panel.width == exp_w and panel.height == exp_h
        out = os.path.join(ROOT, task['out'])
        os.makedirs(os.path.dirname(out), exist_ok=True)
        panel.save(out, 'JPEG', quality=92)
        return (task['chapter'], task['sceneId'], exact, (panel.width, panel.height), (exp_w, exp_h), (raw.width, raw.height))
    except Exception as e:
        return (task['chapter'], task['sceneId'], 'ERROR', str(e), None, None)


def main():
    total = len(TASKS)
    stats = {'exact': 0, 'adjusted': 0, 'error': 0}
    mism = []
    with ThreadPoolExecutor(max_workers=int(os.environ.get('JOBS', '6'))) as ex:
        for i, res in enumerate(ex.map(process, TASKS), 1):
            ch, sid, exact, got, exp, raw = res
            if exact == 'ERROR':
                stats['error'] += 1
                mism.append(res)
            elif exact:
                stats['exact'] += 1
            else:
                stats['adjusted'] += 1
                if len(mism) < 15:
                    mism.append(res)
            if i % 250 == 0 or i == total:
                print(f'{i}/{total} {stats}', flush=True)
    print('done', stats)
    for m in mism[:15]:
        print('mismatch', m)


if __name__ == '__main__':
    main()
