/**
 * Optional grounded sentence repair.
 *
 * The deterministic verifier already knows which sentences are broken: a line
 * that narrates a later event, states an inferred claim as fact, or uses a
 * number that is nowhere in the evidence. Until now the only fix was to remove
 * a temporal leak and warn about the rest.
 *
 * This module is the rewrite layer. It asks a model to repair each flagged
 * sentence MINIMALLY, in place, against the same reconstructed timeline:
 *
 *   temporal leak    -> describe only what the current panel knows
 *   inference        -> hedge the claim instead of asserting it
 *   invented number  -> drop the number
 *
 * It is optional and OFF BY DEFAULT because it costs a provider call. Set
 * ENABLE_SCRIPT_REWRITE=1 to run it after a report-only verification pass; a
 * deterministic removal pass still runs afterwards so an unfixed spoiler can
 * never survive.
 *
 * The model is never trusted blindly. A proposed rewrite is rejected when it
 * targets the wrong panel, does not quote a real flagged sentence, is empty or
 * unchanged, replaces the sentence wholesale, or introduces a number that is
 * not in the sentence, the scene evidence, or the timeline.
 */
import type { LLMChatFn } from './aiCharacterLearner.js';
import type { StoryReconstruction } from './storyReconstruction.js';
import type {
  ScriptVerificationReport,
  SentencePanelRef,
  VerificationProblem
} from './scriptVerification.js';

export interface RepairSceneInput {
  panelIndex: number;
  /** Panels the scene's beat spans; preserved for re-verification. */
  panelRefs?: number[];
  narration: string;
  ocrText?: string;
  visualDescription?: string;
  characters?: string[];
  /** Per-sentence panel anchors; preserved so verification can re-run after repair. */
  sentenceRefs?: SentencePanelRef[];
}

export interface RepairTarget {
  sceneIndex: number;
  panelIndex: number;
  sentence: string;
  problems: VerificationProblem[];
  reason?: string;
  evidencePanels: number[];
}

export interface RepairSuggestion {
  sceneIndex: number;
  panelIndex: number;
  original: string;
  rewritten: string;
  problems: VerificationProblem[];
}

export interface RepairResult {
  /** Scenes with accepted rewrites applied. */
  scenes: RepairSceneInput[];
  suggestions: RepairSuggestion[];
  /** Flagged sentences offered to the model. */
  requested: number;
  /** Proposals rejected by validation. */
  rejected: number;
  changed: boolean;
}

export interface RepairParams {
  /** Scenes returned by a report-only verifyScript() pass. */
  scenes: RepairSceneInput[];
  /** The report from that same pass. */
  report: ScriptVerificationReport;
  reconstruction?: StoryReconstruction;
  seriesTitle?: string;
  chapterTitle?: string;
  /** Flagged sentences per model window. */
  windowTargets?: number;
}

const DEFAULT_WINDOW_TARGETS = 16;
const MAX_SENTENCE_CHARS = 320;

export const REPAIR_SYSTEM_PROMPT = `You repair single sentences in a YouTube manhwa recap so they stop breaking grounding. You do NOT rewrite the script for style.

RULES
- Repair ONLY the sentences listed. Keep the same story moment, the same characters and the same tone.
- Never add an event, motive, name, relationship, ability or number that the timeline and the panel evidence do not support.
- Temporal leak: the sentence describes something that happens later. Rewrite it to describe only what is known at that panel, or a neutral action the panel supports. Do not spoil the later event.
- Inference stated as fact: hedge it ("apparently", "it seems", "maybe") or state the visible evidence instead.
- Unsupported number: remove the number or replace it with a non-numeric amount ("several", "a few").
- Keep the sentence a single sentence. Do not merge or split sentences.
- If a sentence cannot be repaired without inventing something, return it unchanged.

OUTPUT
Return JSON only, no markdown:
{
  "rewrites": [
    {
      "panel_index": 4,
      "original": "the exact flagged sentence",
      "rewritten": "the repaired sentence"
    }
  ]
}
Return every sentence you repaired. Never invent an "original" that was not listed.`;

