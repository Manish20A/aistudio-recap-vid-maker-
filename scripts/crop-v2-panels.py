import json, os, sys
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


def detect_bounds(im):
    """Faithful port of detectPanelContentBounds from src/utils/panelSlicer.ts."""
    width, height = im.size
    if width < 60 or height < 60:
        return None
    px = im.load()

    def at(x, y):
        return px[x, y]

    ring_step = max(1, min(width, height) // 120)
    ring = []
    x = 0
    while x < width:
        ring.append(at(x, 0))
        ring.append(at(x, height - 1))
        x += ring_step
    y = 0
    while y < height:
        ring.append(at(0, y))
        ring.append(at(width - 1, y))
        y += ring_step
    n = len(ring)
    bgR = sorted(p[0] for p in ring)[n // 2]
    bgG = sorted(p[1] for p in ring)[n // 2]
    bgB = sorted(p[2] for p in ring)[n // 2]

    def is_bg(r, g, b):
        if r > 238 and g > 238 and b > 238:
            return True
        if r < 20 and g < 20 and b < 20:
            return True
        return abs(r - bgR) <= 22 and abs(g - bgG) <= 22 and abs(b - bgB) <= 22

    def row_is_bg(yy):
        step = max(1, width // 64)
        samples = 0
        bg = 0
        xx = 0
        while xx < width:
            r, g, b = at(xx, yy)
            samples += 1
            if is_bg(r, g, b):
                bg += 1
            xx += step
        return samples > 0 and bg / samples >= 0.92

    def col_is_bg(xx):
        step = max(1, height // 64)
        samples = 0
        bg = 0
        yy = 0
        while yy < height:
            r, g, b = at(xx, yy)
            samples += 1
            if is_bg(r, g, b):
                bg += 1
            yy += step
        return samples > 0 and bg / samples >= 0.92

    max_trim = 0.40
    top = 0
    max_top = int(height * max_trim)
    while top < max_top and row_is_bg(top):
        top += 1
    bottom = 0
    max_bottom = int(height * max_trim)
    while bottom < max_bottom and row_is_bg(height - 1 - bottom):
        bottom += 1
    left = 0
    max_left = int(width * max_trim)
    while left < max_left and col_is_bg(left):
        left += 1
    right = 0
    max_right = int(width * max_trim)
    while right < max_right and col_is_bg(width - 1 - right):
        right += 1

    inset_x = min(10, round(width * 0.012))
    inset_y = min(10, round(height * 0.012))
    left = max(0, left - inset_x)
    right = max(0, right - inset_x)
    top = max(0, top - inset_y)
    bottom = max(0, bottom - inset_y)

    crop_w = width - left - right
    crop_h = height - top - bottom
    if crop_w < max(64, width * 0.40) or crop_h < max(64, height * 0.40):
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
        if bounds:
            x, y, w, h = bounds
            panel = raw.crop((x, y, x + w, y + h))
        else:
            panel = raw
        exact = panel.width == exp_w and panel.height == exp_h
        # If our browser-canvas port misses the recorded dimensions by a few
        # pixels, trust the recorded crop size anchored at the detected bounds
        # (or centre) so the rendered aspect ratio matches the v2 project.
        if not exact:
            if bounds:
                x, y, w, h = bounds
            else:
                x, y, w, h = 0, 0, raw.width, raw.height
            if panel.width != exp_w and exp_w <= raw.width:
                x = max(0, min(raw.width - exp_w, x + (panel.width - exp_w) // 2))
                w = exp_w
            if panel.height != exp_h and exp_h <= raw.height:
                y = max(0, min(raw.height - exp_h, y + (panel.height - exp_h) // 2))
                h = exp_h
            panel = raw.crop((x, y, x + w, y + h))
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
