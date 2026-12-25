/**
 * Story editor.
 *
 * The writer used to receive one vague visual caption per panel and a contract
 * that demanded exactly one line per panel. That contract is a caption machine:
 * it produces "He assembles a weapon, preparing for the job ahead." because the
 * only thing it knows is the picture. This module changes the unit of writing
 * from the panel to the beat.
 *
 * Two calls:
 *   1. planChapter  - reads the chapter once and returns a cast + a beat sheet.
 *                     Consecutive panels that show the same moment become one
 *                     beat, which is what removes the duplicate lines.
 *   2. writeBeats   - writes one continuous narration block per beat, in
 *                     chunks, with the previous lines in view.
 *
 * The cast is the editor's, not the vision model's. A vision label such as
 * "Hostile Forces" is a group, not a person, and is rejected here.
 */
import type { LLMChatFn } from './aiCharacterLearner.js';
import type { CastIdentity } from './castIdentity.js';
import type { ActionRead, PageTextPayload } from '../types/recap.js';
import { formatActionEvidence } from './actionReader.js';
import { cleanCastAlias, cleanPersonName, isValidPersonName } from './nameValidity.js';
import { directChapter, type DirectorResult } from './continuityDirector.js';
import {
  analyzeChapterTreatment,
  buildPanelNarration,
  planNarration,
  writeSegments,
  type ChapterTreatment,
  type NarrationSegment,
  type PanelNarration
} from './storyTreatment.js';

/**
 * Structured panel understanding.
 *
 * The vision pass separates what it can prove from what it is guessing. Downstream
 * stages must keep that distinction: an "inferred" line is a hypothesis, not a
 * fact, and "unknown" is a valid answer.
 */
export interface PanelUnderstanding {
  /** What the image explicitly shows. */
  observed?: string[];
  /** What dialogue, captions or system text explicitly says. */
  stated?: string[];
  /** What the model believes is happening without direct proof. */
  inferred?: string[];
  /** What the panels cannot determine. */
  unknown?: string[];
  location?: string;
  /** setup | revelation | escalation | reaction | transition | payoff | cliffhanger */
  storyFunction?: string;
  /** Model confidence in the observed + stated evidence, 0-1. */
  confidence?: number;
}

export interface EditorPanel {
  index: number;
  visual: string;
  ocr: string;
  characters: string[];
  /** Structured physical read; preferred over the prose caption for action. */
  action?: ActionRead;
  /** Provenance-tagged understanding from the vision pass. */
  understanding?: PanelUnderstanding;
}

export interface EditorCastEntry extends CastIdentity {
  /** Visible signature used when the page prints no name. */
  appearance?: string;
  /** Stable role descriptor ("the father", "the bully leader"). */
  epithet?: string;
}

/**
 * The scene contract is the state the chapter is playing out: what the lead
 * wants, what blocks it, and what failing costs. It is planned once, then every
 * beat is written against it so the chapter reads as one story instead of a
 * series of pictures.
 */
export interface SceneContract {
  goal?: string;
  obstacle?: string;
  stake?: string;
}

export interface EditorBeat {
  panels: number[];
  /** The concrete change in this beat. Never a pose or an artwork description. */
  event: string;
  /** The physical action that opens the beat, from the panel mechanics. */
  action?: string;
  /** The state change across the beat: "before -> after". */
  change?: string;
  /** What the actor is trying to do, when the panels show it. */
  intent?: string;
  /** What changed between this beat and the beat before it. */
  transition?: string;
  /** Printed dialogue/caption used by the beat, verbatim when possible. */
  dialogue?: string;
  /** Why the beat matters to the chapter. */
  why?: string;
  /** Narration written for the beat (set by `editChapter`). */
  text?: string;
}

export interface EditorResult {
  cast: EditorCastEntry[];
  beats: EditorBeat[];
  promise: string;
  location: string;
  openThreads: string[];
  /** What this chapter is playing out, planned once for the whole chapter. */
  sceneContract?: SceneContract;
  /** The story the writer worked from, kept for memory and for the report. */
  treatment?: ChapterTreatment;
  /** The narration plan: one segment per story unit. */
  segments?: NarrationSegment[];
  /** Per-panel narration, already split from each segment's paragraph. */
  panelNarration?: PanelNarration[];
  /** Which model/provider answered, for the report. */
  model?: string;
}

export interface EditChapterParams {
  panels: EditorPanel[];
  roster: CastIdentity[];
  chapterTitle?: string;
  seriesTitle?: string;
  synopsis?: string;
  tone?: string;
  /** Series bible, previous chapter treatment and carried story memory. */
  seriesContext?: string;
  storyMemoryBlock?: string;
  chapterPayoff?: string;
  toneDirective?: string;
  previousTreatment?: string;
  /** Page-level printed text (dialogue, captions, signs) for planner and writer. */
  pageText?: PageTextPayload;
  /**
   * Chronological story reconstruction from the whole chapter. Prior knowledge
   * for the treatment; it is evidence, not narration, and never replaces the
   * panels as the source of truth for what is shown.
   */
  reconstructionBlock?: string;
  /**
   * Ranked story beats derived from the reconstruction. The treatment uses them
   * to decide which developments the recap must carry.
   */
  beatsBlock?: string;
}

