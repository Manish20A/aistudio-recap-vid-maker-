import { ComicPanel, RecapScene, CameraMotion, SceneTransition } from '../types/recap';
import { isScanlationCreditImage } from './scanlationCleaner';
import {
  inspectPanel,
  hammingDistance,
  bestVerticalWindow,
  PANEL_QUALITY_THRESHOLDS
} from './panelQuality';
import {
  UNUSABLE_WIDE_ASPECT
} from './aspectPolicy';

export interface SlicedPanelResult {
  panels: ComicPanel[];
  seamStitchedCount: number;
  filteredCount: number;
  duplicatesRemovedCount: number;
}

/**
 * Page identity for a strip that may have been stitched from several source
 * pages. `offsets[i]` is the y position of `urls[i]` inside the composite and
 * `heights[i]` is that page's original pixel height.
 */
export interface PanelPageContext {
  urls: string[];
  offsets: number[];
  heights: number[];
}

/**
 * Loads an image from a URL or blob into an HTMLImageElement
 */
export function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    // Only set crossOrigin for remote absolute http(s) URLs
    if (src.startsWith('http://') || src.startsWith('https://')) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => resolve(img);
    img.onerror = () => {
      // Retry once without crossOrigin attribute in case of CORS mismatch
      if (img.crossOrigin) {
        const fallback = new Image();
        fallback.onload = () => resolve(fallback);
        fallback.onerror = () => reject(new Error(`Failed to load image: ${src.substring(0, 80)}...`));
        fallback.src = src;
      } else {
        reject(new Error(`Failed to load image: ${src.substring(0, 80)}...`));
      }
    };
    img.src = src;
  });
}

/**
 * Checks whether a horizontal row in image data is a genuine gap/gutter
 * (predominantly white paper OR predominantly dark/black space, not a mix).
 * Requires >= 88% uniform white or >= 88% uniform black to prevent cutting
 * through continuous scenes, character bodies, or action artwork.
 */
function isRowGutter(rowPixels: Uint8ClampedArray, width: number): boolean {
  let whitePixels = 0;
  let darkPixels = 0;
  let transparentPixels = 0;

  const flankW = Math.max(2, Math.floor(width * 0.12));
  let leftWhite = 0, leftDark = 0, leftCount = 0;
  let rightWhite = 0, rightDark = 0, rightCount = 0;

  for (let i = 0; i < width * 4; i += 4) {
    const x = i / 4;
    const r = rowPixels[i];
    const g = rowPixels[i + 1];
    const b = rowPixels[i + 2];
    const a = rowPixels[i + 3];

    // Transparent pixel
    if (a < 30) {
      transparentPixels++;
      if (x < flankW) { leftWhite++; leftCount++; }
      else if (x >= width - flankW) { rightWhite++; rightCount++; }
      continue;
    }

    const isWhite = r > 218 && g > 218 && b > 218;
    const isDark = r < 40 && g < 40 && b < 40;

    if (isWhite) {
      whitePixels++;
    } else if (isDark) {
      darkPixels++;
    }

    const inCenter = x >= width * 0.15 && x <= width * 0.85;
    if (inCenter && r < 85 && g < 85 && b < 85) {
      leftDark++; // track interior dark text/stroke markings
    }

    if (x < flankW) {
      leftCount++;
      if (isWhite) leftWhite++;
    } else if (x >= width - flankW) {
      rightCount++;
      if (isWhite) rightWhite++;
      if (isDark) rightDark++;
    }
  }

  const whiteRatio = (whitePixels + transparentPixels) / width;
  const darkRatio = (darkPixels + transparentPixels) / width;

  // A genuine gutter row must be uniform paper across the ENTIRE row width!
  // It cannot be a speech bubble in the center surrounded by white/light space.
  // In a genuine white gutter, there are NO text strokes or dark letters in the central row.
  const leftIsWhite = leftCount > 0 && (leftWhite / leftCount >= 0.82);
  const rightIsWhite = rightCount > 0 && (rightWhite / rightCount >= 0.82);
  const leftIsDark = leftCount > 0 && (leftDark / leftCount >= 0.82);
  const rightIsDark = rightCount > 0 && (rightDark / rightCount >= 0.82);

  // If there are interior dark pixels (speech bubble text or spike outlines), it is NOT a gutter!
  const hasInteriorTextOrStrokes = (leftDark / Math.max(1, width)) > 0.02;

  if (whiteRatio >= 0.90 && leftIsWhite && rightIsWhite && !hasInteriorTextOrStrokes) {
    return true;
  }
  if (darkRatio >= 0.90 && leftIsDark && rightIsDark) {
    return true;
  }

  return false;
}

/**
 * Detects whether a slice is a severed speech bubble or useless dialogue fragment
 * (e.g. cut right through a dialogue bubble, leaving an open white cavity with no character artwork).
 */
export function isSeveredOrUselessBubbleSlice(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number
): boolean {
  if (height < 60) return true;

  let imgData: Uint8ClampedArray;
  try {
    imgData = ctx.getImageData(0, 0, width, height).data;
  } catch {
    return false;
  }

  // 1. Check top, bottom, left, and right edge rows for wide open white cuts (severed bubble opening)
  let topWhiteCount = 0;
  let botWhiteCount = 0;
  const isBright = (r: number, g: number, b: number) => r > 205 && g > 205 && b > 205;

  for (let x = 0; x < width; x++) {
    const topIdx = (0 * width + x) * 4;
    const botIdx = ((height - 1) * width + x) * 4;

    if (isBright(imgData[topIdx], imgData[topIdx + 1], imgData[topIdx + 2])) topWhiteCount++;
    if (isBright(imgData[botIdx], imgData[botIdx + 1], imgData[botIdx + 2])) botWhiteCount++;
  }

  let leftWhiteCount = 0;
  let rightWhiteCount = 0;
  for (let y = 0; y < height; y++) {
    const leftIdx = (y * width + 0) * 4;
    const rightIdx = (y * width + (width - 1)) * 4;

    if (isBright(imgData[leftIdx], imgData[leftIdx + 1], imgData[leftIdx + 2])) leftWhiteCount++;
    if (isBright(imgData[rightIdx], imgData[rightIdx + 1], imgData[rightIdx + 2])) rightWhiteCount++;
  }

  const topWhiteRatio = topWhiteCount / width;
  const botWhiteRatio = botWhiteCount / width;
  const leftWhiteRatio = leftWhiteCount / height;
  const rightWhiteRatio = rightWhiteCount / height;

  const hasSeveredEdge = topWhiteRatio > 0.05 || botWhiteRatio > 0.05 || leftWhiteRatio > 0.06 || rightWhiteRatio > 0.06;

  // 2. Measure overall white paper dominance, dark void ratio, and center void ratio
  const stepX = Math.max(1, Math.floor(width / 32));
  const stepY = Math.max(1, Math.floor(height / 32));
  let totalSamples = 0;
  let whiteSamples = 0;
  let darkSamples = 0;
  let centerSamples = 0;
  let centerWhite = 0;

  const minCenterX = Math.floor(width * 0.20);
  const maxCenterX = Math.floor(width * 0.80);
  const minCenterY = Math.floor(height * 0.20);
  const maxCenterY = Math.floor(height * 0.80);

  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      totalSamples++;
      const idx = (y * width + x) * 4;
      const r = imgData[idx];
      const g = imgData[idx + 1];
      const b = imgData[idx + 2];

      const isWhite = isBright(r, g, b);
      const isDark = r < 52 && g < 52 && b < 52;
      if (isWhite) whiteSamples++;
      if (isDark) darkSamples++;

      if (x >= minCenterX && x <= maxCenterX && y >= minCenterY && y <= maxCenterY) {
        centerSamples++;
        if (isWhite) centerWhite++;
      }
    }
  }

  if (totalSamples === 0) return true;
  const overallWhiteRatio = whiteSamples / totalSamples;
  const overallDarkRatio = darkSamples / totalSamples;
  const centerWhiteRatio = centerSamples > 0 ? centerWhite / centerSamples : 0;
  const aspectRatio = width / (height || 1);

  // A. If the image is dominated almost entirely by black/dark gutter + a white bubble (>= 80% gutter+bubble),
  // with no character artwork or comic drawing:
  if ((overallDarkRatio + overallWhiteRatio >= 0.80) && overallDarkRatio >= 0.35 && (hasSeveredEdge || overallWhiteRatio >= 0.04 || aspectRatio > 1.6 || height < 220)) {
    return true;
  }

  // B. If a slice has a severed bubble cut running off the edge and has a significant white bubble cavity (> 15%),
  // or if overall white dominates the slice (> 42%), or the center is mostly empty white bubble (> 50%):
  if ((overallWhiteRatio > 0.15 && hasSeveredEdge) || overallWhiteRatio > 0.42 || centerWhiteRatio > 0.50) {
    return true;
  }

  return false;
}

