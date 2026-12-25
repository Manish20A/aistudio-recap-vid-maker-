/**
 * Speech Bubble Cleaner & Artwork Frame Trimmer
 *
 * Three layers, all deterministic and local:
 *
 * 1. Speech-bubble text blanking (`cleanSpeechBubblesInRgba`):
 *    Finds strict near-pure-white bubble paper (min RGB >= 240, chroma <= 12),
 *    keeps only compact bubble-like components (not page background, not
 *    building windows), then fills the *enclosed holes* inside that paper —
 *    the dark letter strokes plus their inner counters ("O", "A", "B", "P") —
 *    with the bubble's own paper colour. Anything connected to the component
 *    bounding-box border (bubble outline, outside art, Korean SFX on artwork)
 *    is left untouched, so faces, expressions and chins can never be erased.
 *    When the enclosed pixels look like warm/coloured artwork instead of ink
 *    the bubble is skipped and flagged as risky (never damaged).
 *
 * 2. Crop-to-bubble fallback (`computeBubbleBandCrop`):
 *    For the rare scene where a risky bubble still carries text and sits in
 *    the top/bottom band, crop that band off (within safe limits) instead of
 *    leaving the text on screen or dropping the scene. Only flagged scenes
 *    are cropped; ordinary panels keep their artwork.
 *
 * 3. Tight art-band trim (`computeArtBandTrim`):
 *    After blanking, strips large non-artwork bands from the top and bottom
 *    (white SFX/title areas, blanked bubble bands, white caption strips) so
 *    the artwork fills the frame. Runs on the cleaned image.
 *
 * The three `*Rgba` / compute functions are pure (typed arrays only) so they
 * can be unit-tested in Node; the async `*InImage` / `cleanAndCropScenePanel`
 * helpers wrap them with canvas I/O for the Studio.
 */

export interface BubbleCleanResult {
  cleanedImageUrl: string;
  pixelsCleaned: number;
}

