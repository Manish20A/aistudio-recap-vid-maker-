/**
 * Panel quality gate — free, deterministic, no model calls.
 *
 * The junk frames in a manhwa recap are almost never a rendering bug. They are
 * panels whose *only* ink is a speech balloon, a caption box, a billboard or a
 * sound-effect lettering. Once the source dialogue is blanked out those panels
 * become a white card with a bubble outline, which is what a viewer reads as a
 * broken video.
 *
 * This module measures the pixels and answers three questions:
 *
 *   1. How much of the frame is actual artwork?            -> artDensity
 *   2. Is there a blank hole punched into the middle?      -> blankHoleRatio
 *   3. Is this frame a near-copy of the one before it?     -> perceptual hash
 *
 * The key discriminator is *where* the white sits. Paper that touches the frame
 * border is background and legitimate; a white blob floating inside the artwork
 * is a blanked balloon or caption box, and the frame is a hole.
 *
 * Everything here runs on a small downscaled copy (<= 96px wide), so it costs a
 * few milliseconds per panel and no network.
 */

import { UNUSABLE_WIDE_ASPECT } from './aspectPolicy';

export interface PanelQualityMetrics {
  /** Width / height of the source frame. */
  aspect: number;
  /** Share of the frame that is ink, colour or line art (not paper, not flat black). */
  artDensity: number;
  /** Share of the frame covered by the largest single connected art mass. */
  largestArtMass: number;
  /** Share of the frame that is blank paper *not* connected to the border. */
  blankHoleRatio: number;
  /** Share of near-black pixels. */
  darkRatio: number;
  /** Share of near-white pixels. */
  paperRatio: number;
  /** Horizontal/vertical neighbour disagreement, 0..1. Flat cards sit near zero. */
  edgeDensity: number;
  /**
   * Distinct quantised colours in the frame. Real artwork is busy (100+);
   * a balloon on paper, a gradient card or a flat caption is not (<40).
   * This is the signal that catches a panel which is mostly one giant bubble
   * even when the bubble outline itself counts as "art".
   */
  colorBins: number;
  /** 64-bit average hash as 16 hex chars, for near-duplicate detection. */
  hash: string;
}

export type PanelVerdict =
  /** Real artwork — use it. */
  | 'keep'
  /** Balloon / caption box / billboard / scanlator card: text was the only content. */
  | 'text-card'
  /** A blanked bubble or caption box dominates the frame. */
  | 'blank-hole'
  /** A thin sliver of a sound effect, sign or gutter. */
  | 'sliver'
  /** Almost every pixel is flat black or flat white. */
  | 'flat'
  /** Near-copy of the previous panel. */
  | 'duplicate';

export interface PanelQuality {
  verdict: PanelVerdict;
  /** 0..1, higher is a better frame. Used to rank, never to rewrite a script. */
  score: number;
  metrics: PanelQualityMetrics;
  /** Human-readable reason, surfaced in the slicing log. */
  reason: string;
  /**
   * True for a pure speech-bubble panel: one giant balloon on a dark / empty
   * background with no drawn scene. It stays in the pool because its OCR is
   * often the only copy of the line, but selection must prefer the adjacent
   * artwork panel and let that dialogue ride on the artwork narration.
   */
  bubbleOnly?: boolean;
  /**
   * The frame is wider than the operator's reference shape. Kept, not deleted:
   * a wide shot may still be the only frame that carries a beat, and the
   * renderer already crops it for video. The warning is for the report only.
   */
  aspectWarning?: string;
}

/**
 * Thresholds are deliberately conservative: the gate is a floor, not an editor.
 * A frame that survives still competes on story value later; a frame that fails
 * was never going to carry narration.
 */
