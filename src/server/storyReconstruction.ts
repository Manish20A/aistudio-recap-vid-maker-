/**
 * Chronological story reconstruction.
 *
 * The narration pipeline used to move from per-panel extraction straight into
 * scene selection and then writing. That skipped the step a human recapper does
 * first: read the whole chapter and work out what actually happened, in what
 * order, and what caused what.
 *
 * This module is that step. It does not write narration and never sees an image.
 * It reads the structured panel evidence produced by the vision pass (visual,
 * OCR, action, labels, and the observed / stated / inferred / unknown fields),
 * groups the panels that show the same event, and returns an ordered timeline:
 *
 *   event -> cause -> result -> characters -> confidence
 *
 * Every claim carries its provenance so an inference can never silently become a
 * fact downstream:
 *
 *   observed - the image explicitly shows it
 *   stated   - the dialogue / caption explicitly says it
 *   inferred - the model believes it, but the panels do not prove it
 *   unknown  - it cannot be determined from the panels
 *
 * The reconstruction is best-effort. A missing provider, a parse failure or an
 * empty answer returns null; the caller keeps going with the normal pipeline.
 */
import type { LLMChatFn } from './aiCharacterLearner.js';
import type { EditorPanel } from './storyEditor.js';
import type { PageTextPayload } from '../types/recap.js';

export type EvidenceType = 'observed' | 'stated' | 'inferred' | 'unknown';

export interface ReconstructionClaim {
  claim: string;
  evidenceType: EvidenceType;
  /** Panel indices (the same 0-based indices used by EditorPanel.index). */
  panelRefs: number[];
  /**
   * Set by the confirmation pass. An `unknown` claim is checked against the
   * observed/stated panel evidence: `true` when it can be promoted, `false`
   * when it stays unresolved and must not be narrated as a fact.
   */
  confirmed?: boolean;
}

export interface ReconstructedEvent {
  eventId: number;
  /** Inclusive [first, last] panel index. */
  panelRange: [number, number];
  event: string;
  cause?: string;
  result?: string;
  characters: string[];
  claims: ReconstructionClaim[];
  confidence?: number;
  /**
   * False when the event has no observed/stated support and every claim that
   * could be checked stayed `unknown`. Downstream stages must not narrate an
   * unconfirmed event as a fact.
   */
  confirmed?: boolean;
}

export interface StoryReconstruction {
  events: ReconstructedEvent[];
  /** One sentence that connects the chapter's events into a spine. */
  throughLine?: string;
  openQuestions: string[];
  notes?: string;
}

export interface ReconstructionParams {
  panels: EditorPanel[];
  pageText?: PageTextPayload;
  seriesTitle?: string;
  chapterTitle?: string;
  /** Panels per model window. Long chapters are read in overlapping windows. */
  windowPanels?: number;
  windowOverlap?: number;
}

const DEFAULT_WINDOW_PANELS = 60;
const DEFAULT_WINDOW_OVERLAP = 8;
const MAX_EVENT_CHARS = 420;
const MAX_CAUSE_CHARS = 240;
const MAX_RESULT_CHARS = 240;
const MAX_CLAIM_CHARS = 260;
const MAX_EVENTS = 400;
const MAX_BLOCK_CHARS = 7000;