export interface BubbleBox {
  /** Inclusive pixel bounds. */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export type BubbleRegionStatus = 'cleaned' | 'skipped';
export type BubbleSkipReason = 'risky_artwork' | 'holes_too_large';

export interface BubbleRegionInfo extends BubbleBox {
  area: number;
  extent: number;
  borderFrac: number;
  holes: number;
  darkText: number;
  warmHoles: number;
  coloredHoles: number;
  /** Dark, text-like pixels still left inside the bubble (clipped edge text). */
  residualDark: number;
  mean: [number, number, number];
  status: BubbleRegionStatus;
  reason?: BubbleSkipReason;
}

export interface BubbleCleanDiagnostics {
  width: number;
  height: number;
  bubblesDetected: number;
  bubblesCleaned: number;
  bubblesSkipped: number;
  pixelsCleaned: number;
  /** True when some bubble still likely carries text (risky skip / clipped). */
  residualRisk: boolean;
  regions: BubbleRegionInfo[];
  /** Boxes that may still contain text (skip or clipped edge text). */
  riskyBoxes: BubbleBox[];
  cleanedBoxes: BubbleBox[];
}

export interface BubbleBandCrop {
  top: number;
  bottom: number;
  applied: boolean;
}

export interface ArtBandTrim {
  top: number;
  bottom: number;
  trimmed: boolean;
}

export interface ScenePanelOptions {
  /** Strip large non-artwork bands from top/bottom after cleaning (default true). */
  trim?: boolean;
  /** Crop an edge bubble band off when blanking was refused as risky (default true). */
  bubbleCropFallback?: boolean;
  onCanvas?: (canvas: HTMLCanvasElement) => void;
}

export interface ScenePanelResult {
  imageUrl: string;
  /** True if pixels were cleaned and/or the frame was cropped. */
  changed: boolean;
  pixelsCleaned: number;
  bubblesCleaned: number;
  bubblesSkipped: number;
  usedBubbleCropFallback: boolean;
  trimmedEdges: boolean;
  croppedTop: number;
  croppedBottom: number;
  diagnostics: BubbleCleanDiagnostics;
}

// ---------------------------------------------------------------------------
// Tuning constants (validated against real manhwa panels)
// ---------------------------------------------------------------------------

/** Strict bubble paper: pure near-white with almost no colour cast. Skin is ~220. */
const PAPER_MIN = 240;
const PAPER_CHROMA = 12;
const MIN_BUBBLE_AREA = 300;
const MAX_BUBBLE_FRAC = 0.5;
const MAX_BORDER_FRAC = 0.4;
const MIN_BUBBLE_SIDE = 12;
const MIN_EXTENT = 0.42;
const MAX_HOLE_FRAC = 0.35;
const MAX_RISK_FRAC = 0.04;
const PAPER_MEAN_MIN = 245;
const PAPER_MEAN_CHROMA = 8;
const OFF_PAPER_MIN = 235;
const DARK_TEXT_LUM = 150;
const MIN_DARK_TEXT = 6;

/** Art-band trim thresholds. */
const TRIM_PAPER_LUM = 222;
const TRIM_PAPER_CHROMA = 22;
const TRIM_INK_LUM = 50;
const TRIM_INK_CHROMA = 40;
const TRIM_ART_FRAC = 0.28;
const TRIM_SMOOTH_RADIUS = 2;
const TRIM_MIN_RUN = 6;
const TRIM_MAX_SIDE_FRAC = 0.42;
const TRIM_MIN_REMAIN_FRAC = 0.4;

function makeEmptyDiagnostics(width: number, height: number): BubbleCleanDiagnostics {
  return {
    width,
    height,
    bubblesDetected: 0,
    bubblesCleaned: 0,
    bubblesSkipped: 0,
    pixelsCleaned: 0,
    residualRisk: false,
    regions: [],
    riskyBoxes: [],
    cleanedBoxes: []
  };
}

// ---------------------------------------------------------------------------
// Pure core: clean speech-bubble text in an RGBA pixel buffer
// ---------------------------------------------------------------------------

interface PaperComponent {
  label: number;
  area: number;
  minx: number;
  maxx: number;
  miny: number;
  maxy: number;
  border: number;
  perim: number;
}

/**
 * Blank all enclosed text inside bubble-like white paper regions.
 * Mutates RGB channels of `data` in place; alpha is untouched.
 */
export function cleanSpeechBubblesInRgba(
  data: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): BubbleCleanDiagnostics {
  const n = width * height;
  const diagnostics = makeEmptyDiagnostics(width, height);
  if (width <= 0 || height <= 0 || data.length < n * 4) return diagnostics;

  const lum = new Float32Array(n);
  const chroma = new Uint8Array(n);
  const paper = new Uint8Array(n);

  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
    const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
    const c = mx - mn;
    chroma[i] = c;
    lum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    if (mn >= PAPER_MIN && c <= PAPER_CHROMA) paper[i] = 1;
  }

  // 1. Label 4-connected strict-paper components.
  const labels = new Int32Array(n);
  const stack = new Int32Array(n);
  const comps: PaperComponent[] = [];
  let labelCount = 0;

  for (let start = 0; start < n; start++) {
    if (!paper[start] || labels[start] !== 0) continue;
    const lbl = ++labelCount;
    let sp = 0;
    stack[sp++] = start;
    labels[start] = lbl;
    let area = 0;
    let minx = width;
    let maxx = -1;
    let miny = height;
    let maxy = -1;
    let border = 0;
    let perim = 0;

    while (sp > 0) {
      const cur = stack[--sp];
      area++;
      const y = (cur / width) | 0;
      const x = cur - y * width;
      if (x < minx) minx = x;
      if (x > maxx) maxx = x;
      if (y < miny) miny = y;
      if (y > maxy) maxy = y;

      // Left neighbour
      if (x === 0) {
        perim++;
        border++;
      } else {
        const nb = cur - 1;
        if (!paper[nb]) perim++;
        else if (labels[nb] === 0) {
          labels[nb] = lbl;
          stack[sp++] = nb;
        }
      }
      // Right neighbour
      if (x === width - 1) {
        perim++;
        border++;
      } else {
        const nb = cur + 1;
        if (!paper[nb]) perim++;
        else if (labels[nb] === 0) {
          labels[nb] = lbl;
          stack[sp++] = nb;
        }
      }
      // Up neighbour
      if (y === 0) {
        perim++;
        border++;
      } else {
        const nb = cur - width;
        if (!paper[nb]) perim++;
        else if (labels[nb] === 0) {
          labels[nb] = lbl;
          stack[sp++] = nb;
        }
      }
      // Down neighbour
      if (y === height - 1) {
        perim++;
        border++;
      } else {
        const nb = cur + width;
        if (!paper[nb]) perim++;
        else if (labels[nb] === 0) {
          labels[nb] = lbl;
          stack[sp++] = nb;
        }
      }
    }

    if (area >= MIN_BUBBLE_AREA) {
      comps.push({ label: lbl, area, minx, maxx, miny, maxy, border, perim });
    }
  }