const STOP_WORDS = new Set([
  'the', 'and', 'but', 'for', 'not', 'with', 'from', 'into', 'onto', 'over',
  'under', 'after', 'before', 'then', 'than', 'they', 'them', 'their', 'there',
  'these', 'those', 'have', 'has', 'had', 'been', 'being', 'were', 'was', 'are',
  'will', 'would', 'could', 'should', 'about', 'while', 'when', 'where', 'what',
  'which', 'who', 'whom', 'your', 'yours', 'its', 'our', 'ours', 'him', 'her',
  'she', 'you', 'this', 'that', 'just', 'like', 'even', 'still', 'also', 'very',
  'much', 'more', 'most', 'some', 'such', 'only', 'own', 'same', 'too', 'can',
  'may', 'might', 'must', 'does', 'did', 'doing', 'done', 'get', 'got', 'gets',
  'one', 'two', 'three', 'because', 'through', 'against', 'toward', 'towards',
  'without', 'within', 'during', 'between', 'across', 'around', 'along', 'his',
  'her', 'who', 'why', 'how', 'all', 'any', 'each', 'few', 'other', 'now'
]);

const PROBLEM_INSTRUCTION: Record<VerificationProblem, string> = {
  temporal_leakage: 'narrates a later event',
  inference_as_fact: 'states an inference as fact',
  unsupported_number: 'uses a number that is not in the evidence'
};

function cleanText(value: unknown, max = 400): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, max);
}

function parseJsonLoose(raw: string): any | null {
  if (!raw) return null;
  const text = raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(text);
  } catch {}
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(text.slice(first, last + 1));
    } catch {}
  }
  return null;
}

function contentWords(text: string): string[] {
  return (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length >= 3 && !STOP_WORDS.has(word));
}

/**
 * A repair may legitimately drop the leaked event, so it need not keep every
 * word. It must keep at least one content word to prove it is the same
 * sentence and not a wholesale replacement; re-verification catches the rest.
 */
function keepsAThread(original: string, rewritten: string, sceneContext: string): boolean {
  const words = contentWords(original);
  if (words.length < 3) return true;
  const other = new Set(contentWords(rewritten));
  if (words.some((word) => other.has(word))) return true;
  // Fixing a leak often replaces the later event with a current-scene action
  // ("Kai presses on"), which shares no word with the leaked sentence. Allow it
  // when the rewrite keeps a thread with the scene it belongs to.
  const contextWords = new Set(contentWords(sceneContext));
  return contentWords(rewritten).some((word) => contextWords.has(word));
}

function numbersIn(text: string): string[] {
  return text.match(/\b\d+(?:[.,]\d+)?\b/g) || [];
}

function hasUnsupportedNumber(rewritten: string, allowedText: string): boolean {
  const allowed = allowedText.toLowerCase();
  return numbersIn(rewritten).some((number) => {
    const escaped = number.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return !new RegExp(`(^|[^0-9])${escaped}([^0-9]|$)`).test(allowed);
  });
}

function eventLine(event: StoryReconstruction['events'][number]): string {
  const span = event.panelRange[0] === event.panelRange[1]
    ? `#${event.panelRange[0]}`
    : `#${event.panelRange[0]}–#${event.panelRange[1]}`;
  const claims = event.claims.length > 0
    ? `\n  claims: ${event.claims.map((claim) => `${claim.evidenceType}: ${claim.claim}`).join('; ')}`
    : '';
  return `EVENT ${event.eventId} [${span}] ${event.event}${event.result ? `\n  result: ${event.result}` : ''}${claims}`;
}

function timelineText(reconstruction?: StoryReconstruction): string {
  if (!reconstruction || reconstruction.events.length === 0) {
    return 'No verified timeline was provided. Repair using only the sentence and the panel evidence.';
  }
  return reconstruction.events.map(eventLine).join('\n\n');
}

function collectTargets(scenes: RepairSceneInput[], report: ScriptVerificationReport): RepairTarget[] {
  const targets: RepairTarget[] = [];
  for (const verdict of report.sentences) {
    if (verdict.status !== 'flagged' || verdict.problems.length === 0) continue;
    const scene = scenes[verdict.sceneIndex];
    if (!scene) continue;
    const sentence = (verdict.sentence || '').replace(/\s+/g, ' ').trim();
    if (!sentence || !scene.narration.includes(verdict.sentence)) continue;
    targets.push({
      sceneIndex: verdict.sceneIndex,
      panelIndex: Number.isFinite(verdict.panelIndex) ? verdict.panelIndex : verdict.sceneIndex,
      sentence,
      problems: verdict.problems,
      reason: verdict.reason,
      evidencePanels: verdict.evidencePanels
    });
  }
  return targets;
}

