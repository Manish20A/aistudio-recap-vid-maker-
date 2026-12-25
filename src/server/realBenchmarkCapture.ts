/**
 * Real-chapter benchmark capture.
 *
 * `scoreScript()` is already deterministic, but its fixtures are synthetic. A
 * saved editor result (`validate_real_chapter.ts` output) plus the panel evidence
 * that produced it is enough to run the same eight dimensions on a real chapter
 * without paying for another provider pass.
 *
 * This module only builds the benchmark inputs and re-runs the deterministic
 * checks the pipeline runs (verifier + character-reference audit). It never
 * calls a provider and never edits narration.
 *
 * Caveat: a saved editor result is pre-doctor. Deterministic rewrite/grounding
 * has not been applied, so the visual score is a lower bound on the finished
 * script, not the final pipeline number.
 */
import { buildCharacterRegistry } from './characterNames.js';
import { auditCharacterReferences } from './characterReference.js';
import type { CastIdentity } from './castIdentity.js';
import {
  scoreScript,
  type BenchmarkScene,
  type ScriptBenchmarkParams,
  type ScriptBenchmarkReport
} from './scriptBenchmark.js';
import {
  verifyScript,
  type ScriptVerificationReport
} from './scriptVerification.js';
import type { StoryReconstruction } from './storyReconstruction.js';
import type {
  BeatPurpose,
  StoryBeat,
  StoryBeatPlan
} from './storyBeats.js';

export interface CapturedPanel {
  panelIndex: number;
  visual: string;
  ocr: string;
  characters: string[];
}

export interface CapturedCast {
  name?: string;
  role?: string;
  aliases?: string[];
  visualIdentifiers?: string[];
  allegiance?: string;
}

export interface CapturedBeat {
  panels?: number[];
  event?: string;
  change?: string;
  why?: string;
  text?: string;
}

export interface CapturedSegment {
  id?: number;
  job?: string;
  panels?: number[];
  summary?: string;
  targetWords?: number;
  text?: string;
}

export interface CapturedChapter {
  cast?: CapturedCast[];
  beats?: CapturedBeat[];
  segments?: CapturedSegment[];
  promise?: string;
  treatment?: { summary?: string };
  panelNarration?: Array<{ panel?: number; text?: string }>;
}

export interface RealCaptureOptions {
  genre?: string;
  /** Requested chapter runtime used for the coverage dimension. Default 9. */
  targetMinutes?: number;
}

export interface RealCaptureChecks {
  verification?: ScriptVerificationReport;
  characterFlags: number;
}

export interface RealCaptureResult {
  report: ScriptBenchmarkReport;
  scenes: BenchmarkScene[];
  checks: RealCaptureChecks;
  params: ScriptBenchmarkParams;
}

/** Accepts either `{ scenes: [...] }` or a bare scene array. */
export function panelsFrom(raw: any): CapturedPanel[] {
  const scenes = Array.isArray(raw?.scenes) ? raw.scenes : Array.isArray(raw) ? raw : [];
  return scenes
    .map((scene: any, position: number) => ({
      panelIndex: Number.isFinite(scene?.panelIndex)
        ? Number(scene.panelIndex)
        : Number.isFinite(scene?.index)
          ? Number(scene.index)
          : position,
      visual: typeof scene?.visual === 'string'
        ? scene.visual
        : typeof scene?.visualDescription === 'string'
          ? scene.visualDescription
          : '',
      ocr: typeof scene?.ocr === 'string'
        ? scene.ocr
        : typeof scene?.ocrText === 'string'
          ? scene.ocrText
          : '',
      characters: Array.isArray(scene?.characters)
        ? scene.characters.filter((name: unknown): name is string => typeof name === 'string')
        : []
    }))
    .filter((panel) => Number.isFinite(panel.panelIndex))
    .sort((a, b) => a.panelIndex - b.panelIndex);
}

export function castFrom(chapter: CapturedChapter): CastIdentity[] {
  return (chapter.cast || [])
    .map((entry) => ({
      name: (entry.name || '').trim(),
      role: entry.role,
      aliases: (entry.aliases || []).filter(Boolean),
      visualIdentifiers: (entry.visualIdentifiers || []).filter(Boolean),
      allegiance: entry.allegiance
    }))
    // A cast entry with no name and no alias cannot be referenced; keep it out
    // of the registry rather than inventing an identity.
    .filter((entry) => entry.name || (entry.aliases && entry.aliases.length > 0));
}