  // 2. Analyse bubble-like components and fill their enclosed holes.
  const total = n;
  for (const c of comps) {
    if (c.area > MAX_BUBBLE_FRAC * total) continue;
    const borderFrac = c.border / Math.max(1, c.perim);
    if (borderFrac > MAX_BORDER_FRAC) continue;
    const bw = c.maxx - c.minx + 1;
    const bh = c.maxy - c.miny + 1;
    if (bw < MIN_BUBBLE_SIDE || bh < MIN_BUBBLE_SIDE) continue;
    const extent = c.area / (bw * bh);
    if (extent < MIN_EXTENT) continue;
    const lbl = c.label;

    // Mean colour of the component's own paper pixels.
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let ownCount = 0;
    for (let y = c.miny; y <= c.maxy; y++) {
      const row = y * width;
      for (let x = c.minx; x <= c.maxx; x++) {
        const idx = row + x;
        if (labels[idx] !== lbl) continue;
        const p = idx * 4;
        sumR += data[p];
        sumG += data[p + 1];
        sumB += data[p + 2];
        ownCount++;
      }
    }
    if (ownCount === 0) continue;
    const meanR = Math.round(sumR / ownCount);
    const meanG = Math.round(sumG / ownCount);
    const meanB = Math.round(sumB / ownCount);
    const meanMax = Math.max(meanR, meanG, meanB);
    const meanMin = Math.min(meanR, meanG, meanB);
    // Off-white paper (building windows, tinted panels) is not a speech bubble.
    if (meanMin < PAPER_MEAN_MIN || meanMax - meanMin > PAPER_MEAN_CHROMA) continue;

    // Flood non-own pixels reachable from the bbox border. Everything not
    // reached is an enclosed hole (letter strokes + counters).
    const visited = new Uint8Array(bw * bh);
    let sp = 0;
    const seed = (lx: number, ly: number) => {
      const li = ly * bw + lx;
      if (visited[li]) return;
      const gi = (c.miny + ly) * width + c.minx + lx;
      if (labels[gi] === lbl) return;
      visited[li] = 1;
      stack[sp++] = li;
    };
    for (let lx = 0; lx < bw; lx++) {
      seed(lx, 0);
      seed(lx, bh - 1);
    }
    for (let ly = 0; ly < bh; ly++) {
      seed(0, ly);
      seed(bw - 1, ly);
    }
    while (sp > 0) {
      const cur = stack[--sp];
      const ly = (cur / bw) | 0;
      const lx = cur - ly * bw;
      const gRow = (c.miny + ly) * width + c.minx;
      if (lx > 0) {
        const li = cur - 1;
        if (!visited[li] && labels[gRow + lx - 1] !== lbl) {
          visited[li] = 1;
          stack[sp++] = li;
        }
      }
      if (lx + 1 < bw) {
        const li = cur + 1;
        if (!visited[li] && labels[gRow + lx + 1] !== lbl) {
          visited[li] = 1;
          stack[sp++] = li;
        }
      }
      if (ly > 0) {
        const li = cur - bw;
        if (!visited[li] && labels[gRow - width + lx] !== lbl) {
          visited[li] = 1;
          stack[sp++] = li;
        }
      }
      if (ly + 1 < bh) {
        const li = cur + bw;
        if (!visited[li] && labels[gRow + width + lx] !== lbl) {
          visited[li] = 1;
          stack[sp++] = li;
        }
      }
    }

    // Measure holes and classify their pixels (ink vs warm/coloured artwork).
    let holes = 0;
    let darkText = 0;
    let warmHoles = 0;
    let coloredHoles = 0;
    for (let ly = 0; ly < bh; ly++) {
      const gRow = (c.miny + ly) * width + c.minx;
      const bRow = ly * bw;
      for (let lx = 0; lx < bw; lx++) {
        if (visited[bRow + lx]) continue;
        const gi = gRow + lx;
        if (labels[gi] === lbl) continue;
        holes++;
        const p = gi * 4;
        const r = data[p];
        const g = data[p + 1];
        const b = data[p + 2];
        if (Math.min(r, g, b) >= OFF_PAPER_MIN) continue;
        const l = lum[gi];
        if (l < DARK_TEXT_LUM) darkText++;
        if (r - b > 20 && l > 110) warmHoles++;
        if (chroma[gi] > 45 && l > 100) coloredHoles++;
      }
    }
    if (holes === 0) continue;

    const box: BubbleBox = { x0: c.minx, y0: c.miny, x1: c.maxx, y1: c.maxy };
    const baseRegion: BubbleRegionInfo = {
      ...box,
      area: c.area,
      extent,
      borderFrac,
      holes,
      darkText,
      warmHoles,
      coloredHoles,
      residualDark: 0,
      mean: [meanR, meanG, meanB],
      status: 'cleaned'
    };

    if (holes > MAX_HOLE_FRAC * bw * bh) {
      // Too much non-paper inside: an art window or frame, not a text bubble.
      diagnostics.regions.push({ ...baseRegion, status: 'skipped', reason: 'holes_too_large' });
      continue;
    }
    if (darkText < MIN_DARK_TEXT) continue; // empty balloon / plain shape

    const risky = warmHoles + coloredHoles > MAX_RISK_FRAC * holes;
    if (risky) {
      diagnostics.bubblesDetected++;
      diagnostics.bubblesSkipped++;
      diagnostics.residualRisk = true;
      diagnostics.riskyBoxes.push(box);
      diagnostics.regions.push({
        ...baseRegion,
        status: 'skipped',
        reason: 'risky_artwork',
        residualDark: darkText
      });
      continue;
    }

    // Fill enclosed holes with the bubble's local paper colour.
    let filled = 0;
    for (let ly = 0; ly < bh; ly++) {
      const gRow = (c.miny + ly) * width + c.minx;
      const bRow = ly * bw;
      for (let lx = 0; lx < bw; lx++) {
        const li = bRow + lx;
        if (visited[li]) continue;
        const gi = gRow + lx;
        if (labels[gi] === lbl) continue;
        const p = gi * 4;
        data[p] = meanR;
        data[p + 1] = meanG;
        data[p + 2] = meanB;
        filled++;
      }
    }

    // Detect dark text that escaped the hole fill: letters clipped by the
    // image edge touch the bbox border, so they are outside the hole set.
    // Only edge rows can contain clipped text; look for dark pixels walled in
    // by own paper on the same row.
    let residualDark = 0;
    const scanRow = (ly: number) => {
      const gRow = (c.miny + ly) * width + c.minx;
      const bRow = ly * bw;
      let firstOwn = -1;
      let lastOwn = -1;
      for (let lx = 0; lx < bw; lx++) {
        if (labels[gRow + lx] === lbl) {
          if (firstOwn < 0) firstOwn = lx;
          lastOwn = lx;
        }
      }
      if (firstOwn < 0 || lastOwn - firstOwn < 2) return;
      for (let lx = firstOwn + 1; lx < lastOwn; lx++) {
        if (labels[gRow + lx] === lbl) continue;
        if (visited[bRow + lx]) {
          // border-connected pixel: candidate clipped text
          const gi = gRow + lx;
          if (lum[gi] < 160) {
            const p = gi * 4;
            if (Math.min(data[p], data[p + 1], data[p + 2]) < OFF_PAPER_MIN) residualDark++;
          }
        }
      }
    };
    if (c.miny <= 2) {
      const last = Math.min(bh - 1, 6);
      for (let ly = 0; ly <= last; ly++) scanRow(ly);
    }
    if (c.maxy >= height - 3) {
      const first = Math.max(0, bh - 7);
      for (let ly = first; ly < bh; ly++) scanRow(ly);
    }

    diagnostics.bubblesDetected++;
    diagnostics.bubblesCleaned++;
    diagnostics.pixelsCleaned += filled;
    diagnostics.cleanedBoxes.push(box);
    diagnostics.regions.push({
      ...baseRegion,
      status: 'cleaned',
      residualDark
    });
    if (residualDark >= MIN_DARK_TEXT) {
      diagnostics.residualRisk = true;
      diagnostics.riskyBoxes.push(box);
    }
  }