function targetKey(panelIndex: number, sentence: string): string {
  return `${panelIndex}|${sentence.replace(/\s+/g, ' ').trim()}`;
}

function makeWindows<T>(items: T[], size: number): T[][] {
  if (items.length <= size) return [items];
  const windows: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    windows.push(items.slice(start, start + size));
    if (start + size >= items.length) break;
  }
  return windows;
}

function sceneEvidence(scene: RepairSceneInput): string {
  return [
    scene.narration,
    scene.ocrText || '',
    scene.visualDescription || '',
    (scene.characters || []).join(' ')
  ].filter(Boolean).join(' ');
}

function renderTarget(target: RepairTarget, scene: RepairSceneInput): string {
  const problems = target.problems.map((problem) => PROBLEM_INSTRUCTION[problem]).join('; ');
  return [
    `PANEL #${target.panelIndex}`,
    `problems: ${problems}`,
    target.reason ? `reason: ${target.reason}` : '',
    `evidence panels: ${target.evidencePanels.length ? target.evidencePanels.join(', ') : 'unknown'}`,
    `sentence: ${JSON.stringify(target.sentence)}`,
    `scene context: ${JSON.stringify(cleanText(scene.narration, 700))}`
  ].filter(Boolean).join('\n');
}

function normalizeRelativePunctuation(original: string, rewritten: string): string {
  let text = rewritten.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  text = text.charAt(0).toUpperCase() + text.slice(1);
  if (/[.!?]["'”’)]*$/.test(original) && !/[.!?]["'”’)]*$/.test(text)) {
    text += original.match(/[.!?]["'”’)]*$/)?.[0] || '.';
  }
  return text;
}

interface ParsedRewrite {
  panelIndex: number;
  original: string;
  rewritten: string;
}

function parseRewrite(raw: any): ParsedRewrite | null {
  if (!raw || typeof raw !== 'object') return null;
  const panelRaw = raw.panel_index ?? raw.panelIndex ?? raw.panel;
  const panelIndex = typeof panelRaw === 'number' ? Math.trunc(panelRaw) : Number.parseInt(String(panelRaw), 10);
  const original = cleanText(raw.original ?? raw.sentence ?? raw.text, MAX_SENTENCE_CHARS);
  const rewritten = cleanText(raw.rewritten ?? raw.replacement ?? raw.fix, MAX_SENTENCE_CHARS);
  if (!Number.isFinite(panelIndex) || !original || !rewritten) return null;
  return { panelIndex, original, rewritten };
}

function validate(
  parsed: ParsedRewrite,
  target: RepairTarget,
  scene: RepairSceneInput,
  allowedText: string
): string | null {
  const normalizedOriginal = target.sentence;
  if (parsed.original.replace(/\s+/g, ' ').trim() !== normalizedOriginal) return null;

  const rewritten = normalizeRelativePunctuation(parsed.original, parsed.rewritten);
  if (!rewritten) return null;
  if (rewritten === parsed.original) return null;
  if (rewritten.length > Math.max(160, parsed.original.length * 2)) return null;
  if (!keepsAThread(parsed.original, rewritten, sceneEvidence(scene))) return null;
  if (hasUnsupportedNumber(rewritten, allowedText)) return null;
  if (!rewritten || /^[\s.,;:!?-]+$/.test(rewritten)) return null;
  return rewritten;
}

async function requestWindow(
  chat: LLMChatFn,
  params: RepairParams,
  targets: RepairTarget[],
  scenes: RepairSceneInput[],
  allowedText: string,
  windowIndex: number,
  windowCount: number
): Promise<{ suggestions: RepairSuggestion[]; rejected: number } | null> {
  const byKey = new Map<string, RepairTarget>();
  for (const target of targets) byKey.set(targetKey(target.panelIndex, target.sentence), target);

  const lines = targets.map((target) => renderTarget(target, scenes[target.sceneIndex]));
  const userPrompt = `CHAPTER: ${cleanText(params.chapterTitle || params.seriesTitle, 200) || 'unknown'}
SERIES: ${cleanText(params.seriesTitle, 200) || 'unknown'}
REPAIR WINDOW: ${windowIndex + 1} of ${windowCount}

VERIFIED EVENT TIMELINE (the only facts you may use):
${timelineText(params.reconstruction)}

SENTENCES TO REPAIR:
${lines.join('\n\n')}

Repair each sentence. Quote the original exactly. Return JSON only.`;

  let raw: string | null = null;
  try {
    raw = await chat([
      { role: 'system', content: REPAIR_SYSTEM_PROMPT },
      { role: 'user', content: userPrompt }
    ]);
  } catch {
    return null;
  }

  const parsed = parseJsonLoose(raw || '');
  if (!parsed) return null;
  const source: unknown[] =
    (Array.isArray(parsed.rewrites) && parsed.rewrites) ||
    (Array.isArray(parsed.repairs) && parsed.repairs) ||
    (Array.isArray(parsed.sentences) && parsed.sentences) ||
    [];

  const suggestions: RepairSuggestion[] = [];
  let rejected = 0;
  for (const item of source) {
    const rewrite = parseRewrite(item);
    if (!rewrite) {
      rejected += 1;
      continue;
    }
    const target = byKey.get(targetKey(rewrite.panelIndex, rewrite.original));
    if (!target) {
      rejected += 1;
      continue;
    }
    const scene = scenes[target.sceneIndex];
    if (!scene) {
      rejected += 1;
      continue;
    }
    const rewritten = validate(rewrite, target, scene, allowedText);
    if (!rewritten) {
      rejected += 1;
      continue;
    }
    suggestions.push({
      sceneIndex: target.sceneIndex,
      panelIndex: target.panelIndex,
      original: target.sentence,
      rewritten,
      problems: target.problems
    });
  }

  return { suggestions, rejected };
}

/**
 * Ask a model to repair the flagged sentences in place.
 *
 * Returns null when there is nothing to repair or the provider fails on every
 * window. Accepted suggestions are applied to a copy of the scenes; the caller
 * re-verifies the result, so a rewrite that does not actually fix the problem is
 * still caught.
 */
export async function rewriteFlaggedSentences(
  chat: LLMChatFn,
  params: RepairParams
): Promise<RepairResult | null> {
  const scenes = (params.scenes || []).map((scene) => ({
    ...scene,
    narration: scene.narration || ''
  }));
  const targets = collectTargets(scenes, params.report);
  if (targets.length === 0) return null;

  // Everything the rewrite is allowed to mention numerically.
  const allowedText = [
    ...scenes.map(sceneEvidence),
    params.reconstruction?.events.map((event) => [
      event.event,
      event.result || '',
      ...event.claims.map((claim) => claim.claim)
    ].join(' ')).join(' ') || ''
  ].join(' ');

  const windowTargets = Math.max(1, params.windowTargets ?? DEFAULT_WINDOW_TARGETS);
  const windows = makeWindows(targets, windowTargets);
  const suggestions: RepairSuggestion[] = [];
  let rejected = 0;
  let anyWindow = false;

  for (let w = 0; w < windows.length; w++) {
    const partial = await requestWindow(chat, params, windows[w], scenes, allowedText, w, windows.length);
    if (!partial) continue;
    anyWindow = true;
    rejected += partial.rejected;

    for (const suggestion of partial.suggestions) {
      const scene = scenes[suggestion.sceneIndex];
      if (!scene) {
        rejected += 1;
        continue;
      }
      // Apply to the current narration: a scene can hold two flagged sentences.
      const index = scene.narration.indexOf(suggestion.original);
      if (index < 0) {
        rejected += 1;
        continue;
      }
      const before = scene.narration.slice(0, index);
      const after = scene.narration.slice(index + suggestion.original.length);
      scene.narration = `${before}${suggestion.rewritten}${after}`.replace(/\s+/g, ' ').trim();
      suggestions.push(suggestion);
    }
  }

  if (!anyWindow) return null;

  const seen = new Set<string>();
  const unique = suggestions.filter((suggestion) => {
    const key = targetKey(suggestion.panelIndex, suggestion.original);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return {
    scenes,
    suggestions: unique,
    requested: targets.length,
    rejected,
    changed: unique.length > 0
  };
}

/**
 * The rewrite pass is opt-in. Set ENABLE_SCRIPT_REWRITE=1 (or true/yes/on) to
 * repair flagged sentences before the deterministic removal safety net runs.
 */
export function isScriptRepairEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return /^(1|true|yes|on)$/i.test(String(env.ENABLE_SCRIPT_REWRITE ?? '').trim());
}