/**
 * Checks whether an entire slice is essentially empty, void, or a dark/white filler transition strip
 * with no real comic artwork, faces, or characters (such as pitch black panels with faint mist).
 */
export function isSliceFillerOrEmpty(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
  if (height < 40) return true;
  
  let imgData: Uint8ClampedArray;
  try {
    imgData = ctx.getImageData(0, 0, width, height).data;
  } catch {
    return false;
  }

  // Sample pixels evenly across grid
  const stepX = Math.max(1, Math.floor(width / 32));
  const stepY = Math.max(1, Math.floor(height / 32));
  let sampled = 0;
  let darkCount = 0;
  let whiteCount = 0;
  let totalLum = 0;
  let lumSq = 0;

  let totalHorizDiff = 0;
  let horizPairs = 0;
  let sharpEdges = 0;

  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      sampled++;
      const idx = (y * width + x) * 4;
      const r = imgData[idx];
      const g = imgData[idx + 1];
      const b = imgData[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      totalLum += lum;
      lumSq += lum * lum;

      if (r < 40 && g < 40 && b < 40) darkCount++;
      if (r > 228 && g > 228 && b > 228) whiteCount++;

      // Compute horizontal luminance difference with next sample in row
      if (x + stepX < width) {
        const nextIdx = (y * width + (x + stepX)) * 4;
        const nextLum = 0.299 * imgData[nextIdx] + 0.587 * imgData[nextIdx + 1] + 0.114 * imgData[nextIdx + 2];
        const diffX = Math.abs(lum - nextLum);
        totalHorizDiff += diffX;
        horizPairs++;
        if (diffX > 28) sharpEdges++;
      }

      // Compute vertical luminance difference with next sample in column
      if (y + stepY < height) {
        const nextIdx = ((y + stepY) * width + x) * 4;
        const nextLum = 0.299 * imgData[nextIdx] + 0.587 * imgData[nextIdx + 1] + 0.114 * imgData[nextIdx + 2];
        const diffY = Math.abs(lum - nextLum);
        if (diffY > 28) sharpEdges++;
      }
    }
  }

  if (sampled === 0) return true;
  const meanLum = totalLum / sampled;
  const variance = (lumSq / sampled) - (meanLum * meanLum);
  const stdDev = Math.sqrt(Math.max(0, variance));

  const darkRatio = darkCount / sampled;
  const whiteRatio = whiteCount / sampled;
  const avgHorizDiff = horizPairs > 0 ? totalHorizDiff / horizPairs : 0;
  const sharpEdgeRatio = sampled > 0 ? sharpEdges / (sampled * 2) : 0;

  // 1. Flat uniform color strip with almost zero visual variance
  if (stdDev < 10) {
    return true;
  }
  // 2. Dark void or dark mist transition (high dark ratio with negligible edge detail)
  if (darkRatio >= 0.70 && sharpEdgeRatio < 0.04) {
    return true;
  }
  // 3. Pure white empty spacer
  if (whiteRatio >= 0.70 && sharpEdgeRatio < 0.04) {
    return true;
  }
  // 4. Smooth vertical transition gradient (e.g. black-to-white gutter transition like Scene #13)
  // In a vertical gradient, each horizontal row is essentially uniform (avgHorizDiff is near zero)
  // and there is zero high-frequency line art/text (sharpEdgeRatio is near zero).
  if (avgHorizDiff < 3.8 && sharpEdgeRatio < 0.015) {
    return true;
  }
  // 5. Any panel with virtually zero line art / drawings / text across the entire frame
  if (sharpEdgeRatio < 0.008 && (avgHorizDiff < 4.5 || stdDev < 30)) {
    return true;
  }

  return false;
}

/**
 * Cheap ink measurement for a finished slice. `inkRatio` is the share of pixels
 * that are neither paper-white nor pure black, i.e. actual artwork or shading.
 * A bubble fragment or a gutter sliver sits near zero, which is how the prune
 * pass spots a "scene" that is really just empty paper.
 */
export function measurePanelInk(
  canvas: HTMLCanvasElement
): { inkRatio: number; isNearBlank: boolean } {
  const width = canvas.width;
  const height = canvas.height;
  const ctx = canvas.getContext('2d');
  if (!ctx || width < 8 || height < 8) return { inkRatio: 0, isNearBlank: true };

  let data: Uint8ClampedArray;
  try {
    data = ctx.getImageData(0, 0, width, height).data;
  } catch {
    return { inkRatio: 0, isNearBlank: false };
  }

  const stepX = Math.max(1, Math.floor(width / 40));
  const stepY = Math.max(1, Math.floor(height / 40));
  let sampled = 0;
  let ink = 0;
  let dark = 0;

  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const idx = (y * width + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      sampled++;
      if (r < 45 && g < 45 && b < 45) dark++;
      else if (lum > 232) continue;
      else ink++;
    }
  }

  if (sampled === 0) return { inkRatio: 0, isNearBlank: true };
  const inkRatio = ink / sampled;
  const darkRatio = dark / sampled;
  // Deliberately strict: a real line-art panel still carries more than this,
  // and a bubble crop is protected by its own dark text pixels.
  const isNearBlank = inkRatio < 0.015 && darkRatio < 0.02;
  return { inkRatio, isNearBlank };
}

/**
 * Asynchronously checks if an image URL is an empty dark void or filler panel
 */
/**
 * Detects the true artwork rectangle inside a sliced panel.
 *
 * Webtoon pages letterbox their panels inside the page's own flat background, so
 * a straight horizontal slice drags in wide bands of dead colour. Those bands
 * become huge empty margins in the video and shrink the art for no reason.
 *
 * The old trimmer only looked at top/bottom, capped itself at 14% of the height,
 * and only recognised pure white (>240) / pure black (<18). On the pages this
 * studio actually ingests — off-white paper, dark grey page fills — that meant it
 * usually did nothing at all.
 *
 * Safety rules kept in place: a side is trimmed only while the whole edge band is
 * essentially one colour (>= 92% of sampled pixels close to the page background),
 * each side is capped at 40% of its dimension, the remaining box must keep at
 * least 40% of each dimension, and a small inset is added back so artwork edges
 * are never shaved.
 */
export function detectPanelContentBounds(
  sourceCanvas: HTMLCanvasElement
): { x: number; y: number; width: number; height: number } | null {
  const width = sourceCanvas.width;
  const height = sourceCanvas.height;
  if (width < 60 || height < 60) return null;

  const ctx = sourceCanvas.getContext('2d');
  if (!ctx) return null;

  let data: Uint8ClampedArray;
  try {
    data = ctx.getImageData(0, 0, width, height).data;
  } catch {
    return null;
  }

  const at = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    return [data[i], data[i + 1], data[i + 2], data[i + 3]] as const;
  };

  // Page background colour from the outermost ring (median per channel).
  const ringStep = Math.max(1, Math.floor(Math.min(width, height) / 120));
  const ring: Array<readonly [number, number, number, number]> = [];
  for (let x = 0; x < width; x += ringStep) {
    ring.push(at(x, 0));
    ring.push(at(x, height - 1));
  }
  for (let y = 0; y < height; y += ringStep) {
    ring.push(at(0, y));
    ring.push(at(width - 1, y));
  }
  const median = (channel: number) => {
    const v = ring.map((p) => p[channel]).sort((a, b) => a - b);
    return v[Math.floor(v.length / 2)] ?? 0;
  };
  const bgR = median(0);
  const bgG = median(1);
  const bgB = median(2);
  const bgLum = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB;

  // Any pixel this close to the page background counts as empty margin.
  // Only treat pure white as margin on light borders (and pure black on dark
  // borders) so black box outlines/text on white pages are never ignored.
  const TOLERANCE = 28;
  const STRONG_DIFF = 90;
  const isBackgroundPixel = (r: number, g: number, b: number, a: number) => {
    if (a < 24) return true;
    if (bgLum > 180 && r > 232 && g > 232 && b > 232) return true;
    if (bgLum < 75 && r < 26 && g < 26 && b < 26) return true;
    return (
      Math.abs(r - bgR) <= TOLERANCE &&
      Math.abs(g - bgG) <= TOLERANCE &&
      Math.abs(b - bgB) <= TOLERANCE
    );
  };

  const UNIFORM_RATIO = 0.92;
  const STRONG_FG_CAP = 0.015;
  const rowIsBackground = (y: number) => {
    const step = Math.max(1, Math.floor(width / 128));
    let samples = 0;
    let background = 0;
    let strongFg = 0;
    for (let x = 0; x < width; x += step) {
      const [r, g, b, a] = at(x, y);
      samples++;
      if (isBackgroundPixel(r, g, b, a)) {
        background++;
      } else if (
        Math.abs(r - bgR) > STRONG_DIFF ||
        Math.abs(g - bgG) > STRONG_DIFF ||
        Math.abs(b - bgB) > STRONG_DIFF
      ) {
        strongFg++;
      }
    }
    return (
      samples > 0 &&
      background / samples >= UNIFORM_RATIO &&
      strongFg / samples <= STRONG_FG_CAP
    );
  };

  const columnIsBackground = (x: number) => {
    const step = Math.max(1, Math.floor(height / 128));
    let samples = 0;
    let background = 0;
    let strongFg = 0;
    for (let y = 0; y < height; y += step) {
      const [r, g, b, a] = at(x, y);
      samples++;
      if (isBackgroundPixel(r, g, b, a)) {
        background++;
      } else if (
        Math.abs(r - bgR) > STRONG_DIFF ||
        Math.abs(g - bgG) > STRONG_DIFF ||
        Math.abs(b - bgB) > STRONG_DIFF
      ) {
        strongFg++;
      }
    }
    return (
      samples > 0 &&
      background / samples >= UNIFORM_RATIO &&
      strongFg / samples <= STRONG_FG_CAP
    );
  };

  const MAX_SIDE_TRIM = 0.55;
  let top = 0;
  const maxTop = Math.floor(height * MAX_SIDE_TRIM);
  while (top < maxTop && rowIsBackground(top)) top++;

  let bottom = 0;
  const maxBottom = Math.floor(height * MAX_SIDE_TRIM);
  while (bottom < maxBottom && rowIsBackground(height - 1 - bottom)) bottom++;

  let left = 0;
  const maxLeft = Math.floor(width * MAX_SIDE_TRIM);
  while (left < maxLeft && columnIsBackground(left)) left++;

  let right = 0;
  const maxRight = Math.floor(width * MAX_SIDE_TRIM);
  while (right < maxRight && columnIsBackground(width - 1 - right)) right++;

  // Keep a tiny sliver of margin so lineart sitting on the edge is never cut.
  const insetX = Math.min(4, Math.round(width * 0.005));
  const insetY = Math.min(4, Math.round(height * 0.005));
  left = Math.max(0, left - insetX);
  right = Math.max(0, right - insetX);
  top = Math.max(0, top - insetY);
  bottom = Math.max(0, bottom - insetY);

  const cropW = width - left - right;
  const cropH = height - top - bottom;
  if (cropW < Math.max(64, width * 0.30) || cropH < Math.max(64, height * 0.30)) {
    return null;
  }
  if (cropW === width && cropH === height) {
    return null;
  }

  return { x: left, y: top, width: cropW, height: cropH };
}

