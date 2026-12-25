/**
 * Five-chapter quality benchmark.
 *
 * Phase 4 asks for a repeated, comparable read on a finished recap. This module
 * turns the pipeline's own artifacts into eight 0-100 scores:
 *
 *   visual        - does each line share a concrete element with its panel?
 *   chronological - surviving temporal leaks and out-of-order panels
 *   character     - character-reference flags (pronoun/handle/grounding)
 *   dialogue       - dialogue-bearing panels that ended up without a line
 *   context        - reconstructed events and must-include beats that survived
 *   naturalness    - long sentences, repeated openings, same-opening runs
 *   repetition     - duplicate scene lines and repeated stock phrases
 *   coverage       - narrated scenes against the budget target
 *
 * It is deterministic and takes only the result objects the pipeline already
 * produces, so two runs or two chapters can be compared without a model call.
 * It never edits the script.
 */
import type { CharacterReferenceReport } from '../types/recap.js';
import { auditPacing, type PacingReport } from './pacingAudit.js';
import { isGroundedInPanel } from './scriptDoctor.js';
import type { StoryReconstruction } from './storyReconstruction.js';
import { auditBeatCoverage, type BeatCoverageReport, type StoryBeatPlan } from './storyBeats.js';
import type { ScriptVerificationReport } from './scriptVerification.js';

export type BenchmarkDimension =
  | 'visual'
  | 'chronological'
  | 'character'
  | 'dialogue'
  | 'context'
  | 'naturalness'
  | 'repetition'
  | 'coverage';

export interface BenchmarkScene {
  panelIndex: number;
  narration: string;
  visualDescription?: string;
  ocrText?: string;
  characters?: string[];
}

export interface ScriptBenchmarkParams {
  scenes: BenchmarkScene[];
  reconstruction?: StoryReconstruction;
  storyBeats?: StoryBeatPlan;
  verification?: ScriptVerificationReport;
  beatCoverage?: BeatCoverageReport;
  characterReferenceReport?: CharacterReferenceReport;
  pacing?: PacingReport;
  /** Pipeline coverage summary, when the caller has it. */
  coverage?: {
    panels?: number;
    budgetTarget?: number;
    scriptWarnings?: string[];
  };
  /** Fallback warning list when `coverage.scriptWarnings` is absent. */
  scriptWarnings?: string[];
  genre?: string;
}

export interface BenchmarkScore {
  /** 0-100. */
  score: number;
  detail: string;
}

export interface ScriptBenchmarkReport {
  genre?: string;
  scenes: number;
  narratedScenes: number;
  overall: number;
  grade: 'A' | 'B' | 'C' | 'D' | 'F';
  scores: Record<BenchmarkDimension, BenchmarkScore>;
}

export interface BenchmarkAggregate {
  chapters: number;
  overall: number;
  grade: ScriptBenchmarkReport['grade'];
  /** Mean of each dimension across chapters, 0-100. */
  scores: Record<BenchmarkDimension, number>;
  weakest: BenchmarkDimension | null;
  strongest: BenchmarkDimension | null;
  byGenre: Array<{
    genre: string;
    chapters: number;
    overall: number;
    grade: ScriptBenchmarkReport['grade'];
  }>;
}

const WEIGHTS: Record<BenchmarkDimension, number> = {
  visual: 0.15,
  chronological: 0.15,
  character: 0.1,
  dialogue: 0.1,
  context: 0.2,
  naturalness: 0.1,
  repetition: 0.1,
  coverage: 0.1
};