export const PANEL_QUALITY_THRESHOLDS = {
  /** Below this much art the frame is a text card, whatever its text says. */
  minArtDensity: 0.16,
  /** A single art mass smaller than this is a sticker on a blank page. */
  minLargestArtMass: 0.10,
  /** A blanked balloon covering more than this share of the frame is a hole. */
  maxBlankHoleRatio: 0.34,
  /** Flat-black or flat-white cards. */
  minEdgeDensity: 0.015,
  /**
   * Width/height at the operator's reference shape (≈2.38:1) or wider triggers
   * a warning, never a deletion. The frame is still evidence: the renderer
   * crops it like any other panel and the beat planner decides whether the
   * moment matters. A tall panel is always allowed.
   */
  maxAspect: UNUSABLE_WIDE_ASPECT,
  /** Hamming distance at or below this is the same picture. */
  duplicateHashDistance: 6,
  /**
   * A frame built from a handful of colours with almost no line detail is a
   * balloon / gradient / flat caption, not a drawn scene. Measured on the
   * bad-business chapter: bubble cards had 15-74 bins, real art 130-330.
   */
  maxTextCardColorBins: 40,
  maxTextCardEdgeDensity: 0.09,
  /**
   * A balloon that owns a fifth of the frame is a text panel even when its
   * outline is dark: no scene should be narrated off the bubble alone.
   */
  bubbleHoleRatio: 0.20,
  bubbleMaxColorBins: 100,
  /**
   * Dark night / starry artwork has most pixels below the flat-black cut
   * (lum <= 34), so `artDensity` undercounts figures drawn on a dark
   * background. A full-bleed dark scene (no paper) with real edge detail and a
   * palette richer than a text card gets a lower art floor. Text cards on
   * black still fail the edge, colour-bin and largest-art-mass checks.
   */
  minDarkArtDensity: 0.10,
  minDarkEdgeDensity: 0.04,
  minDarkDetailColorBins: 41,
  darkSceneMinDarkRatio: 0.55,
  darkSceneMaxPaperRatio: 0.05,
  /**
   * A giant speech balloon on a dark background: one huge connected blob, a
   * tiny palette and no paper. Flagged `bubbleOnly` (kept as dialogue evidence
   * so the line is never lost, but never preferred over drawn artwork).
   */
  bubbleMinDarkRatio: 0.45,
  bubbleMaxPaperRatio: 0.05,
  bubbleMinLargestArtMass: 0.25,
  bubbleMaxBubbleColorBins: 90
} as const;

const GRID_WIDTH = 72;

type Source = HTMLImageElement | HTMLCanvasElement;

function sourceSize(src: Source): { w: number; h: number } {
  if (src instanceof HTMLImageElement) {
    return { w: src.naturalWidth || src.width, h: src.naturalHeight || src.height };
  }
  return { w: src.width, h: src.height };
}

/** Draw the source into a tiny canvas and read its pixels back. */
function samplePixels(src: Source): { data: Uint8ClampedArray; w: number; h: number } | null {
  const { w, h } = sourceSize(src);
  if (!w || !h) return null;

  const gw = Math.min(GRID_WIDTH, w);
  const gh = Math.max(2, Math.round((h / w) * gw));

  const canvas = document.createElement('canvas');
  canvas.width = gw;
  canvas.height = gh;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  try {
    ctx.drawImage(src as CanvasImageSource, 0, 0, gw, gh);
    const img = ctx.getImageData(0, 0, gw, gh);
    return { data: img.data, w: gw, h: gh };
  } catch {
    // Tainted canvas (cross-origin art). Fail open: the panel is kept.
    return null;
  }
}

interface Grid {
  w: number;
  h: number;
  art: Uint8Array;
  paper: Uint8Array;
  dark: Uint8Array;
  gray: Float32Array;
}

function buildGrid(data: Uint8ClampedArray, w: number, h: number): Grid {
  const total = w * h;
  const art = new Uint8Array(total);
  const paper = new Uint8Array(total);
  const dark = new Uint8Array(total);
  const gray = new Float32Array(total);

  for (let i = 0; i < total; i++) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const chroma = max - min;

    gray[i] = lum;
    if (lum <= 34) dark[i] = 1;
    // Paper: bright and neutral. Coloured bright areas are art.
    if (lum >= 232 && chroma <= 20) paper[i] = 1;
    // Art: anything that is neither paper nor flat black.
    if (paper[i] === 0 && dark[i] === 0) art[i] = 1;
  }

  return { w, h, art, paper, dark, gray };
}