/**
 * Trims the uniform page background from all four sides of a sliced panel.
 */
export function trimBorderGutters(sourceCanvas: HTMLCanvasElement): HTMLCanvasElement {
  return trimBorderGuttersDetailed(sourceCanvas).canvas;
}

/**
 * Same trim, but also returns the content bounds inside the source canvas so
 * callers can map the crop back to page coordinates. `bounds` is null when the
 * canvas was not trimmed.
 */
export function trimBorderGuttersDetailed(sourceCanvas: HTMLCanvasElement): {
  canvas: HTMLCanvasElement;
  bounds: { x: number; y: number; width: number; height: number } | null;
} {
  const bounds = detectPanelContentBounds(sourceCanvas);
  if (!bounds) return { canvas: sourceCanvas, bounds: null };

  const trimmed = document.createElement('canvas');
  trimmed.width = bounds.width;
  trimmed.height = bounds.height;
  const tCtx = trimmed.getContext('2d');
  if (!tCtx) return { canvas: sourceCanvas, bounds: null };

  tCtx.drawImage(
    sourceCanvas,
    bounds.x,
    bounds.y,
    bounds.width,
    bounds.height,
    0,
    0,
    bounds.width,
    bounds.height
  );
  return { canvas: trimmed, bounds };
}

/**
 * Manually crop an image given percentages (0 - 100) for top, bottom, left, right.
 */
export async function cropImageByPercentages(
  imageUrl: string,
  crops: { topPercent: number; bottomPercent: number; leftPercent: number; rightPercent: number }
): Promise<string> {
  const img = await loadImage(imageUrl);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;

  const left = Math.max(0, Math.round((crops.leftPercent / 100) * w));
  const right = Math.max(0, Math.round((crops.rightPercent / 100) * w));
  const top = Math.max(0, Math.round((crops.topPercent / 100) * h));
  const bottom = Math.max(0, Math.round((crops.bottomPercent / 100) * h));

  const cropW = Math.max(20, w - left - right);
  const cropH = Math.max(20, h - top - bottom);

  const canvas = document.createElement('canvas');
  canvas.width = cropW;
  canvas.height = cropH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D unavailable');

  ctx.drawImage(img, left, top, cropW, cropH, 0, 0, cropW, cropH);
  return canvas.toDataURL('image/jpeg', 0.95);
}

export async function isImageUrlFillerOrEmpty(imageUrl: string): Promise<boolean> {
  if (typeof Image === 'undefined' || !imageUrl) return false;
  try {
    const img = await loadImage(imageUrl);
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h || h < 40) return true;

    const canvas = document.createElement('canvas');
    canvas.width = Math.min(w, 200);
    canvas.height = Math.min(h, 200);
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return isSliceFillerOrEmpty(ctx, canvas.width, canvas.height);
  } catch {
    return false;
  }
}

export async function isImageUrlSeveredBubble(imageUrl: string): Promise<boolean> {
  if (typeof Image === 'undefined' || !imageUrl) return false;
  try {
    const img = await loadImage(imageUrl);
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h || h < 50) return true;

    const canvas = document.createElement('canvas');
    canvas.width = Math.min(w, 320);
    canvas.height = Math.min(h, 320);
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return isSeveredOrUselessBubbleSlice(ctx, canvas.width, canvas.height);
  } catch {
    return false;
  }
}


/**
 * Computes a quick perceptual fingerprint of a panel to detect duplicate recap panels
 */
function computePanelFingerprint(ctx: CanvasRenderingContext2D, width: number, height: number): string {
  // Sample 8x8 grid
  const gridW = 8;
  const gridH = 8;
  const stepX = Math.max(1, Math.floor(width / gridW));
  const stepY = Math.max(1, Math.floor(height / gridH));
  let hash = '';

  for (let y = 0; y < gridH; y++) {
    for (let x = 0; x < gridW; x++) {
      const p = ctx.getImageData(x * stepX, y * stepY, 1, 1).data;
      const brightness = Math.round((p[0] * 0.299 + p[1] * 0.587 + p[2] * 0.114) / 32);
      hash += brightness.toString(16);
    }
  }
  return hash;
}

function areFingerprintsSimilar(hash1: string, hash2: string): boolean {
  if (!hash1 || !hash2 || hash1.length !== hash2.length) return false;
  let matches = 0;
  for (let i = 0; i < hash1.length; i++) {
    if (hash1[i] === hash2[i]) matches++;
  }
  return matches / hash1.length > 0.88; // > 88% match
}

/**
 * Slices an image into scene panels by detecting horizontal gutters/gaps.
 * Slices both tall continuous manhwa strips AND multi-panel manga pages.
 */
/**
 * Finds the safest place to cut a webtoon strip that has no white gutter.
 *
 * A row is scored by the busiest row in a +-48px band around it, so the cut
 * lands in the middle of a genuinely quiet band rather than on a one-pixel
 * gap between a face and a shoulder. The lowest score inside the allowed
 * window wins.
 */
function findQuietCutY(
  gutterRows: boolean[],
  rowInk: number[],
  startY: number,
  endY: number,
  step: number,
  bandPx = 48
): number | null {
  const half = Math.max(1, Math.round(bandPx / step));
  const i0 = Math.max(0, Math.ceil(startY / step));
  const i1 = Math.min(rowInk.length - 1, Math.floor(endY / step));
  if (i1 <= i0) return null;

  let bestY: number | null = null;
  let bestScore = Infinity;

  for (let i = i0; i <= i1; i++) {
    if (gutterRows[i]) return i * step;
    const a = Math.max(0, i - half);
    const b = Math.min(rowInk.length - 1, i + half);
    let bandMax = 0;
    for (let j = a; j <= b; j++) {
      if (rowInk[j] > bandMax) bandMax = rowInk[j];
    }
    // Prefer the latest equally-quiet band so cuts stay near maxPanelHeight.
    if (bandMax <= bestScore) {
      bestScore = bandMax;
      bestY = i * step;
    }
  }

  return bestY;
}