const MAX_CAST = 6;
const MIN_BEATS = 3;
// A beat is not capped at a small number. The editor writes ~one beat per six
// panels, so a 12-hour chapter plans a long beat sheet instead of being clamped
// to the same ~40 beats as a 90-panel chapter.
const MIN_BEATS_PER_WINDOW = 60;
const PLAN_WINDOW_PANELS = 120;
const PLAN_WINDOW_OVERLAP = 12;
// These caps only trim one panel's evidence text; they are not chapter limits.
// A 240-char OCR cap cut long manhwa captions mid-sentence, so the writer lost
// the second half of the reveal. Keep the full printed line.
const MAX_OCR_CHARS = 700;
const MAX_VISUAL_CHARS = 240;

/** One beat per ~6 panels, never fewer than a short chapter needs. */
function beatCapFor(panelCount: number): number {
  return Math.max(MIN_BEATS_PER_WINDOW, Math.ceil(panelCount / 6));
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

function cleanText(value: unknown, max = 400): string {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().slice(0, max)
    : '';
}

function words(value: string): number {
  return value.split(/\s+/).filter(Boolean).length;
}

function normalizeKey(value: string): string {
  return (value || '')
    .toLowerCase()
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A group is not a person. */
const GROUP_LABEL = /\b(?:bullies|thugs|gang|gangsters|guards|students|men|kids|classmates|enemies|soldiers|minions|henchmen|attackers|assailants|brothers|sisters|girls|boys|forces|hostiles|mob|crowd)\b/i;

function isGroupLabel(value: string): boolean {
  return GROUP_LABEL.test(value || '');
}

/**
 * "Young Master", "Boss", "Sir" are forms of address, not names. Treating one
 * as the lead's name let the writer call both Kal and the bully "the Young
 * Master" in the same chapter. The title can still live in `epithet`/`aliases`.
 */
const FORM_OF_ADDRESS = /^(?:the\s+)?(?:(?:young|old|dear|little|great)\s+)?(?:master|mistress|lord|lady|sir|madam|madame|mister|mr|mrs|ms|miss|doctor|dr|professor|prof|captain|capt|general|gen|boss|chief|prince|princess|king|queen|duke|duchess|count|countess|baron|baroness|senior|junior|sunbae|hoobae|oppa|hyung|noona|unnie|ahjussi|ajumma)$/i;

function isFormOfAddress(value: string): boolean {
  return FORM_OF_ADDRESS.test((value || '').trim());
}

/**
 * The treatment names the lead explicitly. If the cast's lead entry lost its
 * name (a form of address was rejected) or was labelled with an honorific, give
 * it the treatment's protagonist name so the writer narrates one consistent
 * person. A different real printed name is never overwritten.
 */
function alignProtagonistName(cast: EditorCastEntry[], protagonist?: string): EditorCastEntry[] {
  // The treatment often writes the lead as "Kal, a targeted student" or
  // "Kal (the lead)". Take the leading name; the description is not part of it.
  const name = cleanPersonName(cleanText(protagonist, 60).split(/[,;(:\-–—]/)[0].trim());
  if (!name) return cast;
  if (cast.some((entry) => normalizeKey(entry.name) === normalizeKey(name))) return cast;
  const lead = cast.find((entry) => entry.role === 'protagonist') || cast[0];
  if (!lead) return cast;
  if (lead.name && !isFormOfAddress(lead.name)) return cast;
  if (lead.name) {
    lead.aliases = Array.from(new Set([...(lead.aliases || []), lead.name])).slice(0, 4);
  }
  lead.name = name;
  return cast;
}

function normalizeCast(raw: any): EditorCastEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: EditorCastEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const roleRaw = cleanText(item.role, 30).toLowerCase();
    const role = /protagonist|hero|lead|main/.test(roleRaw)
      ? 'protagonist'
      : /antagonist|villain|enemy/.test(roleRaw)
        ? 'antagonist'
        : 'side';
    const rawName = cleanText(item.name, 60);
    // Shared name rules: "Healer Zaini" becomes "Zaini"; OCR fragments ("YoL")
    // and role phrases ("Strong Hunter") are not names at all.
    const name = cleanPersonName(rawName);
    const epithetRaw = cleanText(item.epithet, 60);
    const epithet = epithetRaw && !isGroupLabel(epithetRaw) ? epithetRaw : '';
    const appearance = cleanText(item.appearance, 120);
    if (!name && !epithet && !appearance) continue;
    const key = normalizeKey(name || epithet || appearance);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const aliases = Array.isArray(item.aliases)
      ? item.aliases
          .map((a: unknown) => cleanCastAlias(cleanText(a, 60)))
          .filter((a: string) => a && !isGroupLabel(a))
      : [];
    const aliasList = Array.from(new Set([...(epithet ? [epithet] : []), ...aliases]))
      .filter((alias) => normalizeKey(alias) !== key);
    out.push({
      name,
      role,
      aliases: aliasList.slice(0, 4),
      visualIdentifiers: appearance ? [appearance] : [],
      appearance: appearance || undefined,
      epithet: epithet || undefined
    });
    if (out.length >= MAX_CAST) break;
  }

  // One lead. If the editor missed it, promote the first entry that has a name,
  // otherwise the first entry at all.
  if (out.length > 0 && !out.some((entry) => entry.role === 'protagonist')) {
    const lead = out.find((entry) => entry.name) || out[0];
    lead.role = 'protagonist';
  }
  return out;
}

function normalizeSceneContract(raw: any): SceneContract | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const goal = cleanText(raw.goal, 180);
  const obstacle = cleanText(raw.obstacle, 180);
  const stake = cleanText(raw.stake, 180);
  if (!goal && !obstacle && !stake) return undefined;
  return {
    goal: goal || undefined,
    obstacle: obstacle || undefined,
    stake: stake || undefined
  };
}