/** Largest 4-connected component of `mask`, as (cellCount, sizeOfLargest). */
function largestComponent(mask: Uint8Array, w: number, h: number): { largest: number; touchesBorder: boolean }[] {
  const seen = new Uint8Array(w * h);
  const stack: number[] = [];
  const out: { largest: number; touchesBorder: boolean }[] = [];

  for (let start = 0; start < w * h; start++) {
    if (!mask[start] || seen[start]) continue;
    let size = 0;
    let border = false;
    seen[start] = 1;
    stack.push(start);

    while (stack.length) {
      const idx = stack.pop() as number;
      size++;
      const x = idx % w;
      const y = (idx / w) | 0;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) border = true;

      if (x > 0 && mask[idx - 1] && !seen[idx - 1]) { seen[idx - 1] = 1; stack.push(idx - 1); }
      if (x < w - 1 && mask[idx + 1] && !seen[idx + 1]) { seen[idx + 1] = 1; stack.push(idx + 1); }
      if (y > 0 && mask[idx - w] && !seen[idx - w]) { seen[idx - w] = 1; stack.push(idx - w); }
      if (y < h - 1 && mask[idx + w] && !seen[idx + w]) { seen[idx + w] = 1; stack.push(idx + w); }
    }

    out.push({ largest: size, touchesBorder: border });
  }

  return out;
}

function averageHash(grid: Grid): string {
  const { gray, w, h } = grid;
  // Average-pool down to 8x8 so the hash survives resizes and small crops.
  const cells: number[] = [];
  for (let cy = 0; cy < 8; cy++) {
    for (let cx = 0; cx < 8; cx++) {
      const x0 = Math.floor((cx * w) / 8);
      const x1 = Math.max(x0 + 1, Math.floor(((cx + 1) * w) / 8));
      const y0 = Math.floor((cy * h) / 8);
      const y1 = Math.max(y0 + 1, Math.floor(((cy + 1) * h) / 8));
      let sum = 0;
      let n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          sum += gray[y * w + x];
          n++;
        }
      }
      cells.push(n ? sum / n : 0);
    }
  }
  const mean = cells.reduce((a, b) => a + b, 0) / cells.length;
  let bits = '';
  for (let i = 0; i < 64; i += 4) {
    let nibble = 0;
    for (let j = 0; j < 4; j++) {
      nibble = (nibble << 1) | (cells[i + j] > mean ? 1 : 0);
    }
    bits += nibble.toString(16);
  }
  return bits;
}

export function analyzePanelPixels(src: Source): PanelQualityMetrics | null {
  const sampled = samplePixels(src);
  if (!sampled) return null;

  const { data, w, h } = sampled;
  const grid = buildGrid(data, w, h);
  const total = w * h;

  let art = 0;
  let paper = 0;
  let dark = 0;
  let edges = 0;
  const colorBins = new Set<number>();

  for (let i = 0; i < total; i++) {
    if (grid.art[i]) art++;
    if (grid.paper[i]) paper++;
    if (grid.dark[i]) dark++;
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    colorBins.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (x < w - 1 && Math.abs(grid.gray[i] - grid.gray[i + 1]) > 26) edges++;
      if (y < h - 1 && Math.abs(grid.gray[i] - grid.gray[i + w]) > 26) edges++;
    }
  }
  const edgeDenominator = Math.max(1, total * 2);

  const artComponents = largestComponent(grid.art, w, h);
  const largestArt = artComponents.reduce((max, c) => Math.max(max, c.largest), 0);

  // Blank paper that is NOT the page background. Flood filling from the border
  // first separates "this panel is drawn on white paper" from "a bubble was
  // blanked out in the middle of the artwork".
  const paperComponents = largestComponent(grid.paper, w, h);
  const interiorHole = paperComponents
    .filter((c) => !c.touchesBorder)
    .reduce((max, c) => Math.max(max, c.largest), 0);

  return {
    aspect: h ? w / h : 0,
    artDensity: art / total,
    largestArtMass: largestArt / total,
    blankHoleRatio: interiorHole / total,
    darkRatio: dark / total,
    paperRatio: paper / total,
    edgeDensity: edges / edgeDenominator,
    colorBins: colorBins.size,
    hash: averageHash(grid)
  };
}

