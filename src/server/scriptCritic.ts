/**
 * Optional LLM script critic.
 *
 * The deterministic verifier in `scriptVerification.ts` catches the clear,
 * mechanical problems (a line that narrates a later event, an inference stated
 * as fact, a number that is not in the evidence). This module is the softer
 * layer on top: a model reads the finished script beside the reconstructed
 * timeline and reports anything that still looks wrong — a contradiction, a
 * motive the chapter never establishes, a character who acts against the
 * established state, a beat that reads as invented.
 *
 * It is deliberately OPTIONAL and OFF BY DEFAULT. It costs a provider call and
 * quality is bounded by the model, so the live pipeline keeps using the
 * deterministic verifier only. Call it from `/api/critique-script`, or from a
 * caller that explicitly opts in.
 *
 * Best-effort: no provider, bad JSON or an empty answer returns null.
 */
import type { LLMChatFn } from './aiCharacterLearner.js';
import type { StoryReconstruction } from './storyReconstruction.js';

export type CriticSeverity = 'low' | 'medium' | 'high';

export interface CriticFinding {
  /** 0-based panel index the sentence is attached to. */
  panelIndex: number;
  sentence: string;
  /** Short category, e.g. "unsupported claim", "temporal", "contradiction". */
  issue: string;
  severity: CriticSeverity;
  detail?: string;
  suggestion?: string;
}

export interface CritiqueResult {
  findings: CriticFinding[];
  summary?: string;
}

export interface CritiqueScene {
  panelIndex: number;
  narration: string;
  visualDescription?: string;
  ocrText?: string;
}

export interface CritiqueParams {
  scenes: CritiqueScene[];
  reconstruction?: StoryReconstruction;
  seriesTitle?: string;
  chapterTitle?: string;
  /** Scenes per model window. Long scripts are read in overlapping windows. */
  windowScenes?: number;
  windowOverlap?: number;
}

const DEFAULT_WINDOW_SCENES = 40;
const DEFAULT_WINDOW_OVERLAP = 3;
const MAX_FINDINGS = 200;
const MAX_SENTENCE_CHARS = 320;

const SEVERITIES = new Set<CriticSeverity>(['low', 'medium', 'high']);

/**
 * The critic is opt-in. Set ENABLE_SCRIPT_CRITIC=1 (or true/yes/on) to run it
 * automatically after the deterministic grounding pass. Anything else leaves
 * the auto pipeline on the free, deterministic verifier only.
 */
export function isScriptCriticEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return /^(1|true|yes|on)$/i.test(String(env.ENABLE_SCRIPT_CRITIC ?? '').trim());
}

export const CRITIC_SYSTEM_PROMPT = `You are the continuity and grounding critic for a YouTube manhwa recap. You do NOT rewrite the script. You read a finished narration against a verified event timeline and report only problems a viewer would notice.

WHAT TO REPORT
- A sentence that states something the timeline does not establish (an invented motive, ability, relationship, outcome or off-screen event).
- A sentence that narrates an event out of order (before the panel that shows it).
- A sentence that treats an inference or unknown claim as a confirmed fact.
- A sentence that contradicts the timeline, another sentence, or the panel evidence shown.
- A sentence that attributes words or actions to the wrong character.

WHAT NOT TO REPORT
- Style, word choice, tone, length or pacing preferences.
- Anything the panel evidence supports, even if it is not in the timeline verbatim.
- A sentence that only describes what the panel visibly shows.

SEVERITY
- high: changes the story or spoils it (invented event, spoiler, contradiction).
- medium: an unsupported claim a viewer might accept as fact.
- low: a small ambiguity that does not change the story.

OUTPUT
Return JSON only, no markdown:
{
  "findings": [
    {
      "panel_index": 4,
      "sentence": "the exact sentence as written",
      "issue": "unsupported claim",
      "severity": "medium",
      "detail": "the timeline never says the father was alive",
      "suggestion": "an optional short correction, not a rewrite"
    }
  ],
  "summary": "one sentence"
}
If the script is clean, return { "findings": [], "summary": "no problems found" }.`;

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

