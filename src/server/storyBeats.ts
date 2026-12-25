/**
 * Story beats.
 *
 * The reconstruction answers "what happened, in what order, and what caused it".
 * This stage answers the next question: "which of those events does the recap
 * actually need to tell?" It turns the verified timeline into a ranked beat
 * sheet before any panel is pruned, so selection and narration are driven by the
 * story instead of by whichever frames survived the image filters.
 *
 * A beat is not narration and not a scene summary. It is a meaningful
 * development (a discovery, a betrayal, a fight starting, a power shift) with:
 *
 *   panels        - the frames that show it
 *   purpose       - what it does in the story
 *   importance    - 1-10 narrative weight
 *   mustInclude   - the recap cannot skip it
 *   cause/result  - the link to the events around it
 *
 * Best-effort, like reconstruction: no provider, bad JSON or an empty answer
 * returns null and the normal pipeline continues.
 */
import type { LLMChatFn } from './aiCharacterLearner.js';
import type { EditorPanel } from './storyEditor.js';
import type { EvidenceType, ReconstructedEvent, StoryReconstruction } from './storyReconstruction.js';

export type BeatPurpose =
  | 'hook'
  | 'setup'
  | 'revelation'
  | 'escalation'
  | 'reaction'
  | 'transition'
  | 'payoff'
  | 'cliffhanger';

export interface StoryBeat {
  beatId: number;
  /** Panel indices in reading order. */
  panels: number[];
  purpose: BeatPurpose;
  event: string;
  /** 1-10. Higher means the recap must spend time on it. */
  importance: number;
  emotionalImpact?: string;
  /** A beat the recap cannot skip. Used to protect panels from the budget. */
  mustInclude: boolean;
  cause?: string;
  result?: string;
  /**
   * Strongest evidence behind the events this beat covers. A beat with only
   * inferred/unknown evidence is not allowed to be must-include.
   */
  evidence?: EvidenceType;
  /**
   * False when every event behind this beat is an unconfirmed `unknown` event.
   * Such a beat is not must-include, has its weight capped, and is never
   * narrated as a fact.
   */
  confirmed?: boolean;
}

export interface StoryBeatPlan {
  beats: StoryBeat[];
  /** One sentence that connects the beats into a narrative spine. */
  spine?: string;
  /**
   * The anchor panels of every must-include beat: its first and last frame.
   *
   * Protecting the beat's whole span defeats selection entirely — a generous
   * planner marks most panels of most beats must-include, and then the runtime
   * budget, junk-closeup and duplicate passes can never drop anything. Two
   * anchors keep the beat in the cut while the rest of its frames are still
   * ranked normally.
   */
  mustIncludePanels: number[];
}

export interface StoryBeatParams {
  reconstruction: StoryReconstruction;
  /** Optional panel evidence, used only to keep names and indices grounded. */
  panels?: EditorPanel[];
  seriesTitle?: string;
  chapterTitle?: string;
  /** Events per model window. */
  windowEvents?: number;
  windowOverlap?: number;
}

const DEFAULT_WINDOW_EVENTS = 40;
const DEFAULT_WINDOW_OVERLAP = 4;
const MAX_BEATS = 240;
const MAX_BEAT_CHARS = 360;
const MAX_BLOCK_CHARS = 5200;
/** A must-include beat contributes at most its first and last frame. */
const MAX_ANCHORS_PER_BEAT = 2;

function beatAnchors(panels: number[]): number[] {
  const ordered = Array.from(new Set(panels)).sort((a, b) => a - b);
  if (ordered.length <= MAX_ANCHORS_PER_BEAT) return ordered;
  return [ordered[0], ordered[ordered.length - 1]];
}

const BEAT_PURPOSES = new Set<BeatPurpose>([
  'hook', 'setup', 'revelation', 'escalation', 'reaction', 'transition', 'payoff', 'cliffhanger'
]);

