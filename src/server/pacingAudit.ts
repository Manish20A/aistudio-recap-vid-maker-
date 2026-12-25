/**
 * Runtime and rhythm audit for the finished narration.
 *
 * Phase 4 quality pass. Two questions the writer cannot answer about its own
 * output:
 *
 *   runtime  - does the finished script fill the requested chapter length?
 *   rhythm   - does every line start the same way, or run long enough to be a
 *              mouthful for the narrator?
 *
 * Both are measured, not rewritten. Cutting a line for length or reconstructing
 * a sentence to vary an opening would trade story for style, so the default is a
 * report plus Step 4 warnings. The operator can lower the target, regenerate, or
 * fix a specific line.
 *
 * Deterministic and cheap, so it can run on every script. Never fatal.
 */
import { splitSentences } from './scriptVerification.js';

export interface PacingSceneInput {
  narration: string;
  /** Runtime estimate already assigned to the scene, when one exists. */
  estimatedSeconds?: number;
}

export interface PacingParams {
  scenes: PacingSceneInput[];
  /** Narration speed used by the pipeline (words per second). */
  wordsPerSecond: number;
  /** Requested chapter runtime in seconds. */
  targetSeconds: number;
  /** Share of the target that still counts as on-target. Default 0.1. */
  tolerance?: number;
  /** Maximum warnings returned. Default 4. */
  maxWarnings?: number;
}

export type PacingStatus = 'on-target' | 'short' | 'long';

export interface PacingOpening {
  /** First word of the sentence, lowercased. */
  word: string;
  count: number;
}

export interface PacingReport {
  scenes: number;
  words: number;
  sentences: number;
  averageWords: number;
  /** Sentences shorter than five words. */
  shortSentences: number;
  /** Sentences longer than twenty words (the writer's hard cap). */
  longSentences: number;
  /** Words at the requested pace, excluding holds. */
  speechSeconds: number;
  /** Sum of the per-scene runtime estimates. */
  projectedSeconds: number;
  targetSeconds: number;
  /** projectedSeconds - targetSeconds. Negative means the script is short. */
  driftSeconds: number;
  driftPercent: number;
  status: PacingStatus;
  /** Most common sentence-opening words, strongest first. */
  repeatedOpenings: PacingOpening[];
  /** Longest run of consecutive sentences that open with the same word. */
  longestOpeningRun: number;
  /** The word behind `longestOpeningRun`, empty when there was no sentence. */
  longestOpeningRunWord: string;
  warnings: string[];
}

const DEFAULT_TOLERANCE = 0.1;
const DEFAULT_MAX_WARNINGS = 4;
const SHORT_SENTENCE_WORDS = 5;
const LONG_SENTENCE_WORDS = 20;

function wordsOf(text: string): string[] {
  return (text || '').trim().split(/\s+/).filter(Boolean);
}