export async function sliceVerticalStrip(
  img: HTMLImageElement,
  originalUrl: string,
  pageContext?: PanelPageContext
): Promise<ComicPanel[]> {
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;

  // A source at/about the operator's 2.38:1 reference is a wide close-up or a
  // banner, not a vertical strip. It used to be deleted before it reached the
  // timeline; it is now kept as ONE panel. The renderer crops it like any other
  // frame, and the beat planner decides whether the moment matters. Tall panels
  // are unaffected: only the wide side of the reference is special.
  if (height > 0 && width / height >= UNUSABLE_WIDE_ASPECT) {
    const aspect = width / height;
    return [{
      id: 'panel-' + Math.random().toString(36).substring(2, 9),
      originalUrl,
      proxiedUrl: img.src,
      width,
      height,
      aspectRatio: aspect,
      isVerticalStrip: false,
      aspectWarning: `wide frame at ${aspect.toFixed(2)}:1 — kept as a warning`,
      sourcePageUrl: originalUrl,
      sourcePageUrls: [originalUrl],
      sourcePageOffsets: [0],
      sliceTop: 0,
      sliceBottom: height
    }];
  }

  /**
   * Maps a crop's content bounds (in strip/composite pixels) back to the source
   * page(s). Without page context the strip itself is the page.
   */
  const resolvePageProvenance = (contentTop: number, contentBottom: number) => {
    const urls = pageContext?.urls?.length ? pageContext.urls : [originalUrl];
    const offsets =
      pageContext?.offsets?.length === urls.length
        ? pageContext.offsets
        : urls.map(() => 0);
    const heights =
      pageContext?.heights?.length === urls.length
        ? pageContext.heights
        : urls.map((_, i) =>
            i === urls.length - 1 ? Math.max(0, height - offsets[i]) : 0
          );

    const overlapping: number[] = [];
    for (let i = 0; i < urls.length; i++) {
      const pageTop = offsets[i];
      const pageBottom = pageTop + (heights[i] || height);
      if (contentBottom > pageTop && contentTop < pageBottom) overlapping.push(i);
    }

    let primary = overlapping[0] ?? 0;
    for (const i of overlapping) {
      const pageTop = offsets[i];
      const pageBottom = pageTop + (heights[i] || height);
      if (contentTop >= pageTop && contentTop < pageBottom) {
        primary = i;
        break;
      }
    }

    const chosen = overlapping.length ? overlapping : [primary];
    return {
      sourcePageUrl: urls[primary],
      sourcePageUrls: chosen.map(i => urls[i]),
      sourcePageOffsets: chosen.map(i => offsets[i])
    };
  };

  // Only skip tiny thumbnails
  if (height < 150) {
    return [{
      id: 'panel-' + Math.random().toString(36).substring(2, 9),
      originalUrl,
      proxiedUrl: img.src,
      width,
      height,
      aspectRatio: width / height,
      isVerticalStrip: false,
      sourcePageUrl: originalUrl,
      sourcePageUrls: [originalUrl],
      sourcePageOffsets: [0],
      sliceTop: 0,
      sliceBottom: height
    }];
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return [];

  ctx.drawImage(img, 0, 0);

  // Scan every 3px vertically for high precision gutter boundaries.
  // Also record how much ink each sampled row carries, so segments that are
  // taller than a scene can later be cut at the quietest band instead of
  // being shipped whole.
  const step = 3;
  const gutterRows: boolean[] = [];
  const rowInk: number[] = [];

  for (let y = 0; y < height; y += step) {
    const row = ctx.getImageData(0, y, width, 1).data;
    gutterRows.push(isRowGutter(row, width));
    let ink = 0;
    for (let x = 0; x < width; x++) {
      const i = x * 4;
      const lum = 0.299 * row[i] + 0.587 * row[i + 1] + 0.114 * row[i + 2];
      // Near-white paper or near-black fill counts as background; everything
      // between is line art, text or colour that a cut would slice through.
      if (lum > 235 || lum < 25) continue;
      ink++;
    }
    rowInk.push(ink / width);
  }

  // Find continuous gutter bands >= 24px (empty separation gap between panels)
  const minGutterThickness = 24;
  const minPanelHeight = Math.max(120, Math.floor(width * 0.18)); // Preserves individual horizontal reaction & dialogue shots
  const cutPoints: number[] = [0];

  let inGutter = false;
  let gutterStartY = 0;

  for (let i = 0; i < gutterRows.length; i++) {
    const y = i * step;
    const isGutter = gutterRows[i];

    if (isGutter && !inGutter) {
      inGutter = true;
      gutterStartY = y;
    } else if (!isGutter && inGutter) {
      inGutter = false;
      const gutterHeight = y - gutterStartY;
      if (gutterHeight >= minGutterThickness) {
        const cutY = Math.round(gutterStartY + gutterHeight / 2);
        const lastCut = cutPoints[cutPoints.length - 1];
        if (cutY - lastCut >= minPanelHeight) {
          cutPoints.push(cutY);
        }
      }
    }
  }

  if (cutPoints[cutPoints.length - 1] < height - minPanelHeight) {
    cutPoints.push(height);
  } else {
    cutPoints[cutPoints.length - 1] = height;
  }

  // Webtoon strips often run several panels of continuous artwork with no
  // white gutter at all. Those used to survive as one 12,000px still, which
  // swallowed dozens of story beats in a single frame. Any segment taller
  // than maxPanelHeight is now subdivided at its quietest band.
  const maxPanelHeight = Math.round(Math.min(2600, Math.max(1500, width * 2.4)));
  const withHeightCuts: number[] = [cutPoints[0]];
  for (let i = 1; i < cutPoints.length; i++) {
    const segEnd = cutPoints[i];
    let cursor = withHeightCuts[withHeightCuts.length - 1];
    while (segEnd - cursor > maxPanelHeight) {
      const windowEnd = cursor + maxPanelHeight;
      const windowStart = Math.max(cursor + minPanelHeight, cursor + Math.round(maxPanelHeight * 0.55));
      const cutY = findQuietCutY(gutterRows, rowInk, windowStart, windowEnd, step);
      if (cutY === null || cutY - cursor < minPanelHeight) break;
      withHeightCuts.push(cutY);
      cursor = cutY;
    }
    if (segEnd > withHeightCuts[withHeightCuts.length - 1]) {
      withHeightCuts.push(segEnd);
    }
  }
  cutPoints.length = 0;
  cutPoints.push(...withHeightCuts);

  // NOTE: If no real gutters are detected, keep the scene INTACT.
  // Never blindly cut through continuous artwork, action shots, or scenes that continue to the bottom.

  // Filter out any accidental thin slices: merge any segment < minPanelHeight into previous cut
  const filteredCuts: number[] = [cutPoints[0]];
  for (let i = 1; i < cutPoints.length; i++) {
    const segH = cutPoints[i] - filteredCuts[filteredCuts.length - 1];
    if (i === cutPoints.length - 1) {
      // Last cut point
      if (segH < minPanelHeight && filteredCuts.length > 1) {
        filteredCuts[filteredCuts.length - 1] = cutPoints[i]; // extend previous
      } else {
        filteredCuts.push(cutPoints[i]);
      }
    } else if (segH >= minPanelHeight) {
      filteredCuts.push(cutPoints[i]);
    }
  }

  // Create sub-panel canvases with outer gutter margin trimming
  const candidates: {
    canvas: HTMLCanvasElement;
    filler: boolean;
    contentTop: number;
    contentBottom: number;
  }[] = [];
  for (let i = 0; i < filteredCuts.length - 1; i++) {
    let startY = filteredCuts[i];
    let endY = filteredCuts[i + 1];

    const sliceH = endY - startY;
    if (sliceH < minPanelHeight) continue;

    const sliceCanvas = document.createElement('canvas');
    sliceCanvas.width = width;
    sliceCanvas.height = sliceH;
    const sliceCtx = sliceCanvas.getContext('2d');
    if (!sliceCtx) continue;

    sliceCtx.drawImage(img, 0, startY, width, sliceH, 0, 0, width, sliceH);

    // Drop only genuinely empty spacers. The old "severed bubble" test treated
    // any slice with >42% white paper as junk, which is almost every real
    // webtoon panel — that single rule is what destroyed this chapter.
    const filler = isSliceFillerOrEmpty(sliceCtx, width, sliceH);

    // Auto-trim solid white or black border gutters from the edges. The trim
    // bounds are kept in strip/page coordinates so page text can be assigned
    // to the exact crop later (Phase B).
    const trimmed = trimBorderGuttersDetailed(sliceCanvas);
    const cleanCanvas = trimmed.canvas;
    const finalW = cleanCanvas.width;
    const finalH = cleanCanvas.height;
    if (finalH < minPanelHeight * 0.5 || finalW < 40) continue;

    const contentTop = startY + (trimmed.bounds?.y ?? 0);
    const contentBottom = startY + (trimmed.bounds ? trimmed.bounds.y + trimmed.bounds.height : sliceH);

    candidates.push({ canvas: cleanCanvas, filler, contentTop, contentBottom });
  }

  // Safety net: if the emptiness filter would delete more than half of a page
  // that has several slices, the filter is wrong, not the page. Keep them all
  // rather than collapse the chapter into a handful of stills.
  const solid = candidates.filter(c => !c.filler);
  const useAll = candidates.length >= 3 && solid.length < candidates.length * 0.5;
  const chosen = useAll ? candidates : solid;

  // A 100px sliver of a sound effect or a sign is not a scene. Stitch thin
  // fragments onto the previous panel instead of turning them into one-second
  // flashes in the video.
  const merged: { canvas: HTMLCanvasElement; contentTop: number; contentBottom: number }[] = [];
  for (const c of chosen) {
    const cv = c.canvas;
    const prev = merged[merged.length - 1];
    const isSliver = cv.height < width * 0.22;
    if (prev && isSliver && prev.canvas.height + cv.height <= maxPanelHeight * 1.5) {
      const stitched = document.createElement('canvas');
      stitched.width = Math.max(prev.canvas.width, cv.width);
      stitched.height = prev.canvas.height + cv.height;
      const sctx = stitched.getContext('2d');
      if (sctx) {
        sctx.fillStyle = '#ffffff';
        sctx.fillRect(0, 0, stitched.width, stitched.height);
        sctx.drawImage(prev.canvas, 0, 0);
        sctx.drawImage(cv, 0, prev.canvas.height);
        merged[merged.length - 1] = {
          canvas: stitched,
          contentTop: prev.contentTop,
          contentBottom: Math.max(prev.contentBottom, c.contentBottom)
        };
        continue;
      }
    }
    merged.push({ canvas: cv, contentTop: c.contentTop, contentBottom: c.contentBottom });
  }

  const resultPanels: ComicPanel[] = merged.map((entry) => {
    const cleanCanvas = entry.canvas;
    const finalW = cleanCanvas.width;
    const finalH = cleanCanvas.height;
    const ink = measurePanelInk(cleanCanvas);
    const quality = inspectPanel(cleanCanvas);
    return {
      id: 'panel-' + Math.random().toString(36).substring(2, 9),
      originalUrl,
      proxiedUrl: cleanCanvas.toDataURL('image/jpeg', 0.94),
      width: finalW,
      height: finalH,
      aspectRatio: finalW / finalH,
      isVerticalStrip: finalH / finalW > 1.4,
      inkRatio: Math.round(ink.inkRatio * 1000) / 1000,
      isNearBlank: ink.isNearBlank,
      artDensity: quality ? Math.round(quality.metrics.artDensity * 1000) / 1000 : undefined,
      blankHoleRatio: quality ? Math.round(quality.metrics.blankHoleRatio * 1000) / 1000 : undefined,
      colorBins: quality ? quality.metrics.colorBins : undefined,
      qualityVerdict: quality?.verdict ?? 'keep',
      qualityReason: quality?.reason,
      ...(quality?.bubbleOnly ? { bubbleOnly: true } : {}),
      aspectWarning: quality?.aspectWarning,
      sliceTop: Math.round(entry.contentTop),
      sliceBottom: Math.round(entry.contentBottom),
      ...resolvePageProvenance(entry.contentTop, entry.contentBottom),
      // Kept for the duplicate pass below; stripped before returning.
      __hash: quality?.metrics.hash
    } as ComicPanel & { __hash?: string };
  });

  return applyPanelQualityGate(resultPanels, img.src);
}

/**
 * Applies the free quality gate to a finished strip's panels, in reading order.
 *
 * Drops balloon-only panels, blanked caption holes, flat cards and near-copies.
 * A duplicate is measured against the last *kept* panel, not the previous raw
 * one, so a run of six white cards cannot hide behind each other.
 *
 * Safety net: if the gate would delete more than half of a page that produced
 * several panels, it is the gate that is wrong about that page. The best-scoring
 * rejects are restored until at least 45% of the page survives, so a chapter can
 * never collapse into a handful of stills.
 */
function applyPanelQualityGate(
  panels: (ComicPanel & { __hash?: string })[],
  fallbackUrl: string
): ComicPanel[] {
  if (panels.length === 0) {
    return [{
      id: 'panel-' + Math.random().toString(36).substring(2, 9),
      originalUrl: fallbackUrl,
      proxiedUrl: fallbackUrl,
      qualityVerdict: 'keep'
    }];
  }

  interface Graded { panel: ComicPanel & { __hash?: string }; order: number; score: number; dropped: boolean }
  const graded: Graded[] = [];
  let previousHash: string | undefined;

  panels.forEach((panel, order) => {
    let verdict = panel.qualityVerdict ?? 'keep';
    let score = panel.artDensity ?? 0;

    if (verdict === 'keep' && previousHash && panel.__hash) {
      if (hammingDistance(panel.__hash, previousHash) <= PANEL_QUALITY_THRESHOLDS.duplicateHashDistance) {
        verdict = 'duplicate';
        panel.qualityReason = 'near-identical to the previous panel';
      }
    }

    panel.qualityVerdict = verdict;
    const dropped = verdict !== 'keep';
    if (!dropped) previousHash = panel.__hash;
    graded.push({ panel, order, score, dropped });
  });

  const kept = graded.filter((g) => !g.dropped);
  if (graded.length >= 3 && kept.length < graded.length * 0.45) {
    // Only a duplicate can be rescued: it is real art that repeats a neighbour.
    // A text-card, blank-hole, flat card or sliver is never resurrected — that
    // is exactly the white panel with a bubble outline the viewer reads as a
    // broken video, and merging its OCR is not a fix.
    const rescued = graded
      .filter((g) => g.dropped && g.panel.qualityVerdict === 'duplicate')
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.ceil(graded.length * 0.45) - kept.length);
    for (const entry of rescued) {
      entry.dropped = false;
      entry.panel.qualityVerdict = 'keep';
      entry.panel.qualityReason = 'rescued: page needed coverage';
    }
  }

  const survivors = graded.filter((g) => !g.dropped).sort((a, b) => a.order - b.order);
  const droppedCount = graded.length - survivors.length;
  if (droppedCount > 0) {
    const reasons = graded
      .filter((g) => g.dropped)
      .map((g) => g.panel.qualityVerdict)
      .reduce<Record<string, number>>((acc, v) => {
        acc[v as string] = (acc[v as string] || 0) + 1;
        return acc;
      }, {});
    console.info(
      `[PanelQuality] kept ${survivors.length}/${graded.length} — dropped ${droppedCount} (${Object.entries(reasons)
        .map(([k, v]) => `${k}:${v}`)
        .join(', ')})`
    );
  }

  return survivors.map(({ panel }) => {
    const clean = { ...panel };
    delete (clean as { __hash?: string }).__hash;
    return clean;
  });
}

