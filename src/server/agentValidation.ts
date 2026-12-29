/**
 * Agent Mode validation + finalize.
 *
 * The validator is the same deterministic contract the native pipeline
 * enforces after its model passes (clean recap line gate, raw dialogue copy,
 * stock-phrase cap, narration quality review), expressed as compact grouped
 * issues an external coding agent can act on in one pass.
 */
import { isCleanRecapLineForGate } from './geminiService.js';
import {
  repairNarrationText,
  capChapterStockPhrases,
  isStagingLine,
  detectAnalysisVoice
} from './scriptDoctor.js';
import { hasRawDialogueCopy, reviewNarrationQuality } from './narrationQuality.js';
import { looksLikePanelDescription } from './storyTreatment.js';
import { isPlaceholderNarration } from '../utils/projectIntegrity.js';
import {
  AGENT_MAX_SENTENCES,
  AGENT_MAX_WORDS,
  AGENT_MIN_WORDS,
  AGENT_SILENT_SECONDS,
  AGENT_WPM,
  collapseWhitespace as cleanText,
  countAlnum,
  countSentences,
  countWords,
  previewText
} from './agentCore.js';
import { assignSmartTransitions } from '../utils/transitionDirector.js';
import type {
  AgentDecisions,
  AgentScene,
  AgentScriptEntry,
  AgentSourceInfo,
  AgentValidationSummary
} from './agentCore.js';
import type {
  ChapterStoryArc,
  RecapProject,
  RecapScene,
  SceneLedgerItem,
  ScriptCoverage,
  StoryBeat,
  StoryCharacter
} from '../types/recap.js';

// ---------------------------------------------------------------------------
// Result shapes
// ---------------------------------------------------------------------------

export interface AgentValidationIssueItem {
  sceneId: string;
  detail: string;
  suggestion?: string;
}

export interface AgentValidationIssueGroup {
  code: string;
  severity: 'error' | 'warning';
  count: number;
  sceneIds: string[];
  items: AgentValidationIssueItem[];
  moreScenes?: number;
  moreItems?: number;
}

export interface AgentValidationStats {
  scenes: number;
  kept: number;
  dropped: number;
  narrated: number;
  silent: number;
  silentWithEvidence: number;
  silentNoEvidence: number;
  words: number;
  estSeconds: number;
  estMinutes: number;
}

export interface AgentValidationResult {
  version: 1;
  ok: boolean;
  errorCount: number;
  warningCount: number;
  errors: AgentValidationIssueGroup[];
  warnings: AgentValidationIssueGroup[];
  stats: AgentValidationStats;
  checkedAt: number;
}

interface RawIssue {
  code: string;
  severity: 'error' | 'warning';
  sceneId: string;
  detail: string;
  suggestion?: string;
}

const MAX_GROUP_SCENES = 24;
const MAX_GROUP_ITEMS = 6;
const QUALITY_WARNING_KINDS = new Set([
  'repetition',
  'repeated_opening',
  'filler',
  'robotic_phrase',
  'name_consistency'
]);

export type AgentScriptMap = Map<string, string> | Record<string, string> | AgentScriptEntry[];