export const BEATS_SYSTEM_PROMPT = `You are the story beat editor for a YouTube manhwa recap. You do NOT write narration. You read a verified event timeline and decide which events the recap must tell, in what order, and how much weight each one deserves.

WHAT A BEAT IS
A beat is one meaningful development in the story: a discovery, a decision, a betrayal, a fight starting, a new enemy, a plan failing, a power shift, a loss, a reveal.
Group consecutive events that are part of the same development into one beat. Do not make one beat per panel and do not split a single development across several beats.

RANKING
- importance is 1-10. Reserve 9-10 for the events the chapter is built around: the inciting event, the central reveal, the climax, the final turn.
- must_include is true only when a viewer who skipped the beat would not understand the rest of the chapter. A reaction shot, a transition or a repeated beat is not must-include.
- purpose is one of: hook, setup, revelation, escalation, reaction, transition, payoff, cliffhanger.

RULES
- Use only the events in the timeline. Never invent an event, name, ability or outcome.
- Keep the timeline order. A beat's panels are the panels of the events it groups, and never extend past the last event in the beat.
- Do not narrate. Do not describe the art. Do not write sentences for the audience.
- If an event is too thin to matter, leave it out instead of inventing weight for it.
- An event marked UNCONFIRMED is not established by the panels. Never make it must-include, never rank it high, and prefer to omit it.
- A beat must have at least one panel.

OUTPUT
Return JSON only, no markdown:
{
  "beats": [
    {
      "event_ids": [1, 2],
      "panels": [0, 1, 2, 3],
      "purpose": "revelation",
      "event": "the lead discovers the object has changed his ability",
      "importance": 9,
      "emotional_impact": "high",
      "must_include": true,
      "cause": "the object activated",
      "result": "he understands his power has changed"
    }
  ],
  "spine": "one sentence that connects the beats"
}`;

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

function normalizePurpose(value: unknown): BeatPurpose {
  const text = cleanText(value, 24).toLowerCase();
  return BEAT_PURPOSES.has(text as BeatPurpose) ? (text as BeatPurpose) : 'escalation';
}

function clampImportance(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 5;
  return Math.min(10, Math.max(1, Math.round(n)));
}