function openingWord(sentence: string): string {
  const match = sentence.match(/[A-Za-z][A-Za-z'’-]*/);
  return match ? match[0].toLowerCase() : '';
}

export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

/**
 * Compare the finished narration with the requested runtime and report rhythm
 * problems. The report never edits the script.
 */
export function auditPacing(params: PacingParams): PacingReport {
  const scenes = params.scenes || [];
  const wordsPerSecond = Number.isFinite(params.wordsPerSecond) && params.wordsPerSecond > 0
    ? params.wordsPerSecond
    : 160 / 60;
  const targetSeconds = Number.isFinite(params.targetSeconds) && params.targetSeconds > 0
    ? params.targetSeconds
    : 0;
  const tolerance = Math.max(0, params.tolerance ?? DEFAULT_TOLERANCE);
  const maxWarnings = Math.max(0, params.maxWarnings ?? DEFAULT_MAX_WARNINGS);

  let words = 0;
  let sentenceCount = 0;
  let shortSentences = 0;
  let longSentences = 0;
  let projectedSeconds = 0;
  const openings = new Map<string, number>();

  let longestOpeningRun = 0;
  let longestOpeningRunWord = '';
  let currentRun = 0;
  let previousOpening = '';

  for (const scene of scenes) {
    const sentenceWords = wordsOf(scene.narration);
    const sceneWords = sentenceWords.length;
    words += sceneWords;

    const speech = sceneWords / wordsPerSecond;
    const estimate = Number.isFinite(scene.estimatedSeconds) && (scene.estimatedSeconds as number) > 0
      ? (scene.estimatedSeconds as number)
      : Math.max(2.2, speech);
    projectedSeconds += Math.max(estimate, speech);

    const sentences = splitSentences(scene.narration);
    for (const sentence of sentences) {
      const count = wordsOf(sentence).length;
      if (count === 0) continue;
      sentenceCount += 1;
      if (count < SHORT_SENTENCE_WORDS) shortSentences += 1;
      if (count > LONG_SENTENCE_WORDS) longSentences += 1;

      const opening = openingWord(sentence);
      if (!opening) continue;
      openings.set(opening, (openings.get(opening) || 0) + 1);
      if (opening === previousOpening) {
        currentRun += 1;
      } else {
        previousOpening = opening;
        currentRun = 1;
      }
      if (currentRun > longestOpeningRun) {
        longestOpeningRun = currentRun;
        longestOpeningRunWord = opening;
      }
    }
  }

  const repeatedOpenings = Array.from(openings.entries())
    .map(([word, count]) => ({ word, count }))
    .filter((entry) => entry.count >= 2)
    .sort((a, b) => b.count - a.count || a.word.localeCompare(b.word))
    .slice(0, 6);

  const speechSeconds = words / wordsPerSecond;
  const driftSeconds = projectedSeconds - targetSeconds;
  const driftPercent = targetSeconds > 0
    ? Math.round((driftSeconds / targetSeconds) * 100)
    : 0;
  const status: PacingStatus = targetSeconds === 0 || Math.abs(driftSeconds) <= targetSeconds * tolerance
    ? 'on-target'
    : driftSeconds < 0
      ? 'short'
      : 'long';

  const warnings: string[] = [];
  if (status === 'long') {
    warnings.push(
      `Projected runtime ${formatClock(projectedSeconds)} is ${formatClock(driftSeconds)} over the ` +
      `${formatClock(targetSeconds)} target (${driftPercent}%). Raise the target or tighten the scene budget.`
    );
  } else if (status === 'short') {
    warnings.push(
      `Projected runtime ${formatClock(projectedSeconds)} is ${formatClock(-driftSeconds)} under the ` +
      `${formatClock(targetSeconds)} target (${Math.abs(driftPercent)}%). Lower the target or keep more panels.`
    );
  }

  if (longSentences > 0) {
    warnings.push(
      `${longSentences} sentence(s) run past ${LONG_SENTENCE_WORDS} words; the writer's hard cap is ${LONG_SENTENCE_WORDS}.`
    );
  }

  if (longestOpeningRun >= 3) {
    warnings.push(
      `${longestOpeningRun} consecutive sentences open with "${longestOpeningRunWord}"; vary the opening.`
    );
  }

  const repeatedThreshold = Math.max(4, Math.ceil(sentenceCount * 0.12));
  const worst = repeatedOpenings.find((entry) => entry.count >= repeatedThreshold);
  // The run warning already covers the word when the same opening repeats back
  // to back; a separate frequency warning would only duplicate it.
  if (worst && !(longestOpeningRun >= 3 && worst.word === longestOpeningRunWord)) {
    warnings.push(
      `"${worst.word}" opens ${worst.count} of ${sentenceCount} sentences; vary the subject or structure.`
    );
  }

  return {
    scenes: scenes.length,
    words,
    sentences: sentenceCount,
    averageWords: sentenceCount > 0 ? Math.round((words / sentenceCount) * 10) / 10 : 0,
    shortSentences,
    longSentences,
    speechSeconds: Math.round(speechSeconds * 10) / 10,
    projectedSeconds: Math.round(projectedSeconds * 10) / 10,
    targetSeconds,
    driftSeconds: Math.round(driftSeconds * 10) / 10,
    driftPercent,
    status,
    repeatedOpenings,
    longestOpeningRun,
    longestOpeningRunWord,
    warnings: warnings.slice(0, maxWarnings)
  };
}