function normalizeBeats(raw: any, panelIndices: Set<number>, maxBeats: number): EditorBeat[] {
  if (!Array.isArray(raw)) return [];
  const out: EditorBeat[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const event = cleanText(item.event, 240);
    if (!event || words(event) < 3) continue;
    const panels: number[] = Array.isArray(item.panels)
      ? Array.from(
          new Set(
            (item.panels as unknown[])
              .map((p) => (typeof p === 'number' ? Math.trunc(p) : Number.parseInt(String(p), 10)))
              .filter((p) => Number.isFinite(p) && panelIndices.has(p))
          )
        ).sort((a, b) => a - b)
      : [];
    if (panels.length === 0) continue;
    const dialogue = cleanText(item.dialogue, 300);
    const why = cleanText(item.why, 200);
    out.push({
      panels,
      event,
      action: cleanText(item.action, 160) || undefined,
      change: cleanText(item.change, 220) || undefined,
      intent: cleanText(item.intent, 180) || undefined,
      transition: cleanText(item.transition, 180) || undefined,
      dialogue: dialogue || undefined,
      why: why || undefined
    });
  }
  out.sort((a, b) => a.panels[0] - b.panels[0]);
  return out.slice(0, Math.max(1, maxBeats));
}

function buildPanelBlock(panels: EditorPanel[]): string {
  return panels.map((panel) => {
    const visual = cleanText(panel.visual, MAX_VISUAL_CHARS) || 'none';
    const ocr = cleanText(panel.ocr, MAX_OCR_CHARS) || 'none';
    const characters = (panel.characters || []).slice(0, 6).join(', ') || 'none';
    const action = formatActionEvidence(panel.action);
    return `#${panel.index} | VIS: ${visual} | OCR: ${ocr} | LABELS: ${characters}${action ? ` | ACTION: ${action}` : ''}`;
  }).join('\n');
}

function rosterBlock(roster: CastIdentity[]): string {
  if (roster.length === 0) return '(none — the art prints no names)';
  return roster
    .slice(0, 14)
    .map((entry) => `- ${entry.name}${entry.role ? ` (${entry.role})` : ''}${entry.aliases?.length ? ` / ${entry.aliases.slice(0, 2).join(' / ')}` : ''}`)
    .join('\n');
}

const EDITOR_SYSTEM_PROMPT = `You are the story editor for a YouTube manhwa recap. You do not write prose. You read panel evidence and produce a cast list, a scene contract, and a beat sheet.

EVIDENCE RULES:
- OCR is the printed dialogue or caption. It is the strongest evidence. When you use it, keep its meaning and quote it when it is short.
- VISUAL is a short machine description and can be vague or wrong. Use it only for who is present and what physically happens.
- ACTION is the panel's physical mechanics (hands, pose, motion cues, what changed since the previous panel). It is more reliable than VISUAL for what a body is doing. An arm drawn back with a clenched fist is a wind-up, not a salute.
- Never invent a name, event, ability, relationship, motive, dialogue, emotion or outcome that the evidence does not show. Describe only physical actions the panels support; never invent an action or reaction.
- A camera transition (zoom, pan, cut, angle change, speed lines, repeated pose) is not a scene transition. Group beats by what physically changes in the story.
- Character action belongs to the person the panel shows acting, speaking or reacting; check LABELS against VISUAL before naming someone, and never swap two characters' actions.
- A group ("the bullies", "hostile forces", "the guards", "the crowd") is not a person. Never put a group in the cast.

CAST RULES:
- Exactly 1 protagonist. Up to 2 antagonists. Up to 3 side characters who appear repeatedly.
- Use a printed name only if it appears in the OCR. Otherwise set "name" to "" and give a stable "epithet" ("the father", "the bully leader") and a short "appearance".
- One person, one entry. Merge labels that clearly mean the same person, but never merge two different people because they share clothing, hair or role.
- Never use a role label as a name: "the student", "the bully", "the man" are not names.
- Never use placeholder labels such as "the figure", "the person", "the protagonist" or "the one in ..." as a name, epithet or alias.
- Never give two different people the same name, epithet or alias.

SCENE CONTRACT:
- State the chapter as one scene: "goal" (what the lead wants), "obstacle" (what blocks it), "stake" (what failing costs). Keep it to what the panels actually show. This is the spine every beat is written against.

BEAT RULES:
- A beat is a CHANGE IN SCENE STATE, not a visual grouping: goal -> obstacle -> decision -> consequence. If two panels show the same state, they are one beat. If a single panel changes the state, it is its own beat.
- Plan roughly one beat per 5-7 panels. A longer chapter gets more beats; there is no fixed cap.
- Every beat must cite at least one panel index and one concrete fact (an action, a printed line, or a consequence).
- "event" is what changes, in one concrete sentence.
- "action" is the physical action that opens the beat, taken from ACTION or OCR. Leave it empty when the panels show no action.
- "change" is the state across the beat: "X was true, now Y is true".
- "intent" is what the actor is trying to do, only when the panels show it. Otherwise leave it empty.
- "transition" is what changed between this beat and the beat before it.
- "why" is why the beat matters to the audience: the stakes, the reaction it causes, or the question it opens.
- "dialogue" is the printed line or its meaning. Phrase the beat's event so ordinary dialogue becomes a narrated action ("the teacher demands an explanation"), not a copied bubble. Never include raw laughter ("hahaha"), subtitle fragments or transcription noise.
- Never write "he stands", "he stares", "the camera", "we see", "the tension is palpable", or a description of the artwork.
- Write complete, grammatical sentences in "event", "change" and "why". No fragments, dangling clauses, or unexplained "Then/And/So/When" sentence openers.
- Do not repeat an action or emotional reaction already covered by an earlier beat; state only the new development.
- Use a consistent third-person voice; no robotic phrasing or exaggerated drama.
- Order the beats in reading order. Before returning, read the beat sheet consecutively and fix any identity inconsistency, repetition or broken sentence.

Return JSON only, no markdown:
{
  "cast": [
    {"name": "", "role": "protagonist|antagonist|side", "epithet": "", "appearance": "", "aliases": []}
  ],
  "sceneContract": {"goal": "", "obstacle": "", "stake": ""},
  "beats": [
    {"panels": [0, 1], "event": "what changes, in one concrete sentence", "action": "physical action that opens the beat", "change": "state before -> after", "intent": "what they are trying to do", "transition": "what changed since the previous beat", "dialogue": "printed line or empty", "why": "why it matters"}
  ],
  "promise": "one sentence: what this chapter is about",
  "location": "where the chapter takes place",
  "openThreads": ["unresolved thread"]
}`;