export const RECONSTRUCT_SYSTEM_PROMPT = `You are the story reconstruction analyst for a YouTube manhwa recap. You do NOT write narration. You read structured panel evidence and reconstruct what actually happened in the chapter.

YOUR JOB
Build a chronological timeline of events. Group panels that show the same event into one event. For each event, state what happened, what caused it (only when the panels establish a cause), what changed afterward, and who is involved.

SEQUENCE RULES
- Read the panels in reading order. Never reorder them.
- One event = one change in the story: a decision, a discovery, a reveal, a fight starting, a power shift, an arrival, a loss.
- An event's panel range is the span that shows it. Never let an event describe what happens after its own panel range.
- Do not narrate. Do not write "we see", "the panel shows", "the camera", or prose for the audience.
- A cause may connect two shown events ("because X, Y happens"). Never invent an event, ability, name, relationship, motive or outcome.
- A reaction belongs after the event that causes it. A character cannot know something before the panel that shows them learning it.

PROVENANCE RULES (the most important part)
Classify every claim you make:
- "observed": the image explicitly shows it.
- "stated": a dialogue bubble, caption or system line explicitly says it.
- "inferred": you believe it, but the panels do not directly prove it.
- "unknown": the panels cannot determine it.
Never label an inference as "observed". Never turn a guess into a stated fact. When the evidence is thin, prefer "unknown" over a confident answer.
Each claim is an object: { "claim": "...", "evidence_type": "observed|stated|inferred|unknown", "panel_refs": [0, 1] }.

WHAT IS NOT AN EVENT
- A promo card, credit screen, scanlation notice, chapter-title card or anti-scraper warning.
- A blank or all-black frame.
- A sound effect with no character and no change.
If a panel only adds texture, fold it into the nearest real event or leave it out. Do not invent an event to cover it.

OUTPUT
Return JSON only, no markdown:
{
  "events": [
    {
      "panel_range": [0, 3],
      "event": "what happened, in one concrete sentence",
      "cause": "what made it happen, or null",
      "result": "what changed afterward, or null",
      "characters": ["exact name or visible role"],
      "claims": [
        { "claim": "the protagonist enters the dungeon", "evidence_type": "observed", "panel_refs": [0, 1] }
      ],
      "confidence": 0.9
    }
  ],
  "through_line": "one sentence that connects the chapter's events",
  "open_questions": ["what the chapter leaves unresolved"],
  "notes": "optional: ambiguities or identities you could not resolve"
}`;

function cleanText(value: unknown, max = 400): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, max);
}

function asStringArray(value: unknown, maxItems = 8, maxLen = 80): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const text = cleanText(item, maxLen);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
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

function normalizeEvidenceType(value: unknown): EvidenceType {
  const text = cleanText(value, 24).toLowerCase();
  if (text === 'stated' || text === 'said' || text === 'printed' || text === 'dialogue') return 'stated';
  if (text === 'inferred' || text === 'inference' || text === 'guess' || text === 'hypothesis') return 'inferred';
  if (text === 'unknown' || text === 'uncertain' || text === 'unclear') return 'unknown';
  return 'observed';
}

function normalizePanelRefs(value: unknown, allowed: Set<number>): number[] {
  const raw: unknown[] = Array.isArray(value) ? value : [];
  const out: number[] = [];
  for (const item of raw) {
    const n = typeof item === 'number' ? item : Number.parseInt(String(item), 10);
    if (!Number.isFinite(n)) continue;
    const index = Math.trunc(n);
    if (!allowed.has(index)) continue;
    if (!out.includes(index)) out.push(index);
  }
  return out.sort((a, b) => a - b);
}

function normalizeClaims(value: unknown, allowed: Set<number>): ReconstructionClaim[] {
  if (!Array.isArray(value)) return [];
  const out: ReconstructionClaim[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as any;
    const claim = cleanText(raw.claim || raw.text || raw.statement, MAX_CLAIM_CHARS);
    if (!claim) continue;
    out.push({
      claim,
      evidenceType: normalizeEvidenceType(raw.evidence_type ?? raw.evidenceType ?? raw.status ?? raw.type),
      panelRefs: normalizePanelRefs(raw.panel_refs ?? raw.panelRefs ?? raw.panels, allowed)
    });
    if (out.length >= 12) break;
  }
  return out;
}

function normalizePanelRange(raw: any, allowed: Set<number>, claims: ReconstructionClaim[]): [number, number] | null {
  const source = raw?.panel_range ?? raw?.panelRange ?? raw?.panels ?? raw?.panel_refs;
  let refs: number[] = [];
  if (Array.isArray(source) && source.length >= 2) {
    refs = normalizePanelRefs(source, allowed);
  } else if (typeof source === 'number') {
    const n = Math.trunc(source);
    if (allowed.has(n)) refs = [n];
  }
  if (refs.length === 0) {
    refs = Array.from(new Set(claims.flatMap((claim) => claim.panelRefs))).sort((a, b) => a - b);
  }
  if (refs.length === 0) {
    // Last resort: a single-panel range from the event's own first reference.
    const first = claims[0]?.panelRefs[0];
    if (typeof first === 'number') refs = [first];
  }
  if (refs.length === 0) return null;
  return [refs[0], refs[refs.length - 1]];
}