/**
 * Per-panel narration from the treatment-first result. The legacy beat shape
 * repeats one text for every panel the beat covers, matching what the validator
 * reports when the editor fell back to beats.
 */
export function narrationMap(chapter: CapturedChapter): Map<number, string> {
  const map = new Map<number, string>();
  for (const entry of chapter.panelNarration || []) {
    const panel = Number(entry?.panel);
    const text = typeof entry?.text === 'string' ? entry.text.trim() : '';
    if (Number.isFinite(panel) && text) map.set(panel, text);
  }
  if (map.size === 0) {
    for (const beat of chapter.beats || []) {
      const text = (beat.text || '').trim();
      if (!text) continue;
      for (const panel of beat.panels || []) {
        if (Number.isFinite(panel)) map.set(Number(panel), text);
      }
    }
  }
  return map;
}

/** The editor's beat sheet is already a chronological event list. */
export function reconstructionFrom(chapter: CapturedChapter): StoryReconstruction {
  const events = (chapter.beats || [])
    .filter((beat) => (beat.panels || []).length > 0)
    .map((beat, index) => {
      const panels = (beat.panels || []).map(Number).filter(Number.isFinite);
      return {
        eventId: index + 1,
        panelRange: [Math.min(...panels), Math.max(...panels)] as [number, number],
        event: (beat.event || beat.text || '').trim(),
        characters: [] as string[],
        claims: []
      };
    })
    .filter((event) => event.event.length > 0)
    .sort((a, b) => a.panelRange[0] - b.panelRange[0]);
  return { events, openQuestions: [] };
}

export function purposeOf(job?: string): BeatPurpose {
  switch ((job || '').toLowerCase()) {
    case 'hook': return 'hook';
    case 'payoff': return 'payoff';
    case 'cliffhanger': return 'cliffhanger';
    case 'twist':
    case 'revelation': return 'revelation';
    case 'escalation': return 'escalation';
    case 'context': return 'setup';
    case 'transition': return 'transition';
    case 'reaction': return 'reaction';
    default: return 'setup';
  }
}

export function importanceOf(job?: string): number {
  switch ((job || '').toLowerCase()) {
    case 'hook': return 9;
    case 'payoff': return 9;
    case 'cliffhanger': return 9;
    case 'twist':
    case 'revelation': return 8;
    case 'escalation': return 7;
    case 'context': return 5;
    default: return 6;
  }
}

export function mustIncludeOf(job?: string): boolean {
  return ['hook', 'payoff', 'cliffhanger', 'twist', 'revelation'].includes((job || '').toLowerCase());
}

/**
 * Segments are the editor's narrative units and carry a job, a panel span and
 * the summary the treatment must carry. They map directly onto `StoryBeat`.
 * The legacy `beats` array has no job, so it is not a beat plan.
 */
export function beatPlanFrom(chapter: CapturedChapter): StoryBeatPlan | undefined {
  const segments = (chapter.segments || []).filter((segment) => (segment.panels || []).length > 0);
  if (segments.length === 0) return undefined;
  const beats: StoryBeat[] = segments.map((segment, index) => ({
    beatId: Number.isFinite(segment.id) ? Number(segment.id) : index + 1,
    panels: (segment.panels || []).map(Number).filter(Number.isFinite),
    purpose: purposeOf(segment.job),
    event: (segment.summary || segment.text || '').trim(),
    importance: importanceOf(segment.job),
    mustInclude: mustIncludeOf(segment.job)
  }));
  const mustIncludePanels = Array.from(new Set(
    beats.filter((beat) => beat.mustInclude).flatMap((beat) => beat.panels)
  )).sort((a, b) => a - b);
  return {
    beats,
    mustIncludePanels,
    spine: (chapter.treatment?.summary || chapter.promise || '').trim() || undefined
  };
}

