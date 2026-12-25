/**
 * Speech bubble cleaner & art-band crop tests (pure RGBA cores).
 *
 * Locks in the visual-cleanup rules:
 *   - enclosed bubble lettering is filled with the bubble's own paper colour,
 *     leaving the bubble outline and outside artwork untouched;
 *   - bubbles that enclose warm artwork or clipped edge text are never erased;
 *     risky edge bubbles are cropped to their band instead (crop-to-bubble
 *     fallback), while tiny risky blobs never slice artwork;
 *   - art-band trim strips large non-artwork top/bottom bands, caps each side
 *     at 42% and keeps at least 40% of the panel height.
 *
 * Run: npx tsx verify_speech_cleaner.ts
 */
import assert from 'node:assert/strict';
import {
  cleanSpeechBubblesInRgba,
  computeBubbleBandCrop,
  computeArtBandTrim
} from './src/utils/speechBubbleCleaner';

type RGB = [number, number, number];

const BG: RGB = [120, 140, 160];
const WHITE: RGB = [255, 255, 255];
const INK: RGB = [20, 20, 20];
/** Warm skin-like colour (lum ~147, r-b = 100): counts as warm artwork. */
const WARM: RGB = [200, 130, 100];

let passed = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}`);
    throw err;
  }
}

function makePanel(width: number, height: number, fill: RGB = BG): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = fill[0];
    data[i * 4 + 1] = fill[1];
    data[i * 4 + 2] = fill[2];
    data[i * 4 + 3] = 255;
  }
  return data;
}

function fillRect(
  data: Uint8ClampedArray,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rgb: RGB
) {
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const p = (y * width + x) * 4;
      data[p] = rgb[0];
      data[p + 1] = rgb[1];
      data[p + 2] = rgb[2];
      data[p + 3] = 255;
    }
  }
}

function pixel(data: Uint8ClampedArray, width: number, x: number, y: number): RGB {
  const p = (y * width + x) * 4;
  return [data[p], data[p + 1], data[p + 2]];
}

console.log('speech bubble blanking');
check('enclosed bubble lettering is filled with the bubble paper colour', () => {
  const W = 400;
  const H = 600;
  const data = makePanel(W, H);
  fillRect(data, W, 80, 80, 320, 260, INK); // bubble outline
  fillRect(data, W, 84, 84, 316, 256, WHITE); // bubble paper
  fillRect(data, W, 120, 140, 126, 200, INK); // letter stroke 1
  fillRect(data, W, 150, 140, 156, 200, INK); // letter stroke 2

  const diag = cleanSpeechBubblesInRgba(data, W, H);
  assert.equal(diag.bubblesDetected, 1);
  assert.equal(diag.bubblesCleaned, 1);
  assert.equal(diag.bubblesSkipped, 0);
  assert.equal(diag.pixelsCleaned, 2 * 7 * 61);
  assert.equal(diag.residualRisk, false);
  assert.deepEqual(pixel(data, W, 123, 170), WHITE);
  assert.deepEqual(pixel(data, W, 153, 170), WHITE);
  assert.deepEqual(pixel(data, W, 80, 170), INK); // outline untouched
  assert.deepEqual(pixel(data, W, 10, 10), BG); // outside artwork untouched
});

check('page background touching the frame is never treated as a bubble', () => {
  const W = 400;
  const H = 600;
  const data = makePanel(W, H, WHITE);
  fillRect(data, W, 120, 140, 126, 200, INK);
  const diag = cleanSpeechBubblesInRgba(data, W, H);
  assert.equal(diag.bubblesCleaned, 0);
  assert.equal(diag.pixelsCleaned, 0);
  assert.deepEqual(pixel(data, W, 123, 170), INK);
});

check('an art window framed by white is skipped as holes_too_large', () => {
  const W = 400;
  const H = 600;
  const data = makePanel(W, H);
  // Paper ring ~53% of the box (passes the extent filter) but non-paper is
  // ~47% of it (> 35% hole limit): an art window, not a text bubble.
  fillRect(data, W, 80, 80, 320, 260, WHITE);
  fillRect(data, W, 95, 110, 295, 210, WARM);
  const diag = cleanSpeechBubblesInRgba(data, W, H);
  assert.equal(diag.bubblesCleaned, 0);
  assert.equal(diag.riskyBoxes.length, 0);
  assert.equal(diag.regions[0].reason, 'holes_too_large');
  assert.equal(computeBubbleBandCrop(diag).applied, false);
  assert.deepEqual(pixel(data, W, 200, 160), WARM);
});

check('a bubble enclosing warm artwork is refused, not erased, and flagged risky', () => {
  const W = 400;
  const H = 600;
  const data = makePanel(W, H);
  fillRect(data, W, 80, 0, 320, 200, WHITE); // top-edge bubble paper
  fillRect(data, W, 180, 90, 220, 130, WARM); // 41x41 warm artwork inside
  const diag = cleanSpeechBubblesInRgba(data, W, H);
  assert.equal(diag.bubblesCleaned, 0);
  assert.equal(diag.bubblesSkipped, 1);
  assert.equal(diag.regions[0].reason, 'risky_artwork');
  assert.equal(diag.residualRisk, true);
  assert.equal(diag.riskyBoxes.length, 1);
  assert.equal(diag.pixelsCleaned, 0);
  assert.deepEqual(pixel(data, W, 200, 110), WARM);
  assert.deepEqual(pixel(data, W, 10, 10), BG);
});

console.log('crop-to-bubble fallback');
check('a risky top-edge bubble band is cropped off instead of left on screen', () => {
  const W = 400;
  const H = 600;
  const data = makePanel(W, H);
  fillRect(data, W, 80, 0, 320, 200, WHITE);
  fillRect(data, W, 180, 90, 220, 130, WARM);
  const diag = cleanSpeechBubblesInRgba(data, W, H);
  const fb = computeBubbleBandCrop(diag);
  assert.equal(fb.applied, true);
  assert.equal(fb.top, 200 + 1 + 5); // bubble bottom + 1 + margin
  assert.equal(fb.bottom, H);
});

check('clipped edge lettering is flagged and its bubble band cropped', () => {
  const W = 400;
  const H = 600;
  const data = makePanel(W, H);
  fillRect(data, W, 80, 0, 320, 220, WHITE);
  fillRect(data, W, 120, 0, 126, 5, INK); // clipped by top edge (border-connected)
  fillRect(data, W, 150, 0, 156, 5, INK);
  fillRect(data, W, 180, 0, 186, 5, INK);
  fillRect(data, W, 140, 100, 146, 140, INK); // enclosed lettering to clean

  const diag = cleanSpeechBubblesInRgba(data, W, H);
  assert.equal(diag.bubblesCleaned, 1);
  assert.equal(diag.residualRisk, true);
  assert.equal(diag.riskyBoxes.length, 1);
  assert.equal(diag.regions[0].residualDark, 3 * 7 * 6);
  assert.deepEqual(pixel(data, W, 143, 120), WHITE); // enclosed text blanked
  assert.deepEqual(pixel(data, W, 123, 2), INK); // clipped text left for the crop

  const fb = computeBubbleBandCrop(diag);
  assert.equal(fb.applied, true);
  assert.equal(fb.top, 220 + 1 + 5);
  assert.equal(fb.bottom, H);
});

check('a tiny risky blob never triggers a bubble-band crop', () => {
  const W = 400;
  const H = 600;
  const data = makePanel(W, H);
  fillRect(data, W, 10, 10, 59, 67, WHITE); // 50x58 = 2900 px < 1.5% of panel
  fillRect(data, W, 26, 30, 41, 45, WARM); // 16x16 warm pixels
  const diag = cleanSpeechBubblesInRgba(data, W, H);
  assert.equal(diag.bubblesSkipped, 1);
  assert.equal(diag.riskyBoxes.length, 1);
  const fb = computeBubbleBandCrop(diag);
  assert.equal(fb.applied, false);
  assert.deepEqual([fb.top, fb.bottom], [0, H]);
});

check('risky bubbles at both edges crop both bands and keep >= 40% height', () => {
  const W = 400;
  const H = 600;
  const data = makePanel(W, H);
  fillRect(data, W, 80, 0, 320, 100, WHITE);
  fillRect(data, W, 180, 30, 220, 70, WARM);
  fillRect(data, W, 80, 500, 320, 599, WHITE);
  fillRect(data, W, 180, 530, 220, 570, WARM);
  const diag = cleanSpeechBubblesInRgba(data, W, H);
  assert.equal(diag.bubblesSkipped, 2);
  const fb = computeBubbleBandCrop(diag);
  assert.equal(fb.applied, true);
  assert.equal(fb.top, 100 + 1 + 5);
  assert.equal(fb.bottom, 500 - 5);
  assert.ok(fb.bottom - fb.top >= 0.4 * H);
});

check('no risky boxes means no crop', () => {
  const W = 400;
  const H = 600;
  const data = makePanel(W, H);
  const diag = cleanSpeechBubblesInRgba(data, W, H);
  const fb = computeBubbleBandCrop(diag);
  assert.equal(fb.applied, false);
  assert.deepEqual([fb.top, fb.bottom], [0, H]);
});

console.log('art-band trim');
check('large top and bottom non-artwork bands are trimmed with a safety margin', () => {
  const W = 400;
  const H = 600;
  const data = makePanel(W, H);
  fillRect(data, W, 0, 0, W - 1, 99, WHITE);
  fillRect(data, W, 0, 500, W - 1, H - 1, WHITE);
  const tr = computeArtBandTrim(data, W, H);
  assert.equal(tr.trimmed, true);
  assert.ok(tr.top >= 90 && tr.top <= 100, `top=${tr.top}`);
  assert.ok(tr.bottom >= 500 && tr.bottom <= 510, `bottom=${tr.bottom}`);
  assert.ok(tr.top < 100 && tr.bottom > 500, 'safety margin kept');
});

check('art-band trim never removes more than 42% from a single side', () => {
  const W = 400;
  const H = 600;
  const data = makePanel(W, H);
  fillRect(data, W, 0, 0, W - 1, 499, WHITE); // art only in the bottom 100 rows
  const tr = computeArtBandTrim(data, W, H);
  assert.equal(tr.trimmed, false);
  assert.deepEqual([tr.top, tr.bottom], [0, H]);
});

check('art-band trim keeps the frame when the art band would be too small', () => {
  const W = 400;
  const H = 600;
  const data = makePanel(W, H);
  fillRect(data, W, 0, 0, W - 1, 259, WHITE);
  fillRect(data, W, 0, 341, W - 1, H - 1, WHITE); // art only in rows 260..340
  const tr = computeArtBandTrim(data, W, H);
  assert.equal(tr.trimmed, false);
  assert.deepEqual([tr.top, tr.bottom], [0, H]);
});

check('one violating side is kept while the other side still trims', () => {
  const W = 400;
  const H = 600;
  const data = makePanel(W, H);
  fillRect(data, W, 0, 0, W - 1, 299, WHITE); // 300 white rows (> 42%)
  fillRect(data, W, 0, 460, W - 1, H - 1, WHITE); // bottom 140 white rows
  const tr = computeArtBandTrim(data, W, H);
  assert.equal(tr.trimmed, true);
  assert.equal(tr.top, 0);
  assert.ok(tr.bottom >= 460 && tr.bottom <= 470, `bottom=${tr.bottom}`);
});

check('uniform artwork and blank frames are left untouched', () => {
  const art = makePanel(400, 600);
  const trArt = computeArtBandTrim(art, 400, 600);
  assert.equal(trArt.trimmed, false);
  assert.deepEqual([trArt.top, trArt.bottom], [0, 600]);

  const blank = makePanel(400, 600, WHITE);
  const trBlank = computeArtBandTrim(blank, 400, 600);
  assert.equal(trBlank.trimmed, false);
  assert.deepEqual([trBlank.top, trBlank.bottom], [0, 600]);
});

console.log(`\n${passed} speech-cleaner checks passed.`);