function makeWindows<T>(items: T[], size: number, overlap: number): T[][] {
  if (items.length <= size) return [items];
  const step = Math.max(1, size - Math.max(0, overlap));
  const windows: T[][] = [];
  for (let start = 0; start < items.length; start += step) {
    windows.push(items.slice(start, start + size));
    if (start + size >= items.length) break;
  }
  return windows;
}

function eventLine(event: StoryReconstruction['events'][number]): string {
  const span = event.panelRange[0] === event.panelRange[1]
    ? `#${event.panelRange[0]}`
    : `#${event.panelRange[0]}–#${event.panelRange[1]}`;
  return [
    `EVENT ${event.eventId} [${span}] ${event.event}`,
    event.result ? `  result: ${event.result}` : '',
    event.claims.length > 0
      ? `  claims: ${event.claims.map((claim) => `${claim.evidenceType}: ${claim.claim}`).join('; ')}`
      : ''
  ].filter(Boolean).join('\n');
}

function sceneLine(scene: CritiqueScene): string {
  const narration = cleanText(scene.narration, 600) || 'none';
  return `PANEL #${scene.panelIndex}: ${narration}`;
}

function normalizeSeverity(value: unknown): CriticSeverity {
  const text = cleanText(value, 16).toLowerCase();
  return SEVERITIES.has(text as CriticSeverity) ? (text as CriticSeverity) : 'medium';
}

function normalizeFinding(raw: any, byPanel: Map<number, string>): CriticFinding | null {
  if (!raw || typeof raw !== 'object') return null;
  const panelRaw = raw.panel_index ?? raw.panelIndex ?? raw.panel;
  const panelIndex = typeof panelRaw === 'number' ? Math.trunc(panelRaw) : Number.parseInt(String(panelRaw), 10);
  if (!Number.isFinite(panelIndex) || !byPanel.has(panelIndex)) return null;

  const sentence = cleanText(raw.sentence ?? raw.text ?? raw.line, MAX_SENTENCE_CHARS);
  if (!sentence) return null;

  // The finding must point at a sentence that is actually in that scene; a
  // model that paraphrases or invents a line cannot be trusted to locate it.
  const sceneNarration = (byPanel.get(panelIndex) || '').replace(/\s+/g, ' ').trim();
  if (!sceneNarration.includes(sentence)) return null;

  const issue = cleanText(raw.issue ?? raw.problem ?? raw.category, 80) || 'unsupported claim';
  return {
    panelIndex,
    sentence,
    issue,
    severity: normalizeSeverity(raw.severity),
    detail: cleanText(raw.detail ?? raw.reason, 400) || undefined,
    suggestion: cleanText(raw.suggestion ?? raw.fix, 300) || undefined
  };
}

async function requestWindow(
  chat: LLMChatFn,
  params: CritiqueParams,
  scenes: CritiqueScene[],
  byPanel: Map<number, string>,
  windowIndex: number,
  windowCount: number
): Promise<CritiqueResult | null> {
  const timeline = params.reconstruction?.events?.length
    ? params.reconstruction.events.map(eventLine).join('\n\n')
    : 'No verified timeline was provided. Judge only internal consistency and the shown panel evidence.';
  const userPrompt = `CHAPTER: ${cleanText(params.chapterTitle || params.seriesTitle, 200) || 'unknown'}
SERIES: ${cleanText(params.seriesTitle, 200) || 'unknown'}
SCRIPT WINDOW: scenes ${windowIndex + 1} of ${windowCount}

VERIFIED EVENT TIMELINE (the standard; do not invent events):
${timeline}

FINISHED NARRATION (the script being reviewed):
${scenes.map(sceneLine).join('\n')}

Report the problems you find. Quote the sentence exactly. Return JSON only.`;

  let raw: string | null = null;
  try {
    raw = await chat([
      { role: 'system', content: CRITIC_SYSTEM_PROMPT },
      { role: 'user', content: userPrompt }
    ]);
  } catch {
    return null;
  }

  const parsed = parseJsonLoose(raw || '');
  if (!parsed) return null;
  const source: unknown[] =
    (Array.isArray(parsed.findings) && parsed.findings) ||
    (Array.isArray(parsed.issues) && parsed.issues) ||
    (Array.isArray(parsed.problems) && parsed.problems) ||
    [];

  const findings: CriticFinding[] = [];
  for (const item of source) {
    const finding = normalizeFinding(item, byPanel);
    if (finding) findings.push(finding);
    if (findings.length >= MAX_FINDINGS) break;
  }

  return {
    findings,
    summary: cleanText(parsed.summary, 400) || undefined
  };
}