function makePanelWindows(panels: EditorPanel[]): EditorPanel[][] {
  if (panels.length <= PLAN_WINDOW_PANELS) return [panels];
  const step = PLAN_WINDOW_PANELS - PLAN_WINDOW_OVERLAP;
  const windows: EditorPanel[][] = [];
  for (let start = 0; start < panels.length; start += step) {
    windows.push(panels.slice(start, start + PLAN_WINDOW_PANELS));
    if (start + PLAN_WINDOW_PANELS >= panels.length) break;
  }
  return windows;
}

function editorCastKey(entry: EditorCastEntry): string {
  return normalizeKey(entry.name || entry.epithet || entry.appearance || '');
}

function mergeEditorCast(target: EditorCastEntry[], incoming: EditorCastEntry[]): void {
  for (const entry of incoming) {
    const key = editorCastKey(entry);
    if (!key) continue;
    const existing = target.find((candidate) => editorCastKey(candidate) === key);
    if (!existing) {
      target.push({ ...entry });
      continue;
    }
    if (!existing.name && entry.name) existing.name = entry.name;
    if (!existing.epithet && entry.epithet) existing.epithet = entry.epithet;
    if (!existing.appearance && entry.appearance) existing.appearance = entry.appearance;
    if (entry.role === 'protagonist' && existing.role !== 'protagonist') existing.role = 'protagonist';
    existing.aliases = Array.from(new Set([...(existing.aliases || []), ...(entry.aliases || [])]));
    existing.visualIdentifiers = Array.from(new Set([
      ...(existing.visualIdentifiers || []),
      ...(entry.visualIdentifiers || [])
    ]));
  }
}

/**
 * Overlapping treatment windows can return the same person twice with slightly
 * different epithets, and demoting an unprinted name to "" can make two entries
 * collide after `normalizeCast` has already deduped them. Fold the duplicates
 * again after name enforcement, and keep exactly one lead.
 */
function dedupeEditorCast(cast: EditorCastEntry[]): EditorCastEntry[] {
  const out: EditorCastEntry[] = [];
  for (const entry of cast) mergeEditorCast(out, [entry]);
  const lead = out.find((entry) => entry.role === 'protagonist');
  if (lead) {
    for (const entry of out) {
      if (entry === lead || entry.role !== 'protagonist') continue;
      entry.role = 'side';
      lead.aliases = Array.from(new Set([
        ...(lead.aliases || []),
        entry.epithet || '',
        entry.name || '',
        ...(entry.aliases || [])
      ].filter(Boolean)));
      lead.visualIdentifiers = Array.from(new Set([
        ...(lead.visualIdentifiers || []),
        ...(entry.visualIdentifiers || [])
      ]));
    }
  }
  return out;
}