  return diagnostics;
}

// ---------------------------------------------------------------------------
// Pure core: crop-to-bubble fallback for risky edge bubbles
// ---------------------------------------------------------------------------

/**
 * For scenes where a bubble could not be blanked safely (risky artwork inside,
 * or text clipped at the frame edge), crop that bubble's band off when it sits
 * at the top or bottom edge. Only flagged boxes participate; the crop is capped
 * at 42% per side and must leave at least 40% of the panel height.
 */
export function computeBubbleBandCrop(diagnostics: BubbleCleanDiagnostics): BubbleBandCrop {
  const { width, height, riskyBoxes } = diagnostics;
  const none: BubbleBandCrop = { top: 0, bottom: height, applied: false };
  if (!riskyBoxes || riskyBoxes.length === 0) return none;
  if (width < 100 || height < 150) return none;

  const margin = Math.max(4, Math.round(width * 0.012));
  const maxSide = TRIM_MAX_SIDE_FRAC * height;
  const minRemain = TRIM_MIN_REMAIN_FRAC * height;
  const total = width * height;
  let top = 0;
  let bottom = height;

  for (const box of riskyBoxes) {
    // Only bubble-band-sized regions may trigger a crop. Tiny risky blobs
    // (a collar, an eye white, a highlight) must never slice artwork away.
    const boxW = box.x1 - box.x0 + 1;
    const boxH = box.y1 - box.y0 + 1;
    if (
      boxW < width * 0.08 ||
      boxH < height * 0.06 ||
      boxW * boxH < total * 0.015
    ) {
      continue;
    }
    // Bubble sitting in the top band: remove from 0 through the bubble bottom.
    const cutTop = Math.min(height, Math.max(0, box.y1 + 1 + margin));
    if (
      box.y0 < maxSide &&
      cutTop >= 12 &&
      cutTop <= maxSide &&
      height - cutTop >= minRemain &&
      cutTop > top
    ) {
      top = cutTop;
    }
    // Bubble sitting in the bottom band: remove from the bubble top to bottom.
    const cutBottom = Math.max(0, box.y0 - margin);
    const removedBottom = height - cutBottom;
    if (
      box.y1 > height - maxSide &&
      removedBottom >= 12 &&
      removedBottom <= maxSide &&
      cutBottom >= minRemain &&
      cutBottom < bottom
    ) {
      bottom = cutBottom;
    }
  }

  if (bottom - top < minRemain) return none;
  if (top === 0 && bottom === height) return none;
  return { top, bottom, applied: true };
}