/**
 * Ask a model to critique the finished script against the timeline.
 *
 * Returns null when there is no timeline, no script, or the provider fails.
 */
export async function critiqueScript(
  chat: LLMChatFn,
  params: CritiqueParams
): Promise<CritiqueResult | null> {
  const scenes = (params.scenes || []).filter((scene) =>
    scene && Number.isFinite(scene.panelIndex) && typeof scene.narration === 'string' && scene.narration.trim()
  );
  if (scenes.length === 0) return null;

  const byPanel = new Map<number, string>();
  for (const scene of scenes) byPanel.set(scene.panelIndex, scene.narration);

  const windowScenes = Math.max(4, params.windowScenes ?? DEFAULT_WINDOW_SCENES);
  const windowOverlap = Math.min(windowScenes - 1, Math.max(0, params.windowOverlap ?? DEFAULT_WINDOW_OVERLAP));
  const windows = makeWindows(scenes, windowScenes, windowOverlap);

  const collected: CriticFinding[] = [];
  const summaries: string[] = [];
  let anyResult = false;
  for (let w = 0; w < windows.length; w++) {
    const partial = await requestWindow(chat, params, windows[w], byPanel, w, windows.length);
    if (!partial) continue;
    anyResult = true;
    collected.push(...partial.findings);
    if (partial.summary) summaries.push(partial.summary);
  }

  if (!anyResult) return null;

  // A sentence can be seen in two overlapping windows; keep one finding per
  // (panel, sentence, issue).
  const seen = new Set<string>();
  const findings: CriticFinding[] = [];
  for (const finding of collected) {
    const key = `${finding.panelIndex}|${finding.issue}|${finding.sentence}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push(finding);
    if (findings.length >= MAX_FINDINGS) break;
  }

  findings.sort((a, b) => a.panelIndex - b.panelIndex || a.severity.localeCompare(b.severity));
  return {
    findings,
    summary: summaries.sort((a, b) => b.length - a.length)[0]
  };
}

const SEVERITY_RANK: Record<CriticSeverity, number> = { high: 0, medium: 1, low: 2 };

/**
 * Turn critic findings into operator-facing warnings for Step 4's existing
 * warnings list. High severity comes first and examples are capped.
 */
export function renderCritiqueWarnings(result: CritiqueResult | null | undefined, maxExamples = 6): string[] {
  if (!result || result.findings.length === 0) return [];
  const ordered = result.findings.slice().sort(
    (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.panelIndex - b.panelIndex
  );
  const warnings: string[] = [
    `Critic review: ${ordered.length} finding(s) — ${ordered.filter((f) => f.severity === 'high').length} high, ` +
    `${ordered.filter((f) => f.severity === 'medium').length} medium.`
  ];
  for (const finding of ordered.slice(0, Math.max(0, maxExamples))) {
    const detail = finding.detail ? ` ${finding.detail}` : '';
    warnings.push(
      `Panel ${finding.panelIndex + 1} [${finding.severity}] ${finding.issue}: "${finding.sentence.slice(0, 120)}"${detail}`
    );
  }
  if (ordered.length > maxExamples) {
    warnings.push(`${ordered.length - maxExamples} more finding(s) not listed.`);
  }
  return warnings;
}