/**
 * Intelligent pipeline that processes all scraped chapter images:
 * 1. Detects split seams across consecutive files and stitches them together
 * 2. Slices long vertical manhwa strips into scene panels
 * 3. Filters out blank and promotional slides
 * 4. Deduplicates repeat scenes across chapter boundaries
 */
export async function processAndSliceImages(
  imageUrls: string[],
  onProgress?: (current: number, total: number, message: string) => void
): Promise<SlicedPanelResult> {
  const rawPanels: ComicPanel[] = [];
  let seamStitchedCount = 0;
  let filteredCount = 0;
  let duplicatesRemovedCount = 0;

  // 0. Filter out known scanlation credit, outro, and promo images
  const targetUrls = imageUrls.filter(url => {
    if (isScanlationCreditImage(url)) {
      filteredCount++;
      return false;
    }
    return true;
  });

  const totalImages = targetUrls.length;
  const loadedImages: HTMLImageElement[] = [];
  // Parallel to loadedImages. The old code indexed imageUrls (before promo
  // filtering), so a filtered page shifted every later page identity by one.
  const loadedUrls: string[] = [];

  // 1. Load images via proxy (only wrap if not already proxied or local)
  for (let i = 0; i < totalImages; i++) {
    const url = targetUrls[i];
    let proxyUrl = url;
    if (
      !url.startsWith('/api/proxy-image') &&
      !url.startsWith('data:') &&
      !url.startsWith('blob:') &&
      (url.startsWith('http://') || url.startsWith('https://'))
    ) {
      proxyUrl = `/api/proxy-image?url=${encodeURIComponent(url)}`;
    }

    onProgress?.(i + 1, totalImages, `Loading chapter panel ${i + 1} of ${totalImages}...`);

    try {
      const img = await loadImage(proxyUrl);
      loadedImages.push(img);
      loadedUrls.push(url);
    } catch (e) {
      console.warn(`Could not load image ${i + 1}, skipping:`, url);
      filteredCount++;
    }
  }

  if (loadedImages.length === 0) {
    // Fallback: create panels directly from URLs
    const fallbackPanels: ComicPanel[] = imageUrls.map((url, i) => ({
      id: 'panel-' + i + '-' + Math.random().toString(36).substring(2, 8),
      originalUrl: url,
      proxiedUrl: url,
      width: 1080,
      height: 1920,
      aspectRatio: 9 / 16,
      isVerticalStrip: true
    }));
    return { panels: fallbackPanels, seamStitchedCount: 0, filteredCount: 0, duplicatesRemovedCount: 0 };
  }

  // 2. Seam Stitching Detection across consecutive images
  // (when scanlation slices cut directly through characters without gutter)
  const consolidatedImages: {
    img: HTMLImageElement;
    originalUrl: string;
    pageContext: PanelPageContext;
  }[] = [];
  let idx = 0;

  while (idx < loadedImages.length) {
    let currentImg = loadedImages[idx];
    const startUrl = loadedUrls[idx] || imageUrls[idx] || '';
    // Page identity inside this (possibly stitched) strip. Offsets/heights are
    // needed to translate a crop's composite Y back to a single page.
    const pageUrls: string[] = [startUrl];
    const pageOffsets: number[] = [0];
    const pageHeights: number[] = [currentImg.naturalHeight];
    let compositeHeight = currentImg.naturalHeight;

    // Check if next image seamlessly attaches to bottom of current
    let canStitchNext = idx + 1 < loadedImages.length;
    while (canStitchNext) {
      const nextImg = loadedImages[idx + 1];
      if (currentImg.naturalWidth === nextImg.naturalWidth) {
        // Sample bottom 5 rows of current and top 5 rows of next
        const testCanvas = document.createElement('canvas');
        testCanvas.width = currentImg.naturalWidth;
        testCanvas.height = 10;
        const testCtx = testCanvas.getContext('2d');

        let isSeamSplit = false;
        if (testCtx) {
          testCtx.drawImage(currentImg, 0, currentImg.naturalHeight - 5, testCanvas.width, 5, 0, 0, testCanvas.width, 5);
          const bottomData = testCtx.getImageData(0, 0, testCanvas.width, 5).data;

          testCtx.clearRect(0, 0, testCanvas.width, 10);
          testCtx.drawImage(nextImg, 0, 0, testCanvas.width, 5, 0, 5, testCanvas.width, 5);
          const topData = testCtx.getImageData(0, 5, testCanvas.width, 5).data;

          // If neither bottom of current nor top of next is a gutter row, they are split across a panel!
          const bottomIsGutter = isRowGutter(bottomData, testCanvas.width);
          const topIsGutter = isRowGutter(topData, testCanvas.width);

          if (!bottomIsGutter && !topIsGutter) {
            isSeamSplit = true;
          }
        }

        if (isSeamSplit && currentImg.naturalHeight + nextImg.naturalHeight < 16000) {
          // Stitch them into one continuous canvas
          const stitchedCanvas = document.createElement('canvas');
          stitchedCanvas.width = currentImg.naturalWidth;
          stitchedCanvas.height = currentImg.naturalHeight + nextImg.naturalHeight;
          const stitchCtx = stitchedCanvas.getContext('2d');
          if (stitchCtx) {
            stitchCtx.drawImage(currentImg, 0, 0);
            stitchCtx.drawImage(nextImg, 0, currentImg.naturalHeight);

            const stitchedImg = await loadImage(stitchedCanvas.toDataURL('image/jpeg', 0.95));
            currentImg = stitchedImg;
            pageUrls.push(loadedUrls[idx + 1] || '');
            pageOffsets.push(compositeHeight);
            pageHeights.push(nextImg.naturalHeight);
            compositeHeight += nextImg.naturalHeight;
            seamStitchedCount++;
            idx++; // consumed next image
            canStitchNext = idx + 1 < loadedImages.length;
            continue;
          }
        }
      }
      canStitchNext = false;
    }

    consolidatedImages.push({
      img: currentImg,
      originalUrl: startUrl,
      pageContext: { urls: pageUrls, offsets: pageOffsets, heights: pageHeights }
    });
    idx++;
  }

  // 3. Slice each consolidated strip into scene panels
  for (let i = 0; i < consolidatedImages.length; i++) {
    const item = consolidatedImages[i];
    onProgress?.(i + 1, consolidatedImages.length, `Analyzing scene boundaries for panel strip ${i + 1}...`);
    const slices = await sliceVerticalStrip(item.img, item.originalUrl, item.pageContext);
    rawPanels.push(...slices);
  }

  // 4. Deduplicate repeat scenes between chapter boundaries
  const deduplicatedPanels: ComicPanel[] = [];
  let prevFingerprint = '';

  for (let i = 0; i < rawPanels.length; i++) {
    const p = rawPanels[i];
    try {
      const pImg = await loadImage(p.proxiedUrl);
      const tempCanvas = document.createElement('canvas');
      tempCanvas.width = pImg.naturalWidth || 400;
      tempCanvas.height = pImg.naturalHeight || 600;
      const tCtx = tempCanvas.getContext('2d');
      if (tCtx) {
        tCtx.drawImage(pImg, 0, 0);
        const fp = computePanelFingerprint(tCtx, tempCanvas.width, tempCanvas.height);
        if (prevFingerprint && areFingerprintsSimilar(prevFingerprint, fp)) {
          duplicatesRemovedCount++;
          continue; // Skip duplicate recap panel
        }
        prevFingerprint = fp;
      }
    } catch (e) {
      // Keep panel if fingerprint check fails
    }
    deduplicatedPanels.push(p);
  }

  const finalPanels = deduplicatedPanels.length > 0 ? deduplicatedPanels : (rawPanels.length > 0 ? rawPanels : imageUrls.map((url, i) => ({
    id: 'panel-' + i + '-' + Math.random().toString(36).substring(2, 8),
    originalUrl: url,
    proxiedUrl: url,
    width: 1080,
    height: 1920,
    aspectRatio: 9 / 16,
    isVerticalStrip: true
  })));

  return {
    panels: finalPanels,
    seamStitchedCount,
    filteredCount,
    duplicatesRemovedCount
  };
}