// ---------------------------------------------------------------------------
// Pure core: tight art-band trim
// ---------------------------------------------------------------------------

/**
 * Find large non-artwork bands at the top and bottom of an RGBA panel and
 * return the art band [top, bottom). Works on the cleaned image: white SFX,
 * blanked bubbles, white caption strips and flat black/coloured dead bands
 * stop counting as artwork, while coloured/gray manga art counts.
 */
export function computeArtBandTrim(
  data: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): ArtBandTrim {
  const noTrim: ArtBandTrim = { top: 0, bottom: height, trimmed: false };
  if (width < 100 || height < 150 || data.length < width * height * 4) return noTrim;

  const artRow = new Uint8Array(height);
  for (let y = 0; y < height; y++) {
    let paperCount = 0;
    let artCount = 0;
    const rowBase = y * width * 4;
    for (let x = 0; x < width; x++) {
      const p = rowBase + x * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
      const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
      const chroma = mx - mn;
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      const isPaper = l >= TRIM_PAPER_LUM && chroma <= TRIM_PAPER_CHROMA;
      const isInk = l <= TRIM_INK_LUM && chroma <= TRIM_INK_CHROMA;
      if (isPaper) paperCount++;
      else if (!isInk) artCount++;
    }
    const paperF = paperCount / width;
    const artF = artCount / width;
    const nonPaperF = 1 - paperF;
    artRow[y] = artF >= TRIM_ART_FRAC || (paperF < 0.12 && nonPaperF >= 0.7) ? 1 : 0;
  }

  // Smooth: a row counts as artwork when the local window carries enough art rows.
  const smooth = new Uint8Array(height);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - TRIM_SMOOTH_RADIUS);
    const y1 = Math.min(height, y + TRIM_SMOOTH_RADIUS + 1);
    let count = 0;
    for (let k = y0; k < y1; k++) count += artRow[k];
    smooth[y] = count >= Math.max(1, Math.floor((y1 - y0) / 3)) ? 1 : 0;
  }

  const sustainedFrom = (start: number, step: 1 | -1): number | null => {
    let run = 0;
    for (let cur = start; cur >= 0 && cur < height; cur += step) {
      if (smooth[cur]) {
        run++;
        if (run >= TRIM_MIN_RUN) return cur - 5 * step;
      } else {
        run = 0;
      }
    }
    return null;
  };

  const topHit = sustainedFrom(0, 1);
  const bottomHit = sustainedFrom(height - 1, -1);
  let top = topHit !== null ? topHit : 0;
  let bottom = bottomHit !== null ? bottomHit + 1 : height;

  const maxTrim = TRIM_MAX_SIDE_FRAC * height;
  if (top > maxTrim) top = 0;
  if (height - bottom > maxTrim) bottom = height;
  if (bottom - top < TRIM_MIN_REMAIN_FRAC * height) return noTrim;

  const margin = Math.max(4, Math.round(width * 0.012));
  let top2 = top >= 12 ? Math.max(0, top - margin) : 0;
  let bottom2 = height - bottom >= 12 ? Math.min(height, bottom + margin) : height;
  if (bottom2 - top2 < TRIM_MIN_REMAIN_FRAC * height) {
    top2 = top;
    bottom2 = bottom;
  }
  const trimmed = top2 > 0 || bottom2 < height;
  return trimmed ? { top: top2, bottom: bottom2, trimmed: true } : noTrim;
}

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