const REPEAT_STOP = new Set([
  'the', 'and', 'but', 'for', 'not', 'with', 'from', 'into', 'onto', 'over',
  'under', 'after', 'before', 'then', 'than', 'they', 'them', 'their', 'there',
  'these', 'those', 'have', 'has', 'had', 'been', 'being', 'were', 'was', 'are',
  'will', 'would', 'could', 'should', 'about', 'while', 'when', 'where', 'what',
  'which', 'who', 'whom', 'your', 'yours', 'its', 'our', 'ours', 'him', 'her',
  'she', 'you', 'this', 'that', 'just', 'like', 'even', 'still', 'also', 'very',
  'much', 'more', 'most', 'some', 'such', 'only', 'own', 'same', 'too', 'can',
  'may', 'might', 'must', 'does', 'did', 'doing', 'done', 'get', 'got', 'gets'
]);

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function expandRange(range: [number, number]): number[] {
  const out: number[] = [];
  for (let i = Math.min(range[0], range[1]); i <= Math.max(range[0], range[1]); i++) out.push(i);
  return out;
}

function contentTokens(text: string): Set<string> {
  return new Set(
    (text || '')
      .toLowerCase()
      .replace(/[^a-z0-9 ]+/g, ' ')
      .split(/\s+/)
      .filter((word) => word.length >= 3 && !REPEAT_STOP.has(word))
  );
}

function hasDialogueText(text?: string): boolean {
  return (text || '').trim().split(/\s+/).filter(Boolean).length >= 3;
}

function countDuplicateScenes(scenes: BenchmarkScene[]): number {
  const seen: Set<string>[] = [];
  let duplicates = 0;
  for (const scene of scenes) {
    const tokens = contentTokens(scene.narration);
    if (tokens.size < 4) continue;
    const duplicate = seen.slice(-10).some((prior) => {
      let shared = 0;
      for (const token of tokens) if (prior.has(token)) shared += 1;
      return shared / Math.min(tokens.size, prior.size) >= 0.8;
    });
    if (duplicate) duplicates += 1;
    seen.push(tokens);
  }
  return duplicates;
}

function gradeFor(score: number): ScriptBenchmarkReport['grade'] {
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 60) return 'D';
  return 'F';
}

/**
 * Score a finished script on the eight benchmark dimensions.
 */