export function hammingDistance(a?: string, b?: string): number {
  if (!a || !b || a.length !== b.length) return 64;
  let distance = 0;
  for (let i = 0; i < a.length; i++) {
    const x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    // Count set bits in the nibble.
    distance += ((x >> 0) & 1) + ((x >> 1) & 1) + ((x >> 2) & 1) + ((x >> 3) & 1);
  }
  return distance;
}

/**
 * Turn metrics into a verdict. `previousHash` is the hash of the panel that was
 * kept immediately before this one in reading order.
 */
export function classifyPanelQuality(
  metrics: PanelQualityMetrics,
  previousHash?: string
): PanelQuality {
  const t = PANEL_QUALITY_THRESHOLDS;
  const aspectWarning = metrics.aspect >= t.maxAspect
    ? `wide frame at ${metrics.aspect.toFixed(2)}:1 (≥ ${t.maxAspect}:1 reference) — kept as a warning`
    : undefined;

  const verdict = (v: PanelVerdict, reason: string): PanelQuality => ({
    verdict: v,
    score: 0,
    metrics,
    reason,
    ...(aspectWarning ? { aspectWarning } : {})
  });

  // Aspect is a warning, not a verdict. A wide close-up can still be the only
  // frame that carries the beat, and a very tall panel is normal webtoon art.
  // Only real content failures (blank, flat, text-card, duplicate) reject.

  if (metrics.edgeDensity < t.minEdgeDensity) {
    return verdict('flat', `flat frame (edge density ${metrics.edgeDensity.toFixed(3)})`);
  }

  if (metrics.blankHoleRatio > t.maxBlankHoleRatio) {
    return verdict(
      'blank-hole',
      `${(metrics.blankHoleRatio * 100).toFixed(0)}% of the frame is a blanked balloon / caption hole`
    );
  }

  // A panel whose content is one balloon on paper, or a gradient with a
  // caption, has very few colours and almost no line detail. The bubble
  // outline counts as "art" in `artDensity`, so the old gate let these through
  // and the writer narrated a text card. Drop the panel whole; never fold its
  // OCR into a neighbour.
  if (
    (metrics.colorBins <= t.maxTextCardColorBins && metrics.edgeDensity < t.maxTextCardEdgeDensity) ||
    (metrics.blankHoleRatio >= t.bubbleHoleRatio && metrics.colorBins <= t.bubbleMaxColorBins)
  ) {
    return verdict(
      'text-card',
      `bubble / flat card (${metrics.colorBins} colour bins, ${(metrics.blankHoleRatio * 100).toFixed(0)}% blank hole)`
    );
  }

  // A giant speech balloon on black / a starry background: one huge connected
  // blob, a tiny palette, no paper. It is kept (its OCR is the only copy of the
  // line) but flagged so selection prefers the drawn artwork panel next to it.
  const bubbleOnly =
    metrics.darkRatio >= t.bubbleMinDarkRatio &&
    metrics.paperRatio <= t.bubbleMaxPaperRatio &&
    metrics.largestArtMass >= t.bubbleMinLargestArtMass &&
    metrics.colorBins <= t.bubbleMaxBubbleColorBins;

  // Dark full-bleed artwork (starry sky, night scene) is mostly below the
  // flat-black cut, so the standard art floor undercounts it. Allow a lower
  // floor only when the frame is genuinely dark (not paper), has real edge
  // detail and a palette no text card has — and is not just a bubble.
  const darkSceneArt =
    !bubbleOnly &&
    metrics.darkRatio >= t.darkSceneMinDarkRatio &&
    metrics.paperRatio <= t.darkSceneMaxPaperRatio &&
    metrics.edgeDensity >= t.minDarkEdgeDensity &&
    metrics.colorBins >= t.minDarkDetailColorBins;
  const minArtDensity = darkSceneArt ? t.minDarkArtDensity : t.minArtDensity;

  if (metrics.artDensity < minArtDensity) {
    return verdict(
      'text-card',
      `only ${(metrics.artDensity * 100).toFixed(0)}% artwork — balloon, sign or scanlator card`
    );
  }

  if (metrics.largestArtMass < t.minLargestArtMass) {
    return verdict(
      'text-card',
      `largest artwork mass is ${(metrics.largestArtMass * 100).toFixed(0)}% — sticker on a blank page`
    );
  }

  if (previousHash && hammingDistance(metrics.hash, previousHash) <= t.duplicateHashDistance) {
    return verdict('duplicate', 'near-identical to the previous panel');
  }

  // Surviving frames are ranked so a beat with more art wins over a sparse one.
  const rawScore = Math.min(
    1,
    metrics.artDensity * 0.65 +
      metrics.largestArtMass * 0.25 +
      Math.min(1, metrics.edgeDensity * 8) * 0.10
  );
  // A bubble-only frame is dialogue evidence, not artwork; keep it in the pool
  // but rank it well below any drawn scene (even a sparse, dark one).
  const score = bubbleOnly ? rawScore * 0.2 : rawScore;

  return {
    verdict: 'keep',
    score,
    metrics,
    reason: bubbleOnly
      ? 'speech bubble on a dark background — kept for dialogue; prefer the adjacent artwork panel'
      : 'ok',
    ...(bubbleOnly ? { bubbleOnly: true } : {}),
    ...(aspectWarning ? { aspectWarning } : {})
  };
}