function loadImageElement(source: string | HTMLImageElement): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    if (typeof source !== 'string') {
      if (source.complete && (source.naturalWidth || source.width)) {
        resolve(source);
        return;
      }
      const onLoad = () => {
        source.removeEventListener('load', onLoad);
        source.removeEventListener('error', onError);
        resolve(source);
      };
      const onError = () => {
        source.removeEventListener('load', onLoad);
        source.removeEventListener('error', onError);
        reject(new Error('Could not load image for speech bubble cleanup'));
      };
      source.addEventListener('load', onLoad);
      source.addEventListener('error', onError);
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not load image for speech bubble cleanup'));
    img.src = source;
  });
}

/**
 * Full scene-panel cleanup used after the script is ready:
 *   1. blank bubble text (strict-paper hole fill, art-safe),
 *   2. if a risky bubble still holds text at the top/bottom edge, crop that
 *      bubble band off (crop-to-bubble fallback),
 *   3. trim remaining non-artwork bands from the top/bottom.
 * Returns the original source untouched when nothing changed.
 */
export async function cleanAndCropScenePanel(
  source: string | HTMLImageElement,
  options: ScenePanelOptions = {}
): Promise<ScenePanelResult> {
  const doTrim = options.trim !== false;
  const doFallback = options.bubbleCropFallback !== false;
  const img = await loadImageElement(source);
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  if (!width || !height) throw new Error('Image has no dimensions');

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');
  ctx.drawImage(img, 0, 0);
  const imageData = ctx.getImageData(0, 0, width, height);
  const rgba = imageData.data;

  const diagnostics = cleanSpeechBubblesInRgba(rgba, width, height);
  const didClean = diagnostics.pixelsCleaned > 0;

  let fallbackTop = 0;
  let fallbackBottom = height;
  let usedBubbleCropFallback = false;
  if (doFallback) {
    const fb = computeBubbleBandCrop(diagnostics);
    if (fb.applied) {
      fallbackTop = fb.top;
      fallbackBottom = fb.bottom;
      usedBubbleCropFallback = true;
    }
  }

  const workHeight = fallbackBottom - fallbackTop;
  let workData: Uint8ClampedArray | Uint8Array = rgba;
  if (fallbackTop > 0 || fallbackBottom < height) {
    const sliced = new Uint8ClampedArray(width * workHeight * 4);
    sliced.set(rgba.subarray(fallbackTop * width * 4, fallbackBottom * width * 4));
    workData = sliced;
  }

  let trimmedEdges = false;
  let finalTop = fallbackTop;
  let finalBottom = fallbackBottom;
  if (doTrim) {
    const tr = computeArtBandTrim(workData, width, workHeight);
    if (tr.trimmed) {
      trimmedEdges = true;
      finalTop = fallbackTop + tr.top;
      finalBottom = fallbackTop + tr.bottom;
    }
  }

  const cropped = finalTop > 0 || finalBottom < height;
  if (didClean && options.onCanvas) {
    ctx.putImageData(imageData, 0, 0);
    options.onCanvas(canvas);
  }

  let imageUrl: string;
  if (!didClean && !cropped) {
    imageUrl = typeof source === 'string' ? source : img.src || canvas.toDataURL('image/jpeg', 0.94);
  } else {
    const outHeight = finalBottom - finalTop;
    const outCanvas = document.createElement('canvas');
    outCanvas.width = width;
    outCanvas.height = outHeight;
    const outCtx = outCanvas.getContext('2d');
    if (!outCtx) throw new Error('Canvas 2D context unavailable');
    const outData = outCtx.createImageData(width, outHeight);
    outData.data.set(rgba.subarray(finalTop * width * 4, finalBottom * width * 4));
    outCtx.putImageData(outData, 0, 0);
    imageUrl = outCanvas.toDataURL('image/jpeg', 0.94);
  }

  return {
    imageUrl,
    changed: didClean || cropped,
    pixelsCleaned: diagnostics.pixelsCleaned,
    bubblesCleaned: diagnostics.bubblesCleaned,
    bubblesSkipped: diagnostics.bubblesSkipped,
    usedBubbleCropFallback,
    trimmedEdges,
    croppedTop: finalTop,
    croppedBottom: height - finalBottom,
    diagnostics
  };
}