export function scoreScript(params: ScriptBenchmarkParams): ScriptBenchmarkReport {
  const scenes = params.scenes || [];
  const narratedScenes = scenes.filter((scene) => (scene.narration || '').trim().length > 0);
  const narratedPanels = new Set(narratedScenes.map((scene) => scene.panelIndex));
  const empty = narratedScenes.length === 0;

  // --- visual ---------------------------------------------------------------
  const evidenceScenes = narratedScenes.filter((scene) =>
    (scene.visualDescription || '').trim().length > 0 ||
    (scene.ocrText || '').trim().length > 0 ||
    (scene.characters || []).length > 0
  );
  const groundedScenes = evidenceScenes.filter((scene) =>
    isGroundedInPanel(
      scene.narration,
      {
        visual: scene.visualDescription,
        ocr: scene.ocrText,
        characters: scene.characters
      },
      { requireEvidence: true }
    )
  );
  const visualDetail = empty
    ? 'no narrated scenes'
    : evidenceScenes.length === 0
      ? 'no panel evidence to check'
      : `${groundedScenes.length}/${evidenceScenes.length} line(s) grounded`;
  const visualScore = empty
    ? 0
    : evidenceScenes.length === 0
      ? 0
      : clampScore((groundedScenes.length / evidenceScenes.length) * 100);

  // --- chronological --------------------------------------------------------
  const survivingLeaks = Math.max(
    0,
    (params.verification?.temporalLeaks ?? 0) - (params.verification?.repaired ?? 0)
  );
  let orderBreaks = 0;
  for (let i = 1; i < narratedScenes.length; i++) {
    if (narratedScenes[i].panelIndex <= narratedScenes[i - 1].panelIndex) orderBreaks += 1;
  }
  const chronologicalScore = empty
    ? 0
    : clampScore(100 - survivingLeaks * 20 - orderBreaks * 10);

  // --- character ------------------------------------------------------------
  const characterFlags = params.characterReferenceReport?.flags.length ?? 0;
  const characterScore = empty ? 0 : clampScore(100 - characterFlags * 5);

  // --- dialogue -------------------------------------------------------------
  const dialogueScenes = scenes.filter((scene) => hasDialogueText(scene.ocrText));
  const voicedDialogue = dialogueScenes.filter((scene) => (scene.narration || '').trim().length > 0);
  const dialogueScore = empty
    ? 0
    : dialogueScenes.length === 0
      ? 100
      : clampScore((voicedDialogue.length / dialogueScenes.length) * 100);

  // --- context --------------------------------------------------------------
  // An unconfirmed event is deliberately optional: the treatment is told to
  // prefer omitting it, so not narrating it must not lower the score.
  const events = (params.reconstruction?.events ?? []).filter((event) => event.confirmed !== false);
  const coveredEvents = events.filter((event) =>
    expandRange(event.panelRange).some((panel) => narratedPanels.has(panel))
  ).length;
  const beatReport = params.beatCoverage ?? (
    params.storyBeats ? auditBeatCoverage(params.storyBeats, narratedPanels) : undefined
  );
  const contextParts: number[] = [];
  if (events.length > 0) contextParts.push((coveredEvents / events.length) * 100);
  if (beatReport && beatReport.mustIncludeBeats > 0) {
    contextParts.push((beatReport.coveredBeats / beatReport.mustIncludeBeats) * 100);
  }
  const contextScore = empty
    ? 0
    : contextParts.length === 0
      ? 100
      : clampScore(contextParts.reduce((sum, part) => sum + part, 0) / contextParts.length);
  const contextDetail = [
    events.length > 0 ? `events ${coveredEvents}/${events.length}` : '',
    beatReport && beatReport.mustIncludeBeats > 0
      ? `must-include beats ${beatReport.coveredBeats}/${beatReport.mustIncludeBeats}`
      : ''
  ].filter(Boolean).join(', ') || 'no timeline or beats';

  // --- naturalness ----------------------------------------------------------
  const rhythm = params.pacing ?? auditPacing({
    scenes: scenes.map((scene) => ({ narration: scene.narration || '' })),
    wordsPerSecond: 160 / 60,
    targetSeconds: 0
  });
  let naturalness = 100;
  naturalness -= Math.min(30, rhythm.longSentences * 3);
  if (rhythm.longestOpeningRun >= 3) {
    naturalness -= Math.min(20, (rhythm.longestOpeningRun - 2) * 5);
  }
  const repeatThreshold = Math.max(4, Math.ceil(rhythm.sentences * 0.12));
  const worstOpening = rhythm.repeatedOpenings.find((entry) => entry.count >= repeatThreshold);
  if (
    worstOpening &&
    !(rhythm.longestOpeningRun >= 3 && worstOpening.word === rhythm.longestOpeningRunWord)
  ) {
    naturalness -= 10;
  }
  const naturalnessScore = empty || rhythm.sentences === 0 ? 0 : clampScore(naturalness);

  // --- repetition -----------------------------------------------------------
  const warnings = Array.from(new Set(params.scriptWarnings ?? params.coverage?.scriptWarnings ?? []));
  const cappedStock = warnings.filter((warning) => /capped a repeated stock phrase/i.test(warning)).length;
  const repeatedSceneWarnings = warnings.filter((warning) => /repeated scene/i.test(warning)).length;
  const duplicateLines = countDuplicateScenes(narratedScenes);
  const repetitionScore = empty
    ? 0
    : clampScore(
        100 -
        Math.min(60, duplicateLines * 20) -
        Math.min(20, cappedStock * 5) -
        Math.min(20, repeatedSceneWarnings * 10)
      );

  // --- coverage -------------------------------------------------------------
  const budgetTarget = params.coverage?.budgetTarget;
  const coverageScore = empty
    ? 0
    : budgetTarget && budgetTarget > 0
      ? clampScore((narratedScenes.length / budgetTarget) * 100)
      : 100;

  const scores: Record<BenchmarkDimension, BenchmarkScore> = {
    visual: { score: visualScore, detail: visualDetail },
    chronological: {
      score: chronologicalScore,
      detail: `${survivingLeaks} surviving temporal leak(s), ${orderBreaks} order break(s)`
    },
    character: {
      score: characterScore,
      detail: `${characterFlags} reference flag(s)`
    },
    dialogue: {
      score: dialogueScore,
      detail: `${voicedDialogue.length}/${dialogueScenes.length} dialogue panel(s) voiced`
    },
    context: { score: contextScore, detail: contextDetail },
    naturalness: {
      score: naturalnessScore,
      detail: `${rhythm.longSentences} long sentence(s), ${rhythm.sentences} sentence(s), longest same-opening run ${rhythm.longestOpeningRun}`
    },
    repetition: {
      score: repetitionScore,
      detail: `${duplicateLines} duplicate line(s), ${cappedStock} capped stock phrase(s), ${repeatedSceneWarnings} repeat warning(s)`
    },
    coverage: {
      score: coverageScore,
      detail: budgetTarget && budgetTarget > 0
        ? `${narratedScenes.length}/${budgetTarget} target scenes`
        : `${narratedScenes.length} narrated scene(s)`
    }
  };

  let overall = 0;
  for (const dimension of Object.keys(WEIGHTS) as BenchmarkDimension[]) {
    overall += scores[dimension].score * WEIGHTS[dimension];
  }
  if (empty) overall = 0;

  return {
    genre: params.genre,
    scenes: scenes.length,
    narratedScenes: narratedScenes.length,
    overall: clampScore(overall),
    grade: gradeFor(clampScore(overall)),
    scores
  };
}

