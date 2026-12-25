/**
 * App-side near-duplicate detection.
 *
 * Text descriptions are a weak signal: the vision pass describes two frames of
 * the same punch with slightly different words, and both survive as separate
 * scenes. The images themselves do not lie, so this compares a 64-bit average
 * hash of the real crop and only drops a panel when BOTH the picture and the
 * text are near-identical. It never merges two panels into one scene; it only
 * removes the redundant copy.
 */

import { loadImage } from './panelSlicer';

export interface DedupeCandidate {
  imageUrl: string;
  ocrText?: string;
  visualDescription?: string;
}

const HASH_SIZE = 8;
/** Bits that may differ between two frames of the same shot. */
const HASH_DISTANCE_THRESHOLD = 5;

/** 64-bit average hash as a hex string, or null if the image cannot be read. */
export async function computeAverageHash(imageUrl: string): Promise<string | null> {
  if (!imageUrl) return null;
  try {
    const img = await loadImage(imageUrl);
    const canvas = document.createElement('canvas');
    canvas.width = HASH_SIZE;
    canvas.height = HASH_SIZE;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, HASH_SIZE, HASH_SIZE);
    const { data } = ctx.getImageData(0, 0, HASH_SIZE, HASH_SIZE);

    const gray: number[] = [];
    for (let i = 0; i < data.length; i += 4) {
      gray.push((data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000);
    }
    const avg = gray.reduce((sum, v) => sum + v, 0) / gray.length;

    let hash = '';
    for (let i = 0; i < gray.length; i += 4) {
      let nibble = 0;
      for (let bit = 0; bit < 4; bit++) {
        if (gray[i + bit] > avg) nibble |= 1 << (3 - bit);
      }
      hash += nibble.toString(16);
    }
    return hash;
  } catch {
    return null;
  }
}

export function hammingDistance(a: string, b: string): number {
  if (!a || !b || a.length !== b.length) return Infinity;
  let distance = 0;
  for (let i = 0; i < a.length; i++) {
    let xor = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (xor) {
      distance += xor & 1;
      xor >>= 1;
    }
  }
  return distance;
}

function normalizeText(value?: string): string {
  return (value || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function textSimilarity(a?: string, b?: string): number {
  const left = normalizeText(a);
  const right = normalizeText(b);
  if (!left && !right) return 1;
  if (!left || !right) return 0;
  const leftWords = new Set(left.split(' ').filter((w) => w.length > 2));
  const rightWords = new Set(right.split(' ').filter((w) => w.length > 2));
  if (leftWords.size === 0 || rightWords.size === 0) return left === right ? 1 : 0;
  let shared = 0;
  for (const word of leftWords) if (rightWords.has(word)) shared++;
  return shared / Math.max(leftWords.size, rightWords.size);
}

export interface DedupeResult {
  /** Indices (into the input array) that should be removed. */
  duplicateIndices: number[];
  /** Non-fatal issues: unreadable images, etc. */
  warnings: string[];
}

/**
 * Flags a panel as a near-duplicate only when it matches the previous kept
 * panel (or the one before it) on both picture and text. Dialogue always wins:
 * two frames of the same shot with different speech are two beats.
 */
export async function findNearDuplicatePanels(
  panels: DedupeCandidate[],
  options: { maxDistance?: number; lookback?: number } = {}
): Promise<DedupeResult> {
  const maxDistance = options.maxDistance ?? HASH_DISTANCE_THRESHOLD;
  const lookback = options.lookback ?? 2;

  const hashes: Array<string | null> = await Promise.all(
    panels.map((panel) => computeAverageHash(panel.imageUrl))
  );

  const duplicateIndices: number[] = [];
  const warnings: string[] = [];
  let lastKept = -1;

  for (let i = 0; i < panels.length; i++) {
    const hash = hashes[i];
    if (!hash) {
      warnings.push(`Panel ${i + 1}: image could not be hashed; kept.`);
      lastKept = i;
      continue;
    }

    let isDuplicate = false;
    let compared = 0;
    for (let j = lastKept; j >= 0 && compared < lookback; j--) {
      const previous = hashes[j];
      if (!previous) continue;
      compared++;

      const distance = hammingDistance(hash, previous);
      if (distance > maxDistance) continue;

      const dialogueA = normalizeText(panels[i].ocrText);
      const dialogueB = normalizeText(panels[j].ocrText);
      if (dialogueA !== dialogueB) continue;

      const visualSimilarity = textSimilarity(
        panels[i].visualDescription,
        panels[j].visualDescription
      );
      if (visualSimilarity >= 0.6) {
        isDuplicate = true;
        break;
      }
    }

    if (isDuplicate) {
      duplicateIndices.push(i);
    } else {
      lastKept = i;
    }
  }

  return { duplicateIndices, warnings };
}