/**
 * Blank dialogue text inside speech bubbles (art-safe). If a risky edge bubble
 * cannot be blanked without touching artwork, its band is cropped off instead.
 * Returns the original source unchanged when nothing needed cleaning/cropping.
 */
export async function cleanSpeechBubblesInImage(
  imageSource: string | HTMLImageElement,
  onCanvas?: (canvas: HTMLCanvasElement) => void
): Promise<string> {
  try {
    const result = await cleanAndCropScenePanel(imageSource, {
      trim: false,
      bubbleCropFallback: true,
      onCanvas
    });
    return result.imageUrl;
  } catch (err) {
    console.warn('Speech bubble cleaner fallback:', err);
    return typeof imageSource === 'string' ? imageSource : imageSource.src;
  }
}

/**
 * Trim large non-artwork bands from the top and bottom of a panel (after
 * bubble blanking). Returns the original source when no band is removed.
 */
export async function trimBlankDialogueEdges(source: string): Promise<string> {
  try {
    const img = await loadImageElement(source);
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (w < 100 || h < 150) return source;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return source;
    ctx.drawImage(img, 0, 0);
    const pixels = ctx.getImageData(0, 0, w, h).data;
    const tr = computeArtBandTrim(pixels, w, h);
    if (!tr.trimmed) return source;
    const outH = tr.bottom - tr.top;
    const out = document.createElement('canvas');
    out.width = w;
    out.height = outH;
    const outCtx = out.getContext('2d');
    if (!outCtx) return source;
    outCtx.drawImage(canvas, 0, tr.top, w, outH, 0, 0, w, outH);
    return out.toDataURL('image/jpeg', 0.95);
  } catch {
    return source;
  }
}

/**
 * Detects the primary rectangular artwork frame of a comic/manhwa panel
 * and crops away black or white gutter borders on all four sides,
 * even if a speech bubble or tail sticks out into the gutter!
 */