/**
 * Manual Split Tool: splits an existing scene panel horizontally into two scenes
 */
export async function splitSceneAtPoint(
  scene: RecapScene,
  splitPercent = 0.5
): Promise<[RecapScene, RecapScene]> {
  const img = await loadImage(scene.imageUrl);
  const width = img.naturalWidth;
  const height = img.naturalHeight;
  const splitY = Math.round(height * Math.max(0.2, Math.min(0.8, splitPercent)));

  // Top slice
  const topCanvas = document.createElement('canvas');
  topCanvas.width = width;
  topCanvas.height = splitY;
  const topCtx = topCanvas.getContext('2d')!;
  topCtx.drawImage(img, 0, 0, width, splitY, 0, 0, width, splitY);
  const topUrl = topCanvas.toDataURL('image/jpeg', 0.92);

  // Bottom slice
  const botCanvas = document.createElement('canvas');
  botCanvas.width = width;
  botCanvas.height = height - splitY;
  const botCtx = botCanvas.getContext('2d')!;
  botCtx.drawImage(img, 0, splitY, width, height - splitY, 0, 0, width, height - splitY);
  const botUrl = botCanvas.toDataURL('image/jpeg', 0.92);

  const words = scene.narration.split(/\s+/);
  const half = Math.ceil(words.length / 2);
  const narration1 = words.slice(0, half).join(' ');
  const narration2 = words.slice(half).join(' ') || 'The moment intensifies as the truth unfolds.';

  // Keep page-text provenance aligned with the visual split. Without this the
  // two halves would both claim the parent crop's full page range.
  const hasSliceRange = typeof scene.sliceTop === 'number' && typeof scene.sliceBottom === 'number';
  const sliceTop = hasSliceRange ? scene.sliceTop! : undefined;
  const sliceBottom = hasSliceRange ? scene.sliceBottom! : undefined;
  const splitPageY = hasSliceRange
    ? Math.round(sliceTop! + (sliceBottom! - sliceTop!) * Math.max(0.2, Math.min(0.8, splitPercent)))
    : undefined;

  const scene1: RecapScene = {
    ...scene,
    id: 'scene-' + Math.random().toString(36).substring(2, 9),
    imageUrl: topUrl,
    narration: narration1,
    duration: Math.max(2.5, scene.duration * splitPercent),
    cameraMotion: 'zoom-in',
    transition: 'cross-fade',
    sliceTop,
    sliceBottom: splitPageY
  };

  const scene2: RecapScene = {
    ...scene,
    id: 'scene-' + Math.random().toString(36).substring(2, 9),
    imageUrl: botUrl,
    narration: narration2,
    duration: Math.max(2.5, scene.duration * (1 - splitPercent)),
    cameraMotion: 'zoom-in',
    transition: 'flash-cut',
    sfx: 'none',
    sliceTop: splitPageY,
    sliceBottom
  };

  return [scene1, scene2];
}

/**
 * Manual Merge Tool: stitches two consecutive scenes vertically into one
 */