const DIMENSIONS = Object.keys(WEIGHTS) as BenchmarkDimension[];

/**
 * Average several chapter reports into one five-chapter benchmark view.
 *
 * Genre labels are free text; reports without one are grouped under
 * `untitled`. The aggregate is a plain mean of the per-chapter scores, so one
 * weak chapter cannot be hidden by a strong one.
 */
export function aggregateBenchmarks(reports: ScriptBenchmarkReport[]): BenchmarkAggregate {
  const list = (reports || []).filter(Boolean);
  const scores = {} as Record<BenchmarkDimension, number>;
  for (const dimension of DIMENSIONS) scores[dimension] = 0;

  if (list.length === 0) {
    return {
      chapters: 0,
      overall: 0,
      grade: 'F',
      scores,
      weakest: null,
      strongest: null,
      byGenre: []
    };
  }

  for (const dimension of DIMENSIONS) {
    const total = list.reduce((sum, report) => sum + report.scores[dimension].score, 0);
    scores[dimension] = clampScore(total / list.length);
  }

  const overall = clampScore(
    list.reduce((sum, report) => sum + report.overall, 0) / list.length
  );
  const ranked = [...DIMENSIONS].sort((a, b) => scores[a] - scores[b]);

  const genreMap = new Map<string, { chapters: number; total: number }>();
  for (const report of list) {
    const genre = report.genre || 'untitled';
    const entry = genreMap.get(genre) || { chapters: 0, total: 0 };
    entry.chapters += 1;
    entry.total += report.overall;
    genreMap.set(genre, entry);
  }
  const byGenre = Array.from(genreMap.entries())
    .map(([genre, entry]) => {
      const genreOverall = clampScore(entry.total / entry.chapters);
      return {
        genre,
        chapters: entry.chapters,
        overall: genreOverall,
        grade: gradeFor(genreOverall)
      };
    })
    .sort((a, b) => b.overall - a.overall || a.genre.localeCompare(b.genre));

  return {
    chapters: list.length,
    overall,
    grade: gradeFor(overall),
    scores,
    weakest: ranked[0] || null,
    strongest: ranked[ranked.length - 1] || null,
    byGenre
  };
}