/** Mirror the pipeline: the tightest beat containing a panel is its scene refs. */
export function panelRefsFrom(
  beatPlan: StoryBeatPlan | undefined,
  panelIndex: number
): number[] | undefined {
  const containing = (beatPlan?.beats || [])
    .filter((beat) => beat.panels.includes(panelIndex))
    .sort((a, b) =>
      (Math.max(...a.panels) - Math.min(...a.panels)) -
      (Math.max(...b.panels) - Math.min(...b.panels))
    );
  return containing.length > 0
    ? containing[0].panels.slice().sort((a, b) => a - b)
    : undefined;
}

/**
 * Same runtime-to-shot math as `generateStoryboardRecapScript`: a 9-minute
 * target at a 5.2s average shot is ~104 panels; `planStoryBudget` then applies
 * that ratio to the sliced scene count.
 */
export function budgetTargetFor(panelCount: number, targetMinutes = 9): number {
  const desiredSceneCount = Math.round(Math.max(120, targetMinutes * 60) / 5.2);
  const totalSliced = Math.max(1, panelCount);
  const targetRatio = Math.min(0.97, Math.max(0.35, desiredSceneCount / totalSliced));
  return Math.max(3, Math.round(totalSliced * targetRatio));
}

export function captureRealChapter(
  chapter: CapturedChapter,
  panels: CapturedPanel[],
  options: RealCaptureOptions = {}
): RealCaptureResult {
  const targetMinutes = options.targetMinutes ?? 9;
  const genre = options.genre ?? 'real';
  const panelsByIndex = new Map(panels.map((panel) => [panel.panelIndex, panel]));
  const narrations = narrationMap(chapter);

  const scenes: BenchmarkScene[] = Array.from(narrations.entries())
    .map(([panelIndex, narration]) => {
      const panel = panelsByIndex.get(panelIndex);
      return {
        panelIndex,
        narration,
        visualDescription: panel?.visual || '',
        ocrText: panel?.ocr || '',
        characters: panel?.characters || []
      };
    })
    .filter((scene) => scene.narration.length > 0)
    .sort((a, b) => a.panelIndex - b.panelIndex);

  const reconstruction = reconstructionFrom(chapter);
  const storyBeats = beatPlanFrom(chapter);
  const cast = castFrom(chapter);
  const castNames = Array.from(new Set(
    cast.flatMap((entry) => [entry.name, ...(entry.aliases || [])]).filter(Boolean)
  ));

  let verification: ScriptVerificationReport | undefined;
  try {
    verification = verifyScript(
      {
        scenes: scenes.map((scene) => ({
          panelIndex: scene.panelIndex,
          panelRefs: panelRefsFrom(storyBeats, scene.panelIndex),
          narration: scene.narration,
          ocrText: scene.ocrText,
          visualDescription: scene.visualDescription,
          characters: scene.characters
        })),
        reconstruction,
        knownNames: castNames
      },
      { repairTemporal: false }
    ).report;
  } catch (error: any) {
    console.warn(`[Capture] Verification failed (non-fatal): ${error?.message || error}`);
  }

  let characterFlags = 0;
  try {
    const registry = buildCharacterRegistry({
      cast,
      panels: panels.map((panel) => ({
        index: panel.panelIndex,
        visual: panel.visual,
        ocr: panel.ocr,
        characters: panel.characters
      })),
      protagonistName: cast.find((entry) => /protagonist/i.test(entry.role || ''))?.name,
      antagonistName: cast.find((entry) => /antagonist|villain/i.test(entry.role || ''))?.name,
      strict: true
    });
    const report = auditCharacterReferences(
      scenes.map((scene) => ({
        narration: scene.narration,
        characters: scene.characters,
        visual: scene.visualDescription,
        scene: scene.panelIndex
      })),
      registry
    );
    characterFlags = report.flags.length;
  } catch (error: any) {
    console.warn(`[Capture] Character audit failed (non-fatal): ${error?.message || error}`);
  }

  const totalSceneCount = panels.length > 0
    ? Math.max(...panels.map((panel) => panel.panelIndex)) + 1
    : 0;
  const params: ScriptBenchmarkParams = {
    genre,
    scenes,
    reconstruction,
    storyBeats,
    verification,
    coverage: {
      panels: totalSceneCount,
      budgetTarget: budgetTargetFor(totalSceneCount, targetMinutes),
      scriptWarnings: []
    },
    scriptWarnings: []
  };

  return {
    report: scoreScript(params),
    scenes,
    checks: { verification, characterFlags },
    params
  };
}