function chapterOcrKey(panels: EditorPanel[], pageText?: PageTextPayload): string {
  const crop = panels.map((panel) => (panel.ocr || ''));
  // Page text is part of the chapter's printed record. A name printed in a
  // caption the crop clipped is still printed, so it must not be demoted to an
  // invented name just because the crop OCR never saw it.
  const page = pageText
    ? [
        ...pageText.panels.map((entry) => `${entry.text || ''} ${entry.gap || ''}`),
        ...pageText.printedNames
      ]
    : [];
  return [...crop, ...page]
    .join(' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[^a-z0-9]/g, '');
}

/**
 * A name is only real if the page printed it. The editor is told this, but a
 * model can still lift a plausible name from the roster or invent one. Demote
 * anything the OCR does not contain to a visible role, so the lead cannot be
 * handed an invented name on chapter one. The check uses the whole chapter's
 * OCR, so a name first printed in another window is still valid here.
 */
function enforcePrintedCast(cast: EditorCastEntry[], ocrKey: string): EditorCastEntry[] {
  for (const entry of cast) {
    // Validate the name itself before trusting the OCR substring test: the
    // page can print "YOL" or "Strong Hunter" inside a sentence, and the old
    // substring check then promoted that fragment to a cast name.
    entry.name = cleanPersonName(entry.name);
    entry.aliases = (entry.aliases || [])
      .map((alias) => cleanCastAlias(alias))
      .filter((alias) => {
        const aliasKey = (alias || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        if (!aliasKey) return false;
        return /^the\b/i.test(alias) || ocrKey.includes(aliasKey);
      });
    if (!entry.name) continue;
    const nameKey = entry.name.toLowerCase().replace(/[^a-z0-9]/g, '');
    const aliasesKey = (entry.aliases || [])
      .map((alias) => alias.toLowerCase().replace(/[^a-z0-9]/g, ''));
    if (nameKey && ocrKey.includes(nameKey)) {
      // Drop aliases that only repeat the owner's own name ("Healer Zaini").
      entry.aliases = (entry.aliases || []).filter((alias, index) => {
        if (/^the\b/i.test(alias)) return true;
        const aliasKey = aliasesKey[index] || '';
        if (!aliasKey) return false;
        if (aliasKey === nameKey) return false;
        // A different printed name is another person, never an alias.
        if (isValidPersonName(alias) && !aliasKey.includes(nameKey) && !nameKey.includes(aliasKey)) return false;
        return true;
      });
      continue;
    }
    entry.name = '';
  }
  return cast;
}

function buildContinuityContext(
  cast: EditorCastEntry[],
  beats: EditorBeat[],
  location: string,
  sceneContract?: SceneContract
): string {
  const castLines = cast.length > 0
    ? cast
        .map((entry) => `- ${entry.name || entry.epithet || entry.appearance || 'unknown'}${entry.role === 'protagonist' ? ' (the lead)' : ''}`)
        .join('\n')
    : '(none yet)';
  const beatLines = beats.length > 0
    ? beats.map((beat) => `- ${beat.event}`).join('\n')
    : '(none yet)';
  const contractLines = sceneContract && (sceneContract.goal || sceneContract.obstacle || sceneContract.stake)
    ? `\nSCENE CONTRACT: goal: ${sceneContract.goal || 'unknown'} | obstacle: ${sceneContract.obstacle || 'unknown'} | stake: ${sceneContract.stake || 'unknown'}`
    : '';
  return `CONTINUITY FROM EARLIER PANELS OF THIS CHAPTER (continue the same story; do not restart it, and do not give an existing person a new label):
CAST SO FAR:
${castLines}
LOCATION: ${location || 'unknown'}${contractLines}
LAST BEATS:
${beatLines}`;
}

/**
 * Plans one window of panels. Long chapters are planned in overlapping windows
 * so a 12-hour series is not clamped to the first 120 panels; a short chapter is
 * a single window and pays no extra call.
 */
async function planWindow(
  chat: LLMChatFn,
  params: EditChapterParams,
  panels: EditorPanel[],
  ocrKey: string,
  continuity: string
): Promise<EditorResult | null> {
  const userPrompt = `CHAPTER: ${params.chapterTitle || params.seriesTitle || 'unknown'}
SERIES: ${params.seriesTitle || 'unknown'}
TONE: ${params.tone || 'auto'}
SYNOPSIS (may be wrong; trust the panels): ${cleanText(params.synopsis, 500) || 'none'}
${continuity ? `\n${continuity}\n` : ''}
ROSTER FROM THE VISION PASS (may be wrong; trust OCR over it):
${rosterBlock(params.roster)}

PANELS (reading order):
${buildPanelBlock(panels)}

Write the cast, the scene contract, and the beat sheet now.`;

  let raw: string | null = null;
  try {
    raw = await chat([
      { role: 'system', content: EDITOR_SYSTEM_PROMPT },
      { role: 'user', content: userPrompt }
    ]);
  } catch {
    return null;
  }
  const parsed = parseJsonLoose(raw || '');
  if (!parsed) return null;

  const panelIndices = new Set(panels.map((panel) => panel.index));
  const cast = enforcePrintedCast(normalizeCast(parsed.cast), ocrKey);

  const beats = normalizeBeats(parsed.beats, panelIndices, beatCapFor(panels.length));
  if (beats.length === 0) return null;

  return {
    cast,
    beats,
    promise: cleanText(parsed.promise, 240) || cleanText(params.synopsis, 240),
    location: cleanText(parsed.location, 120),
    sceneContract: normalizeSceneContract(parsed.sceneContract),
    openThreads: Array.isArray(parsed.openThreads)
      ? parsed.openThreads.map((t: unknown) => cleanText(t, 140)).filter(Boolean).slice(0, 8)
      : []
  };
}

export async function planChapter(
  chat: LLMChatFn,
  params: EditChapterParams
): Promise<EditorResult | null> {
  if (params.panels.length === 0) return null;

  const ocrKey = chapterOcrKey(params.panels);

  const windows = makePanelWindows(params.panels);
  const cast: EditorCastEntry[] = [];
  const beats: EditorBeat[] = [];
  const openThreads: string[] = [];
  const seenBeats = new Set<string>();
  let promise = '';
  let location = '';
  let sceneContract: SceneContract | undefined;

  for (let w = 0; w < windows.length; w++) {
    const continuity = w === 0
      ? ''
      : buildContinuityContext(cast, beats.slice(-3), location, sceneContract);
    const partial = await planWindow(chat, params, windows[w], ocrKey, continuity);
    if (!partial) {
      // One unreadable window must not throw away the plan for a 12-hour
      // chapter. A single-window chapter still fails closed.
      if (windows.length === 1) return null;
      continue;
    }
    if (!promise) promise = partial.promise;
    if (!location && partial.location) location = partial.location;
    if (partial.sceneContract) {
      sceneContract = {
        goal: sceneContract?.goal || partial.sceneContract.goal,
        obstacle: sceneContract?.obstacle || partial.sceneContract.obstacle,
        stake: sceneContract?.stake || partial.sceneContract.stake
      };
    }
    mergeEditorCast(cast, partial.cast);
    for (const beat of partial.beats) {
      const signature = beat.panels.join(',');
      if (seenBeats.has(signature)) continue;
      seenBeats.add(signature);
      beats.push(beat);
    }
    openThreads.push(...partial.openThreads);
  }

  if (beats.length < MIN_BEATS) return null;
  beats.sort((a, b) => a.panels[0] - b.panels[0]);

  return {
    cast: cast.slice(0, MAX_CAST),
    beats,
    promise,
    location,
    sceneContract,
    openThreads: Array.from(new Set(openThreads)).slice(0, 8)
  };
}

const WRITER_SYSTEM_PROMPT = `You are writing the narration for a YouTube manhwa recap. You write one continuous story in third person, present tense.

RULES:
- One beat = one narration block. 1-2 sentences, 8-32 words.
- Every line is complete, grammatical, natural English. No fragments, dangling clauses, clipped captions or dropped subjects. Never start with an unexplained "Then", "And", "So" or "When"; a connector must join a full clause that follows from the previous line. Fix punctuation and capitalization.
- Character names are locked to the cast. Never write "the figure", "the person", "the one in ...", "the protagonist" or "the lead" as a stand-in. Never merge two characters or swap who acts, speaks or reacts.
- Compare each beat with the previous five lines; never repeat the same action or emotional reaction. Advance the continuous action instead.
- Describe only actions the beat's panels support. Never invent physical actions, dialogue, emotions or relationships. Do not turn a camera transition (angle change, zoom, cut, repeated pose) into a story event; stay grounded when the evidence is unclear.
- Use a consistent third-person present-tense recap voice; no raw laughter ("hahaha"), subtitle fragments, transcript noise or exaggerated drama.
- A beat is a SPAN, not a frame. The panels listed under a beat are the whole change: narrate the change across them, not the first picture. If the beat moves from a wind-up to an impact, say the punch lands, not that he raises his arm.
- Start from the beat's action or printed dialogue, not from a description of the artwork.
- Use "action", "change" and "transition" as the facts. They come from the panels' mechanics. Never replace them with a different action.
- The scene contract is the spine: every beat should move the goal, the obstacle or the stake.
- Never describe the image: no "stands", "stares", "we see", "the camera", "the tension is palpable".
- Never invent an event, ability, name, motive or outcome.
- Do not repeat a fact that an earlier line already used. If a beat adds no new information, continue the previous line instead of starting a new event.
- Use the cast names exactly. Full name on first appearance, short name after; "he" between. Never "our boy", "bro" or "my guy".
- Banned filler: "preparing for", "confirming", "deciding to", "realizing", "as if", "likely", "seems to", "begins to", "starts to", "the tension".
- No meta bridge: never "But it started with this."
- Connect each block to the previous one: open from the last line's result or reaction, not from a fresh introduction or a new setting.
- Tell it like an exciting story to a friend, not a report. Use cause and effect ("but", "because", "so", "which is why") when it is true to the event.
- Vary the energy with the beat (calm setup, fast fight, cold betrayal, lighter comedy) and vary sentence openings; never start two lines the same way.
- Do not use stock recap filler ("little did he know", "to his surprise", "at that moment", "suddenly", "without wasting any time", "before he could even react", "and that's when"); use a concrete reaction or consequence instead.
- Never state, hint at or set up what happens in a later beat. End on the pressure inside this beat, not a preview of the next one.
- Convert dialogue into third-person narration: say who speaks, who they address and what the words mean. Never paste a speech bubble ("Fang Zhou, what do you think you're doing!"). Keep a pivotal line only when its exact wording carries the beat, inside a sentence that names the speaker.
- In action, chain attacker, defender, cause and effect with names ("He catches the blade bare-handed, grabs his opponent's wrist and sends him flying."); do not list separate poses or blows.
- For reactions, say why the moment matters, not only what a face does ("Seeing the display of power, the students can hardly believe what they witness.").
- Match pacing to the beat: fast and direct in action, concise in explanations, slower in emotional turns, suspenseful before a power reveal and clear about its impact.
- Before returning, read every line consecutively as one script and fix any name inconsistency, repeated action or emotional reaction from the previous five lines, fragment, unexplained "Then/And/So/When" opener, abrupt transition, punctuation/capitalization slip, invented event or action, copied dialogue, image description or unnatural expression. Rewrite any line that fails.

Return JSON only, no markdown:
{"lines": ["line 1", "line 2", ...]}`;

/** Removes the model's favourite trailing purpose clauses and filler frames. */
function scrubFiller(line: string): string {
  return line
    .replace(/,\s*(?:preparing|confirming|deciding|realizing|beginning|starting|as if|likely|seemingly|apparently|the tension)[^.!?]*([.!?]|$)/gi, '$1')
    .replace(/\s+(?:as if|as though|seemingly|apparently|likely)\b[^.!?]*([.!?]|$)/gi, '$1')
    // Editorial / thankless filler frames that add words but no event.
    .replace(/\b(?:in (?:that|this) moment|at that moment)\b,?\s*/gi, '')
    .replace(/\bwithout (?:a word|saying a word|hesitation)\b,?\s*/gi, '')
    .replace(/\b(?:seemingly|apparently|likely|as expected)\b\s*/gi, '')
    .replace(/\b(?:a|the) (?:testament|reminder|symbol|sign) (?:to|of)\b[^.!?]*([.!?]|$)/gi, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function scrubLine(line: string): string {
  return scrubFiller(
    line
      .replace(/^\s*(?:panel|scene)\s*\d+\s*[:：-]\s*/i, '')
      .replace(/\s*(?:but\s+)?it\s+(?:all\s+)?started\s+with\s+this[.!?]?/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

function jaccard(a: string, b: string): number {
  const sa = new Set(a.toLowerCase().match(/\b\w+\b/g) || []);
  const sb = new Set(b.toLowerCase().match(/\b\w+\b/g) || []);
  let inter = 0;
  for (const word of sa) if (sb.has(word)) inter++;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

export interface WrittenBeat extends EditorBeat {
  text: string;
}

/**
 * Writes the beat narration in chunks. The previous two lines travel with each
 * chunk, so the chapter reads as one continuous story instead of thirty
 * independent captions.
 */
export async function writeBeats(
  chat: LLMChatFn,
  params: {
    beats: EditorBeat[];
    castBlock: string;
    tone?: string;
    chapterTitle?: string;
    /** One-sentence premise from the planner, so every chunk knows the arc. */
    premise?: string;
    /** Where the chapter takes place, from the planner. */
    location?: string;
    /** Goal / obstacle / stake the whole chapter plays out. */
    sceneContract?: SceneContract;
  }
): Promise<WrittenBeat[]> {
  const { beats, castBlock } = params;
  if (beats.length === 0) return [];

  const CHUNK = 8;
  const out: WrittenBeat[] = [];
  const previous: string[] = [];

  for (let start = 0; start < beats.length; start += CHUNK) {
    const chunk = beats.slice(start, start + CHUNK);
    const beatBlock = chunk.map((beat, i) => {
      const lines = [
        `BEAT ${start + i + 1} (span: panels ${beat.panels.join(', ')})`,
        `  EVENT: ${beat.event}`
      ];
      if (beat.action) lines.push(`  ACTION: ${beat.action}`);
      if (beat.change) lines.push(`  CHANGE: ${beat.change}`);
      if (beat.intent) lines.push(`  INTENT: ${beat.intent}`);
      if (beat.transition) lines.push(`  TRANSITION: ${beat.transition}`);
      if (beat.dialogue) lines.push(`  DIALOGUE: ${beat.dialogue}`);
      if (beat.why) lines.push(`  WHY: ${beat.why}`);
      return lines.join('\n');
    }).join('\n\n');

    const contract = params.sceneContract;
    const contractBlock = contract && (contract.goal || contract.obstacle || contract.stake)
      ? `SCENE CONTRACT (the spine — every beat moves one of these):
GOAL: ${contract.goal || 'unknown'}
OBSTACLE: ${contract.obstacle || 'unknown'}
STAKE: ${contract.stake || 'unknown'}`
      : '';

    const userPrompt = `CHAPTER: ${params.chapterTitle || 'unknown'}
TONE: ${params.tone || 'auto'}
PREMISE: ${params.premise || '(not stated — infer it from the beats)'}
LOCATION: ${params.location || 'unknown'}
${contractBlock ? `\n${contractBlock}\n` : ''}
CAST (locked — use these names exactly):
${castBlock || '(no cast confirmed — use "he" for the lead and a visible role for everyone else)'}

PREVIOUS LINES (continue from these, do not repeat them):
${previous.length > 0 ? previous.slice(-2).map((line) => `- ${line}`).join('\n') : '(this is the opening)'}

WRITE ${chunk.length} NARRATION BLOCKS for these beats. Narrate each beat's whole span (action -> change), not just its first panel:

${beatBlock}

Return JSON only: {"lines": [${chunk.map(() => '"..."').join(', ')}]}`;

    let lines: string[] = [];
    try {
      const raw = await chat([
        { role: 'system', content: WRITER_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt }
      ]);
      const parsed = parseJsonLoose(raw || '');
      const candidate = Array.isArray(parsed?.lines)
        ? parsed.lines
        : Array.isArray(parsed?.narrations)
          ? parsed.narrations
          : [];
      lines = candidate.map((line: unknown) => (typeof line === 'string' ? line : ''));
    } catch {
      lines = [];
    }

    for (let i = 0; i < chunk.length; i++) {
      const beat = chunk[i];
      let text = scrubLine(lines[i] || '');
      if (words(text) < 4) text = scrubLine(beat.event);
      // A line that repeats the one before it is the panel-caption failure
      // coming back. Keep the beat's concrete event instead.
      if (previous.length > 0 && jaccard(text, previous[previous.length - 1]) >= 0.72) {
        const fallback = scrubLine(beat.event);
        if (fallback && jaccard(fallback, previous[previous.length - 1]) < 0.72) text = fallback;
      }
      out.push({ ...beat, text });
      if (text) previous.push(text);
    }
  }

  return out;
}

function renderCastBlock(cast: EditorCastEntry[]): string {
  return cast
    .map((entry) => {
      const handle = entry.name || entry.epithet || 'a side character';
      const role = entry.role === 'protagonist' ? ' (the lead)' : '';
      const look = entry.appearance ? ` [visual: ${entry.appearance} — do NOT use this as a name]` : '';
      return `- USE ONLY "${handle}"${role}${look}`;
    })
    .join('\n');
}

/**
 * Treatment-first path. If any stage fails, it returns null and the caller
 * falls back to the old planner -> director -> beat writer, so a provider
 * hiccup never leaves the chapter without narration.
 */
async function tryTreatmentPath(
  chat: LLMChatFn,
  params: EditChapterParams
): Promise<EditorResult | null> {
  if (params.panels.length === 0) return null;

  const analysis = await analyzeChapterTreatment(chat, {
    panels: params.panels,
    roster: params.roster,
    chapterTitle: params.chapterTitle,
    seriesTitle: params.seriesTitle,
    synopsis: params.synopsis,
    tone: params.tone,
    toneDirective: params.toneDirective,
    seriesContext: params.seriesContext,
    storyMemoryBlock: params.storyMemoryBlock,
    chapterPayoff: params.chapterPayoff,
    previousTreatment: params.previousTreatment,
    pageText: params.pageText,
    reconstructionBlock: params.reconstructionBlock,
    beatsBlock: params.beatsBlock
  });
  if (!analysis || analysis.treatment.scenes.length === 0) {
    console.warn('[StoryEditor] Treatment pass returned no story; using the beat planner.');
    return null;
  }

  const cast = alignProtagonistName(
    dedupeEditorCast(enforcePrintedCast(normalizeCast(analysis.cast), chapterOcrKey(params.panels, params.pageText))),
    analysis.treatment.protagonist
  );
  const segments = await planNarration(chat, {
    panels: params.panels,
    treatment: analysis.treatment,
    cast,
    chapterTitle: params.chapterTitle,
    tone: params.tone,
    toneDirective: params.toneDirective,
    chapterPayoff: params.chapterPayoff,
    seriesContext: params.seriesContext,
    storyMemoryBlock: params.storyMemoryBlock,
    previousTreatment: params.previousTreatment,
    pageText: params.pageText
  });
  if (segments.length === 0) {
    console.warn('[StoryEditor] Narration plan was empty; using the beat planner.');
    return null;
  }

  const written = await writeSegments(chat, {
    segments,
    panels: params.panels,
    treatment: analysis.treatment,
    cast,
    chapterTitle: params.chapterTitle,
    tone: params.tone,
    toneDirective: params.toneDirective,
    chapterPayoff: params.chapterPayoff,
    seriesContext: params.seriesContext,
    storyMemoryBlock: params.storyMemoryBlock,
    previousTreatment: params.previousTreatment,
    pageText: params.pageText
  });
  if (written.length === 0) return null;

  const panelNarration = buildPanelNarration(written);
  if (panelNarration.length === 0) return null;

  const beats: EditorBeat[] = written.map((segment) => ({
    panels: segment.panels,
    event: segment.summary,
    change: segment.requiredFacts.join('; ') || undefined,
    why: segment.job,
    text: segment.text
  }));

  console.log(
    `[StoryEditor] Treatment-first narration: ${analysis.treatment.scenes.length} scenes, ` +
    `${written.length} segments, ${panelNarration.filter((entry) => entry.text).length} voiced panels.`
  );

  return {
    cast,
    beats,
    promise: analysis.promise,
    location: analysis.location,
    openThreads: analysis.openThreads,
    sceneContract: analysis.sceneContract,
    treatment: analysis.treatment,
    segments: written,
    panelNarration
  };
}

export async function editChapter(
  chat: LLMChatFn,
  params: EditChapterParams,
  options: { treatmentFirst?: boolean; legacyFallback?: boolean } = {}
): Promise<EditorResult | null> {
  const treatmentFirst = options.treatmentFirst !== false;
  const legacyFallback = options.legacyFallback !== false;

  // The story treatment is the primary path. It reads the chapter as a story
  // first, then writes paragraphs against that story instead of describing the
  // first frame of a beat. The old path stays as a fallback.
  if (treatmentFirst) {
    try {
      const treated = await tryTreatmentPath(chat, params);
      if (treated) return treated;
    } catch (err: any) {
      console.warn('[StoryEditor] Treatment-first path failed:', err?.message || err);
    }
    // Callers that want another provider to attempt the treatment path ask for
    // no legacy fallback, so they can distinguish "no story" from "fallback".
    if (!legacyFallback) return null;
  }

  const plan = await planChapter(chat, params);
  if (!plan) return null;

  // Bounded director pass. The planner sees each window; the director sees the
  // whole beat sheet and fills the state that links beats (action, change,
  // transition) plus the scene contract. It adds evidence and a task the writer
  // did not have; it never re-reads prose. If it fails, the plan stands.
  let directed: DirectorResult | null = null;
  try {
    directed = await directChapter(chat, {
      beats: plan.beats,
      cast: plan.cast,
      location: plan.location,
      premise: plan.promise,
      sceneContract: plan.sceneContract,
      tone: params.tone
    });
  } catch (err: any) {
    console.warn('[StoryEditor] Continuity director skipped:', err?.message || err);
  }

  const beats = directed && directed.beats.length > 0
    ? plan.beats.map((beat, index) => {
        const update = directed!.beats.find((entry) => entry.index === index);
        if (!update) return beat;
        return {
          ...beat,
          action: update.action || beat.action,
          change: update.change || beat.change,
          intent: update.intent || beat.intent,
          transition: update.transition || beat.transition
        };
      })
    : plan.beats;
  const sceneContract = directed?.sceneContract || plan.sceneContract;

  const castBlock = renderCastBlock(plan.cast);

  const written = await writeBeats(chat, {
    beats,
    castBlock,
    tone: params.tone,
    chapterTitle: params.chapterTitle,
    premise: plan.promise,
    location: plan.location,
    sceneContract
  });

  if (written.length === 0) return null;

  return {
    ...plan,
    sceneContract,
    beats: written.map(({ panels, event, action, change, intent, transition, dialogue, why, text }) => ({
      panels,
      event,
      action,
      change,
      intent,
      transition,
      dialogue,
      why,
      text
    }))
  };
}