export async function mergeConsecutiveScenes(
  sceneA: RecapScene,
  sceneB: RecapScene
): Promise<RecapScene> {
  const imgA = await loadImage(sceneA.imageUrl);
  const imgB = await loadImage(sceneB.imageUrl);

  const width = Math.max(imgA.naturalWidth, imgB.naturalWidth);
  const height = imgA.naturalHeight + imgB.naturalHeight;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;

  ctx.drawImage(imgA, 0, 0, width, (imgA.naturalHeight / imgA.naturalWidth) * width);
  ctx.drawImage(imgB, 0, (imgA.naturalHeight / imgA.naturalWidth) * width, width, (imgB.naturalHeight / imgB.naturalWidth) * width);

  const combinedUrl = canvas.toDataURL('image/jpeg', 0.92);

  const samePage =
    !!sceneA.sourcePageUrl &&
    sceneA.sourcePageUrl === sceneB.sourcePageUrl &&
    typeof sceneA.sliceTop === 'number' &&
    typeof sceneB.sliceBottom === 'number';
  const mergedPageUrls = Array.from(
    new Set([...(sceneA.sourcePageUrls || []), ...(sceneB.sourcePageUrls || [])])
  );

  return {
    ...sceneA,
    id: 'scene-' + Math.random().toString(36).substring(2, 9),
    imageUrl: combinedUrl,
    narration: `${sceneA.narration} ${sceneB.narration}`.trim(),
    duration: sceneA.duration + sceneB.duration,
    cameraMotion: 'zoom-in',
    transition: sceneA.transition,
    sfx: sceneA.sfx !== 'none' ? sceneA.sfx : sceneB.sfx,
    sliceTop: sceneA.sliceTop,
    sliceBottom: samePage ? sceneB.sliceBottom : sceneA.sliceBottom,
    sourcePageUrl: sceneA.sourcePageUrl || sceneB.sourcePageUrl,
    sourcePageUrls: mergedPageUrls.length ? mergedPageUrls : sceneA.sourcePageUrls,
    sourcePageOffsets: samePage ? sceneA.sourcePageOffsets : undefined
  };
}

/**
 * Auto-Slices a tall manhwa/webtoon vertical strip scene into individual cropped recap scenes.
 * Matches the format of professional YouTube recap channels.
 */
export async function autoSliceStripToRecapScenes(
  scene: RecapScene,
  targetPanelsCount?: number
): Promise<RecapScene[]> {
  try {
    const img = await loadImage(scene.imageUrl);
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;

    // If already a standard panel (not a tall strip), return as is
    if (height / width <= 1.25) {
      return [scene];
    }

    // Attempt intelligent sliceVerticalStrip first
    const slicedPanels = await sliceVerticalStrip(img, scene.originalImageUrl || scene.imageUrl);

    // If sliceVerticalStrip yielded multiple distinct panels
    if (slicedPanels.length > 1) {
      const words = (scene.narration || '').split(/\s+/).filter(Boolean);
      const wordsPerSlice = Math.max(1, Math.ceil(words.length / slicedPanels.length));

      return slicedPanels.map((p, idx) => {
        const sliceWords = words.slice(idx * wordsPerSlice, (idx + 1) * wordsPerSlice);
        const sliceNarration = sliceWords.length > 0 
          ? sliceWords.join(' ')
          : (idx === 0 ? scene.narration : '');

        return {
          ...scene,
          id: 'scene-' + Math.random().toString(36).substring(2, 9),
          panelId: p.id,
          imageUrl: p.proxiedUrl,
          // The slice is the panel now. Pointing these at the parent strip made
          // every slice of a strip send the same full image to vision, so the
          // model described them identically and eight of nine were dropped as
          // "identical to the previous panel".
          originalImageUrl: p.proxiedUrl,
          uncleanedImageUrl: p.proxiedUrl,
          fullStripSourceUrl: scene.fullStripSourceUrl || scene.originalImageUrl || scene.imageUrl,
          sourcePageUrl: p.sourcePageUrl || scene.sourcePageUrl,
          sourcePageUrls: p.sourcePageUrls || scene.sourcePageUrls,
          sourcePageOffsets: p.sourcePageOffsets || scene.sourcePageOffsets,
          sliceTop: p.sliceTop,
          sliceBottom: p.sliceBottom,
          narration: sliceNarration,
          duration: Math.max(3.5, Math.min(6.5, scene.duration / slicedPanels.length)),
          // Let the camera director choose per panel. Hard-coding pan-down on
          // every other slice made the whole recap dive downward.
          cameraMotion: 'auto' as any,
          // `auto` resolves to a beat-aware, non-repeating move at draw time.
          transition: 'auto' as any,
          isMarginsTrimmed: true,
          inkRatio: p.inkRatio,
          isNearBlank: p.isNearBlank
        };
      });
    }

    // Only divide blindly if the caller explicitly requested a specific target panel count
    if (targetPanelsCount && targetPanelsCount > 1) {
      const count = targetPanelsCount;
      const sliceHeight = Math.floor(height / count);
      const results: RecapScene[] = [];
      const words = (scene.narration || '').split(/\s+/).filter(Boolean);
      const wordsPerSlice = Math.max(1, Math.ceil(words.length / count));

      for (let i = 0; i < count; i++) {
        const startY = i * sliceHeight;
        const curH = (i === count - 1) ? (height - startY) : sliceHeight;

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = curH;
        const ctx = canvas.getContext('2d');
        if (!ctx) continue;

        ctx.drawImage(img, 0, startY, width, curH, 0, 0, width, curH);
        const trimmed = trimBorderGuttersDetailed(canvas);
        const cleanCanvas = trimmed.canvas;
        const dataUrl = cleanCanvas.toDataURL('image/jpeg', 0.94);
        const ink = measurePanelInk(cleanCanvas);
        const relativeTop = startY + (trimmed.bounds?.y ?? 0);
        const relativeBottom = startY + (trimmed.bounds ? trimmed.bounds.y + trimmed.bounds.height : curH);

        const sliceWords = words.slice(i * wordsPerSlice, (i + 1) * wordsPerSlice);
        const sliceNarration = sliceWords.length > 0 ? sliceWords.join(' ') : (i === 0 ? scene.narration : '');

        results.push({
          ...scene,
          id: 'scene-' + Math.random().toString(36).substring(2, 9),
          imageUrl: dataUrl,
          originalImageUrl: dataUrl,
          uncleanedImageUrl: dataUrl,
          fullStripSourceUrl: scene.fullStripSourceUrl || scene.originalImageUrl || scene.imageUrl,
          sliceTop: typeof scene.sliceTop === 'number' ? scene.sliceTop + relativeTop : undefined,
          sliceBottom: typeof scene.sliceTop === 'number' ? scene.sliceTop + relativeBottom : undefined,
          narration: sliceNarration,
          duration: Math.max(3.5, Math.min(6.5, scene.duration / count)),
          cameraMotion: 'auto' as any,
          // `auto` resolves to a beat-aware, non-repeating move at draw time.
          transition: 'auto' as any,
          isMarginsTrimmed: true,
          inkRatio: Math.round(ink.inkRatio * 1000) / 1000,
          isNearBlank: ink.isNearBlank
        });
      }

      return results.length > 0 ? results : [scene];
    }

    // If no gutters were detected and no explicit count was requested,
    // do NOT crop or slice! The scene continues to the bottom and should remain one full scene.
    return [scene];
  } catch (err) {
    console.warn('autoSliceStripToRecapScenes error:', err);
    return [scene];
  }
}

/**
 * Smart-crops a tall vertical strip scene to a clean 16:9 recap action shot
 * focused on character faces and dialogue in the upper-center focal area.
 */
export async function smartCropSceneToRecap16x9(
  scene: RecapScene,
  focalPercent = 0.35
): Promise<RecapScene> {
  try {
    const img = await loadImage(scene.imageUrl);
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;

    // Target 16:9 or 4:3 box
    const targetAspect = 16 / 9;
    const cropW = width;
    const cropH = Math.round(width / targetAspect);

    if (cropH >= height) {
      return scene; // Already fits
    }

    // Focus the 16:9 window on the densest band of artwork instead of the
    // geometric centre. A centre crop of a vertical panel puts the balloon in
    // frame and the character at the edge, which is what produced white cards.
    const startY = Math.max(
      0,
      Math.min(height - cropH, bestVerticalWindow(img, cropH) || 0)
    );

    const canvas = document.createElement('canvas');
    canvas.width = cropW;
    canvas.height = cropH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return scene;

    ctx.drawImage(img, 0, startY, cropW, cropH, 0, 0, cropW, cropH);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.94);

    return {
      ...scene,
      imageUrl: dataUrl,
      cameraMotion: 'zoom-in',
      isMarginsTrimmed: true
    };
  } catch (err) {
    console.warn('smartCropSceneToRecap16x9 error:', err);
    return scene;
  }
}

/**
 * Automatically scans the entire project and converts all tall, multi-panel strips
 * into individual cropped recap panels ONLY when genuine panel gutters exist.
 */