function expandRange(range: [number, number], allowed: Set<number>): number[] {
  const out: number[] = [];
  for (let i = Math.min(range[0], range[1]); i <= Math.max(range[0], range[1]); i++) {
    if (allowed.has(i)) out.push(i);
  }
  return out;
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

function eventLine(event: ReconstructedEvent): string {
  const span = event.panelRange[0] === event.panelRange[1]
    ? `#${event.panelRange[0]}`
    : `#${event.panelRange[0]}–#${event.panelRange[1]}`;
  return [
    `EVENT ${event.eventId} [${span}] ${event.event}${event.confirmed === false ? ' [UNCONFIRMED — do not state it as fact; prefer to omit]' : ''}`,
    event.cause ? `  cause: ${event.cause}` : '',
    event.result ? `  result: ${event.result}` : '',
    event.characters.length > 0 ? `  characters: ${event.characters.join(', ')}` : '',
    typeof event.confidence === 'number' ? `  confidence: ${event.confidence.toFixed(2)}` : ''
  ].filter(Boolean).join('\n');
}

function normalizeBeat(
  raw: any,
  allowed: Set<number>,
  byId: Map<number, ReconstructedEvent>
): StoryBeat | null {
  if (!raw || typeof raw !== 'object') return null;
  const event = cleanText(raw.event || raw.what_happened || raw.description || raw.summary, MAX_BEAT_CHARS);
  if (!event) return null;

  const eventIdsRaw: unknown[] = Array.isArray(raw.event_ids)
    ? raw.event_ids
    : Array.isArray(raw.eventIds)
      ? raw.eventIds
      : Array.isArray(raw.events)
        ? raw.events
        : [];
  const eventIds: number[] = [];
  for (const item of eventIdsRaw) {
    const id = typeof item === 'number' ? item : Number.parseInt(String(item), 10);
    if (Number.isFinite(id) && byId.has(id) && !eventIds.includes(id)) eventIds.push(id);
  }

  const panels: number[] = [];
  const addPanel = (value: unknown) => {
    const n = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
    if (!Number.isFinite(n)) return;
    const index = Math.trunc(n);
    if (allowed.has(index) && !panels.includes(index)) panels.push(index);
  };
  const rangeSource = raw.panel_range ?? raw.panelRange;
  const listSource = raw.panels ?? raw.panel_refs ?? raw.panelRefs;
  if (Array.isArray(rangeSource) && rangeSource.length >= 2) {
    const a = Number(rangeSource[0]);
    const b = Number(rangeSource[1]);
    if (Number.isFinite(a) && Number.isFinite(b)) {
      for (const panel of expandRange([Math.trunc(a), Math.trunc(b)], allowed)) addPanel(panel);
    }
  } else if (Array.isArray(listSource)) {
    for (const panel of listSource) addPanel(panel);
  }
  if (panels.length === 0) {
    for (const id of eventIds) {
      const source = byId.get(id);
      if (source) for (const panel of expandRange(source.panelRange, allowed)) addPanel(panel);
    }
  }
  if (panels.length === 0) return null;
  panels.sort((a, b) => a - b);

  const firstEvent = eventIds.length > 0 ? byId.get(eventIds[0]) : undefined;
  const underlying = eventIds
    .map((id) => byId.get(id))
    .filter((event): event is ReconstructedEvent => !!event);
  const claims = underlying.flatMap((event) => event.claims);
  const evidence = strongestEvidence(claims.map((claim) => claim.evidenceType));

  // A beat covering an event that the confirmation pass could not confirm is
  // itself unconfirmed. Confirmed wins if any underlying event is confirmed.
  const confirmed = underlying.length === 0
    ? undefined
    : underlying.some((event) => event.confirmed === true)
      ? true
      : underlying.some((event) => event.confirmed === false)
        ? false
        : undefined;

  let importance = clampImportance(raw.importance ?? raw.weight ?? raw.score);
  let mustInclude = raw.must_include === true || raw.mustInclude === true ||
    (raw.must_include === undefined && raw.mustInclude === undefined && importance >= 9);

  // A beat backed only by inferred or unknown claims is a guess. It may still be
  // told, but it cannot be must-include and it cannot carry climax-level weight.
  if (evidence === 'inferred' || evidence === 'unknown') {
    mustInclude = false;
    importance = Math.min(importance, evidence === 'inferred' ? 6 : 4);
  }

  // Unconfirmed evidence is weaker than an inference: it is not part of the
  // story the recap can state, so it never drives a scene.
  if (confirmed === false) {
    mustInclude = false;
    importance = Math.min(importance, 2);
  }

  return {
    beatId: 0,
    panels,
    purpose: normalizePurpose(raw.purpose ?? raw.job ?? raw.type),
    event,
    importance,
    emotionalImpact: cleanText(raw.emotional_impact ?? raw.emotionalImpact ?? raw.emotion, 40) || undefined,
    mustInclude,
    evidence,
    confirmed,
    cause: cleanText(raw.cause, 240) || firstEvent?.cause,
    result: cleanText(raw.result ?? raw.outcome, 240) || firstEvent?.result
  };
}

function strongestEvidence(types: EvidenceType[]): EvidenceType | undefined {
  if (types.length === 0) return undefined;
  const rank: Record<EvidenceType, number> = { observed: 3, stated: 2, inferred: 1, unknown: 0 };
  let best: EvidenceType | undefined;
  for (const type of types) {
    if (!best || rank[type] > rank[best]) best = type;
  }
  return best;
}

function beatSimilarity(a: StoryBeat, b: StoryBeat): number {
  const overlap = a.panels.filter((panel) => b.panels.includes(panel)).length;
  if (overlap === 0) return 0;
  const at = new Set(a.event.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length >= 3));
  const bt = new Set(b.event.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length >= 3));
  if (at.size === 0 || bt.size === 0) return overlap > 0 ? 0.5 : 0;
  let shared = 0;
  for (const word of at) if (bt.has(word)) shared += 1;
  return shared / Math.min(at.size, bt.size);
}

function mergeBeats(beats: StoryBeat[]): StoryBeat[] {
  const ordered = beats.slice().sort((a, b) => a.panels[0] - b.panels[0] || a.panels[a.panels.length - 1] - b.panels[b.panels.length - 1]);
  const merged: StoryBeat[] = [];
  for (const beat of ordered) {
    const existing = merged.find((candidate) => beatSimilarity(candidate, beat) >= 0.7);
    if (!existing) {
      merged.push({ ...beat, panels: [...beat.panels] });
      continue;
    }
    if (beat.event.length > existing.event.length) existing.event = beat.event;
    existing.panels = Array.from(new Set([...existing.panels, ...beat.panels])).sort((a, b) => a - b);
    existing.importance = Math.max(existing.importance, beat.importance);
    existing.mustInclude = existing.mustInclude || beat.mustInclude;
    if (beat.evidence) {
      existing.evidence = strongestEvidence(
        [existing.evidence, beat.evidence].filter((type): type is EvidenceType => !!type)
      );
    }
    if (beat.confirmed === true) existing.confirmed = true;
    else if (beat.confirmed === false && existing.confirmed !== true) existing.confirmed = false;
    if (!existing.cause && beat.cause) existing.cause = beat.cause;
    if (!existing.result && beat.result) existing.result = beat.result;
    if (!existing.emotionalImpact && beat.emotionalImpact) existing.emotionalImpact = beat.emotionalImpact;
  }
  merged.sort((a, b) => a.panels[0] - b.panels[0]);
  merged.forEach((beat, index) => {
    beat.beatId = index + 1;
  });
  return merged;
}