export function toScriptMap(script: AgentScriptMap | null | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!script) return map;
  if (script instanceof Map) {
    for (const [k, v] of script.entries()) map.set(k, typeof v === 'string' ? v : '');
    return map;
  }
  if (Array.isArray(script)) {
    for (const entry of script) {
      if (entry && typeof entry.sceneId === 'string') map.set(entry.sceneId, entry.narration || '');
    }
    return map;
  }
  for (const [k, v] of Object.entries(script)) {
    if (typeof v === 'string') map.set(k, v);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Grouping + summary
// ---------------------------------------------------------------------------

function groupIssues(raw: RawIssue[], severity: 'error' | 'warning'): AgentValidationIssueGroup[] {
  const order: string[] = [];
  const buckets = new Map<string, RawIssue[]>();
  for (const issue of raw) {
    if (issue.severity !== severity) continue;
    let bucket = buckets.get(issue.code);
    if (!bucket) {
      bucket = [];
      buckets.set(issue.code, bucket);
      order.push(issue.code);
    }
    bucket.push(issue);
  }
  return order.map((code) => {
    const bucket = buckets.get(code)!;
    const uniqueSceneIds: string[] = [];
    const seen = new Set<string>();
    for (const issue of bucket) {
      if (!seen.has(issue.sceneId)) {
        seen.add(issue.sceneId);
        uniqueSceneIds.push(issue.sceneId);
      }
    }
    const sceneIds = uniqueSceneIds.slice(0, MAX_GROUP_SCENES);
    const items: AgentValidationIssueItem[] = bucket.slice(0, MAX_GROUP_ITEMS).map((issue) => {
      const item: AgentValidationIssueItem = {
        sceneId: issue.sceneId,
        detail: previewText(issue.detail, 240)
      };
      if (issue.suggestion) item.suggestion = previewText(issue.suggestion, 240);
      return item;
    });
    const group: AgentValidationIssueGroup = { code, severity, count: bucket.length, sceneIds, items };
    if (uniqueSceneIds.length > sceneIds.length) group.moreScenes = uniqueSceneIds.length - sceneIds.length;
    if (bucket.length > items.length) group.moreItems = bucket.length - items.length;
    return group;
  });
}

export function summarizeValidation(result: AgentValidationResult): AgentValidationSummary {
  const errorCodes: Record<string, number> = {};
  const warningCodes: Record<string, number> = {};
  for (const g of result.errors) errorCodes[g.code] = g.count;
  for (const g of result.warnings) warningCodes[g.code] = g.count;
  return {
    ok: result.ok,
    errorCount: result.errorCount,
    warningCount: result.warningCount,
    errorCodes,
    warningCodes,
    kept: result.stats.kept,
    narrated: result.stats.narrated,
    silent: result.stats.silent,
    estSeconds: result.stats.estSeconds,
    checkedAt: result.checkedAt
  };
}

// ---------------------------------------------------------------------------
// Individual checks
// ---------------------------------------------------------------------------

function normalizeForNgrams(text: string): string[] {
  return String(text || '').toLowerCase().match(/[a-z0-9']+/g) || [];
}

/** Deterministic repair used by both validation previews and finalize. */
export function repairLineForAgent(text: string): string {
  const repaired = cleanText(repairNarrationText(text));
  if (!repaired) return '';
  return /^[a-z]/.test(repaired) ? repaired.charAt(0).toUpperCase() + repaired.slice(1) : repaired;
}

/** True when `text` contains a contiguous n-word run from `ocr`. */
export function hasCopiedOcrNgram(text: string, ocr: string, n = 6): boolean {
  const ocrTokens = normalizeForNgrams(ocr);
  const lineTokens = normalizeForNgrams(text);
  if (ocrTokens.length < n || lineTokens.length < n) return false;
  const ocrNgrams = new Set<string>();
  for (let i = 0; i + n <= ocrTokens.length; i++) ocrNgrams.add(ocrTokens.slice(i, i + n).join(' '));
  for (let i = 0; i + n <= lineTokens.length; i++) {
    if (ocrNgrams.has(lineTokens.slice(i, i + n).join(' '))) return true;
  }
  return false;
}

function diagnoseUncleanLine(text: string): string {
  if (hasRawDialogueCopy(text)) return 'raw dialogue or first/second-person speech; report it in third person';
  if (isStagingLine(text)) return 'meta/staging language; narrate the story beat, not the panel';
  if (looksLikePanelDescription(text)) return 'reads like a static panel description/caption; say what happens';
  if (detectAnalysisVoice(text)) return 'analysis/meta voice; narrate the story directly';
  return 'fails the recap line gate (fragment, caption, description, or non-narrative line)';
}

export interface ValidationInput {
  scenes: AgentScene[];
  decisions?: AgentDecisions | null;
  script: AgentScriptMap | null | undefined;
  now?: number;
}

export function validateAgentScript(input: ValidationInput): AgentValidationResult {
  const { scenes } = input;
  const decisions = input.decisions || {
    version: 1 as const,
    updatedAt: Date.now(),
    storyBible: { genreTone: '', synopsis: '', characters: [], terms: [], continuity: '' },
    drops: [],
    beats: [],
    notes: ''
  };
  const scriptMap = toScriptMap(input.script);
  const now = input.now ?? Date.now();

  const dropByScene = new Map(decisions.drops.map((d) => [d.sceneId, d]));
  const beatByScene = new Map(decisions.beats.map((b) => [b.sceneId, b]));
  const validIds = new Set(scenes.map((s) => s.sceneId));

  const raw: RawIssue[] = [];
  const addError = (code: string, sceneId: string, detail: string, suggestion?: string) => {
    raw.push({ code, severity: 'error', sceneId, detail, ...(suggestion ? { suggestion } : {}) });
  };
  const addWarning = (code: string, sceneId: string, detail: string, suggestion?: string) => {
    raw.push({ code, severity: 'warning', sceneId, detail, ...(suggestion ? { suggestion } : {}) });
  };

  const keptScenes = scenes.filter((s) => !dropByScene.has(s.sceneId));
  const keptIndex = new Map(keptScenes.map((s, i) => [s.sceneId, i]));
  let silentWithEvidence = 0;
  let silentNoEvidence = 0;
  let totalWords = 0;

  // 1. Scene-by-scene line checks in scene order.
  for (const scene of scenes) {
    const id = scene.sceneId;
    const dropped = dropByScene.has(id);
    const hasLine = scriptMap.has(id);
    const text = cleanText(scriptMap.get(id) || '');
    const drop = dropByScene.get(id);

    if (dropped) {
      if (text) {
        addError(
          'dropped_scene_narrated',
          id,
          `Scene is dropped (${drop?.reason || 'dropped'}) but still has narration.`,
          'Set its narration to "" or remove its line.'
        );
      }
      continue;
    }

    if (!hasLine) {
      addError(
        'missing_line',
        id,
        'Kept scene has no entry in the script. Missing lines are not implicit silent holds.',
        `Add {"sceneId":"${id}","narration":"..."} (use "" only for a deliberate silent hold) or drop the scene in decisions.`
      );
      continue;
    }

    if (!text) {
      if (scene.hasEvidence) {
        silentWithEvidence++;
        addError(
          'silent_with_evidence',
          id,
          'Narration is blank, but this panel has clean printed evidence (OCR hint); narrate the beat or drop the scene.',
          'Write a third-person recap line grounded in the panel, or drop it in decisions with a reason.'
        );
      } else if (beatByScene.get(id)?.weight === 'key') {
        addError(
          'silent_key_beat',
          id,
          'Scene is marked as a key beat ("weight":"key") but left silent.',
          'Write a line for this key beat or lower its weight / drop the scene.'
        );
      } else {
        silentNoEvidence++;
      }
      continue;
    }

    // Non-empty narration on a kept scene.
    const words = countWords(text);
    const sentences = countSentences(text);
    totalWords += words;

    if (isPlaceholderNarration(text)) {
      addError(
        'placeholder_narration',
        id,
        'Line is template/placeholder text ("scene narration words filler here"), not story narration.',
        'Replace it with a concrete third-person recap line grounded in the panel artwork.'
      );
    }

    if (words < AGENT_MIN_WORDS) {
      addError(
        'too_short',
        id,
        `Line has ${words} word${words === 1 ? '' : 's'}; minimum is ${AGENT_MIN_WORDS}.`,
        'Expand into one complete, concrete third-person sentence.'
      );
    }
    if (words > AGENT_MAX_WORDS || sentences > AGENT_MAX_SENTENCES) {
      addError(
        'too_long',
        id,
        `Line has ${words} words / ${sentences} sentence${sentences === 1 ? '' : 's'}; maximum is ${AGENT_MAX_WORDS} words and ${AGENT_MAX_SENTENCES} sentences.`,
        'Tighten the line or let the surrounding scenes carry the detail.'
      );
    }

    if (!isCleanRecapLineForGate(text, false)) {
      let suggestion: string | undefined;
      const repaired = repairLineForAgent(text);
      if (repaired && repaired !== text && isCleanRecapLineForGate(repaired, false)) suggestion = repaired;
      addError('unclean_line', id, `Line ${diagnoseUncleanLine(text)}.`, suggestion);
    }

    if (scene.ocr.text && hasCopiedOcrNgram(text, scene.ocr.text, 6)) {
      addError(
        'copied_ocr',
        id,
        "Line copies six or more consecutive words from the panel's printed text.",
        'Paraphrase the printed line as third-person narration; never paste the bubble/caption.'
      );
    }

    const repaired = repairLineForAgent(text);
    if (repaired && repaired !== text) {
      addWarning(
        'repairable',
        id,
        'Deterministic cleanup will change this line (spelling/grammar/pronoun cleanup).',
        repaired
      );
    }
  }

  // 2. Stock-phrase cap dry-run across kept scenes in order.
  {
    const keptLines = keptScenes.map((s) => cleanText(scriptMap.get(s.sceneId) || ''));
    const trimmedLabels = new Map<number, string[]>();
    const capped = capChapterStockPhrases(keptLines, (index, label) => {
      const list = trimmedLabels.get(index) || [];
      list.push(label);
      trimmedLabels.set(index, list);
    });
    for (const [index, labels] of trimmedLabels.entries()) {
      const scene = keptScenes[index];
      if (!scene) continue;
      const cappedText = cleanText(capped[index] || '');
      const labelList = Array.from(new Set(labels)).join(', ');
      if (!cappedText) {
        if (scene.hasEvidence) {
          addError(
            'stock_cliche_only',
            scene.sceneId,
            `Line is made only of repeated stock recap phrasing (${labelList}); the chapter cap strips it to empty on a panel with readable evidence.`,
            'Rewrite the beat with concrete, panel-grounded narration.'
          );
        } else {
          addWarning(
            'stock_capped',
            scene.sceneId,
            `Line is made only of repeated stock recap phrasing (${labelList}); the chapter cap turns it into a silent hold.`
          );
        }
      } else {
        addWarning(
          'stock_capped',
          scene.sceneId,
          `Repeated stock recap phrasing (${labelList}) exceeds the one-use chapter cap and will be trimmed to: "${previewText(cappedText, 140)}"`,
          cappedText
        );
      }
    }
  }

  // 3. Narration-quality review (warnings only; focused kinds).
  try {
    const qualityScenes = keptScenes.map((scene, i) => {
      const beat = beatByScene.get(scene.sceneId);
      return {
        panelIndex: i,
        narration: cleanText(scriptMap.get(scene.sceneId) || ''),
        ocrText: scene.ocr.text || '',
        characters: beat?.characters || []
      };
    });
    const bible = decisions.storyBible;
    const protagonist = bible.characters.find((c) =>
      /\b(?:protagonist|main character|mc|lead|hero|heroine)\b/i.test(`${c.role} ${c.facts}`)
    );
    const review = reviewNarrationQuality(qualityScenes, {
      protagonistName: protagonist?.name,
      castNames: bible.characters.map((c) => c.name)
    });
    for (const issue of review.issues) {
      if (!QUALITY_WARNING_KINDS.has(issue.kind)) continue;
      const scene = keptScenes[issue.panelIndex];
      const sceneId = scene?.sceneId || `#${issue.panelIndex}`;
      addWarning(`quality_${issue.kind}`, sceneId, issue.detail || `Narration reads as ${issue.kind}.`);
    }
  } catch {
    // Quality review is advisory; never let it break validation.
  }

  // 4. Group + summarise.
  const errors = groupIssues(raw, 'error');
  const warnings = groupIssues(raw, 'warning');
  const errorCount = errors.reduce((sum, g) => sum + g.count, 0);
  const warningCount = warnings.reduce((sum, g) => sum + g.count, 0);
  const narrated = keptScenes.filter((s) => cleanText(scriptMap.get(s.sceneId) || '') !== '').length;
  const silent = keptScenes.length - narrated;
  const estSeconds = Math.round((totalWords / AGENT_WPM) * 60 + silent * AGENT_SILENT_SECONDS);
  const stats: AgentValidationStats = {
    scenes: scenes.length,
    kept: keptScenes.length,
    dropped: scenes.length - keptScenes.length,
    narrated,
    silent,
    silentWithEvidence,
    silentNoEvidence,
    words: totalWords,
    estSeconds,
    estMinutes: Math.round((estSeconds / 60) * 10) / 10
  };
  return {
    version: 1,
    ok: errorCount === 0,
    errorCount,
    warningCount,
    errors,
    warnings,
    stats,
    checkedAt: now
  };
}

// ---------------------------------------------------------------------------
// Finalize: deterministic repair + stock cap + project build
// ---------------------------------------------------------------------------

export interface AgentFinalLine {
  sceneId: string;
  narration: string;
  repaired: boolean;
  stockTrimmed: boolean;
}

/**
 * Apply the same deterministic repairs finalize will apply, so validation
 * reports can preview the exact final narration.
 */
export function computeFinalNarrations(
  scenes: AgentScene[],
  decisions: AgentDecisions,
  script: AgentScriptMap | null | undefined
): AgentFinalLine[] {
  const dropIds = new Set(decisions.drops.map((d) => d.sceneId));
  const kept = scenes.filter((s) => !dropIds.has(s.sceneId));
  const map = toScriptMap(script);
  const rawLines = kept.map((s) => cleanText(map.get(s.sceneId) || ''));
  const repairedLines = rawLines.map((line) => (line ? repairLineForAgent(line) : ''));
  const stockTrimmed: boolean[] = new Array(kept.length).fill(false);
  const capped = capChapterStockPhrases(repairedLines, (index) => {
    if (index >= 0 && index < stockTrimmed.length) stockTrimmed[index] = true;
  });
  return kept.map((scene, i) => ({
    sceneId: scene.sceneId,
    narration: cleanText(capped[i] || ''),
    repaired: repairedLines[i] !== rawLines[i],
    stockTrimmed: stockTrimmed[i]
  }));
}

export function estimateSceneDuration(narration: string): number {
  const words = countWords(narration || '');
  if (words === 0) return AGENT_SILENT_SECONDS;
  return Math.max(2.4, Math.round((words / AGENT_WPM) * 60 * 10) / 10);
}

function defaultAgentSettings(): RecapProject['settings'] {
  return {
    voice: 'cloned_voice',
    voiceSpeed: 1.0,
    voicePitch: 0,
    bgmTheme: 'epic_action',
    bgmVolume: 0.25,
    sfxVolume: 0.6,
    duckingAmount: 0.22,
    backgroundBlur: 20,
    darkOverlayOpacity: 0.4,
    kenBurnsIntensity: 1.08,
    subtitlesEnabled: false,
    subtitleStyle: 'word-highlight',
    watermarkEnabled: false,
    watermarkText: 'Manwah-Recap-Kun',
    watermarkOpacity: 0.5,
    aspectRatio: '16:9',
    framingMode: 'fit-blur',
    aiProvider: 'cloud',
    automation: {
      autoUploadEnabled: false,
      autoGenerateThumbnail: false,
      autoPublishPrivacy: 'unlisted',
      autoSelectBestTitle: false
    }
  };
}

export interface AgentImportReport {
  sessionId: string;
  finalizedAt: number;
  kept: number;
  dropped: number;
  silent: number;
  scenes: Array<{
    sceneId: string;
    panelId: string;
    sceneIndex: number;
    narration: string;
    silent: boolean;
  }>;
  droppedScenes: Array<{ sceneId: string; reason: string }>;
}

export interface BuildAgentProjectInput {
  sessionId: string;
  source: AgentSourceInfo;
  scenes: AgentScene[];
  decisions: AgentDecisions;
  /** Final narration per kept scene (after repair + stock cap), keyed by sceneId. */
  finalNarrations: Map<string, string> | Record<string, string>;
  analyzedPageCount?: number;
  /** Panels removed by the slicing quality gate before the agent saw them. */
  qualityDropped?: number;
  now?: number;
}

export interface BuildAgentProjectResult {
  project: RecapProject;
  importReport: AgentImportReport;
}

const PANEL_URL_PREFIX = '/api/agent/sessions/';

export function buildAgentProject(input: BuildAgentProjectInput): BuildAgentProjectResult {
  const { sessionId, source, scenes, decisions } = input;
  const now = input.now ?? Date.now();
  const finalMap = toScriptMap(input.finalNarrations as AgentScriptMap);
  const dropByScene = new Map(decisions.drops.map((d) => [d.sceneId, d]));
  const beatByScene = new Map(decisions.beats.map((b) => [b.sceneId, b]));
  const keptScenes = scenes.filter((s) => !dropByScene.has(s.sceneId));
  const bible = decisions.storyBible;
  const totalFacts = bible.characters.reduce(
    (sum, c) => sum + (c.facts ? c.facts.split(/[.;]\s+/).filter(Boolean).length : 0),
    0
  );

  const projectScenes: RecapScene[] = [];
  const ledger: SceneLedgerItem[] = [];
  const importScenes: AgentImportReport['scenes'] = [];

  keptScenes.forEach((scene, keptIndex) => {
    const narration = cleanText(finalMap.get(scene.sceneId) || '');
    const beat = beatByScene.get(scene.sceneId);
    const imageUrl = `${PANEL_URL_PREFIX}${sessionId}/panels/${scene.panelId}.jpg`;
    const sourcePageUrls = scene.sourcePageUrls && scene.sourcePageUrls.length
      ? scene.sourcePageUrls
      : scene.sourcePageUrl
        ? [scene.sourcePageUrl]
        : [];
    const sourcePageUrl = scene.sourcePageUrl || sourcePageUrls[0] || '';
    const sceneRecord: RecapScene = {
      id: `scene-${scene.sceneId.toLowerCase()}`,
      panelId: scene.panelId,
      panelIndex: keptIndex,
      sourceIndex: scene.sourceIndex,
      imageUrl,
      originalImageUrl: imageUrl,
      uncleanedImageUrl: imageUrl,
      fullStripSourceUrl: sourcePageUrls[0] || '',
      sourcePageUrl,
      sourcePageUrls,
      sourcePageOffsets: scene.sourcePageOffsets || [],
      sliceTop: scene.sliceTop,
      sliceBottom: scene.sliceBottom,
      narration,
      duration: estimateSceneDuration(narration),
      audioUrl: '',
      cameraMotion: 'zoom-in',
      // Replaced below by the history-aware smart director for the whole
      // finalized sequence (beat-appropriate, never monotonous).
      transition: 'auto',
      sfx: 'none',
      intensity: beat?.weight === 'key' ? 'high' : beat?.weight === 'silent' ? 'low' : 'medium',
      aspectRatio: scene.aspectRatio,
      width: scene.width,
      height: scene.height,
      ocrText: scene.ocr.text || '',
      ocrScanned: true,
      visualDescription: beat?.beat || '',
      charactersPresent: beat?.characters || [],
      isSpeechBubbleCleaned: false,
      isMarginsTrimmed: false,
      isFlaggedForDeletion: false,
      inkRatio: scene.inkRatio,
      artDensity: scene.artDensity,
      blankHoleRatio: scene.blankHoleRatio,
      colorBins: scene.colorBins,
      aspectWarning: scene.aspectWarning
    };
    projectScenes.push(sceneRecord);

    ledger.push({
      sceneIndex: keptIndex,
      panelIndex: keptIndex,
      label: `Scene ${keptIndex + 1} (${scene.sceneId})`,
      visualDescription: beat?.beat || '',
      ocrText: scene.ocr.text || '',
      characters: beat?.characters || [],
      keep: true,
      narrativeValue: beat?.weight === 'key' ? 'high' : beat?.weight === 'silent' ? 'low' : 'medium',
      continuity: {
        whatJustHappened: beat?.beat || '',
        whatIsHappeningNow: beat?.beat || '',
        whereIsThisLeading: '',
        sceneTransitionType: beat?.weight === 'silent' ? 'quiet_beat' : 'continuous_action'
      }
    });

    importScenes.push({
      sceneId: scene.sceneId,
      panelId: scene.panelId,
      sceneIndex: keptIndex,
      narration,
      silent: narration === ''
    });
  });

  const dropped = decisions.drops
    .filter((d) => scenes.some((s) => s.sceneId === d.sceneId))
    .map((d) => {
      const scene = scenes.find((s) => s.sceneId === d.sceneId)!;
      return { panelIndex: scene.sourceIndex, reason: d.reason, sceneId: d.sceneId };
    });

  const qualityDropped = Math.max(0, Math.floor(input.qualityDropped || 0));
  const slicedPanels = scenes.length + qualityDropped;
  const scriptCoverage: ScriptCoverage = {
    panels: scenes.length,
    scenes: projectScenes.length,
    dropped: dropped.map((d) => ({ panelIndex: d.panelIndex, reason: d.reason })),
    slicedPanels,
    prunedBeforeScript: qualityDropped,
    toneApplied: bible.genreTone || 'auto',
    scriptWarnings: [],
    characterBible: {
      characters: bible.characters.length,
      facts: totalFacts,
      state: 0
    }
  };

  const keptIdSet = new Set(keptScenes.map((s) => s.sceneId));
  const keyBeats = decisions.beats.filter((b) => b.weight === 'key' && keptIdSet.has(b.sceneId) && b.beat);
  const keyMoments: StoryBeat[] = keyBeats.map((b) => ({
    beat: previewText(b.beat, 110),
    description: b.beat
  }));
  const storyCharacters: StoryCharacter[] = bible.characters.map((c) => ({
    name: c.name,
    role: c.role || 'supporting',
    ...(c.facts ? { appearanceOrPower: c.facts } : {})
  }));
  const fullNarrativeFlow = (keyBeats.map((b) => b.beat).join(' ') || bible.synopsis || '').slice(0, 4000);
  const chapterStoryArc: ChapterStoryArc = {
    seriesTitle: source.seriesTitle || undefined,
    genreTone: bible.genreTone || 'AI Agent Recap',
    synopsis: bible.synopsis || keyBeats[0]?.beat || 'Chapter recap prepared in Agent Mode.',
    characters: storyCharacters,
    keyMoments,
    fullNarrativeFlow,
    analyzedPageCount: Math.max(0, Math.floor(input.analyzedPageCount ?? source.pageCount ?? 0))
  };

  // Beat-aware, anti-repetition transitions across the kept Agent Mode scenes.
  const smartScenes = assignSmartTransitions(projectScenes);

  const seriesTitle = source.seriesTitle || 'Manga Recap';
  const chapterTitle = source.chapterTitle || 'Agent Mode Chapter';
  const project: RecapProject = {
    id: `project-${sessionId}`,
    seriesTitle,
    chapterTitle,
    sourceUrl: source.url || '',
    thumbnailUrl: smartScenes[0]?.imageUrl,
    scenes: smartScenes,
    sceneLedger: ledger,
    slicedPanelCount: scenes.length,
    scriptCoverage,
    tone: 'auto',
    storyDensity: 0.86,
    targetMinutes: 9,
    narrationWpm: AGENT_WPM,
    settings: defaultAgentSettings(),
    chapterStoryArc,
    seriesKey: source.url || seriesTitle,
    updatedAt: now
  };

  const silentCount = importScenes.filter((s) => s.silent).length;
  const importReport: AgentImportReport = {
    sessionId,
    finalizedAt: now,
    kept: importScenes.length,
    dropped: dropped.length,
    silent: silentCount,
    scenes: importScenes,
    droppedScenes: dropped.map((d) => ({ sceneId: d.sceneId, reason: d.reason }))
  };

  return { project, importReport };
}

/** Sanity helper used by tests and finalize preview: does a text have evidence? */
export function textHasEvidence(text: string): boolean {
  return countAlnum(text) >= 6;
}