export async function autoSliceAllProjectStrips(
  scenes: RecapScene[],
  onProgress?: (processed: number, total: number) => void
): Promise<{ updatedScenes: RecapScene[]; slicedCount: number }> {
  const newScenes: RecapScene[] = [];
  let slicedCount = 0;

  for (let i = 0; i < scenes.length; i++) {
    const scene = scenes[i];
    onProgress?.(i + 1, scenes.length);

    try {
      const img = await loadImage(scene.imageUrl);
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;

      // Only inspect if image is a tall strip (h / w > 1.8)
      if (h / w > 1.8) {
        const slices = await autoSliceStripToRecapScenes(scene);
        if (slices.length > 1) {
          slicedCount++;
          newScenes.push(...slices);
          continue;
        }
      }
    } catch {
      // Keep original scene if loading fails
    }

    newScenes.push(scene);
  }

  // Give every panel a stable position. Sliced panels inherit the parent
  // scene's metadata, which used to leave all nine slices of one strip sharing
  // the same panelIndex: the script pass then matched them to a single narration
  // line (nine identical sentences) and the story budget's ordering collapsed.
  const ordered = newScenes.map((s, idx) => ({ ...s, sourceIndex: idx, panelIndex: idx }));

  return { updatedScenes: ordered, slicedCount };
}

/**
 * Enhanced cropping with focal point detection and cinematic composition preservation.
 * Uses OCR and visual description to identify important content areas.
 */
export async function smartCropToRecapPanel(
  imageUrl: string,
  options: {
    focalPoint?: { x: number; y: number };
    preserveTop?: boolean;  // Keep title/header
    preserveBottom?: boolean; // Keep dialogue/footer
    targetAspect?: number;   // Target aspect ratio (default 16:9)
  } = {}
): Promise<string> {
  const img = await loadImage(imageUrl);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  const targetAR = options.targetAspect || 16 / 9;

  const canvas = document.createElement('canvas');
  const cropW = w;
  const cropH = Math.round(w / targetAR);

  canvas.width = cropW;
  canvas.height = cropH;

  // Calculate crop position based on focal point and options
  let startY = 0;

  if (options.focalPoint) {
    // Center crop on focal point
    startY = Math.max(0, Math.min(h - cropH, Math.round(options.focalPoint.y - cropH / 2)));
  } else if (options.preserveTop && h > cropH) {
    // Prioritize top for title cards
    startY = 0;
  } else if (options.preserveBottom && h > cropH) {
    // Prioritize bottom for dialogue
    startY = Math.max(0, h - cropH);
  } else {
    // Default: the densest band of artwork, so a vertical panel is framed on
    // the character instead of on the balloon above them.
    startY = h > cropH ? bestVerticalWindow(img, cropH) : 0;
    if (startY + cropH > h) {
      startY = Math.max(0, h - cropH);
    }
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return imageUrl;

  ctx.drawImage(img, 0, startY, cropW, cropH, 0, 0, cropW, cropH);

  // Add slight border crop to avoid cut-off edges
  const borderCrop = 0.02; // 2% crop
  const borderWidth = Math.round(cropW * borderCrop);
  const finalCanvas = document.createElement('canvas');
  finalCanvas.width = cropW - borderWidth * 2;
  finalCanvas.height = cropH - borderWidth * 2;
  const finalCtx = finalCanvas.getContext('2d');

  if (finalCtx) {
    finalCtx.drawImage(canvas, borderWidth, borderWidth, cropW - borderWidth * 2, cropH - borderWidth * 2,
                       0, 0, finalCanvas.width, finalCanvas.height);
    return finalCanvas.toDataURL('image/jpeg', 0.92);
  }

  return canvas.toDataURL('image/jpeg', 0.92);
}

/**
 * Detects the optimal focal point (character faces, speech bubbles, action)
 * from visual description and OCR text to guide cropping.
 */
export function detectFocalPoint(
  visualDescription: string,
  ocrText: string,
  imgWidth: number,
  imgHeight: number
): { x: number; y: number } | null {
  const text = `${visualDescription} ${ocrText}`.toLowerCase();

  // Detect faces and key visual moments
  const isCharacterIntro = /\b(introduces|appears|walks|arrives|enters)\b/i.test(text);
  const isEmotional = /\b(surpris|shock|anger|sad|happy|fear|tears|smile)\b/i.test(text);
  const isAction = /\b(fight|attack|strikes|throws|jumps|flies)\b/i.test(text);
  const isDialogue = ocrText.length > 10;

  if (isCharacterIntro) {
    // Characters often appear in top third
    return { x: imgWidth * 0.5, y: imgHeight * 0.3 };
  }

  if (isEmotional) {
    // Emotional faces are often centered
    return { x: imgWidth * 0.5, y: imgHeight * 0.45 };
  }

  if (isAction) {
    // Action happens throughout, try middle
    return { x: imgWidth * 0.5, y: imgHeight * 0.5 };
  }

  if (isDialogue) {
    // Text bubbles are often near bottom of character faces
    return { x: imgWidth * 0.5, y: imgHeight * 0.4 };
  }

  // Default to center-top (follows rule of thirds for reading)
  return { x: imgWidth * 0.5, y: imgHeight * 0.25 };
}

/**
 * Enhanced scene slicing that preserves cinematic composition.
 */
export async function enhancedSliceVerticalStrip(
  img: HTMLImageElement,
  originalUrl: string,
  onProgress?: (current: number, total: number, message: string) => void
): Promise<ComicPanel[]> {
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;

  // Use existing slicing but enhance with composition awareness
  const basePanels = await sliceVerticalStrip(img, originalUrl);

  // Enhance each panel with smart cropping
  const enhancedPanels: ComicPanel[] = [];

  for (let i = 0; i < basePanels.length; i++) {
    onProgress?.(i + 1, basePanels.length, `Enhancing panel ${i + 1} composition...`);

    const panel = basePanels[i];
    const panelImg = await loadImage(panel.proxiedUrl);

    // Try to determine if panel needs cropping
    if (panelImg.naturalHeight / panelImg.naturalWidth > 1.8) {
      // Tall strip - apply smart crop
      const croppedDataUrl = await smartCropToRecapPanel(panel.proxiedUrl, {
        targetAspect: 16 / 9
      });
      panel.proxiedUrl = croppedDataUrl;
    }

    enhancedPanels.push(panel);
  }

  return enhancedPanels.length > 0 ? enhancedPanels : basePanels;
}

/**
 * Generates cinematic framing metadata for each scene.
 */
export function generateCinematicMetadata(scene: RecapScene): {
  cameraMotion: CameraMotion;
  transition: SceneTransition;
  zoomLevel: number;
  focalArea: 'face' | 'action' | 'environment' | 'dialogue' | 'title';
  pacing: 'quick' | 'medium' | 'slow';
} {
  const narration = scene.narration?.toLowerCase() || '';
  const ocr = scene.ocrText?.toLowerCase() || '';
  const visual = scene.visualDescription?.toLowerCase() || '';
  const textCombined = `${narration} ${ocr} ${visual}`;

  // Determine focal area
  let focalArea: 'face' | 'action' | 'environment' | 'dialogue' | 'title' = 'action';
  if (ocr.length > 15) focalArea = 'dialogue';
  if (textCombined.includes('face') || textCombined.includes('character')) focalArea = 'face';
  if (textCombined.includes('panorama') || textCombined.includes('view')) focalArea = 'environment';
  if (textCombined.includes('chapter') || textCombined.includes('title')) focalArea = 'title';

  // Determine pacing
  const isQuick = /\b(quick|fast|rapid|flash|burst)\b/i.test(textCombined);
  const isSlow = /\b(quiet|calm|slow|gentle)\b/i.test(textCombined);
  const pacing: 'quick' | 'medium' | 'slow' = isQuick ? 'quick' : (isSlow ? 'slow' : 'medium');

  // Determine zoom level (0.8-1.2 scale)
  let zoomLevel = 1.0;
  if (focalArea === 'face') zoomLevel = 1.15;
  if (focalArea === 'title') zoomLevel = 0.85;
  if (pacing === 'quick') zoomLevel = 1.1;

  return {
    cameraMotion: scene.cameraMotion || 'zoom-in',
    transition: scene.transition || 'cross-fade',
    zoomLevel,
    focalArea,
    pacing
  };
}

/**
 * Downsamples high-resolution panel images to lightweight JPEGs (~30-40KB)
 * Prevents network timeouts, payload-too-large errors, and speeds up local OCR and vision models.
 */
export async function downsampleImageForVision(imageUrl: string, maxDim = 800): Promise<string> {
  if (!imageUrl || !imageUrl.startsWith('data:image')) return imageUrl;
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const canvas = document.createElement('canvas');
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      const scale = Math.min(1.0, maxDim / Math.max(w, h));
      canvas.width = Math.max(32, Math.round(w * scale));
      canvas.height = Math.max(32, Math.round(h * scale));
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.75));
      } else {
        resolve(imageUrl);
      }
    };
    img.onerror = () => resolve(imageUrl);
    img.src = imageUrl;
  });
}