async function requestWindow(
  chat: LLMChatFn,
  params: StoryBeatParams,
  events: ReconstructedEvent[],
  allowed: Set<number>,
  byId: Map<number, ReconstructedEvent>,
  windowIndex: number,
  windowCount: number
): Promise<{ beats: StoryBeat[]; spine?: string } | null> {
  const userPrompt = `CHAPTER: ${cleanText(params.chapterTitle || params.seriesTitle, 200) || 'unknown'}
SERIES: ${cleanText(params.seriesTitle, 200) || 'unknown'}
TIMELINE WINDOW: events ${events[0]?.eventId ?? 0}–${events[events.length - 1]?.eventId ?? 0} (${windowIndex + 1} of ${windowCount})

EVENT TIMELINE (verified; use only these events):
${events.map(eventLine).join('\n\n')}

Turn this span into ranked story beats. Use the event ids and panel indices shown above. Return JSON only.`;

  let raw: string | null = null;
  try {
    raw = await chat([
      { role: 'system', content: BEATS_SYSTEM_PROMPT },
      { role: 'user', content: userPrompt }
    ]);
  } catch {
    return null;
  }

  const parsed = parseJsonLoose(raw || '');
  if (!parsed) return null;
  const source: unknown[] =
    (Array.isArray(parsed.beats) && parsed.beats) ||
    (Array.isArray(parsed.storyBeats) && parsed.storyBeats) ||
    (Array.isArray(parsed.timeline) && parsed.timeline) ||
    [];

  const beats: StoryBeat[] = [];
  for (const item of source) {
    const beat = normalizeBeat(item, allowed, byId);
    if (beat) beats.push(beat);
    if (beats.length >= MAX_BEATS) break;
  }

  return {
    beats,
    spine: cleanText(parsed.spine ?? parsed.through_line ?? parsed.throughLine, 320) || undefined
  };
}

/**
 * Turn a verified reconstruction into a ranked story-beat plan.
 *
 * Consumes the timeline, not raw images. Returns null when there is no timeline
 * or the model cannot produce a usable beat.
 */
export async function buildStoryBeats(
  chat: LLMChatFn,
  params: StoryBeatParams
): Promise<StoryBeatPlan | null> {
  const events = params.reconstruction?.events ?? [];
  if (events.length === 0) return null;

  const eventPanels = events.flatMap((event) => event.panelRange);
  const minPanel = Math.min(...eventPanels);
  const maxPanel = Math.max(...eventPanels);
  const allowed = new Set<number>();
  for (let i = minPanel; i <= maxPanel; i++) allowed.add(i);
  // If the caller supplied panel indices, trust them as the authoritative set.
  for (const panel of params.panels ?? []) allowed.add(panel.index);
  if (allowed.size === 0) return null;

  const byId = new Map(events.map((event) => [event.eventId, event]));
  const windowEvents = Math.max(4, params.windowEvents ?? DEFAULT_WINDOW_EVENTS);
  const windowOverlap = Math.min(windowEvents - 1, Math.max(0, params.windowOverlap ?? DEFAULT_WINDOW_OVERLAP));
  const windows = makeWindows(events, windowEvents, windowOverlap);

  const collected: StoryBeat[] = [];
  const spines: string[] = [];
  for (let w = 0; w < windows.length; w++) {
    const partial = await requestWindow(chat, params, windows[w], allowed, byId, w, windows.length);
    if (!partial) continue;
    collected.push(...partial.beats);
    if (partial.spine) spines.push(partial.spine);
  }

  if (collected.length === 0) return null;
  const beats = mergeBeats(collected);
  if (beats.length === 0) return null;

  const mustIncludePanels = Array.from(new Set(
    beats.filter((beat) => beat.mustInclude).flatMap((beat) => beatAnchors(beat.panels))
  )).sort((a, b) => a - b);

  return {
    beats,
    spine: spines.sort((a, b) => b.length - a.length)[0],
    mustIncludePanels
  };
}