/** Convenience: analyse + classify in one call. Returns null when unreadable. */
export function inspectPanel(src: Source, previousHash?: string): PanelQuality | null {
  const metrics = analyzePanelPixels(src);
  if (!metrics) return null;
  return classifyPanelQuality(metrics, previousHash);
}

/**
 * Chooses the vertical window of height `windowHeight` that holds the most
 * artwork.
 *
 * The 16:9 focus used to be a straight centre crop, so a panel whose balloon sat
 * in the middle produced a frame of pure white paper with the character's chin
 * at the edge. Scanning the ink profile and taking the densest window fixes that
 * without needing OCR or a model.
 */
export function bestVerticalWindow(src: Source, windowHeight: number): number {
  const { w, h } = sourceSize(src);
  if (!w || !h) return 0;

  const gw = Math.min(64, w);
  const gh = Math.max(2, Math.round((h / w) * gw));
  const canvas = document.createElement('canvas');
  canvas.width = gw;
  canvas.height = gh;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return 0;

  let data: Uint8ClampedArray;
  try {
    ctx.drawImage(src as CanvasImageSource, 0, 0, gw, gh);
    data = ctx.getImageData(0, 0, gw, gh).data;
  } catch {
    return 0;
  }

  // Ink weight per row: line art and colour count, flat paper and flat black do not.
  const rowInk = new Float32Array(gh);
  for (let y = 0; y < gh; y++) {
    let ink = 0;
    for (let x = 0; x < gw; x++) {
      const i = (y * gw + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      if (lum > 236 && chroma <= 16) continue; // paper
      if (lum < 26) continue; // flat black
      ink++;
    }
    rowInk[y] = ink / gw;
  }

  const winRows = Math.max(1, Math.round((windowHeight / h) * gh));
  if (winRows >= gh) return 0;

  // Prefix sums make the sliding window O(rows).
  const prefix = new Float32Array(gh + 1);
  for (let y = 0; y < gh; y++) prefix[y + 1] = prefix[y] + rowInk[y];

  let bestStart = 0;
  let bestScore = -1;
  const maxStart = gh - winRows;
  for (let start = 0; start <= maxStart; start++) {
    const sum = prefix[start + winRows] - prefix[start];
    // Slight centre bias so two equally dense windows resolve to the middle.
    const centre = (start + winRows / 2) / gh;
    const bias = 1 - Math.abs(centre - 0.5) * 0.15;
    const score = sum * bias;
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }

  const scale = h / gh;
  return Math.max(0, Math.min(h - windowHeight, Math.round(bestStart * scale)));
}