function normalizeEvent(raw: any, allowed: Set<number>): ReconstructedEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const event = cleanText(raw.event || raw.what_happened || raw.description || raw.summary, MAX_EVENT_CHARS);
  if (!event) return null;
  const claims = normalizeClaims(raw.claims, allowed);
  const panelRange = normalizePanelRange(raw, allowed, claims);
  if (!panelRange) return null;
  const cause = cleanText(raw.cause, MAX_CAUSE_CHARS);
  const result = cleanText(raw.result ?? raw.outcome, MAX_RESULT_CHARS);
  const confidenceRaw = typeof raw.confidence === 'number' ? raw.confidence : Number(raw.confidence);
  const confidence = Number.isFinite(confidenceRaw)
    ? Math.min(1, Math.max(0, confidenceRaw))
    : undefined;
  return {
    eventId: 0,
    panelRange,
    event,
    cause: isNullishPhrase(cause) ? undefined : cause,
    result: isNullishPhrase(result) ? undefined : result,
    characters: asStringArray(raw.characters, 8, 80),
    claims,
    confidence
  };
}

function isNullishPhrase(value: string): boolean {
  const text = value.trim().toLowerCase();
  return !text || text === 'null' || text === 'none' || text === 'unknown' || text === 'n/a' || text === 'not stated';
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

function understandingLine(panel: EditorPanel): string {
  const u = panel.understanding;
  if (!u) return '';
  const parts: string[] = [];
  if (u.observed?.length) parts.push(`OBSERVED: ${u.observed.join('; ')}`);
  if (u.stated?.length) parts.push(`STATED: ${u.stated.join('; ')}`);
  if (u.inferred?.length) parts.push(`INFERRED: ${u.inferred.join('; ')}`);
  if (u.unknown?.length) parts.push(`UNKNOWN: ${u.unknown.join('; ')}`);
  if (u.location) parts.push(`LOCATION: ${u.location}`);
  if (u.storyFunction) parts.push(`FUNCTION: ${u.storyFunction}`);
  if (typeof u.confidence === 'number') parts.push(`CONFIDENCE: ${u.confidence.toFixed(2)}`);
  return parts.join(' | ');
}

function panelEvidenceLine(panel: EditorPanel): string {
  const visual = cleanText(panel.visual, 240) || 'none';
  const ocr = cleanText(panel.ocr, 500) || 'none';
  const labels = (panel.characters || []).slice(0, 6).join(', ') || 'none';
  const action = panel.action
    ? [panel.action.action, panel.action.pose, panel.action.hands, panel.action.contact, (panel.action.motionCues || []).join(', ')]
        .filter(Boolean)
        .join('; ')
    : '';
  const understanding = understandingLine(panel);
  return `#${panel.index} | VIS: ${visual} | OCR: ${ocr} | LABELS: ${labels}${action ? ` | ACTION: ${cleanText(action, 180)}` : ''}${understanding ? ` | ${cleanText(understanding, 520)}` : ''}`;
}

function pageTextBlock(panels: EditorPanel[], pageText?: PageTextPayload): string {
  if (!pageText || !Array.isArray(pageText.panels)) return '';
  const byPanel = new Map(pageText.panels.map((entry) => [entry.panelIndex, entry]));
  const rows: string[] = [];
  for (const panel of panels) {
    const entry = byPanel.get(panel.index);
    if (!entry) continue;
    const text = cleanText(entry.text, 500);
    const gap = cleanText(entry.gap, 240);
    if (!text && !gap) continue;
    rows.push(`#${panel.index} PAGE TEXT: ${text || 'none'}${gap ? ` | PAGE GAP: ${gap}` : ''}`);
  }
  if (rows.length === 0) return '';
  return `PRINTED ON THE FULL PAGE (page-level evidence; never paste it):\n${rows.join('\n')}`;
}

function continuityBlock(events: ReconstructedEvent[]): string {
  if (events.length === 0) return '';
  const recent = events.slice(-8).map((event) =>
    `- [${event.panelRange[0]}–${event.panelRange[1]}] ${event.event}${event.result ? ` -> ${event.result}` : ''}`
  );
  return `EVENTS ALREADY RECONSTRUCTED (do not repeat them; continue the timeline):\n${recent.join('\n')}`;
}

async function requestWindow(
  chat: LLMChatFn,
  params: ReconstructionParams,
  panels: EditorPanel[],
  allowed: Set<number>,
  continuity: string,
  windowIndex: number,
  windowCount: number
): Promise<StoryReconstruction | null> {
  const first = panels[0]?.index ?? 0;
  const last = panels[panels.length - 1]?.index ?? 0;
  const userPrompt = `CHAPTER: ${cleanText(params.chapterTitle || params.seriesTitle, 200) || 'unknown'}
SERIES: ${cleanText(params.seriesTitle, 200) || 'unknown'}
READING WINDOW: panels #${first}–#${last} (${windowIndex + 1} of ${windowCount})
${continuity ? `\n${continuity}\n` : ''}
PANELS IN READING ORDER:
${panels.map(panelEvidenceLine).join('\n')}
${(() => {
  const block = pageTextBlock(panels, params.pageText);
  return block ? `\n${block}\n` : '';
})()}

Reconstruct this span as a chronological event timeline. Use the panel indices shown above. Tag every claim as observed, stated, inferred or unknown. Return JSON only.`;

  let raw: string | null = null;
  try {
    raw = await chat([
      { role: 'system', content: RECONSTRUCT_SYSTEM_PROMPT },
      { role: 'user', content: userPrompt }
    ]);
  } catch {
    return null;
  }

  const parsed = parseJsonLoose(raw || '');
  if (!parsed) return null;

  const source: unknown[] =
    (Array.isArray(parsed.events) && parsed.events) ||
    (Array.isArray(parsed.timeline) && parsed.timeline) ||
    (Array.isArray(parsed.reconstruction?.events) && parsed.reconstruction.events) ||
    (Array.isArray(parsed.beats) && parsed.beats) ||
    [];

  const events: ReconstructedEvent[] = [];
  for (const item of source) {
    const event = normalizeEvent(item, allowed);
    if (event) events.push(event);
    if (events.length >= MAX_EVENTS) break;
  }

  const openQuestions = asStringArray(parsed.openQuestions ?? parsed.open_questions, 8, 200);
  const throughLine = cleanText(parsed.throughLine ?? parsed.through_line, 300);

  return {
    events,
    throughLine: throughLine || undefined,
    openQuestions,
    notes: cleanText(parsed.notes, 400) || undefined
  };
}

function eventTokens(value: string): Set<string> {
  return new Set(
    value
      .toLowerCase()
      .replace(/[^a-z0-9 ]+/g, ' ')
      .split(/\s+/)
      .filter((word) => word.length >= 3)
  );
}

function similarEvents(a: ReconstructedEvent, b: ReconstructedEvent): boolean {
  const overlap =
    Math.min(a.panelRange[1], b.panelRange[1]) - Math.max(a.panelRange[0], b.panelRange[0]) >= 0;
  if (!overlap) return false;
  if (a.event.toLowerCase() === b.event.toLowerCase()) return true;
  const at = eventTokens(a.event);
  const bt = eventTokens(b.event);
  if (at.size === 0 || bt.size === 0) return false;
  let shared = 0;
  for (const word of at) if (bt.has(word)) shared += 1;
  return shared / Math.min(at.size, bt.size) >= 0.75;
}

function mergeEvents(events: ReconstructedEvent[]): ReconstructedEvent[] {
  const ordered = events.slice().sort((a, b) =>
    a.panelRange[0] - b.panelRange[0] || a.panelRange[1] - b.panelRange[1]
  );
  const merged: ReconstructedEvent[] = [];
  for (const event of ordered) {
    const existing = merged.find((candidate) => similarEvents(candidate, event));
    if (!existing) {
      merged.push({ ...event, claims: [...event.claims], characters: [...event.characters] });
      continue;
    }
    // Keep the richer wording, widen the span, and union the evidence.
    if (event.event.length > existing.event.length) existing.event = event.event;
    existing.panelRange = [
      Math.min(existing.panelRange[0], event.panelRange[0]),
      Math.max(existing.panelRange[1], event.panelRange[1])
    ];
    if (!existing.cause && event.cause) existing.cause = event.cause;
    if (!existing.result && event.result) existing.result = event.result;
    existing.characters = Array.from(new Set([...existing.characters, ...event.characters]));
    const seen = new Set(existing.claims.map((claim) => claim.claim.toLowerCase()));
    for (const claim of event.claims) {
      if (!seen.has(claim.claim.toLowerCase())) {
        existing.claims.push(claim);
        seen.add(claim.claim.toLowerCase());
      }
    }
    if (typeof event.confidence === 'number') {
      existing.confidence = typeof existing.confidence === 'number'
        ? Math.max(existing.confidence, event.confidence)
        : event.confidence;
    }
  }
  merged.sort((a, b) => a.panelRange[0] - b.panelRange[0]);
  merged.forEach((event, index) => {
    event.eventId = index + 1;
  });
  return merged;
}

function pickThroughLine(lines: string[]): string | undefined {
  const unique = Array.from(new Set(lines.map((line) => cleanText(line, 300)).filter(Boolean)));
  if (unique.length === 0) return undefined;
  return unique.sort((a, b) => b.length - a.length)[0];
}

function uniqueLines(values: string[], maxLen = 200): string[] {
  const out: string[] = [];
  for (const value of values) {
    const text = cleanText(value, maxLen);
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

/**
 * Reconstruct the chapter as a chronological event timeline.
 *
 * Reads every provided panel, before any scene pruning. Returns null when no
 * provider is available, every window fails, or the model returns no events.
 */
export async function reconstructStory(
  chat: LLMChatFn,
  params: ReconstructionParams
): Promise<StoryReconstruction | null> {
  const panels = params.panels
    .filter((panel) => panel && Number.isFinite(panel.index))
    .slice()
    .sort((a, b) => a.index - b.index);
  if (panels.length === 0) return null;

  const windowPanels = Math.max(2, params.windowPanels ?? DEFAULT_WINDOW_PANELS);
  const windowOverlap = Math.min(
    windowPanels - 1,
    Math.max(0, params.windowOverlap ?? DEFAULT_WINDOW_OVERLAP)
  );
  const windows = makeWindows(panels, windowPanels, windowOverlap);
  const allowed = new Set(panels.map((panel) => panel.index));

  const collected: ReconstructedEvent[] = [];
  const throughLines: string[] = [];
  const questions: string[] = [];
  const notes: string[] = [];

  for (let w = 0; w < windows.length; w++) {
    const partial = await requestWindow(
      chat,
      params,
      windows[w],
      allowed,
      continuityBlock(collected),
      w,
      windows.length
    );
    if (!partial) continue;
    collected.push(...partial.events);
    if (partial.throughLine) throughLines.push(partial.throughLine);
    questions.push(...partial.openQuestions);
    if (partial.notes) notes.push(partial.notes);
  }

  if (collected.length === 0) return null;
  const events = mergeEvents(collected);
  if (events.length === 0) return null;

  return {
    events,
    throughLine: pickThroughLine(throughLines),
    openQuestions: uniqueLines(questions).slice(0, 12),
    notes: uniqueLines(notes, 400).slice(0, 6).join(' ') || undefined
  };
}

export interface ClaimConfirmationReport {
  /** Unknown claims that had panel evidence to check. */
  checked: number;
  /** Unknown claims promoted to observed or stated. */
  confirmed: number;
  /** Unknown claims that stayed unresolved. */
  unconfirmed: number;
}

export interface ClaimConfirmationResult {
  reconstruction: StoryReconstruction;
  report: ClaimConfirmationReport;
}

const CONFIRM_STOP = new Set([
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

const CONFIRM_MIN_RATIO = 0.66;

function stemWord(word: string): string {
  return word
    .replace(/ies$/i, 'y')
    .replace(/(?:ing|ed)$/i, '')
    .replace(/es$/i, '')
    .replace(/s$/i, '');
}

function claimTokens(text: string): Set<string> {
  const tokens = (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length >= 3 && !CONFIRM_STOP.has(word))
    .map(stemWord)
    .filter(Boolean);
  return new Set(tokens);
}

function actionText(panel: EditorPanel): string {
  const action = panel.action;
  if (!action) return '';
  return [
    action.action,
    action.pose,
    action.hands,
    action.facing,
    action.contact,
    action.lookTarget,
    action.transition,
    ...(action.motionCues || [])
  ].filter(Boolean).join(' ');
}

function panelEvidence(panel: EditorPanel): { all: string; stated: string } {
  const stated = [
    panel.ocr || '',
    ...(panel.understanding?.stated || [])
  ].filter(Boolean).join(' ');
  const observed = (panel.understanding?.observed || []).join(' ');
  const all = [
    panel.visual || '',
    panel.ocr || '',
    (panel.characters || []).join(' '),
    actionText(panel),
    observed,
    stated
  ].filter(Boolean).join(' ');
  return { all, stated };
}

function expandEventRange(range: [number, number]): number[] {
  const out: number[] = [];
  for (let i = Math.min(range[0], range[1]); i <= Math.max(range[0], range[1]); i++) out.push(i);
  return out;
}

/**
 * Confirmation pass for `unknown` claims.
 *
 * An unknown claim is the reconstruction saying "the panels cannot determine
 * this". Before such a claim can reach narration, check it against the
 * observed/stated panel evidence:
 *
 *   - strong overlap with the evidence -> promote it to observed or stated;
 *   - no overlap -> mark it `confirmed: false` so the block, the beats and the
 *     writer treat it as unresolved, never as a fact.
 *
 * This is deterministic and text-only. It never invents a claim and never
 * removes one; it only settles what the panels already support.
 */
export function confirmUnknownClaims(
  reconstruction: StoryReconstruction,
  panels: EditorPanel[]
): ClaimConfirmationResult {
  const byIndex = new Map<number, EditorPanel>();
  for (const panel of panels) {
    if (panel && Number.isFinite(panel.index)) byIndex.set(panel.index, panel);
  }

  let checked = 0;
  let confirmed = 0;
  let unconfirmed = 0;

  const events = reconstruction.events.map((event) => {
    const claims = event.claims.map((claim) => {
      const panelRefs = [...claim.panelRefs];
      if (claim.evidenceType !== 'unknown') {
        return { ...claim, panelRefs };
      }

      const refs = claim.panelRefs.length > 0 ? claim.panelRefs : expandEventRange(event.panelRange);
      const available = refs
        .map((index) => byIndex.get(index))
        .filter((panel): panel is EditorPanel => !!panel);
      if (available.length === 0) {
        // No evidence to check against; leave the claim unresolved but do not
        // punish it for missing input.
        return { ...claim, panelRefs };
      }

      checked += 1;
      const evidence = available.map(panelEvidence);
      const allText = evidence.map((item) => item.all).join(' ');
      const statedText = evidence.map((item) => item.stated).join(' ');
      const tokens = claimTokens(claim.claim);
      const evidenceTokens = claimTokens(allText);

      let shared = 0;
      for (const token of tokens) if (evidenceTokens.has(token)) shared += 1;
      const ratio = tokens.size > 0 ? shared / tokens.size : 0;
      const enough = tokens.size > 0 &&
        shared >= Math.min(3, tokens.size) &&
        ratio >= CONFIRM_MIN_RATIO;

      if (!enough) {
        unconfirmed += 1;
        return { ...claim, panelRefs, confirmed: false };
      }

      confirmed += 1;
      const statedTokens = claimTokens(statedText);
      let statedShared = 0;
      for (const token of tokens) if (statedTokens.has(token)) statedShared += 1;
      const evidenceType: EvidenceType =
        statedShared >= Math.max(1, Math.ceil(tokens.size * 0.5)) ? 'stated' : 'observed';
      return { ...claim, panelRefs, evidenceType, confirmed: true };
    });

    const confirmedEvent =
      claims.length === 0
        ? undefined
        : claims.some((claim) =>
            claim.confirmed === true || claim.evidenceType === 'observed' || claim.evidenceType === 'stated'
          )
          ? true
          : claims.some((claim) => claim.confirmed === false)
            ? false
            : undefined;

    return {
      ...event,
      claims,
      characters: [...event.characters],
      confirmed: confirmedEvent
    };
  });

  return {
    reconstruction: {
      ...reconstruction,
      events,
      openQuestions: [...reconstruction.openQuestions]
    },
    report: { checked, confirmed, unconfirmed }
  };
}

/**
 * Render the reconstruction as a compact block for the treatment prompt.
 *
 * The block restates the provenance rules so a downstream model cannot treat an
 * inference as a fact, and never writes narration from it.
 */
export function renderReconstructionBlock(
  reconstruction: StoryReconstruction | null | undefined,
  maxChars = MAX_BLOCK_CHARS
): string {
  if (!reconstruction || reconstruction.events.length === 0) return '';

  const lines: string[] = [
    'STORY RECONSTRUCTION (chronological timeline built from every panel in reading order; this is evidence, not narration):'
  ];

  for (const event of reconstruction.events) {
    const span = event.panelRange[0] === event.panelRange[1]
      ? `#${event.panelRange[0]}`
      : `#${event.panelRange[0]}–#${event.panelRange[1]}`;
    const unconfirmedEvent = event.confirmed === false ? ' [UNCONFIRMED EVENT — do not narrate as a fact]' : '';
    lines.push(`EVENT ${event.eventId} [${span}]: ${event.event}${unconfirmedEvent}`);
    if (event.cause) lines.push(`  cause: ${event.cause}`);
    if (event.result) lines.push(`  result: ${event.result}`);
    if (event.characters.length > 0) lines.push(`  characters: ${event.characters.join(', ')}`);
    for (const claim of event.claims) {
      const refs = claim.panelRefs.length > 0 ? ` (panels ${claim.panelRefs.map((i) => `#${i}`).join(', ')})` : '';
      const label = claim.evidenceType === 'unknown' && claim.confirmed === false
        ? 'unknown (UNCONFIRMED — do not narrate as a fact)'
        : claim.evidenceType;
      lines.push(`  ${label}: ${claim.claim}${refs}`);
    }
    if (typeof event.confidence === 'number') {
      lines.push(`  confidence: ${event.confidence.toFixed(2)}`);
    }
  }

  if (reconstruction.throughLine) lines.push(`THROUGH LINE: ${reconstruction.throughLine}`);
  if (reconstruction.openQuestions.length > 0) {
    lines.push(`OPEN QUESTIONS: ${reconstruction.openQuestions.join(' | ')}`);
  }
  if (reconstruction.notes) lines.push(`NOTES / UNRESOLVED: ${reconstruction.notes}`);

  lines.push(
    'HOW TO USE THIS: "observed" and "stated" claims are facts. "inferred" claims are labelled hypotheses, never facts. "unknown" is unresolved. An UNCONFIRMED event or claim has no observed/stated support: never narrate it as a fact and do not build a scene around it; at most leave it as an open question. Do not narrate an event before its panel range, and do not copy this block into narration. An event whose panels are not in the current panel list is continuity context only: use it to keep causes and identities consistent, but never turn it into a new scene.'
  );

  let block = lines.join('\n');
  if (block.length > maxChars) {
    block = `${block.slice(0, Math.max(0, maxChars - 80)).trimEnd()}\n[reconstruction truncated to fit the prompt budget]`;
  }
  return block;
}