/**
 * Render the beat plan for the treatment prompt. Capped, and explicit that a
 * beat is a planning unit, not narration.
 */
export function renderBeatBlock(plan: StoryBeatPlan | null | undefined, maxChars = MAX_BLOCK_CHARS): string {
  if (!plan || plan.beats.length === 0) return '';
  const lines: string[] = [
    'STORY BEATS (ranked from the verified reconstruction; planning units, not narration):'
  ];
  for (const beat of plan.beats) {
    const first = beat.panels[0];
    const last = beat.panels[beat.panels.length - 1];
    const span = first === last ? `#${first}` : `#${first}–#${last}`;
    lines.push(
      `BEAT ${beat.beatId} [${span}] purpose: ${beat.purpose} | importance: ${beat.importance}/10${beat.mustInclude ? ' | MUST INCLUDE' : ''}${beat.evidence ? ` | evidence: ${beat.evidence}` : ''}${beat.confirmed === false ? ' | UNCONFIRMED' : ''}`
    );
    lines.push(`  event: ${beat.event}`);
    if (beat.confirmed === false) {
      lines.push('  unconfirmed: the panels do not establish this; do not narrate it as a fact and prefer to omit it');
    } else if (beat.evidence === 'inferred' || beat.evidence === 'unknown') {
      lines.push('  uncertainty: told only as a possibility, never as a confirmed fact');
    }
    if (beat.cause) lines.push(`  cause: ${beat.cause}`);
    if (beat.result) lines.push(`  result: ${beat.result}`);
    if (beat.emotionalImpact) lines.push(`  emotional impact: ${beat.emotionalImpact}`);
  }
  if (plan.spine) lines.push(`SPINE: ${plan.spine}`);
  lines.push(
    'HOW TO USE: These are the developments the recap must carry, in order. For the current panel window, only the beats whose panels are in the PANELS list apply; beats outside it are continuity context. Do not invent an event outside this list. A MUST INCLUDE beat inside the window is never skipped. Do not copy this block into narration.'
  );
  let block = lines.join('\n');
  if (block.length > maxChars) {
    block = `${block.slice(0, Math.max(0, maxChars - 80)).trimEnd()}\n[beat block truncated to fit the prompt budget]`;
  }
  return block;
}

export interface BeatCoverageReport {
  /** Must-include beats in the plan. */
  mustIncludeBeats: number;
  /** Must-include beats that have at least one narrated panel in the script. */
  coveredBeats: number;
  /** Beat ids with no narrated panel left in the final script. */
  missingBeatIds: number[];
  /** Panels belonging to a missing beat, sorted. */
  missingPanels: number[];
}

/**
 * Check the finished script against the beat plan.
 *
 * The budget protects must-include panels, but a later stage (endpoint guard,
 * description-only drop, script doctor, grounding repair) can still leave a
 * must-include beat without a voiced panel. This audit makes that visible
 * instead of silent. A beat counts as covered when any of its panels survives
 * with non-empty narration.
 */
export function auditBeatCoverage(
  plan: StoryBeatPlan | null | undefined,
  narratedPanels: Iterable<number>
): BeatCoverageReport {
  const report: BeatCoverageReport = {
    mustIncludeBeats: 0,
    coveredBeats: 0,
    missingBeatIds: [],
    missingPanels: []
  };
  if (!plan || plan.beats.length === 0) return report;

  const voiced = new Set<number>();
  for (const panel of narratedPanels) {
    const n = typeof panel === 'number' ? panel : Number(panel);
    if (Number.isFinite(n)) voiced.add(Math.trunc(n));
  }

  const missingPanels = new Set<number>();
  for (const beat of plan.beats) {
    if (!beat.mustInclude) continue;
    report.mustIncludeBeats += 1;
    const covered = beat.panels.some((panel) => voiced.has(panel));
    if (covered) {
      report.coveredBeats += 1;
      continue;
    }
    report.missingBeatIds.push(beat.beatId);
    for (const panel of beat.panels) missingPanels.add(panel);
  }
  report.missingPanels = Array.from(missingPanels).sort((a, b) => a - b);
  return report;
}