export async function trimPanelMargins(
  imageSource: string | HTMLImageElement
): Promise<string> {
  return new Promise((resolve) => {
    let img: HTMLImageElement;

    const process = () => {
      try {
        const width = img.naturalWidth || img.width;
        const height = img.naturalHeight || img.height;
        if (width < 100 || height < 100) {
          resolve(typeof imageSource === 'string' ? imageSource : img.src);
          return;
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(typeof imageSource === 'string' ? imageSource : img.src);
          return;
        }

        ctx.drawImage(img, 0, 0);
        const imgData = ctx.getImageData(0, 0, width, height).data;

        const isGutterPixel = (r: number, g: number, b: number, a: number) => {
          if (a < 30) return true;
          const isWhite = r > 226 && g > 226 && b > 226;
          const isDark = r < 32 && g < 32 && b < 32;
          return isWhite || isDark;
        };

        // 1. Detect Left & Right Gutter Columns (up to 40% of width on each side)
        let minX = 0;
        for (let x = 0; x < width * 0.4; x += 2) {
          let gutterCount = 0;
          let sampleCount = 0;
          for (let y = 0; y < height; y += 4) {
            sampleCount++;
            const idx = (y * width + x) * 4;
            if (isGutterPixel(imgData[idx], imgData[idx + 1], imgData[idx + 2], imgData[idx + 3])) {
              gutterCount++;
            }
          }
          if (gutterCount / sampleCount >= 0.85) {
            minX = x;
          } else {
            break;
          }
        }

        let maxX = width - 1;
        for (let x = width - 1; x >= width * 0.6; x -= 2) {
          let gutterCount = 0;
          let sampleCount = 0;
          for (let y = 0; y < height; y += 4) {
            sampleCount++;
            const idx = (y * width + x) * 4;
            if (isGutterPixel(imgData[idx], imgData[idx + 1], imgData[idx + 2], imgData[idx + 3])) {
              gutterCount++;
            }
          }
          if (gutterCount / sampleCount >= 0.85) {
            maxX = x;
          } else {
            break;
          }
        }

        // 2. Detect Top & Bottom Artwork Frame within [minX, maxX]
        // Even if a speech bubble extends into the top/bottom gutter,
        // the true artwork rectangle will have artwork spanning >= 45% of the content width!
        const contentW = maxX - minX;
        let minY = 0;
        for (let y = 0; y < height * 0.45; y += 2) {
          let artworkCount = 0;
          let sampleCount = 0;
          for (let x = minX; x < maxX; x += 4) {
            sampleCount++;
            const idx = (y * width + x) * 4;
            const r = imgData[idx];
            const g = imgData[idx + 1];
            const b = imgData[idx + 2];
            const a = imgData[idx + 3];
            if (!isGutterPixel(r, g, b, a)) {
              artworkCount++;
            }
          }
          if (sampleCount > 0 && artworkCount / sampleCount >= 0.45) {
            minY = y;
            break;
          }
        }

        let maxY = height - 1;
        for (let y = height - 1; y >= height * 0.55; y -= 2) {
          let artworkCount = 0;
          let sampleCount = 0;
          for (let x = minX; x < maxX; x += 4) {
            sampleCount++;
            const idx = (y * width + x) * 4;
            const r = imgData[idx];
            const g = imgData[idx + 1];
            const b = imgData[idx + 2];
            const a = imgData[idx + 3];
            if (!isGutterPixel(r, g, b, a)) {
              artworkCount++;
            }
          }
          if (sampleCount > 0 && artworkCount / sampleCount >= 0.45) {
            maxY = y;
            break;
          }
        }

        const cropW = maxX - minX;
        const cropH = maxY - minY;

        // Apply crop if there was noticeable outer gutter (at least 10px on any side)
        const hasSignificantGutter = minX > 8 || (width - 1 - maxX) > 8 || minY > 8 || (height - 1 - maxY) > 8;

        if (hasSignificantGutter && cropW >= width * 0.55 && cropH >= 140) {
          const cropCanvas = document.createElement('canvas');
          cropCanvas.width = cropW;
          cropCanvas.height = cropH;
          const cropCtx = cropCanvas.getContext('2d');
          if (cropCtx) {
            cropCtx.drawImage(canvas, minX, minY, cropW, cropH, 0, 0, cropW, cropH);
            resolve(cropCanvas.toDataURL('image/jpeg', 0.94));
            return;
          }
        }

        resolve(typeof imageSource === 'string' ? imageSource : img.src);
      } catch (err) {
        console.warn('Trim margins fallback:', err);
        resolve(typeof imageSource === 'string' ? imageSource : img.src);
      }
    };

    if (typeof imageSource === 'string') {
      img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = process;
      img.onerror = () => resolve(imageSource);
      img.src = imageSource;
    } else {
      img = imageSource;
      if (img.complete) {
        process();
      } else {
        img.onload = process;
        img.onerror = () => resolve(img.src);
      }
    }
  });
}
