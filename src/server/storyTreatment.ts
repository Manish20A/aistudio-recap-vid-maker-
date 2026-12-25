/**
 * Treatment-first narration.
 *
 * The old writer started from a panel and asked "what does this show?", so the
 * answer was always a description of the art. This module inverts the order:
 *
 *   1. analyzeChapterTreatment - read the whole chapter as a story and write a
 *      prose treatment, a scene list, a causal chain and a state ledger.
 *   2. planNarration           - split the treatment into 30-90 second segments,
 *      each with a rhetorical job and the facts it must carry.
 *   3. writeSegments           - write one paragraph per segment in a narrator
 *      voice, with the treatment and the surrounding segments in view.
 *   4. buildPanelNarration     - split each paragraph into sentences and spread
 *      them across the segment's panels, so per-panel TTS still works.
 *
 * The panel is evidence, not the prompt. The treatment is the source of truth;
 * the writer is allowed to infer causal links between shown events, but never to
 * invent a new event, name, ability, motive or outcome.
 */
import type { LLMChatFn } from './aiCharacterLearner.js';
import type { EditorCastEntry, EditorPanel, SceneContract } from './storyEditor.js';
import type { PageTextPayload } from '../types/recap.js';
import { isScanlationOrPromoText } from '../utils/scanlationCleaner.js';
import { printedSetupText } from '../utils/printedSetup.js';
import { hasGarbledOcrToken } from '../utils/printedVoice.js';

export type NarrationJob =
  | 'hook'
  | 'context'
  | 'escalation'
  | 'twist'
  | 'payoff'
  | 'cliffhanger';

export interface DialogueIntent {
  speaker?: string;
  addressee?: string;
  line: string;
  /** threat, plea, taunt, reveal, bargain, warning. */
  intent?: string;
  subtext?: string;
}

/**
 * One unit of story state. A scene is not a visual grouping: it is a span in
 * which someone wants something, something blocks it, and the state changes.
 */
export interface TreatmentScene {
  panels: number[];
  location?: string;
  pov?: string;
  goal?: string;
  obstacle?: string;
  turn?: string;
  outcome?: string;
  emotion?: string;
  questionOpened?: string;
  questionClosed?: string;
  dialogue: DialogueIntent[];
}

export interface ChapterTreatment {
  /** 120-250 words of continuous prose per planning window. */
  summary: string;
  premise: string;
  protagonist?: string;
  setting?: string;
  causalChain: string[];
  scenes: TreatmentScene[];
  stateChanges: string[];
  openQuestions: string[];
  dialogueIntents: DialogueIntent[];
}

export interface TreatmentCastEntry {
  name?: string;
  role?: string;
  epithet?: string;
  appearance?: string;
  aliases?: string[];
}

export interface TreatmentAnalysis {
  treatment: ChapterTreatment;
  cast: TreatmentCastEntry[];
  promise: string;
  location: string;
  openThreads: string[];
  sceneContract?: SceneContract;
}

export interface NarrationSegment {
  id: number;
  job: NarrationJob;
  panels: number[];
  summary: string;
  requiredFacts: string[];
  emotion?: string;
  opens?: string;
  closes?: string;
  targetWords: number;
  text?: string;
  /**
   * Per-sentence panel anchors emitted by the writer. `text` is the sentence as
   * written, `panelRefs` the panel(s) it narrates, anchored to the earliest.
   * Optional: legacy `text`-only answers are still accepted.
   */
  sentenceRefs?: SentencePanelRef[];
  /** Internal: two planned segments were folded into one continuous beat. */
  merged?: boolean;
}

/** One written sentence and the panel(s) its evidence comes from. */
export interface SentencePanelRef {
  text: string;
  panelRefs: number[];
}

export interface PanelNarration {
  panel: number;
  text: string;
  /**
   * Sentence-level anchors for this panel's voiced text. A long sentence split
   * across two panels carries an entry in each panel. Used by verification so a
   * sentence cannot borrow evidence from later in its beat.
   */
  sentenceRefs?: SentencePanelRef[];
}

export interface TreatmentParams {
  panels: EditorPanel[];
  roster: Array<{ name?: string; role?: string; aliases?: string[] }>;
  chapterTitle?: string;
  seriesTitle?: string;
  synopsis?: string;
  tone?: string;
  toneDirective?: string;
  /** Series bible, previous chapter treatment and carried story memory. */
  seriesContext?: string;
  storyMemoryBlock?: string;
  chapterPayoff?: string;
  previousTreatment?: string;
  /**
   * Page-level printed text: lines the uncropped page carried inside each crop,
   * plus the lines the crop cut off. Evidence, never a transcript to paste.
   */
  pageText?: PageTextPayload;
  /**
   * Chronological story reconstruction of the whole chapter (all panels, before
   * pruning). Prior knowledge for the treatment: observed/stated claims are
   * facts, inferred claims are hypotheses, unknown stays unknown.
   */
  reconstructionBlock?: string;
  /**
   * Ranked story beats derived from the reconstruction. The treatment should
   * carry every must-include beat and never invent an event outside the list.
   */
  beatsBlock?: string;
}

export interface NarrationPlanParams {
  panels: EditorPanel[];
  treatment: ChapterTreatment;
  cast: EditorCastEntry[];
  chapterTitle?: string;
  tone?: string;
  toneDirective?: string;
  chapterPayoff?: string;
  seriesContext?: string;
  storyMemoryBlock?: string;
  previousTreatment?: string;
  pageText?: PageTextPayload;
}

export interface WriteSegmentsParams {
  segments: NarrationSegment[];
  /** Panel evidence. The writer needs the actual frames, not just a summary. */
  panels: EditorPanel[];
  treatment: ChapterTreatment;
  cast: EditorCastEntry[];
  chapterTitle?: string;
  tone?: string;
  toneDirective?: string;
  chapterPayoff?: string;
  seriesContext?: string;
  storyMemoryBlock?: string;
  previousTreatment?: string;
  pageText?: PageTextPayload;
}

// The treatment and the plan both need to see enough of the chapter to keep
// cause and effect, but a window that is too large lets the model compress a
// hundred panels into four scenes. These sizes keep the story local enough to
// produce 3-10 panel segments at a real recap length.
const TREATMENT_WINDOW_PANELS = 36;
const TREATMENT_WINDOW_OVERLAP = 6;
const PLAN_WINDOW_PANELS = 24;
const MAX_OCR_CHARS = 240;
const MAX_VISUAL_CHARS = 160;
const MAX_SEGMENT_PANELS = 8;
/** A single continuous beat may legitimately span more than one segment. */
const MAX_MERGED_PANELS = 24;
const MIN_SEGMENT_PANELS = 3;
const MAX_PARAGRAPH_WORDS = 180;
/** Roughly 16 words per panel keeps a 105-panel chapter near the 8-9 minute mark. */
const WORDS_PER_PANEL = 16;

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

function unescapeJsonString(value: string): string {
  try {
    return JSON.parse(`"${value}"`);
  } catch {}
  return value
    .replace(/\\n/g, ' ')
    .replace(/\\t/g, ' ')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

interface WrittenParagraph {
  text: string;
  sentenceRefs: SentencePanelRef[];
}

interface ParagraphItem {
  id?: number;
  text: string;
  sentences: SentencePanelRef[];
}

/** Reads a writer's `sentences` array without trusting its shape. */
function normalizeSentenceRefs(value: unknown): SentencePanelRef[] {
  if (!Array.isArray(value)) return [];
  const out: SentencePanelRef[] = [];
  for (const entry of value) {
    let text = '';
    let rawRefs: unknown = [];
    if (typeof entry === 'string') {
      text = entry;
    } else if (entry && typeof entry === 'object') {
      const record = entry as Record<string, unknown>;
      text = String(record.text ?? record.sentence ?? record.narration ?? '');
      rawRefs = record.panels ?? record.panelRefs ?? record.panel ?? [];
    }
    const refs = (Array.isArray(rawRefs) ? rawRefs : [rawRefs])
      .map((ref) => Number(ref))
      .filter((ref) => Number.isFinite(ref))
      .sort((a, b) => a - b);
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    out.push({ text: clean, panelRefs: Array.from(new Set(refs)) });
  }
  return out;
}

/**
 * Keeps only complete sentences from a string that was cut off mid-prose.
 *
 * A writer that hits the token ceiling inside a JSON string leaves the final
 * word or clause unfinished ("...dismisses t", "...with an intense"). Salvaging
 * that tail and adding a period puts a visible truncation on the voice track,
 * so the incomplete tail is dropped and only the sentences that closed survive.
 */
export function completeSentencePrefix(text: string): string {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const boundary = /[.!?…]["'”’)\]]*(?=\s|$)/g;
  let end = -1;
  let match: RegExpExecArray | null;
  while ((match = boundary.exec(clean)) !== null) {
    end = match.index + match[0].length;
  }
  if (end <= 0) return '';
  const prefix = clean.slice(0, end).trim();
  // A one- or two-word stub ("Then.") is not a usable paragraph either.
  return prefix.split(/\s+/).filter(Boolean).length >= 4 ? prefix : '';
}

/**
 * Reads the writer's paragraph list even when the JSON is truncated.
 *
 * Free models regularly hit the token ceiling mid-string, so the closing
 * brackets never arrive. Throwing the whole answer away forced every segment
 * onto the deterministic fallback, which is what produced the repeated
 * synopsis sentences. This recovers each complete paragraph, and the complete
 * sentences of the final unterminated one, before giving up.
 */
function extractParagraphItems(raw: string): ParagraphItem[] {
  const parsed = parseJsonLoose(raw || '');
  const container = parsed?.paragraphs
    ?? parsed?.lines
    ?? parsed?.segments
    ?? parsed?.results
    ?? (Array.isArray(parsed) ? parsed : null);
  if (Array.isArray(container)) {
    return container
      .map((item: any): ParagraphItem => {
        if (typeof item === 'string') return { text: item, sentences: [] };
        if (item && typeof item === 'object') {
          const id = Number(item.id);
          const sentences = normalizeSentenceRefs(item.sentences ?? item.sentenceRefs ?? item.refs);
          const explicit = String(item.text ?? item.paragraph ?? item.narration ?? '').trim();
          return {
            id: Number.isFinite(id) ? id : undefined,
            text: explicit || sentences.map((entry) => entry.text).join(' '),
            sentences
          };
        }
        return { text: '', sentences: [] };
      })
      .filter((item) => item.text.trim());
  }

  const out: ParagraphItem[] = [];
  // A truncated answer never closes its arrays. Recover the complete sentence
  // objects first: the old text-only regex would take the first sentence of a
  // paragraph and silently drop the rest.
  const extractSentencePairs = (block: string): SentencePanelRef[] => {
    const pairs: SentencePanelRef[] = [];
    const pattern = /"text"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"(?:panels|panelRefs|panel)"\s*:\s*\[([0-9,\s]*)/gs;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(block)) !== null) {
      const text = unescapeJsonString(match[1]).replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const refs = match[2]
        .split(',')
        .map((value) => Number(value.trim()))
        .filter((value) => Number.isFinite(value))
        .sort((a, b) => a - b);
      pairs.push({ text, panelRefs: Array.from(new Set(refs)) });
    }
    return pairs;
  };

  const idPattern = /"id"\s*:\s*(\d+)/g;
  const idMatches = Array.from(raw.matchAll(idPattern));
  if (idMatches.length > 0) {
    for (let i = 0; i < idMatches.length; i++) {
      const start = idMatches[i].index ?? 0;
      const end = i + 1 < idMatches.length ? idMatches[i + 1].index ?? raw.length : raw.length;
      const block = raw.slice(start, end);
      const sentences = extractSentencePairs(block);
      if (sentences.length > 0) {
        out.push({
          id: Number(idMatches[i][1]),
          text: sentences.map((entry) => entry.text).join(' '),
          sentences
        });
        continue;
      }
      const textMatch = /"text"\s*:\s*"((?:[^"\\]|\\.)*)"/s.exec(block);
      if (textMatch) {
        out.push({
          id: Number(idMatches[i][1]),
          text: unescapeJsonString(textMatch[1]),
          sentences: []
        });
      }
    }
  } else {
    const sentences = extractSentencePairs(raw);
    if (sentences.length > 0) {
      out.push({ text: sentences.map((entry) => entry.text).join(' '), sentences });
    }
  }
  if (out.length === 0) {
    const textOnly = /"text"\s*:\s*"((?:[^"\\]|\\.)*)"/gs;
    let match: RegExpExecArray | null;
    while ((match = textOnly.exec(raw)) !== null) {
      out.push({ text: unescapeJsonString(match[1]), sentences: [] });
    }
  }
  if (out.length === 0) {
    // Truncated before the closing quote: keep only the sentences that closed,
    // never the cut-off last word or clause.
    const open = /"text"\s*:\s*"([\s\S]*)$/s.exec(raw);
    if (open) {
      const complete = completeSentencePrefix(unescapeJsonString(open[1].trim()));
      if (complete) out.push({ text: complete, sentences: [] });
    }
  }
  return out.filter((item) => item.text.trim());
}

function normalizeSentence(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when two lines say substantially the same thing. */
function isNearDuplicate(a: string, b: string): boolean {
  const tokens = (value: string) =>
    new Set(normalizeSentence(value).split(' ').filter((word) => word.length > 3));
  const left = tokens(a);
  const right = tokens(b);
  if (left.size === 0 || right.size === 0) return false;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared++;
  return shared / Math.min(left.size, right.size) >= 0.7;
}

/** Token overlap for two sentences, ignoring punctuation and short words. */
function sentenceRefSimilarity(a: string, b: string): number {
  const tokens = (value: string) =>
    new Set(normalizeSentence(value).split(' ').filter((word) => word.length > 2));
  const left = tokens(a);
  const right = tokens(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared++;
  return shared / Math.min(left.size, right.size);
}

/**
 * Keeps a writer's sentence refs aligned after cleanup. The cleaner can drop a
 * quote, dedupe a sentence or re-cap a paragraph; a ref whose sentence no longer
 * exists is dropped, and the verifier falls back to the scene/beat refs for
 * that sentence. Cleanup that keeps the wording (punctuation only) still
 * matches.
 */
export function alignSentenceRefs(
  refs: SentencePanelRef[],
  text: string
): SentencePanelRef[] {
  if (!refs.length || !text.trim()) return [];
  const sentences = splitSentences(text);
  if (sentences.length === 0) return [];
  const out: SentencePanelRef[] = [];
  for (const sentence of sentences) {
    let best: SentencePanelRef | undefined;
    let bestScore = 0;
    for (const ref of refs) {
      const normalizedRef = normalizeSentence(ref.text);
      const normalizedSentence = normalizeSentence(sentence);
      if (!normalizedRef || !normalizedSentence) continue;
      if (normalizedRef === normalizedSentence) {
        best = ref;
        bestScore = 1;
        break;
      }
      if (
        normalizedRef.includes(normalizedSentence) ||
        normalizedSentence.includes(normalizedRef)
      ) {
        if (bestScore < 0.95) {
          best = ref;
          bestScore = 0.95;
        }
        continue;
      }
      const score = sentenceRefSimilarity(sentence, ref.text);
      if (score > bestScore) {
        best = ref;
        bestScore = score;
      }
    }
    if (best && bestScore >= 0.6 && best.panelRefs.length > 0) {
      out.push({ text: sentence, panelRefs: [...best.panelRefs] });
    }
  }
  return out;
}

/** Token overlap for two summaries, ignoring short words and name noise. */
function summarySimilarity(a: string, b: string): number {
  const tokens = (value: string) =>
    new Set(normalizeSentence(value).split(' ').filter((word) => word.length > 3));
  const left = tokens(a);
  const right = tokens(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared++;
  return shared / Math.min(left.size, right.size);
}

/** Overlapping windows repeat the same plot beats; keep each one once. */
function uniqueLines(values: string[]): string[] {
  const kept: string[] = [];
  for (const value of values) {
    const line = value.trim();
    if (!line) continue;
    if (kept.some((existing) => isNearDuplicate(existing, line))) continue;
    kept.push(line);
  }
  return kept;
}

/**
 * Quotes a model pasted from the page. A line already used in an earlier
 * segment is a repeat, even when the surrounding sentence is new.
 */
function quotedSpans(sentence: string): string[] {
  const out: string[] = [];
  const re = /["“]([^"”]{2,})["”]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(sentence)) !== null) out.push(match[1]);
  return out;
}

function normalizeQuote(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Removes one quoted span, keeping the action that surrounds it. */
function stripQuotedSpan(sentence: string, quote: string): string {
  const escaped = quote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return sentence
    .replace(new RegExp(`["“]\\s*${escaped}\\s*["”]`), ' ')
    .replace(/^[\s,;:—–-]+/, '')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * The planner is told never to quote printed dialogue, but a model still pastes
 * a threat into a summary and then repeats it in the next segment. Strip the
 * quote and any dangling "boasts:" / "and" so the beat keeps its action without
 * the transcript.
 */
/**
 * A recap may quote one short printed line when the exact wording is the beat.
 * It may not dump a transcript. This keeps the first quote of at most 12 words
 * and removes any later one, so the paragraph still reads as narration.
 */
export function capVerbatimQuotes(text: string, maxWords = 12): string {
  const spans = quotedSpans(text);
  if (spans.length === 0) return text;
  let out = text;
  let kept = false;
  for (const raw of spans) {
    const wordsInQuote = normalizeQuote(raw).split(' ').filter(Boolean).length;
    const usable = !kept && wordsInQuote > 0 && wordsInQuote <= maxWords;
    if (usable) {
      kept = true;
      continue;
    }
    if (wordsInQuote >= 3) {
      out = stripQuotedSpan(out, raw);
    } else {
      // Too short to be a transcript: drop the marks, keep the words.
      const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`["“]\\s*${escaped}\\s*["”]`), raw);
    }
  }
  return out.replace(/\s{2,}/g, ' ').replace(/\s+([,.;:!?])/g, '$1').trim();
}

function stripPlannerQuotes(value: string): string {  let out = value;
  for (const raw of quotedSpans(out)) {
    if (normalizeQuote(raw).split(' ').length < 3) continue;
    out = stripQuotedSpan(out, raw);
  }
  return out
    .replace(/—\s*—/g, '—')
    .replace(/\s+(?:and|but|while|as)\s*$/i, '')
    .replace(/\s*[:;,]\s*$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Narration repeats are looser than fact repeats: the writer paraphrases the
 * same beat in two adjacent segments. This catches the paraphrase without
 * dropping a sentence that merely shares a character name.
 */
export function isNarrationRepeat(a: string, b: string): boolean {
  const tokens = (value: string) =>
    new Set(normalizeSentence(value).split(' ').filter((word) => word.length > 3));
  const left = tokens(a);
  const right = tokens(b);
  if (left.size < 4 || right.size < 4) return false;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared++;
  return shared / Math.min(left.size, right.size) >= 0.6;
}

export function uniqueSummary(parts: string[]): string {
  const sentences: string[] = [];
  for (const part of parts) {
    for (const sentence of splitSentences(part)) {
      if (sentences.some((existing) => isNearDuplicate(existing, sentence))) continue;
      sentences.push(sentence);
    }
  }
  return sentences.join(' ');
}

/** Removes sentences that repeat verbatim inside one paragraph. */
function dedupeSentencesInText(text: string): string {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const sentence of splitSentences(text)) {
    const key = normalizeSentence(sentence);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    kept.push(sentence);
  }
  return kept.join(' ');
}

/**
 * A panel whose only narration is a quoted bubble ("A HUSBAND... AN EXCUSE.")
 * leaves the viewer with a transcript and no beat. The quote belongs inside a
 * sentence that names the speaker and says what the line does; a standalone
 * quote is dropped before distribution so it cannot occupy a whole scene.
 */
function dropStandaloneQuoteSentences(text: string): string {
  return splitSentences(text)
    .filter((sentence) => !/^["“'‘].*["”'’][.!?…]*$/.test(sentence.trim()))
    .join(' ');
}

function cleanText(value: unknown, max = 400): string {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().slice(0, max)
    : '';
}

function words(value: string): number {
  return value.split(/\s+/).filter(Boolean).length;
}

function asStringArray(value: unknown, max = 8, charLimit = 220): string[] {
  if (Array.isArray(value)) {
    return value
      .map((entry) => cleanText(entry, charLimit))
      .filter(Boolean)
      .slice(0, max);
  }
  const single = cleanText(value, charLimit);
  return single ? [single] : [];
}

function normalizeKey(value: string): string {
  return (value || '')
    .toLowerCase()
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizePanels(value: unknown, allowed: Set<number>): number[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'number'
      ? [value]
      : typeof value === 'string'
        ? value.split(/[,\s-]+/)
        : [];
  return Array.from(new Set(
    raw
      .map((entry) => (typeof entry === 'number' ? Math.trunc(entry) : Number.parseInt(String(entry), 10)))
      .filter((entry) => Number.isFinite(entry) && allowed.has(entry))
  )).sort((a, b) => a - b);
}

function normalizeJob(value: unknown): NarrationJob | undefined {
  const raw = cleanText(value, 30).toLowerCase();
  if (!raw) return undefined;
  if (/hook|cold open|opening/.test(raw)) return 'hook';
  if (/context|setup|establish|introduce/.test(raw)) return 'context';
  if (/escalat|raise|pressure|complicate/.test(raw)) return 'escalation';
  if (/twist|reveal|turn|reversal/.test(raw)) return 'twist';
  if (/payoff|climax|resolve|release/.test(raw)) return 'payoff';
  if (/cliff|hook out|cut away|unresolved/.test(raw)) return 'cliffhanger';
  return undefined;
}

function normalizeDialogue(raw: unknown): DialogueIntent[] {
  const items = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  const out: DialogueIntent[] = [];
  for (const item of items) {
    if (typeof item === 'string') {
      const line = cleanText(item, 240);
      if (line) out.push({ line });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const line = cleanText((item as any).line || (item as any).text || (item as any).dialogue, 240);
    if (!line) continue;
    out.push({
      speaker: cleanText((item as any).speaker, 60) || undefined,
      addressee: cleanText((item as any).addressee, 60) || undefined,
      line,
      intent: cleanText((item as any).intent, 40) || undefined,
      subtext: cleanText((item as any).subtext, 160) || undefined
    });
  }
  return out.slice(0, 6);
}

function normalizeTreatmentScenes(raw: unknown, allowed: Set<number>): TreatmentScene[] {
  const items = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? Object.values(raw)
      : [];
  const out: TreatmentScene[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const panels = normalizePanels(
      (item as any).panels
        ?? (item as any).panelIndices
        ?? (item as any).panel_span
        ?? (item as any).span,
      allowed
    );
    if (panels.length === 0) continue;
    const turn = cleanText(
      (item as any).turn
        || (item as any).event
        || (item as any).summary
        || (item as any).beat
        || (item as any).description,
      220
    );
    const outcome = cleanText(
      (item as any).outcome
        || (item as any).result
        || (item as any).consequence
        || (item as any).change,
      220
    );
    const goal = cleanText((item as any).goal || (item as any).want, 180);
    const obstacle = cleanText((item as any).obstacle || (item as any).conflict, 180);
    if (!turn && !outcome && !goal && !obstacle) continue;
    out.push({
      panels,
      location: cleanText((item as any).location, 120) || undefined,
      pov: cleanText((item as any).pov, 80) || undefined,
      goal: goal || undefined,
      obstacle: obstacle || undefined,
      turn: turn || undefined,
      outcome: outcome || undefined,
      emotion: cleanText((item as any).emotion, 80) || undefined,
      questionOpened: cleanText((item as any).questionOpened, 180) || undefined,
      questionClosed: cleanText((item as any).questionClosed, 180) || undefined,
      dialogue: normalizeDialogue((item as any).dialogue ?? (item as any).dialogueIntents)
    });
  }
  out.sort((a, b) => a.panels[0] - b.panels[0]);
  return out;
}

function normalizeTreatmentCast(raw: unknown): TreatmentCastEntry[] {
  const items = Array.isArray(raw) ? raw : [];
  const out: TreatmentCastEntry[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const entry: TreatmentCastEntry = {
      name: cleanText((item as any).name, 60) || undefined,
      role: cleanText((item as any).role, 30) || undefined,
      epithet: cleanText((item as any).epithet, 60) || undefined,
      appearance: cleanText((item as any).appearance, 120) || undefined,
      aliases: Array.isArray((item as any).aliases)
        ? (item as any).aliases.map((alias: unknown) => cleanText(alias, 60)).filter(Boolean).slice(0, 4)
        : []
    };
    const key = normalizeKey(entry.name || entry.epithet || entry.appearance || '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

function mergeCast(target: TreatmentCastEntry[], incoming: TreatmentCastEntry[]): void {
  for (const entry of incoming) {
    const key = normalizeKey(entry.name || entry.epithet || entry.appearance || '');
    if (!key) continue;
    const existing = target.find((candidate) => normalizeKey(candidate.name || candidate.epithet || candidate.appearance || '') === key);
    if (!existing) {
      target.push({ ...entry });
      continue;
    }
    if (!existing.name && entry.name) existing.name = entry.name;
    if (!existing.epithet && entry.epithet) existing.epithet = entry.epithet;
    if (!existing.appearance && entry.appearance) existing.appearance = entry.appearance;
    existing.aliases = Array.from(new Set([...(existing.aliases || []), ...(entry.aliases || [])]));
  }
}

function overlapCount(a: number[], b: number[]): number {
  const set = new Set(b);
  return a.filter((panel) => set.has(panel)).length;
}

/**
 * Overlapping treatment windows describe the same beat twice. Merge any scene
 * that shares most of its panels with an existing one instead of keeping two
 * near-identical scenes; the union of the panels keeps coverage exact.
 */
function mergeScenes(target: TreatmentScene[], incoming: TreatmentScene[]): void {
  for (const scene of incoming) {
    const existing = target
      .map((candidate) => ({ candidate, overlap: overlapCount(scene.panels, candidate.panels) }))
      .filter((entry) => entry.overlap > 0)
      .sort((a, b) => b.overlap - a.overlap)[0];
    const smaller = existing
      ? Math.min(scene.panels.length, existing.candidate.panels.length)
      : 0;
    if (!existing || existing.overlap / Math.max(1, smaller) < 0.5) {
      target.push({ ...scene });
      continue;
    }
    const merged = existing.candidate;
    merged.panels = Array.from(new Set([...merged.panels, ...scene.panels])).sort((a, b) => a - b);
    merged.location = merged.location || scene.location;
    merged.pov = merged.pov || scene.pov;
    merged.goal = merged.goal || scene.goal;
    merged.obstacle = merged.obstacle || scene.obstacle;
    merged.turn = merged.turn || scene.turn;
    merged.outcome = merged.outcome || scene.outcome;
    merged.emotion = merged.emotion || scene.emotion;
    merged.questionOpened = merged.questionOpened || scene.questionOpened;
    merged.questionClosed = merged.questionClosed || scene.questionClosed;
    if (merged.dialogue.length === 0) merged.dialogue = scene.dialogue;
  }
}

function makeWindows(panels: EditorPanel[], size: number, overlap: number): EditorPanel[][] {
  if (panels.length <= size) return [panels];
  const step = Math.max(1, size - overlap);
  const windows: EditorPanel[][] = [];
  for (let start = 0; start < panels.length; start += step) {
    windows.push(panels.slice(start, start + size));
    if (start + size >= panels.length) break;
  }
  return windows;
}

const OCR_FUNCTION_WORDS = new Set([
  'is', 'the', 'of', 'a', 'an', 'was', 'were', 'be', 'been', 'being', 'has', 'have', 'had'
]);

/**
 * One-word lines that are real speech / sound, not a merged OCR read. Used to
 * stop a lone all-caps token ("YESI.") from being voiced as dialogue.
 */
const SHORT_SPOKEN_WORDS = new Set([
  'what', 'wait', 'stop', 'damn', 'dammit', 'shit', 'fuck', 'hell', 'yes', 'yeah',
  'yep', 'nooo', 'noooo', 'huh', 'haha', 'hehe', 'heh', 'argh', 'ugh', 'gah',
  'tch', 'tsk', 'run', 'help', 'why', 'how', 'who', 'die', 'kill', 'move',
  'monster', 'system', 'level', 'skill', 'quest', 'here', 'now', 'come', 'look',
  'watch', 'curses', 'mine', 'liar', 'please', 'sorry', 'thanks', 'thank'
]);

/**
 * Panel OCR is machine output and occasionally returns word salad
 * ("... WHEN S STAR WAS HEARD IS THE OF THE GROUP."). A model that reads that
 * paraphrases the nonsense into the script as if it were a plot point, so the
 * broken line is hidden from both the treatment and the writer. The visual
 * still carries the panel.
 */
export function isGarbledOcr(value: string | undefined): boolean {
  const text = (value || '').replace(/\s+/g, ' ').trim();
  if (!text) return false;
  // Token-level OCR slips ("mlst", "congeratlla", "preffered") are rejected
  // before the phrase heuristics below. They are high precision so real names
  // and interjections are not caught.
  if (hasGarbledOcrToken(text)) return true;

  // A lone capital letter followed by a word is a failed read ("S up in
  // panic."). A real one-letter word is only "A" or "I".
  const firstWord = (text.match(/^[A-Za-z]+/) || [''])[0];
  if (/^[A-Z]$/.test(firstWord) && firstWord !== 'A' && firstWord !== 'I') return true;
  // Stray OCR brackets and mixed-case noise inside a word
  // ("CEREMONY BeGINS{", "YESI.") are failed reads, not dialogue.
  if (/[{}]/.test(text)) return true;
  // A lowercase letter followed by a run of capitals ("BeGINS") is a failed
  // read. Single flips ("McDonald", "YouTube") are left alone.
  if (/[a-z][A-Z]{2,}/.test(text)) return true;
  // OCR of an all-caps caption sprinkled with lowercased letters is a failed
  // read, not dialogue ("SUCh AN iNtenSe REACTIONI."). A real all-caps line has
  // no case flips, and real mixed-case prose is not mostly uppercase.
  const letters = text.replace(/[^A-Za-z]/g, '');
  if (letters.length >= 6) {
    const upper = letters.replace(/[^A-Z]/g, '').length;
    if (upper / letters.length >= 0.55 && /[a-z][A-Z]/.test(letters)) return true;
  }

  const tokens = text.toLowerCase().match(/[a-z']+/g) || [];
  if (tokens.length === 0) return false;

  // A single all-caps token with no space ("YESI.", "WHYI.") is usually two
  // words the OCR merged. Keep known interjections / short shouts.
  if (tokens.length === 1) {
    const letters = text.replace(/[^A-Za-z]/g, '');
    if (letters.length >= 4 && !SHORT_SPOKEN_WORDS.has(tokens[0])) return true;
    return false;
  }

  if (tokens.length < 5) return false;
  // Three function words in a row almost never occur in real dialogue. This is
  // the signature of a dropped or reordered read ("IS THE OF THE").
  let run = 0;
  for (const token of tokens) {
    if (OCR_FUNCTION_WORDS.has(token)) {
      run += 1;
      if (run >= 3) return true;
    } else {
      run = 0;
    }
  }
  // A lone letter that is not the word "a" or "I" is a failed read, not
  // dialogue ("... WHEN S STAR WAS HEARD ..."). Clean lines never need one.
  const orphans = tokens.filter((token) => token.length === 1 && token !== 'a' && token !== 'i').length;
  if (tokens.length >= 8 && orphans >= 2) return true;
  if (tokens.length >= 8 && orphans >= 1) {
    const fragments = tokens.filter((token) => token.length <= 2).length;
    if (fragments / tokens.length >= 0.25) return true;
  }
  return false;
}

function panelUnderstandingText(panel: EditorPanel): string {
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

function buildPanelBlock(panels: EditorPanel[]): string {
  return panels.map((panel) => {
    const visual = cleanText(panel.visual, MAX_VISUAL_CHARS) || 'none';
    const ocr = isGarbledOcr(panel.ocr) ? 'unreadable' : cleanText(panel.ocr, MAX_OCR_CHARS) || 'none';
    const characters = (panel.characters || []).slice(0, 6).join(', ') || 'none';
    const action = panel.action
      ? [panel.action.action, panel.action.pose, panel.action.hands, panel.action.contact, (panel.action.motionCues || []).join(', ')]
          .filter(Boolean)
          .join('; ')
      : '';
    const understanding = panelUnderstandingText(panel);
    return `#${panel.index} | VIS: ${visual} | OCR: ${ocr} | LABELS: ${characters}${action ? ` | ACTION: ${cleanText(action, 180)}` : ''}${understanding ? ` | ${cleanText(understanding, 480)}` : ''}`;
  }).join('\n');
}

/**
 * Page-level printed text for the panels in view.
 *
 * Crop OCR only sees what survived slicing. This block adds the rest of the
 * page: dialogue in a bubble the crop clipped, a caption above the frame, a
 * sign or system window between two crops. The model is told these are evidence
 * of what was said and when — not sentences to paste.
 *
 * Only lines that belong to this crop are included. A neighbouring crop's
 * dialogue is a different beat, and feeding it here made the writer narrate the
 * next scene early.
 */
export function printedTextBlock(
  panels: EditorPanel[],
  pageText?: PageTextPayload
): string {
  if (!pageText) return '';
  const key = (value: string | undefined) =>
    (value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const byPanel = new Map(pageText.panels.map((entry) => [entry.panelIndex, entry]));
  const rows: string[] = [];
  for (const panel of panels) {
    const entry = byPanel.get(panel.index);
    if (!entry) continue;
    const rawText = cleanText(entry.text, 700);
    const rawGap = cleanText(entry.gap, 320);
    const text = isGarbledOcr(rawText) ? '' : rawText;
    const gap = isGarbledOcr(rawGap) ? '' : rawGap;
    if (!text && !gap) continue;
    const cropKey = key(panel.ocr);
    const textKey = key(text);
    // The crop OCR already carries this line; repeating it doubles the prompt
    // and tempts the model to say the same thing twice. Only the gap is new,
    // unless the page reading is the only copy of the line.
    const showText =
      textKey && cropKey.includes(textKey)
        ? '(same wording as the crop OCR above)'
        : text || '(nothing inside this frame)';
    const parts = [`#${panel.index}: ${showText}`];
    if (gap) parts.push(`CUT-OFF LINE IN THIS FRAME: ${gap}`);
    rows.push(parts.join(' | '));
  }
  const context = (pageText.context || '').trim();
  if (rows.length === 0 && pageText.printedNames.length === 0 && !context) return '';
  const names = pageText.printedNames.slice(0, 16).join(', ');
  const rowsBlock = rows.length
    ? `PRINTED ON THE FULL PAGE (page-level OCR; a line can also appear in crop OCR, so do not say it twice):
${rows.join('\n')}`
    : '';
  return [rowsBlock, names ? `PRINTED NAMES / SIGNS: ${names}` : '', context]
    .filter(Boolean)
    .join('\n');
}

function rosterBlock(roster: TreatmentParams['roster']): string {
  if (roster.length === 0) return '(none — the art prints no names)';
  return roster
    .slice(0, 14)
    .map((entry) => `- ${entry.name || 'unknown'}${entry.role ? ` (${entry.role})` : ''}${entry.aliases?.length ? ` / ${entry.aliases.slice(0, 2).join(' / ')}` : ''}`)
    .join('\n');
}

function castBlock(cast: EditorCastEntry[]): string {
  if (cast.length === 0) return '(no cast confirmed — use "he" for the lead and a visible role for everyone else)';
  return cast
    .map((entry) => `- ${entry.name || entry.epithet || 'a side character'}${entry.role === 'protagonist' ? ' (the lead)' : ''}${entry.appearance ? ` — ${entry.appearance}` : ''}`)
    .join('\n');
}

/**
 * Renders the treatment scenes that overlap the planner's window.
 *
 * When a scene continues past the window, its TURN and OUTCOME describe panels
 * the planner has not seen yet. Printing them here was a direct source of
 * forward leakage: the plan described the end of a beat before the writer
 * reached those panels. A partial scene therefore shows only its stable frame
 * (pov, location, goal, obstacle) and a marker that it continues.
 */
function sceneBlock(scenes: TreatmentScene[], allowedPanels?: Set<number>): string {
  if (scenes.length === 0) return '(no scenes - infer the story from the panels)';
  return scenes.map((scene, index) => {
    const visible = allowedPanels
      ? scene.panels.filter((panel) => allowedPanels.has(panel))
      : scene.panels;
    const partial = Boolean(allowedPanels) && visible.length < scene.panels.length;
    const lines = [
      `SCENE ${index + 1} (panels ${visible.join(', ')})${partial ? ' - CONTINUES PAST THIS WINDOW' : ''}`,
      `  POV: ${scene.pov || 'unknown'}`,
      `  LOCATION: ${scene.location || 'unknown'}`,
      `  GOAL: ${scene.goal || 'unknown'}`,
      `  OBSTACLE: ${scene.obstacle || 'unknown'}`
    ];
    // TURN/OUTCOME and the scene's dialogue can belong to panels outside this
    // window. A partial scene must not hand the planner the ending of a beat.
    if (!partial) {
      lines.push(`  TURN: ${scene.turn || 'unknown'}`);
      lines.push(`  OUTCOME: ${scene.outcome || 'unknown'}`);
    }
    lines.push(`  EMOTION: ${scene.emotion || 'unknown'}`);
    if (!partial) {
      if (scene.questionOpened) lines.push(`  OPENS: ${scene.questionOpened}`);
      if (scene.questionClosed) lines.push(`  CLOSES: ${scene.questionClosed}`);
      for (const dialogue of scene.dialogue) {
        lines.push(`  DIALOGUE (${dialogue.speaker || 'unknown'} -> ${dialogue.addressee || 'unknown'}, ${dialogue.intent || 'unstated'}): "${dialogue.line}"`);
      }
    }
    return lines.join('\n');
  }).join('\n\n');
}

/**
 * The writer only needs enough background to stay consistent. Handing it the
 * full causal chain and state ledger makes it summarize the chapter instead of
 * dramatizing the segment it was given.
 */
function writerBackground(treatment: ChapterTreatment): string {
  // Only the stable frame belongs here. Earlier versions also passed the last
  // three scenes, which meant every paragraph was told with the chapter's
  // ending in view: the opening described bloodied glasses from the final page.
  // Continuity between paragraphs comes from PREVIOUS PARAGRAPHS instead.
  return [
    `PREMISE: ${treatment.premise || 'unknown'}`,
    `SETTING: ${treatment.setting || 'unknown'}`,
    `PROTAGONIST: ${treatment.protagonist || 'unknown'}`
  ].join('\n');
}

function buildContinuity(
  cast: TreatmentCastEntry[],
  scenes: TreatmentScene[],
  summary: string,
  location: string,
  sceneContract?: SceneContract
): string {
  const castLines = cast.length > 0
    ? cast.map((entry) => `- ${entry.name || entry.epithet || entry.appearance || 'unknown'}${entry.role === 'protagonist' ? ' (the lead)' : ''}`).join('\n')
    : '(none yet)';
  const sceneLines = scenes.slice(-4).map((scene) => `- panels ${scene.panels.join(', ')}: ${scene.turn || scene.outcome || 'state change'}`).join('\n') || '(none yet)';
  const contract = sceneContract && (sceneContract.goal || sceneContract.obstacle || sceneContract.stake)
    ? `\nSCENE CONTRACT: goal: ${sceneContract.goal || 'unknown'} | obstacle: ${sceneContract.obstacle || 'unknown'} | stake: ${sceneContract.stake || 'unknown'}`
    : '';
  return `CONTINUITY FROM EARLIER PANELS OF THIS CHAPTER (continue the same story; do not restart it, and do not give an existing person a new label):
CAST SO FAR:
${castLines}
LOCATION: ${location || 'unknown'}${contract}
LAST SCENES:
${sceneLines}
STORY SO FAR:
${summary.slice(-1200) || '(none yet)'}`;
}

const TREATMENT_SYSTEM_PROMPT = `You are the story editor for a YouTube manhwa recap. You do not write narration. You read panel evidence and reconstruct the chapter as a story: who wants what, what blocks it, how the state changes, and what the audience should feel.

EVIDENCE RULES:
- Write every field in English, even when the OCR is in another language.
- OCR is the printed dialogue or caption. It is the strongest evidence. Keep its meaning; report it in normal sentence case, never as an all-caps transcript.
- PRINTED ON THE FULL PAGE is page-level OCR: lines the crop kept and lines it cut off. It is the same kind of evidence as OCR, so never treat it as narration to copy and never repeat a line twice because it appears in both places.
- CONTEXT FROM FRAMES NOT SHOWN IN THE VIDEO lists printed lines whose frames were removed. Use them only to understand what happened between visible beats and to keep speakers and causes consistent. Never make one of those lines a scene, turn or outcome on its own.
- A printed time or place cue ("three days later", "a hundred years later", "Floss village") is a fact. State it once, in the form printed. Never invent a number, date, distance or duration the page does not print; when a gap is unstated, use "later" or "earlier".
- VISUAL is a short machine description and can be vague or wrong. Use it for who is present and what physically happens.
- ACTION is the panel's physical mechanics (hands, pose, motion cues, what changed since the previous panel). It is more reliable than VISUAL for what a body is doing. An arm drawn back with a clenched fist is a wind-up, not a salute.
- SERIES CONTEXT, STORY MEMORY and PREVIOUS TREATMENT are prior knowledge. Use them to understand the scene. They may be incomplete; the panels are the evidence for what happens now.
- LABELS are machine guesses, not identities, and VISUAL is the tiebreaker. If the person's clothes or build match the label's established look (school uniform vs dark suit), keep the label. Override only when the visual is generic and the line clearly belongs to someone else; then describe the speaker by appearance instead of naming a different character.
- A printed line belongs to the person shown speaking it. When the panel's labels and visual agree on the speaker (the lead in glasses, the man in the dark suit), keep that speaker even if the line's content would fit another character's family or status better.
- You may infer a causal link between shown events ("because", "so", "which is why"). You may NOT invent a new event, ability, name, relationship, motive or outcome.
- Keep every scene's turn and outcome inside that scene's own panel range. Do not move a later scene's reveal into an earlier scene, and do not describe the outcome before the panels that show it. The chapter-level summary may connect causes, but the scene fields must stay local.
- Track who is in the room/scene and keep character identities locked across camera angles, lighting changes, and expressions. Never split one character into multiple cast entries or switch their handle mid-chapter.
- A group ("the bullies", "hostile forces", "the guards", "the crowd") is not a person. Never put a group in the cast.
- A still frame cannot show intent. State intent only when the action, OCR or the surrounding scenes support it.
- Describe only physical actions the panels support. Never invent an action, dialogue, emotion or relationship; if the visual is unclear, leave it out or mark it unknown.
- A camera transition (zoom, pan, cut, angle change, speed lines, repeated pose) is not a scene transition. Scene boundaries come from a real change in goal, power, place or knowledge.
- SENTENCE QUALITY: every prose field (summary, premise, turn, outcome, causal links) is complete, grammatical English. No fragments, dangling clauses or clipped captions. Never start a sentence with an unexplained "Then", "And", "So" or "When".
- IDENTITY LOCK: keep each character's name and identity consistent across scenes. Never call someone "the figure", "the person", "the protagonist" or "the one in ..." once a name or stable handle exists. Never merge two people into one entry or swap two characters' names; verify who acts, speaks and reacts.
- DEDUPLICATION: each action, reaction or fact belongs to one scene only. Do not repeat the same beat across scenes; tell the continuous action and its new development once.
- NATURAL VOICE: plain conversational third-person English; no raw laughter ("hahaha"), subtitle fragments, transcription noise or exaggerated drama.
- PRINTED OPENING: a printed setup opening ("DECADES AGO...") is the page's own narration; record it once as written and never let scanlation promos or credits open the story.

CAST RULES:
- Exactly 1 protagonist. Up to 2 antagonists. Up to 3 side characters who appear repeatedly.
- Use a printed name only if it appears in the OCR or in PRINTED NAMES / SIGNS. Otherwise set "name" to "" and give a stable "epithet" ("the father", "the bully leader") and a short "appearance".
- A printed string can be a place, a sign or a system window, not a person. Only make it a cast entry when the art and the line show someone being named or addressed. "Floss" on a road sign is a village, not the lead.
- One person, one entry. Merge labels that clearly mean the same person, but never merge two people just because both wear a suit: an active tormentor and a man who appears in a memory or speaks kindly are different people.
- Never use a role label as a name: "the student", "the bully", "the man" are not names.
- Never use placeholder labels such as "the figure", "the person", "the protagonist" or "the one in ..." as a name, epithet or alias.
- Never give two different people the same name, epithet or alias.
- A form of address ("Young Master", "boss", "sir", "young lady") is not a name and not proof of wealth or family. If a servant or staff member addresses someone with one, that address belongs to the addressee shown in the panel, not to a separate character. Never label two different people with the same address.

TREATMENT RULES:
- "summary" is 120-250 words of continuous prose. Tell what happens and why it matters, in cause and effect. Do not list panels or describe artwork.
- Return 3-6 scenes for the panels you are given. A scene usually covers 3-12 panels; a long stretch of the same state can be one scene, but a new location, goal or power balance starts a new one.
- "scenes" are units of story state, not visual groups. Each scene covers a span of panels and has a goal, an obstacle, a turn and an outcome. If two panels show the same state, they belong to one scene. If one panel changes the state, it is its own scene.
- "turn" is the moment the scene changes direction. "outcome" is the new state. Both must be concrete.
- "causalChain" is a list of because/so links across the chapter, in order.
- "stateChanges" records what is now different: who knows what, who is hurt, who has power, who has lost it.
- "openQuestions" are the questions the chapter leaves alive.
- "dialogue" records the intent behind printed lines (threat, plea, taunt, reveal, bargain), not a transcript.
- Do not build a character's role or status from a form of address. "Young Master" is what someone calls the addressee; it does not by itself make that person an heir or the head of the household.
- Never write "he stands", "he stares", "the camera", "we see", "the tension is palpable", or a description of the artwork.
- Order scenes in reading order.

Return JSON only, no markdown:
{
  "cast": [
    {"name": "", "role": "protagonist|antagonist|side", "epithet": "", "appearance": "", "aliases": []}
  ],
  "sceneContract": {"goal": "", "obstacle": "", "stake": ""},
  "summary": "120-250 words of continuous prose",
  "premise": "one sentence: what this chapter is about",
  "protagonist": "",
  "setting": "",
  "causalChain": ["because X, Y happens"],
  "stateChanges": ["X was true, now Y is true"],
  "openQuestions": ["question the chapter leaves open"],
  "scenes": [
    {"panels": [0, 1], "location": "", "pov": "", "goal": "", "obstacle": "", "turn": "", "outcome": "", "emotion": "", "questionOpened": "", "questionClosed": "", "dialogue": [{"speaker": "", "addressee": "", "line": "", "intent": "", "subtext": ""}]}
  ],
  "promise": "one sentence: what this chapter is about",
  "location": "where the chapter takes place",
  "openThreads": ["unresolved thread"]
}`;

/**
 * The full treatment schema is large enough that a reasoning model can spend
 * its whole output budget before finishing the JSON. This compact retry asks
 * for the same story in a much smaller shape, so the pipeline still gets a
 * usable treatment instead of falling back to captions.
 */
const COMPACT_TREATMENT_PROMPT = `You are the story editor for a manhwa recap. Read the panels and return a compact story read as JSON only. Keep every string under 25 words. Use 3-6 scenes that together cover every panel exactly once, in order.
{"premise":"","setting":"","protagonist":"","cast":[{"name":"","role":"protagonist|antagonist|side","epithet":"","appearance":""}],"summary":"","stateChanges":[""],"scenes":[{"panels":[1,2],"turn":"","outcome":"","emotion":"","dialogue":[{"speaker":"","line":""}]}]}
Use a printed name when the panels print one; otherwise a visible handle. A form of address ("Young Master", "boss", "sir") is not a name and not proof of status. A printed place or sign is not a person. Never invent an event, name or relationship. A printed time cue is used once, exactly; never invent a number. Write complete grammatical sentences: no fragments, dangling clauses or unexplained "Then/And/So/When" openers. Lock names across scenes; never "the figure" or "the person". Describe only actions the panels show; never invent dialogue, emotion or relationships, and do not treat a camera angle change as a new event.`;

async function requestCompactTreatment(
  chat: LLMChatFn,
  params: TreatmentParams,
  panels: EditorPanel[],
  continuity: string
): Promise<any | null> {
  const userPrompt = `CHAPTER: ${params.chapterTitle || params.seriesTitle || 'unknown'}
SERIES: ${params.seriesTitle || 'unknown'}
${continuity ? `\n${continuity}\n` : ''}
${params.reconstructionBlock ? `\n${params.reconstructionBlock.slice(0, 4000)}\n` : ''}
${params.beatsBlock ? `\n${params.beatsBlock.slice(0, 3200)}\n` : ''}
PANELS (reading order):
${buildPanelBlock(panels)}
${(() => {
  const block = printedTextBlock(panels, params.pageText);
  return block ? `\n${block}\n` : '';
})()}

Return the compact JSON now.`;
  try {
    const raw = await chat([
      { role: 'system', content: COMPACT_TREATMENT_PROMPT },
      { role: 'user', content: userPrompt }
    ]);
    const parsed = parseJsonLoose(raw || '');
    if (parsed) return parsed;
    console.warn('[StoryTreatment] Compact treatment retry was not JSON:', (raw || '').slice(0, 200));
  } catch {}
  return null;
}

async function analyzeWindow(
  chat: LLMChatFn,
  params: TreatmentParams,
  panels: EditorPanel[],
  continuity: string
): Promise<TreatmentAnalysis | null> {
  const userPrompt = `CHAPTER: ${params.chapterTitle || params.seriesTitle || 'unknown'}
SERIES: ${params.seriesTitle || 'unknown'}
TONE: ${params.tone || 'auto'}
TONE DIRECTIVE: ${cleanText(params.toneDirective, 400) || 'none'}
CHAPTER PAYOFF: ${cleanText(params.chapterPayoff, 240) || 'unknown'}
SYNOPSIS (may be wrong; trust the panels): ${cleanText(params.synopsis, 500) || 'none'}
${params.seriesContext ? `\nSERIES CONTEXT:\n${cleanText(params.seriesContext, 2400)}\n` : ''}
${params.storyMemoryBlock ? `\n${cleanText(params.storyMemoryBlock, 1600)}\n` : ''}
${params.previousTreatment ? `\nPREVIOUS CHAPTER TREATMENT:\n${cleanText(params.previousTreatment, 1600)}\n` : ''}
${params.reconstructionBlock ? `\n${params.reconstructionBlock.slice(0, 6000)}\n` : ''}
${params.beatsBlock ? `\n${params.beatsBlock.slice(0, 4000)}\n` : ''}
${continuity ? `\n${continuity}\n` : ''}
ROSTER FROM THE VISION PASS (may be wrong; trust OCR over it):
${rosterBlock(params.roster)}

PANELS (reading order):
${buildPanelBlock(panels)}
${(() => {
  const block = printedTextBlock(panels, params.pageText);
  return block ? `\n${block}\n` : '';
})()}

Reconstruct this span of the chapter as a story. Return JSON only.`;

  let raw: string | null = null;
  try {
    raw = await chat([
      { role: 'system', content: TREATMENT_SYSTEM_PROMPT },
      { role: 'user', content: userPrompt }
    ]);
  } catch {
    return null;
  }
  const sceneItems = (value: any): unknown[] =>
    value?.scenes
    ?? value?.beats
    ?? value?.sequence
    ?? value?.storyBeats
    ?? value?.sceneList
    ?? [];

  let parsed = parseJsonLoose(raw || '');
  if (!parsed || !Array.isArray(sceneItems(parsed)) || sceneItems(parsed).length === 0) {
    console.warn('[StoryTreatment] Treatment response unusable; retrying with the compact schema.');
    const compact = await requestCompactTreatment(chat, params, panels, continuity);
    if (compact) parsed = compact;
  }
  if (!parsed) {
    console.warn('[StoryTreatment] Treatment response was not JSON:', (raw || '').slice(0, 240));
    return null;
  }

  const allowed = new Set(panels.map((panel) => panel.index));
  const sceneSource = sceneItems(parsed);
  const scenes = normalizeTreatmentScenes(sceneSource, allowed);
  if (scenes.length === 0) {
    console.warn('[StoryTreatment] Treatment response had no usable scenes:', (raw || '').slice(0, 240));
    return null;
  }

  const openQuestions = asStringArray(parsed.openQuestions, 10, 200);
  return {
    treatment: {
      summary: cleanText(parsed.summary, 2600),
      premise: cleanText(parsed.premise, 240) || cleanText(parsed.promise, 240),
      protagonist: cleanText(parsed.protagonist, 80) || undefined,
      setting: cleanText(parsed.setting, 120) || undefined,
      causalChain: asStringArray(parsed.causalChain, 16, 240),
      scenes,
      stateChanges: asStringArray(parsed.stateChanges, 16, 240),
      openQuestions,
      dialogueIntents: scenes.flatMap((scene) => scene.dialogue).slice(0, 24)
    },
    cast: normalizeTreatmentCast(parsed.cast),
    promise: cleanText(parsed.promise, 240) || cleanText(parsed.premise, 240) || cleanText(params.synopsis, 240),
    location: cleanText(parsed.location, 120) || scenes[0]?.location || '',
    openThreads: Array.from(new Set([
      ...asStringArray(parsed.openThreads, 8, 160),
      ...openQuestions
    ])).slice(0, 8),
    sceneContract: parsed.sceneContract && typeof parsed.sceneContract === 'object'
      ? {
          goal: cleanText(parsed.sceneContract.goal, 180) || undefined,
          obstacle: cleanText(parsed.sceneContract.obstacle, 180) || undefined,
          stake: cleanText(parsed.sceneContract.stake, 180) || undefined
        }
      : undefined
  };
}

/**
 * Reads the whole chapter as a story. Long chapters are read in overlapping
 * windows, so a 12-hour chapter is not clamped to the first 120 panels.
 */
export async function analyzeChapterTreatment(
  chat: LLMChatFn,
  params: TreatmentParams
): Promise<TreatmentAnalysis | null> {
  if (params.panels.length === 0) return null;

  const windows = makeWindows(params.panels, TREATMENT_WINDOW_PANELS, TREATMENT_WINDOW_OVERLAP);
  const cast: TreatmentCastEntry[] = [];
  let scenes: TreatmentScene[] = [];
  const causalChain: string[] = [];
  const stateChanges: string[] = [];
  const openQuestions: string[] = [];
  const openThreads: string[] = [];
  const summaries: string[] = [];
  let premise = '';
  let setting = '';
  let protagonist = '';
  let location = '';
  let sceneContract: SceneContract | undefined;

  for (let w = 0; w < windows.length; w++) {
    const continuity = w === 0
      ? ''
      : buildContinuity(cast, scenes, summaries.join('\n\n'), location, sceneContract);
    const partial = await analyzeWindow(chat, params, windows[w], continuity);
    if (!partial) {
      if (windows.length === 1) return null;
      continue;
    }

    mergeCast(cast, partial.cast);
    mergeScenes(scenes, partial.treatment.scenes);
    causalChain.push(...partial.treatment.causalChain);
    stateChanges.push(...partial.treatment.stateChanges);
    openQuestions.push(...partial.treatment.openQuestions);
    openThreads.push(...partial.openThreads);
    if (partial.treatment.summary) summaries.push(partial.treatment.summary);
    if (!premise) premise = partial.treatment.premise || partial.promise;
    if (!setting && partial.treatment.setting) setting = partial.treatment.setting;
    if (!protagonist && partial.treatment.protagonist) protagonist = partial.treatment.protagonist;
    if (!location && partial.location) location = partial.location;
    if (partial.sceneContract) {
      sceneContract = {
        goal: sceneContract?.goal || partial.sceneContract.goal,
        obstacle: sceneContract?.obstacle || partial.sceneContract.obstacle,
        stake: sceneContract?.stake || partial.sceneContract.stake
      };
    }
  }

  if (scenes.length === 0) return null;
  scenes.sort((a, b) => a.panels[0] - b.panels[0]);
  // Overlapping treatment windows occasionally file two beats under one scene.
  // Split those spans on real panel gaps, then reconcile every printed line
  // with the panel that carries it before the planner or writer sees the story.
  scenes = canonicalizeScenes(scenes, params.panels);
  const treatmentPanelMap = new Map(params.panels.map((panel) => [panel.index, panel]));
  scenes = scenes.map((scene) =>
    reconcileSceneDialogue(scene, cast, treatmentPanelMap, protagonist)
  );
  scenes.sort((a, b) => a.panels[0] - b.panels[0]);

  // Dedupe the overlapping-window summaries, but if that collapses the chapter
  // to one line, keep the richest window summary instead of losing the story.
  const dedupedSummary = uniqueSummary(summaries);
  const longestSummary = summaries.slice().sort((a, b) => words(b) - words(a))[0] || '';
  const summary = (words(dedupedSummary) >= 60 ? dedupedSummary : longestSummary || dedupedSummary)
    .slice(0, 8000);
  const uniqueQuestions = uniqueLines(openQuestions).slice(0, 12);
  return {
    treatment: {
      summary: summary || uniqueLines(scenes.map((scene) => scene.outcome || scene.turn)).join(' '),
      premise: premise || 'The chapter turns on a single decision.',
      protagonist: protagonist || undefined,
      setting: setting || location || undefined,
      causalChain: uniqueLines(causalChain).slice(0, 24),
      scenes,
      stateChanges: uniqueLines(stateChanges).slice(0, 24),
      openQuestions: uniqueQuestions,
      dialogueIntents: scenes.flatMap((scene) => scene.dialogue).slice(0, 24)
    },
    cast,
    promise: premise || 'The chapter turns on a single decision.',
    location,
    openThreads: uniqueLines([...openThreads, ...openQuestions]).slice(0, 8),
    sceneContract
  };
}

/**
 * Function words carry no evidence. A fact is "grounded" when its content words
 * appear in the panels (or the treatment beat) that the segment actually holds.
 */
const GROUND_STOP = new Set([
  'that', 'this', 'with', 'from', 'into', 'onto', 'over', 'under', 'after',
  'before', 'then', 'than', 'they', 'them', 'their', 'there', 'these', 'those',
  'have', 'has', 'had', 'been', 'being', 'were', 'was', 'are', 'will', 'would',
  'could', 'should', 'about', 'while', 'when', 'where', 'what', 'which', 'who',
  'whom', 'your', 'yours', 'its', 'our', 'ours', 'him', 'her', 'she', 'you',
  'and', 'but', 'for', 'not', 'now', 'just', 'like', 'even', 'still', 'also',
  'very', 'much', 'more', 'most', 'some', 'such', 'only', 'own', 'same', 'too',
  'can', 'may', 'might', 'must', 'does', 'did', 'doing', 'done', 'get', 'got',
  'gets', 'one', 'two', 'three', 'because', 'through', 'against', 'toward',
  'towards', 'without', 'within', 'during', 'between', 'across', 'around', 'along'
]);

/** A very small stemmer so "glasses"/"glass" and "cracked"/"cracks" agree. */
function stemToken(token: string): string {
  return token
    .replace(/ies$/i, 'y')
    .replace(/(?:ing|ed)$/i, '')
    .replace(/es$/i, '')
    .replace(/s$/i, '');
}

function groundTokens(value: string): string[] {
  return normalizeSentence(value)
    .split(' ')
    .filter((token) => token.length >= 4 && !GROUND_STOP.has(token))
    .map(stemToken);
}

function evidenceSet(value: string): Set<string> {
  return new Set(
    normalizeSentence(value)
      .split(' ')
      .filter(Boolean)
      .map(stemToken)
  );
}

function groundingScore(text: string, evidence: Set<string>): number {
  const tokens = groundTokens(text);
  if (tokens.length === 0) return 1;
  let hit = 0;
  for (const token of tokens) if (evidence.has(token)) hit++;
  return hit / tokens.length;
}

function panelEvidence(panels: number[], panelMap: Map<number, EditorPanel>): string {
  return panels
    .map((index) => panelMap.get(index))
    .filter((panel): panel is EditorPanel => Boolean(panel))
    .map((panel) => `${panel.ocr || ''} ${panel.visual || ''}`)
    .join(' ');
}

function sceneEvidence(scene: TreatmentScene, panelMap: Map<number, EditorPanel>): string {
  return [
    scene.turn || '',
    scene.outcome || '',
    ...scene.dialogue.map((dialogue) => dialogue.line || ''),
    panelEvidence(scene.panels, panelMap)
  ].join(' ');
}

/**
 * True when a sentence describes a beat that lives in a different part of the
 * chapter: it barely touches this segment's frames but strongly matches another
 * scene (or the rest of the scene, which an earlier paragraph already told).
 */
function isMisplaced(
  text: string,
  ownEvidence: Set<string>,
  otherEvidence: Set<string>[]
): boolean {
  const own = groundingScore(text, ownEvidence);
  if (own >= 0.45) return false;
  let bestOther = 0;
  for (const evidence of otherEvidence) {
    bestOther = Math.max(bestOther, groundingScore(text, evidence));
  }
  return bestOther >= 0.5 && bestOther > own + 0.1;
}

function pruneMisplacedFact(
  fact: string,
  ownEvidence: Set<string>,
  otherEvidence: Set<string>[]
): string {
  return splitSentences(fact)
    .filter((sentence) => !isMisplaced(sentence, ownEvidence, otherEvidence))
    .join(' ')
    .trim();
}

// Split only on strong clause seams, so an appositive ("Kal, exhausted, walks")
// stays intact. The verb cue catches "a helmeted classmate asks Kal for a ride".
const SUMMARY_CLAUSE_SPLIT = /\s*[;—–]\s*|\s+(?=(?:asks?|offers?|tells?|says?|shouts?|yells?|demands?|promises?|warns?|calls?|claims?|insists?)\b)/i;
const SUMMARY_VERB_START = /^(?:asks?|offers?|tells?|says?|shouts?|yells?|demands?|promises?|warns?|calls?|claims?|insists?)\b/i;

/**
 * A verb whitelist rather than an "-ed" suffix check: "a helmeted classmate"
 * ends in -ed but is a noun phrase, and treating it as a sentence let a broken
 * summary ("Helmeted classmate with a SHIFT helmet") reach the writer.
 */
const FINITE_VERB = /\b(?:is|are|was|were|becomes?|seems?|has|have|had|does|do|did|can|could|will|would|must|says?|said|asks?|asked|tells?|told|offers?|offered|promises?|promised|urges?|urged|warns?|warned|demands?|demanded|insists?|insisted|declares?|declared|vents?|vented|shouts?|shouted|yells?|yelled|calls?|called|walks?|walked|runs?|ran|sprints?|sprinted|rushes?|rushed|arrives?|arrived|leaves?|left|enters?|entered|opens?|opened|closes?|closed|turns?|turned|stops?|stopped|starts?|started|finds?|found|sees?|saw|watches?|watched|looks?|looked|shows?|showed|stands?|stood|sits?|sat|lies|lay|falls?|fell|lands?|landed|jumps?|jumped|vaults?|vaulted|climbs?|climbed|crawls?|crawled|grabs?|grabbed|holds?|held|grips?|gripped|pulls?|pulled|pushes?|pushed|throws?|threw|catches?|caught|hits?|hit|strikes?|struck|kicks?|kicked|punches?|punched|slaps?|slapped|burns?|burned|cuts?|cut|cracks?|cracked|breaks?|broke|smashes?|smashed|drives?|drove|rides?|rode|speeds?|sped|parks?|parked|steps?|stepped|kneels?|knelt|leans?|leaned|spits?|spat|bleeds?|bled|sweats?|sweated|saves?|saved|helps?|helped|gives?|gave|takes?|took|brings?|brought|sends?|sent|keeps?|kept|escapes?|escaped|hides?|hid|waits?|waited|follows?|followed|chases?|chased|meets?|met|faces?|faced|realizes?|realized|learns?|learned|knows?|knew|remembers?|remembered|decides?|decided|refuses?|refused|agrees?|agreed|accepts?|accepted)\b/i;

function clauseHasFiniteVerb(text: string): boolean {
  return FINITE_VERB.test(text);
}

function pruneMisplacedSummary(
  summary: string,
  ownEvidence: Set<string>,
  otherEvidence: Set<string>[]
): string {
  const clauses = summary.split(SUMMARY_CLAUSE_SPLIT).filter((clause) => clause.trim());
  if (clauses.length <= 1) return summary;
  const kept: string[] = [];
  let droppedVerbClause = false;
  for (const clause of clauses) {
    const trimmed = clause.trim();
    if (isMisplaced(trimmed, ownEvidence, otherEvidence)) {
      if (SUMMARY_VERB_START.test(trimmed)) droppedVerbClause = true;
      continue;
    }
    kept.push(trimmed);
  }
  const joined = kept.join(' ').replace(/\s+/g, ' ').trim();
  // "SUBJECT <verb> ..." loses its verb when the predicate is pruned; the
  // remaining subject phrase is not a beat.
  if (droppedVerbClause && !clauseHasFiniteVerb(joined)) return '';
  return joined;
}

const PANEL_CAMERA_OPENER = /^\s*(?:(?:a|an|the)\s+)?(?:close[-\s]?up\s+(?:of|on)\s+|wide\s+shot\s+of\s+|medium\s+shot\s+of\s+|full\s+shot\s+of\s+|viewed\s+from\s+[^,]*?,\s*)/i;

/**
 * A treatment gap has no scene turn, so an uncovered group of panels would
 * otherwise inherit the chapter premise or a neighbouring beat. Read one
 * concrete action from the group's own frames instead. The result is a short
 * guide sentence, not narration, and it is rejected if it is staging.
 */
function panelGroupSummary(
  panels: number[],
  panelMap: Map<number, EditorPanel>
): string {
  for (const index of panels) {
    const panel = panelMap.get(index);
    const visual = cleanText(panel?.visual, 220);
    if (!visual) continue;
    let sentence = (splitSentences(visual)[0] || visual)
      .replace(PANEL_CAMERA_OPENER, '')
      .trim();
    sentence = sentence.split(/\s*(?:,|;|\bwhile\b|\bas\b)\s*/i)[0].trim();
    sentence = sentence.split(/\s+\bwith\b\s+/i)[0].trim();
    if (!clauseHasFiniteVerb(sentence)) continue;
    if (looksLikePanelDescription(sentence)) continue;
    const count = words(sentence);
    if (count < 4 || count > 18) continue;
    return factToSentence(sentence);
  }
  return '';
}

/** The scene that lists the most of a segment's panels. */
function ownedSceneForSegment(
  segment: NarrationSegment,
  treatment: ChapterTreatment
): TreatmentScene | undefined {
  const counts = new Map<TreatmentScene, number>();
  for (const panel of segment.panels) {
    for (const scene of treatment.scenes) {
      if (scene.panels.includes(panel)) {
        counts.set(scene, (counts.get(scene) || 0) + 1);
      }
    }
  }
  let best: TreatmentScene | undefined;
  let bestCount = 0;
  for (const [scene, count] of counts) {
    // On a tie, the shorter scene is the specific beat (a two-panel flashback
    // inside a long assault), matching how sceneForPanel picks the owner.
    const shorter = best ? scene.panels.length < best.panels.length : false;
    if (count > bestCount || (count === bestCount && shorter)) {
      best = scene;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Drops a plan fact that belongs to a later beat. Free-tier planners routinely
 * pull the next panel's line into the current segment's summary ("a helmeted
 * classmate offers a ride home" three panels before the helmet appears), and the
 * writer then narrates the beat twice. Grounding the story guide in the panels
 * the segment actually owns keeps each beat in its own paragraph.
 */
export function groundSegmentStory(
  segment: NarrationSegment,
  treatment: ChapterTreatment,
  panels: EditorPanel[]
): NarrationSegment {
  if (segment.panels.length === 0) return segment;
  const panelMap = new Map(panels.map((panel) => [panel.index, panel]));
  const owned = ownedSceneForSegment(segment, treatment);
  const ownEvidence = evidenceSet(panelEvidence(segment.panels, panelMap));
  const others: Set<string>[] = treatment.scenes
    .filter((scene) => scene !== owned)
    .map((scene) => evidenceSet(sceneEvidence(scene, panelMap)));
  if (owned) {
    const rest = owned.panels.filter((panel) => !segment.panels.includes(panel));
    if (rest.length > 0) others.push(evidenceSet(panelEvidence(rest, panelMap)));
  }
  const facts = segment.requiredFacts
    .map((fact) => pruneMisplacedFact(fact, ownEvidence, others))
    .filter(Boolean);
  let summary = pruneMisplacedSummary(segment.summary, ownEvidence, others);
  if (!summary) summary = segment.summary;
  if (isMisplaced(summary, ownEvidence, others)) {
    const rebuilt = facts.length > 0 ? uniqueSummary(facts.slice(0, 2)) : '';
    // Never keep the ungrounded summary as a last resort: it describes another
    // beat. An empty summary lets the caller substitute the owning scene's
    // fallback (or the segment's own panel evidence) instead.
    summary = rebuilt || owned?.turn || owned?.outcome || '';
  }
  return {
    ...segment,
    summary,
    requiredFacts: preferEventFacts(facts.length > 0 ? facts : factsForScene(treatment, owned))
  };
}

export type CastLook = {
  name?: string;
  role?: string;
  /** The stable handle when no printed name exists ("the bully"). */
  epithet?: string;
  aliases?: string[];
  appearance?: string;
};

/** The panel whose printed line best matches a dialogue entry. */
function matchDialoguePanel(
  line: string,
  panels: number[],
  panelMap: Map<number, EditorPanel>
): EditorPanel | undefined {
  const distinctive = new Set(
    [...evidenceSet(line)].filter((token) => token.length >= 4)
  );
  if (distinctive.size < 3) return undefined;
  let best: EditorPanel | undefined;
  let bestScore = 0;
  for (const index of panels) {
    const panel = panelMap.get(index);
    if (!panel?.ocr || isGarbledOcr(panel.ocr)) continue;
    const ocr = evidenceSet(panel.ocr);
    if (ocr.size === 0) continue;
    let shared = 0;
    for (const token of distinctive) if (ocr.has(token)) shared++;
    const score = shared / Math.min(distinctive.size, ocr.size);
    if (score > bestScore) {
      bestScore = score;
      best = panel;
    }
  }
  return bestScore >= 0.5 ? best : undefined;
}

function matchesLook(visual: string, appearance?: string): boolean {
  if (!appearance) return false;
  const look = groundTokens(appearance);
  if (look.length === 0) return false;
  const seen = evidenceSet(visual);
  let hit = 0;
  for (const token of look) if (seen.has(token)) hit++;
  return hit >= 2;
}

function addressesSpeaker(line: string, speaker?: string): boolean {
  if (!speaker) return false;
  return new RegExp(
    `^\\s*["'“]?\\s*${escapeRegExp(speaker)}\\b\\s*[,!?—–-]`,
    'i'
  ).test(line);
}

function replaceLeadingSpeaker(
  text: string | undefined,
  from?: string,
  to?: string
): string | undefined {
  if (!text || !from || !to) return text;
  return text.replace(new RegExp(`^\\s*${escapeRegExp(from)}\\b`, 'i'), to);
}

/**
 * A printed line belongs to the panel that carries it. Labels are machine reads,
 * so a named speaker that the frame contradicts is corrected to the visible
 * character (the schoolboy in glasses), except when the line is a vocative
 * addressed to that speaker or the frame matches the speaker's established look.
 * The scene's turn/outcome follow a corrected speaker so the planner does not
 * read the wrong name back out of the summary.
 */
export function reconcileSceneDialogue(
  scene: TreatmentScene,
  cast: CastLook[],
  panelMap: Map<number, EditorPanel>,
  protagonist?: string
): TreatmentScene {
  const named = new Map<string, CastLook>();
  for (const entry of cast) {
    // The epithet is the label the treatment actually uses ("the Young
    // Master", "the bully"), so it must be resolvable here too. Without it a
    // line labelled by epithet never reached the panel tiebreaker and the
    // speaker was never corrected to the person the frame shows.
    for (const value of [entry.name, entry.epithet, ...(entry.aliases || [])]) {
      const key = normalizeKey(value || '');
      if (key) named.set(key, entry);
    }
  }
  // The cast entry for the lead often has no printed name (the art only shows
  // his face); the treatment's protagonist label is the name the writer uses.
  // The label can be descriptive ("Kal, a targeted student"), so take the name.
  const protagonistName = (protagonist || '').split(/[,;(:\-–—]/)[0].trim();
  if (protagonistName) {
    const key = normalizeKey(protagonistName);
    if (key && !named.has(key)) {
      const lead = cast.find((entry) => entry.role === 'protagonist');
      named.set(key, lead || { name: protagonistName, role: 'protagonist' });
    }
  }
  if (named.size === 0 || scene.dialogue.length === 0) return scene;
  let turn = scene.turn;
  let outcome = scene.outcome;
  const dialogue = scene.dialogue.map((entry) => {
    const panel = matchDialoguePanel(entry.line, scene.panels, panelMap);
    if (!panel) return entry;
    const claimed = normalizeKey(entry.speaker || '');
    const owner = named.get(claimed);
    // A visible role ("brown-suited aide") has no roster label to compare to.
    if (!owner) return entry;
    const labels = (panel.characters || []).filter(Boolean);
    if (labels.some((label) => normalizeKey(label) === claimed)) return entry;
    if (addressesSpeaker(entry.line, entry.speaker)) return entry;
    if (matchesLook(panel.visual || '', owner.appearance)) return entry;
    const alternatives = labels
      .map((label) => ({ label, key: normalizeKey(label) }))
      .filter((item) => item.key && item.key !== claimed && named.has(item.key));
    if (alternatives.length !== 1) return entry;
    const nextSpeaker = alternatives[0].label;
    turn = replaceLeadingSpeaker(turn, entry.speaker, nextSpeaker);
    outcome = replaceLeadingSpeaker(outcome, entry.speaker, nextSpeaker);
    return { ...entry, speaker: nextSpeaker };
  });
  return { ...scene, turn, outcome, dialogue };
}

/**
 * A treatment window can file two beats under one scene (panels 48-49 and
 * 57-59), and the span between them then swallows the motorcycle arrival. Split
 * a scene wherever the real chapter has a run of untold panels, then fold each
 * fragment back into the scene it overlaps.
 */
export function canonicalizeScenes(
  scenes: TreatmentScene[],
  panels: EditorPanel[]
): TreatmentScene[] {
  const order = new Map<number, number>();
  panels
    .map((panel) => panel.index)
    .sort((a, b) => a - b)
    .forEach((index, position) => order.set(index, position));
  const panelMap = new Map(panels.map((panel) => [panel.index, panel]));

  const out: TreatmentScene[] = [];
  scenes.forEach((scene, sceneIndex) => {
    const sorted = Array.from(new Set(scene.panels)).sort((a, b) => a - b);
    if (sorted.length === 0) return;
    const runs: number[][] = [];
    let run: number[] = [sorted[0]];
    for (let i = 1; i < sorted.length; i++) {
      const previous = order.get(sorted[i - 1]);
      const current = order.get(sorted[i]);
      if (previous !== undefined && current !== undefined && current - previous >= 4) {
        runs.push(run);
        run = [];
      }
      run.push(sorted[i]);
    }
    runs.push(run);
    // A scene with no long internal gap is a real beat; keep it exactly as the
    // treatment planned it, even when a neighbouring window shares its border.
    if (runs.length === 1) {
      out.push({ ...scene, panels: [...scene.panels], dialogue: [...scene.dialogue] });
      return;
    }
    for (const runPanels of runs) {
      // Overlapping windows duplicate the scene's first or last panel. The
      // neighbouring scene already owns that border, so keep only the panels
      // that are unique to this run; a run made only of shared border panels is
      // a duplicate and is dropped.
      const own = runPanels.filter(
        (panel) =>
          !scenes.some(
            (other, otherIndex) =>
              otherIndex !== sceneIndex && other.panels.includes(panel)
          )
      );
      if (own.length === 0) continue;
      const dialogue = scene.dialogue.filter((entry) => {
        const inScene = matchDialoguePanel(entry.line, scene.panels, panelMap);
        if (!inScene) return true;
        return Boolean(matchDialoguePanel(entry.line, own, panelMap));
      });
      // A split fragment only owns the parent beat when it carries the beat's
      // printed line or its own frames support the turn. Otherwise the fragment
      // inherits a turn that belongs to the other half: "Kal declares he is
      // running away" was attached to two panels of a street chase, and the
      // planner then narrated the later alley beat early. Clear the borrowed
      // beat so that fragment is grounded in what its own panels show.
      const ownEvidence = evidenceSet(panelEvidence(own, panelMap));
      const dialogueHere = scene.dialogue.some((entry) =>
        Boolean(matchDialoguePanel(entry.line, own, panelMap))
      );
      const grounded = (text?: string) =>
        Boolean(text) && groundingScore(text as string, ownEvidence) >= 0.35;
      const keepParentBeat = scene.dialogue.length === 0 || dialogueHere;
      out.push({
        ...scene,
        panels: own,
        dialogue,
        turn: keepParentBeat || grounded(scene.turn) ? scene.turn : undefined,
        outcome: keepParentBeat || grounded(scene.outcome) ? scene.outcome : undefined
      });
    }
  });
  return out.sort((a, b) => a.panels[0] - b.panels[0]);
}

/**
 * The narrator's first sentence must be a person doing something. A free model
 * still opens on the setting ("HT University spreads like a city within a
 * city"), so the deterministic pass puts the lead and an action first and
 * demotes the scenic clause to the second sentence.
 */
const SCENIC_FRAME = /\b(?:spreads?|stretches?|rises?|sits?|stands?|lies?|feels?|looks?|seems?|is|was)\b[^.!?]*\b(?:like|as if|within|a city|cage|microcosm|hierarchy|society|world of)\b/i;
const LOCATION_SUBJECT = /^\s*([A-Z][\w'’.-]*(?:\s+[A-Z][\w'’.-]*)*)\s+(?:spreads?|stretches?|rises?|sits?|stands?|lies?|feels?|looks?|seems?|is|was)\b/;

export function enforceConcreteOpening(
  text: string,
  treatment: ChapterTreatment,
  cast: CastLook[]
): string {
  const sentences = splitSentences(text);
  if (sentences.length === 0) return text;
  const first = sentences[0];
  const names = cast
    .flatMap((entry) => [entry.name, ...(entry.aliases || [])])
    .filter((value): value is string => Boolean(value));
  const hasPerson =
    names.some((name) => new RegExp(`\\b${escapeRegExp(name)}\\b`, 'i').test(first)) ||
    /\b(?:he|she|they)\b/i.test(first);
  if (hasPerson || !SCENIC_FRAME.test(first)) return text;
  const protagonist =
    cast.find((entry) => entry.role === 'protagonist')?.name ||
    treatment.protagonist ||
    names[0] ||
    '';
  if (!protagonist) return text;
  const subjectMatch = first.match(LOCATION_SUBJECT);
  const place = subjectMatch?.[1]?.trim();
  const opener = place
    ? `${protagonist} arrives at ${place}.`
    : `${protagonist} steps into the chapter.`;
  const scenic = place
    ? first.replace(new RegExp(`^\\s*${escapeRegExp(place)}\\b`), 'It')
    : first;
  return [opener, scenic, ...sentences.slice(1)].join(' ').trim();
}

/**
 * The printed setup carried by the opening panel(s), when the chapter opens on
 * a legend / time-skip card rather than a person. A complete line only: a
 * cut-off box ("IN THE WARS OF OLD, HEROES LIKE THAT") is left for the next
 * panel instead of being voiced as a fragment.
 *
 * Detection and cleaning are shared with the client gate and the script server,
 * so all three agree on what a printed setup page is.
 */
export function openingExpositionLine(
  segment: NarrationSegment,
  panels: EditorPanel[]
): string {
  const inSegment = new Set(segment.panels);
  const ordered = panels
    .filter((panel) => inSegment.has(panel.index))
    .sort((a, b) => a.index - b.index);
  for (const panel of ordered.slice(0, 2)) {
    const ocr = (panel.ocr || '').replace(/\s+/g, ' ').trim();
    if (!ocr || isGarbledOcr(ocr) || isScanlationOrPromoText(ocr)) continue;
    const setup = printedSetupText(ocr);
    if (setup) return setup;
  }
  return '';
}

/**
 * Keeps the chapter's first line faithful to what the opening panels give.
 *
 * The writer is told to open on the lead, and a weak model will do that even
 * when the first page is a black screen that says "decades ago the world
 * changed". This pass voices the printed setup instead and drops an invented
 * orientation that named a character who is not on that page. When there is no
 * printed setup, the existing scenic-opening correction still runs.
 */
export function enforceFaithfulOpening(
  text: string,
  segment: NarrationSegment,
  treatment: ChapterTreatment,
  cast: CastLook[],
  panels: EditorPanel[]
): string {
  const exposition = openingExpositionLine(segment, panels);
  if (!exposition) return enforceConcreteOpening(text, treatment, cast);

  const sentences = splitSentences(text);
  if (sentences.length === 0) return exposition;
  const first = sentences[0];
  const names = cast
    .flatMap((entry) => [entry.name, ...(entry.aliases || [])])
    .filter((value): value is string => Boolean(value));
  const namesSomeone = names.some((name) =>
    new RegExp(`\\b${escapeRegExp(name)}\\b`, 'i').test(first)
  );
  if (!namesSomeone) return text;

  // Did the writer already voice this setup? If so, keep its sentence and just
  // stop the invented character from being added on top.
  const expoTokens = new Set(
    exposition.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 3)
  );
  const firstTokens = first.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 3);
  const shared = firstTokens.filter((word) => expoTokens.has(word)).length;
  const coversExposition =
    expoTokens.size > 0 &&
    firstTokens.length > 0 &&
    shared / Math.min(expoTokens.size, firstTokens.length) >= 0.34;
  if (coversExposition) return text;

  return [exposition, ...sentences.slice(1)].join(' ').trim();
}

function sceneForPanel(treatment: ChapterTreatment, panel: number): TreatmentScene | undefined {
  // Prefer a scene that lists the panel over one that merely spans it. When
  // overlapping treatment windows list a boundary panel twice, the scene that
  // ends on it owns it as its outcome; otherwise the shortest listing scene is
  // the specific beat (a flashback), not the surrounding stretch.
  const listing = treatment.scenes.filter((scene) => scene.panels.includes(panel));
  const candidates = listing.length > 0
    ? listing
    : treatment.scenes.filter(
        (scene) => scene.panels[0] <= panel && scene.panels[scene.panels.length - 1] >= panel
      );
  if (candidates.length === 0) return undefined;
  const closing = candidates.find(
    (scene) => scene.panels[scene.panels.length - 1] === panel && scene.panels[0] !== panel
  );
  const opening = candidates.find(
    (scene) => scene.panels[0] === panel && scene.panels[scene.panels.length - 1] !== panel
  );
  if (closing && opening) return closing;
  return candidates.reduce((best, scene) =>
    scene.panels.length < best.panels.length ? scene : best
  );
}

/**
 * OCR often arrives in shouting caps. Narration needs the meaning, not the
 * lettering, so a printed line is reduced to sentence case before it becomes a
 * fact. The writer is still told to paraphrase rather than paste it.
 */
function normalizeDialogueLine(line: string): string {
  const cleaned = cleanText(line, 180)
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/[~<>]/g, '')
    .trim();
  if (!cleaned) return '';
  if (cleaned === cleaned.toUpperCase() && /[A-Z]/.test(cleaned)) {
    return cleaned.charAt(0) + cleaned.slice(1).toLowerCase();
  }
  return cleaned;
}

function isDialogueFact(fact: string): boolean {
  return /\b(?:says|said|asks|asked|shouts|shouted|yells|yelled|mutters|muttered|whispers|whispered):/i.test(fact);
}

/**
 * "X says: <printed line>" is a transcript, and a writer can paste it verbatim.
 * Drop it even when it is a segment's only fact: the printed line is already in
 * PANEL EVIDENCE, where the writer is told to paraphrase it, and the summary
 * carries the beat. Keeping a dialogue-only fact let the writer paste
 * "Unknown says: Too slow-" into the narration.
 */
function preferEventFacts(facts: string[]): string[] {
  return facts.filter((fact) => !isDialogueFact(fact));
}

function factsForScene(treatment: ChapterTreatment, scene?: TreatmentScene): string[] {
  const facts: string[] = [];
  if (scene) {
    if (scene.turn) facts.push(scene.turn);
    if (scene.outcome) facts.push(scene.outcome);
    for (const dialogue of scene.dialogue.slice(0, 2)) {
      const line = normalizeDialogueLine(dialogue.line);
      if (line) facts.push(`${dialogue.speaker || 'Someone'} says: ${line}`);
    }
  }
  // Chapter-wide state changes are not local facts. Passing them here attached
  // the chapter's ending ("glasses cracked, bloodied on the floor") to the
  // opening panels. The scene's own turn, outcome and dialogue are enough.
  // Goal and obstacle are planning abstractions too; they are never facts.
  return Array.from(new Set(facts.filter(Boolean))).slice(0, 4);
}

/**
 * The premise is a paragraph, and it often starts with a "Title:" line. A
 * fallback summary needs one concrete sentence, not the whole logline; the
 * chapter title in particular must never reach the writer as a beat.
 */
function premiseBeat(treatment: ChapterTreatment): string {
  const text = scrubParagraph(cleanText(treatment.premise, 400));
  return (
    splitSentences(text).find((sentence) => !/^\s*title\b/i.test(sentence)) || ''
  );
}

function sceneCoversEnd(scene: TreatmentScene | undefined, panels: number[]): boolean {
  if (!scene || scene.panels.length === 0) return false;
  return panels.includes(Math.max(...scene.panels));
}

function fallbackSegment(
  id: number,
  panels: number[],
  treatment: ChapterTreatment,
  index: number,
  total: number
): NarrationSegment {
  const scene = sceneForPanel(treatment, panels[0]);
  // A scene's TURN/OUTCOME describes the end of the scene. Using it for a
  // segment that only covers the opening panels is how a recap spoils a beat
  // before the art reaches it. Partial segments get a neutral summary and are
  // grounded in their own panels by `fallbackParagraph`.
  const coversEnd = sceneCoversEnd(scene, panels);
  const summary = coversEnd
    ? (scene?.turn || scene?.outcome || premiseBeat(treatment) || 'The chapter turns here.')
    : (scene?.goal || 'The scene continues.');
  const job: NarrationJob = index === 0
    ? 'hook'
    : index === total - 1
      ? 'cliffhanger'
      : index < total * 0.35
        ? 'context'
        : index < total * 0.75
          ? 'escalation'
          : 'payoff';
  return {
    id,
    job,
    panels,
    summary,
    requiredFacts: coversEnd ? preferEventFacts(factsForScene(treatment, scene)) : [],
    emotion: scene?.emotion,
    opens: coversEnd ? scene?.questionOpened : undefined,
    closes: coversEnd ? scene?.questionClosed : undefined,
    targetWords: Math.max(45, Math.min(150, panels.length * WORDS_PER_PANEL))
  };
}

function balancePanelChunks(panels: number[]): number[][] {
  const chunkCount = Math.max(1, Math.ceil(panels.length / MAX_SEGMENT_PANELS));
  const base = Math.floor(panels.length / chunkCount);
  let extra = panels.length % chunkCount;
  const chunks: number[][] = [];
  let cursor = 0;
  for (let index = 0; index < chunkCount; index++) {
    const size = base + (extra > 0 ? 1 : 0);
    if (extra > 0) extra--;
    chunks.push(panels.slice(cursor, cursor + size));
    cursor += size;
  }
  return chunks;
}

/**
 * The planner is told to keep segments to eight panels, but a model can still
 * return a twenty-panel block. Split it at scene changes first, then at panel
 * boundaries, and divide the block's facts across the chunks. Reusing the same
 * summary and facts for every chunk made the writer narrate one beat twice.
 */
function splitOversized(
  segments: NarrationSegment[],
  treatment: ChapterTreatment
): NarrationSegment[] {
  const out: NarrationSegment[] = [];
  for (const segment of segments) {
    // A scene change is a beat change. Group the span by the treatment scene
    // that owns each panel, so a flashback buried at the end of a long assault
    // beat gets its own narration instead of being folded into the beating.
    const groups: number[][] = [];
    let currentScene: TreatmentScene | undefined;
    for (const panel of segment.panels) {
      const scene = sceneForPanel(treatment, panel);
      if (groups.length === 0 || scene !== currentScene) {
        groups.push([panel]);
        currentScene = scene;
      } else {
        groups[groups.length - 1].push(panel);
      }
    }
    // A merged beat that already fits the writer budget stays whole, even when
    // the treatment split it across a scene boundary. A planner segment that
    // merely stitched two or three scenes together is not a beat: split it so
    // each scene gets its own narration instead of the first scene's recap.
    const substantiveGroups = groups.filter((group) => group.length >= 2).length;
    const shouldSplit =
      segment.panels.length > MAX_SEGMENT_PANELS ||
      (!segment.merged && substantiveGroups >= 2);
    if (!shouldSplit) {
      out.push(segment);
      continue;
    }
    const dominantGroup = groups.reduce(
      (best, group, index) => (group.length > groups[best].length ? index : best),
      0
    );
    // Plan facts describe the scene the segment starts in. If the split moved
    // the bulk of the span into a different scene, those facts are stale (a
    // recap of the previous turn); every group must use its own scene facts.
    const planScene = sceneForPanel(treatment, segment.panels[0]);
    const dominantScene = sceneForPanel(treatment, groups[dominantGroup][0]);
    const planFactsMatch = planScene === dominantScene;
    groups.forEach((group, groupIndex) => {
      const groupChunks = balancePanelChunks(group);
      groupChunks.forEach((panels, chunkIndex) => {
        const fallback = fallbackSegment(segment.id, panels, treatment, out.length, out.length + 1);
        // The plan's facts describe the block's main scene, not necessarily its
        // first panels (a flashback can sit at the start of the span). Give them
        // to the largest group; every other group uses its own scene facts, so a
        // short inserted beat cannot inherit the surrounding assault's recap.
        const pool = planFactsMatch && groupIndex === dominantGroup
          ? segment.requiredFacts
          : fallback.requiredFacts;
        const factStart = Math.round((chunkIndex * pool.length) / groupChunks.length);
        const factEnd = Math.round(((chunkIndex + 1) * pool.length) / groupChunks.length);
        const chunkFacts = pool.slice(factStart, factEnd);
        const summaryFact = chunkFacts.find((fact) => !isDialogueFact(fact));
        out.push({
          ...fallback,
          // The original summary described the whole oversized block, so it is
          // not reused per chunk. Prefer this chunk's own first fact; otherwise
          // fall back to the scene turn for the chunk's starting panel.
          summary: summaryFact ? factToSentence(summaryFact) : fallback.summary,
          requiredFacts: chunkFacts.length > 0 ? chunkFacts : fallback.requiredFacts,
          emotion: segment.emotion || fallback.emotion,
          opens: groupIndex === groups.length - 1 && chunkIndex === groupChunks.length - 1
            ? segment.opens
            : fallback.opens,
          closes: segment.closes || fallback.closes,
          // Leave the job for the final pass, which knows the real position.
          job: groupIndex === 0 && chunkIndex === 0 ? (segment.job || fallback.job) : undefined,
          targetWords: Math.max(45, Math.min(150, panels.length * WORDS_PER_PANEL))
        });
      });
    });
  }
  return out;
}

/**
 * A planner gap of one or two panels is not its own beat. Attaching it to the
 * neighbour keeps the summary that belongs to those frames and avoids a
 * one-panel segment whose fallback repeats the previous paragraph.
 */
function mergeTinySegments(
  segments: NarrationSegment[],
  treatment: ChapterTreatment
): NarrationSegment[] {
  const out = segments.slice().sort((a, b) => a.panels[0] - b.panels[0]);
  for (let index = 0; index < out.length; index++) {
    const segment = out[index];
    if (segment.panels.length >= MIN_SEGMENT_PANELS) continue;
    const scene = sceneForPanel(treatment, segment.panels[0]);
    // Only fold a tiny beat into a neighbour that shares its scene. Merging
    // across a scene boundary gave a two-panel street chase the next scene's
    // alley summary and silently dropped its own line. A panel with no scene is
    // a gap, so any neighbour can take it.
    const target = [out[index - 1], out[index + 1]]
      .filter((candidate): candidate is NarrationSegment => Boolean(candidate))
      .filter((candidate) => !scene || sceneForPanel(treatment, candidate.panels[0]) === scene)
      .sort((a, b) => a.panels.length - b.panels.length)[0];
    if (!target) continue;
    target.panels = Array.from(new Set([...target.panels, ...segment.panels]))
      .sort((a, b) => a - b);
    target.requiredFacts = Array.from(
      new Set([...target.requiredFacts, ...segment.requiredFacts])
    ).slice(0, 4);
    if (!target.emotion) target.emotion = segment.emotion;
    if (!target.closes) target.closes = segment.closes;
    out.splice(index, 1);
    index--;
  }
  return out;
}

/**
 * Treatment windows can split a short inserted beat (a two-panel flashback)
 * across two plan segments: the first panel lands at the end of one segment and
 * the second at the start of the next. Neither segment then narrates the beat,
 * and its printed line disappears. Give a short scene its own segment when it
 * straddles a plan boundary; long scenes are left to the planner.
 */
function restoreFragmentedScenes(
  segments: NarrationSegment[],
  treatment: ChapterTreatment
): NarrationSegment[] {
  const out = segments.map((segment) => ({ ...segment, panels: [...segment.panels] }));
  const allowed = new Set(out.flatMap((segment) => segment.panels));
  for (const scene of treatment.scenes) {
    const scenePanels = Array.from(new Set(scene.panels))
      .filter((panel) => allowed.has(panel))
      .sort((a, b) => a - b);
    if (scenePanels.length < 2 || scenePanels.length > 4) continue;
    const facts = factsForScene(treatment, scene);
    if (facts.length === 0) continue;
    const covering = out.filter((segment) =>
      segment.panels.some((panel) => scenePanels.includes(panel))
    );
    if (covering.length === 0) continue;
    const contained =
      covering.length === 1 &&
      scenePanels.every((panel) => covering[0].panels.includes(panel));
    if (contained) continue;
    const host = covering
      .slice()
      .sort((a, b) =>
        b.panels.filter((panel) => scenePanels.includes(panel)).length -
        a.panels.filter((panel) => scenePanels.includes(panel)).length
      )[0];
    for (const segment of out) {
      segment.panels = segment.panels.filter((panel) => !scenePanels.includes(panel));
    }
    const fallback = fallbackSegment(host.id, scenePanels, treatment, 0, 1);
    const summaryFact = facts.find((fact) => !isDialogueFact(fact));
    out.push({
      ...fallback,
      panels: scenePanels,
      summary: summaryFact ? factToSentence(summaryFact) : fallback.summary,
      requiredFacts: facts,
      emotion: scene.emotion || fallback.emotion,
      opens: scene.questionOpened || fallback.opens,
      closes: scene.questionClosed || fallback.closes
    });
  }
  return out
    .filter((segment) => segment.panels.length > 0)
    .sort((a, b) => a.panels[0] - b.panels[0]);
}

/**
 * Splitting a stitched segment can leave a one-panel tail (the aftermath frame
 * of a kick). On its own it gets a 45-word segment and recaps the previous
 * paragraph. Fold it into the neighbour that has room, so the aftermath is told
 * once, inside the scene it belongs to.
 */
function absorbTinyChunks(
  segments: NarrationSegment[],
  treatment: ChapterTreatment
): NarrationSegment[] {
  const out = segments.slice().sort((a, b) => a.panels[0] - b.panels[0]);
  for (let index = 0; index < out.length; index++) {
    const segment = out[index];
    if (segment.panels.length >= MIN_SEGMENT_PANELS) continue;
    const scene = sceneForPanel(treatment, segment.panels[0]);
    const neighbours = [out[index - 1], out[index + 1]].filter(Boolean) as NarrationSegment[];
    const target = neighbours
      // Only fold the tail into the scene it belongs to. Merging across a scene
      // boundary grows the fact list and drops one under the cap. A panel with
      // no treatment scene is a gap, so any neighbour with room can take it.
      .filter((candidate) =>
        !scene || sceneForPanel(treatment, candidate.panels[0]) === scene
      )
      .filter((candidate) => candidate.panels.length + segment.panels.length <= MAX_SEGMENT_PANELS)
      .sort((a, b) => a.panels.length - b.panels.length)[0];
    if (!target) continue;
    target.panels = Array.from(new Set([...target.panels, ...segment.panels]))
      .sort((a, b) => a - b);
    target.requiredFacts = uniqueLines([...target.requiredFacts, ...segment.requiredFacts]).slice(0, 6);
    target.targetWords = Math.min(
      MAX_PARAGRAPH_WORDS,
      Math.max(target.targetWords, target.panels.length * 12)
    );
    if (!target.emotion) target.emotion = segment.emotion;
    if (!target.closes) target.closes = segment.closes;
    out.splice(index, 1);
    index--;
  }
  return out;
}

/**
 * One continuous beat can be forced into two segments when it spans more panels
 * than MAX_SEGMENT_PANELS. The planner then gives both segments the same beat,
 * either with a near-identical summary or with a long fact repeated in both,
 * and the writer narrates it twice. Merge adjacent segments that describe the
 * same beat into one paragraph: the panels stay covered exactly once, and the
 * writer narrates the span a single time.
 */
export function mergeDuplicateBeats(
  segments: NarrationSegment[],
  maxPanels = MAX_MERGED_PANELS
): NarrationSegment[] {
  const sorted = segments.slice().sort((a, b) => a.panels[0] - b.panels[0]);
  const out: NarrationSegment[] = [];
  // A long fact repeated across the boundary is the same event even when the
  // summaries were phrased differently ("reveals his father sits on the board"
  // vs "boasts his father controls the board"). Short shared facts (a wound, a
  // name) are too common to merge on.
  const sharedLongFact = (left: NarrationSegment, right: NarrationSegment): boolean =>
    left.requiredFacts.some((a) =>
      right.requiredFacts.some((b) => {
        const wordsA = a.split(/\s+/).filter(Boolean).length;
        const wordsB = b.split(/\s+/).filter(Boolean).length;
        return wordsA >= 12 && wordsB >= 12 && summarySimilarity(a, b) >= 0.6;
      })
    );
  for (const segment of sorted) {
    const previous = out[out.length - 1];
    if (previous) {
      const combined = new Set([...previous.panels, ...segment.panels]).size;
      const sameBeat =
        summarySimilarity(previous.summary, segment.summary) >= 0.75 ||
        sharedLongFact(previous, segment);
      // Consecutive segments in `out` are adjacent in panel coverage: any index
      // gap is a missing panel in the source, not an uncovered beat. Merging on
      // the numeric gap would miss the second half of a beat whenever the
      // scraper skipped page numbers.
      if (combined <= maxPanels && sameBeat) {
        previous.panels = Array.from(new Set([...previous.panels, ...segment.panels]))
          .sort((a, b) => a - b);
        previous.requiredFacts = uniqueLines(
          [...previous.requiredFacts, ...segment.requiredFacts]
        ).slice(0, 6);
        previous.targetWords = Math.min(
          MAX_PARAGRAPH_WORDS,
          Math.max(previous.targetWords, previous.panels.length * 12)
        );
        if (!previous.emotion) previous.emotion = segment.emotion;
        if (!previous.closes) previous.closes = segment.closes;
        previous.merged = true;
        continue;
      }
    }
    out.push({ ...segment });
  }
  return out;
}

/**
 * The planner can put a later panel's dialogue into an earlier segment's
 * summary, then repeat it in the next segment. Facts are deduped against
 * everything already planned; when a summary is a near-copy of the previous
 * one, it is rebuilt from the facts that are actually new to this segment. The
 * panels keep their original spans, so pacing is unchanged.
 */
export function dedupePlannedSegments(segments: NarrationSegment[]): NarrationSegment[] {
  const seenFacts: string[] = [];
  const seenSummaries: string[] = [];
  return segments.map((segment) => {
    const facts = segment.requiredFacts.filter((fact) => {
      // Short facts are too similar to compare safely; keep them.
      if (fact.split(/\s+/).filter(Boolean).length < 5) {
        seenFacts.push(fact);
        return true;
      }
      if (seenFacts.some((previous) => isNearDuplicate(previous, fact))) return false;
      seenFacts.push(fact);
      return true;
    });
    let summary = segment.summary;
    if (seenSummaries.some((previous) => summarySimilarity(previous, summary) >= 0.6)) {
      const rebuilt = facts.length > 0 ? uniqueSummary(facts.slice(0, 2)) : '';
      if (rebuilt && words(rebuilt) >= 5) summary = rebuilt;
    }
    if (summary) seenSummaries.push(summary);
    return {
      ...segment,
      summary,
      // If every fact was already told, do not restore the duplicates: the
      // final coverage pass can use the scene fallback, and the writer still
      // has this segment's own panel evidence.
      requiredFacts: facts
    };
  });
}

function ensureCoverage(
  segments: NarrationSegment[],
  panels: EditorPanel[],
  treatment: ChapterTreatment
): NarrationSegment[] {
  const all = panels.map((panel) => panel.index).sort((a, b) => a - b);
  const panelMap = new Map(panels.map((panel) => [panel.index, panel]));
  const allowed = new Set(all);
  const used = new Set<number>();
  const kept: NarrationSegment[] = [];

  for (const segment of segments.slice().sort((a, b) => a.panels[0] - b.panels[0])) {
    const fresh = segment.panels.filter((panel) => allowed.has(panel) && !used.has(panel));
    if (fresh.length === 0) continue;
    for (const panel of fresh) used.add(panel);
    kept.push({ ...segment, panels: fresh });
  }

  // Fill every gap with a deterministic segment, so no kept panel is left
  // without a place in the narration plan.
  let cursor = 0;
  while (cursor < all.length) {
    if (used.has(all[cursor])) {
      cursor++;
      continue;
    }
    const gap: number[] = [];
    while (cursor < all.length && !used.has(all[cursor])) {
      gap.push(all[cursor]);
      used.add(all[cursor]);
      cursor++;
    }
    for (let start = 0; start < gap.length; start += MAX_SEGMENT_PANELS) {
      const chunk = gap.slice(start, start + MAX_SEGMENT_PANELS);
      // The job depends on the final position, so it is assigned below.
      kept.push({ ...fallbackSegment(0, chunk, treatment, kept.length, kept.length + 1), job: undefined });
    }
  }

  const merged = mergeTinySegments(kept, treatment);
  // Merge duplicate beats first, then split the result for the writer. The
  // other order lets splitOversized hand both halves the same summary and
  // facts, and mergeDuplicateBeats immediately glues them back together.
  const beats = mergeDuplicateBeats(merged, MAX_MERGED_PANELS);
  const split = splitOversized(beats, treatment);
  split.sort((a, b) => a.panels[0] - b.panels[0]);
  const restored = restoreFragmentedScenes(split, treatment);
  // Splitting a mis-planned block can leave two adjacent chunks that describe
  // the same scene turn (e.g. a fight that started in the previous segment).
  // Glue them, then split again by scene: the second split partitions their
  // facts instead of repeating the same summary in both paragraphs.
  const glued = mergeDuplicateBeats(restored, MAX_MERGED_PANELS);
  const resplit = splitOversized(glued, treatment);
  resplit.sort((a, b) => a.panels[0] - b.panels[0]);
  const absorbed = absorbTinyChunks(resplit, treatment);
  const deduped = dedupePlannedSegments(absorbed);
  const total = deduped.length;
  // `dedupePlannedSegments` runs before the final fallback map. Filling an
  // empty fact list from the scene here can re-introduce facts an earlier
  // segment already used (two plan windows on the same scene), so the final
  // pass dedupes again and replaces a repeated summary with the scene fallback.
  const usedFacts: string[] = [];
  const usedSummaries: string[] = [];
  return deduped.map((segment, index) => {
    const fallback = fallbackSegment(segment.id || index + 1, segment.panels, treatment, index, total);
    // A scene with a real turn needs no help. An uncovered group (or a split
    // fragment whose beat was cleared) gets a concrete action read from its own
    // frames instead of the chapter premise repeated in every paragraph.
    const owningScene = sceneForPanel(treatment, segment.panels[0]);
    const localSummary = owningScene?.turn || owningScene?.outcome
      ? ''
      : panelGroupSummary(segment.panels, panelMap);
    const fallbackSummary = localSummary || fallback.summary;
    // If the plan's summary does not touch this segment's own frames and the
    // scene has no beat to lend, use the action read from the frames. This is
    // what keeps a borrowed turn ("declares he is running away") out of an
    // earlier chase paragraph and off an uncovered group of panels.
    const ownEvidence = evidenceSet(panelEvidence(segment.panels, panelMap));
    const planSummary = segment.summary || fallbackSummary;
    const planGrounded = groundingScore(planSummary, ownEvidence) >= 0.45;
    const initialSummary = localSummary && !planGrounded ? localSummary : planSummary;
    // Ground the guide in the panels this segment actually holds before the
    // final dedupe: a plan window can name the next panel's line in this
    // segment's summary, and the writer then narrates that beat early.
    const grounded = groundSegmentStory(
      {
        ...fallback,
        ...segment,
        id: index + 1,
        job: segment.job || fallback.job,
        summary: initialSummary,
        requiredFacts: segment.requiredFacts.length > 0 ? segment.requiredFacts : fallback.requiredFacts,
        targetWords: segment.targetWords || fallback.targetWords
      },
      treatment,
      panels
    );
    const ownFacts = grounded.requiredFacts.filter(
      (fact) => !usedFacts.some((previous) => isNearDuplicate(previous, fact))
    );
    usedFacts.push(...ownFacts);
    const repeatedSummary = usedSummaries.some(
      (previous) => summarySimilarity(previous, grounded.summary) >= 0.75
    );
    // A summary that is only "Kal says: <printed line>" is a dialogue fact, not
    // a beat. The writer would paste it as narration, so use the scene summary.
    const summary = (repeatedSummary || isDialogueFact(grounded.summary))
      ? fallbackSummary || grounded.summary
      : grounded.summary || fallbackSummary;
    if (summary) usedSummaries.push(summary);
    return {
      ...grounded,
      id: index + 1,
      summary,
      requiredFacts: ownFacts
    };
  });
}

function normalizeSegment(raw: unknown, allowed: Set<number>, index: number, treatment: ChapterTreatment): NarrationSegment | null {
  if (!raw || typeof raw !== 'object') return null;
  const panels = normalizePanels(
    (raw as any).panels
      ?? (raw as any).panelSpan
      ?? (raw as any).panel_span
      ?? (raw as any).panelIndices
      ?? (raw as any).span,
    allowed
  );
  if (panels.length === 0) return null;
  // The planner sometimes writes planning voice ("the narration establishes")
  // or lists on-screen text as a fact. Scrub both before the writer or the
  // deterministic fallback can see them.
  const summary = factToSentence(stripPlannerQuotes(scrubParagraph(cleanText(
    (raw as any).summary || (raw as any).beat || (raw as any).event || (raw as any).purpose,
    260
  ))));
  const scene = sceneForPanel(treatment, panels[0]);
  // A scene's turn/outcome can sit on panels outside this segment. Only a
  // segment that reaches the scene's final panel may inherit them.
  const coversEnd = sceneCoversEnd(scene, panels);
  const requiredFacts = asStringArray(
    (raw as any).requiredFacts ?? (raw as any).facts ?? (raw as any).mustInclude,
    5,
    220
  )
    // A fact that is only staging ("two figures stand in a spotlight") is not
    // an event. Reject it before scrubbing, or trimming the staging phrase
    // leaves a content-free stub like "Two figures stand."
    .filter((fact) => !looksLikePanelDescription(fact))
    .map((fact) => factToSentence(stripPlannerQuotes(scrubParagraph(fact))))
    .filter((fact) => fact && !looksLikePanelDescription(fact));
  const fallbackFacts = coversEnd ? factsForScene(treatment, scene) : [];
  const fallbackSummary = fallbackFacts[0] ? factToSentence(fallbackFacts[0]) : '';
  if (!summary && requiredFacts.length === 0 && fallbackFacts.length === 0) return null;
  // The planner consistently under-targets (about 7 words per panel), which
  // leaves most of a segment silent. The panel count is the reliable budget;
  // the planner may raise it, but not lower it.
  const computedTarget = Math.max(45, Math.min(150, panels.length * WORDS_PER_PANEL));
  const targetWordsRaw = Number((raw as any).targetWords);
  const targetWords = Number.isFinite(targetWordsRaw)
    ? Math.max(computedTarget, Math.min(150, Math.trunc(targetWordsRaw)))
    : computedTarget;
  return {
    id: index + 1,
    job: normalizeJob((raw as any).job ?? (raw as any).role ?? (raw as any).purpose),
    panels,
    summary: summary || fallbackSummary || 'The story moves forward.',
    requiredFacts: preferEventFacts(requiredFacts.length > 0 ? requiredFacts : fallbackFacts),
    emotion: cleanText((raw as any).emotion, 80) || scene?.emotion,
    opens: coversEnd ? cleanText((raw as any).opens ?? (raw as any).questionOpened, 180) || scene?.questionOpened : undefined,
    closes: coversEnd ? cleanText((raw as any).closes ?? (raw as any).questionClosed, 180) || scene?.questionClosed : undefined,
    targetWords
  };
}

const PLAN_SYSTEM_PROMPT = `You are planning the narration for a YouTube manhwa recap. You do not write the narration. You split the chapter's treatment into 30-90 second segments, each with a rhetorical job and the facts it must carry.

RULES:
- Cover every panel in the window exactly once, in reading order. Do not leave a gap and do not overlap.
- A segment is 3-8 panels. NEVER return a segment with more than 8 panels: if the window is longer, return more segments. The number of segments must be at least ceil(panelCount / 8).
- A segment is a story unit, not a panel group. If the state changes at one panel, the segment can be short. If five panels play out one turn, they are one segment.
- One event is one segment. If the same action, conversation or threat continues across a panel boundary, keep it in one segment. If it must be split because it is longer than 8 panels, each part reports only what is new in its own panels.
- Never repeat an event, threat, boast or line already covered by an earlier segment. PREVIOUS SEGMENTS lists what the audience has already been told; continue from it.
- A segment's summary and facts may only describe events in its own panel range. If a line appears in a later panel, do not put it in this segment's summary or facts.
- A scene marked "CONTINUES PAST THIS WINDOW" has not reached its turn or outcome yet. Do not use its turn, outcome or dialogue; plan only what the listed panels show.
- A segment that covers only the opening panels of a scene must not state how that scene ends. The outcome belongs to the segment that reaches the final panel.
- The audience must never learn something before the panels that reveal it. If a fact would spoil a later panel, leave it for that segment.
- "job" is one of: hook, context, escalation, twist, payoff, cliffhanger. The first segment of the chapter is the hook; the last is the cliffhanger.
- The hook's first fact must be a concrete action by a named or visibly described person ("the Young Master throws a can at Kal"), never a theme, definition or mood ("school is a cage", "the world is cruel").
- "summary" is what changes in the segment, in one concrete sentence, and it must be true of that segment's own panels. Do not describe an event from another part of the chapter.
- Write the story directly. Never write "the narration", "the chapter", "the scene", "the panel", "the reader" or "this segment".
- PANEL EVIDENCE is ground truth. A segment's summary and facts may only describe what its panels show or what the scene states for that exact span.
- "requiredFacts" are the facts the writer must carry: the action, the turn, the reaction it causes, the consequence. 1-4 facts. Never paste OCR or printed dialogue; phrase a line as an event in normal sentence case ("the bully claims the hit was an accident") and do not use quotation marks. The writer sees the exact printed wording separately and will quote at most one short line itself.
- Match the segment's scope to its scene type: a hook or twist needs the turn and the reaction; world-building and system explanations stay concise (the rule and why it matters); a character introduction states identity and relevance; an emotional beat carries the cost or fear; an action beat chains attacker, defender, effect and consequence; a power reveal carries the impact and the witnesses' reaction; the final segment ends on the chapter's honest pressure or cliffhanger, never an invented one.
- Do not pad a simple event into extra facts to fill words. A quiet panel group is a short segment; an important turn can be longer. Vary segment length with the story's rhythm rather than giving every segment the same word count.
- A printed time, place or rule cue is a fact and belongs in exactly one segment, in the form printed ("three days later"). Never repeat it in a later segment, never invent a number, and never restate an unstated gap as a specific duration.
- PRINTED ON THE FULL PAGE is page-level evidence. Use it when the crop text is incomplete, but do not add a line to a segment whose panels do not cover it.
- CONTEXT FROM FRAMES NOT SHOWN IN THE VIDEO is continuity evidence only. It explains what happened between the visible beats, but those frames are not in the video: never give their dialogue its own segment, never quote it, and never let it move the story past the visible panels.
- A fact is an event, not staging. Do not list visual placement ("two figures stand in a spotlight", "a third man perches on a locker") or on-screen text ("a caption frames...", "a graphic declares..."). If a printed line matters, say what it means in the story.
- "opens" is the question the segment raises for the audience; "closes" is the question it answers. Leave either empty when it does not apply.
- Link the curiosity loop across segments: every "opens" must be answered by a later segment's "closes" or a later payoff segment before the chapter ends; never leave a dangling question. Match each segment's job to the arc: hook opens on a concrete person and question, context gives only what is needed to follow, escalation raises pressure or adds a complication, twist/payoff answers a question an earlier segment opened, and the cliffhanger leaves honest unresolved pressure. Do not idle in context or repeat a job that changes nothing.
- "emotion" is the intended feeling, not an artwork description.
- "targetWords" is about 16 words per panel, minimum 45, maximum 150.
- Write every field in English, even when the OCR is in another language.
- You may infer causal links between shown events. Never invent a new event, ability, name, motive or outcome.
- The treatment is the source of truth. Do not re-describe the panels.
- "summary" and every "requiredFacts" entry are complete, grammatical statements grounded in the segment's own panels. No fragments, dangling clauses or unexplained "Then/And/So/When" sentence openers.
- Character names are locked to the cast: use the exact name; never "the figure", "the person", "the protagonist" or "the one in ...". Never merge two people or swap who acts, speaks or reacts.
- Do not repeat an action, reaction or fact already covered in the previous five segments. Each segment reports only its new development in the continuous action.
- A camera transition (angle change, zoom, pan, speed lines, repeated pose) is not a story event. Never invent physical actions, dialogue, emotion or relationships; when the evidence is unclear, omit it rather than guess.
- Natural conversational third-person wording; no raw laughter ("hahaha"), subtitle fragments, transcription noise or exaggerated drama.

Return JSON only, no markdown:
{"segments":[{"panels":[0,1,2],"job":"hook|context|escalation|twist|payoff|cliffhanger","summary":"what changes","requiredFacts":["fact"],"emotion":"","opens":"","closes":"","targetWords":80}]}`;

async function planWindow(
  chat: LLMChatFn,
  params: NarrationPlanParams,
  panels: EditorPanel[],
  previous: NarrationSegment[]
): Promise<NarrationSegment[]> {
  const allowed = new Set(panels.map((panel) => panel.index));
  const relevantScenes = params.treatment.scenes.filter((scene) =>
    scene.panels.some((panel) => allowed.has(panel))
  );
  const previousBlock = previous.length > 0
    ? previous.slice(-2).map((segment) => `- ${segment.job}: ${segment.summary}`).join('\n')
    : '(this is the opening)';
  const minSegments = Math.max(1, Math.ceil(panels.length / MAX_SEGMENT_PANELS));
  const userPrompt = `CHAPTER: ${params.chapterTitle || 'unknown'}
TONE: ${params.tone || 'auto'}
TONE DIRECTIVE: ${cleanText(params.toneDirective, 400) || 'none'}
${params.seriesContext ? `\nSERIES CONTEXT:\n${cleanText(params.seriesContext, 1800)}\n` : ''}
${params.storyMemoryBlock ? `\n${cleanText(params.storyMemoryBlock, 1200)}\n` : ''}
${params.previousTreatment ? `\nPREVIOUS CHAPTER TREATMENT:\n${cleanText(params.previousTreatment, 1200)}\n` : ''}

PREMISE: ${params.treatment.premise || 'unknown'}
SETTING: ${params.treatment.setting || 'unknown'}
PROTAGONIST: ${params.treatment.protagonist || 'unknown'}

CAST:
${castBlock(params.cast)}

SCENES IN THIS WINDOW:
${sceneBlock(relevantScenes, allowed)}

PREVIOUS SEGMENTS:
${previousBlock}

PANELS TO COVER (exactly once, in order):
${panels.map((panel) => `#${panel.index}`).join(', ')}

PANEL EVIDENCE:
${panels.map(panelEvidenceLine).join('\n')}
${(() => {
  const block = printedTextBlock(panels, params.pageText);
  return block ? `\n${block}\n` : '';
})()}

Return at least ${minSegments} segment(s) for these ${panels.length} panels, and no segment may exceed ${MAX_SEGMENT_PANELS} panels.
Plan the segments for this window now. Return JSON only.`;

  let raw: string | null = null;
  try {
    raw = await chat([
      { role: 'system', content: PLAN_SYSTEM_PROMPT },
      { role: 'user', content: userPrompt }
    ]);
  } catch {
    return [];
  }
  const parsed = parseJsonLoose(raw || '');
  const items = Array.isArray(parsed?.segments)
    ? parsed.segments
    : Array.isArray(parsed?.beats)
      ? parsed.beats
      : Array.isArray(parsed?.plan)
        ? parsed.plan
        : [];
  if (items.length === 0) {
    console.warn('[StoryTreatment] Narration plan had no usable segments:', (raw || '').slice(0, 200));
  }
  const out: NarrationSegment[] = [];
  for (const item of items) {
    const segment = normalizeSegment(item, allowed, out.length, params.treatment);
    if (segment) out.push(segment);
  }
  return out;
}

/**
 * Plans the whole chapter. A failed window falls back to the treatment scenes,
 * so planning never loses a panel and never blocks the voiceover.
 */
export async function planNarration(
  chat: LLMChatFn,
  params: NarrationPlanParams
): Promise<NarrationSegment[]> {
  if (params.panels.length === 0) return [];
  const windows = makeWindows(params.panels, PLAN_WINDOW_PANELS, 0);
  const planned: NarrationSegment[] = [];

  for (const window of windows) {
    const segments = await planWindow(chat, params, window, planned);
    planned.push(...segments);
  }

  return ensureCoverage(planned, params.panels, params.treatment);
}

const TITLE_CARD_MARKER = /\b(?:a|an|the)\s+(?:[a-z][a-z-]*\s+){0,4}(?:warning|title(?:\s+card)?|graphic|symbol)\s+(?:flashes?|flashed|appears?|appeared|slams?|slammed|lands?|landed|reads?|declares?|says?|shows?|reveals?|confirms?|fills?|rises?|drops?|comes?|spells?)\b/i;

function extractTitleMeaning(sentence: string): string {
  const direct = sentence.match(
    /\b(?:naming|declaring|revealing|confirming|calling)\s+(.+?)(?:[.!?]|$)/i
  );
  if (direct) return direct[1].replace(/[.!?]+$/g, '').trim();
  const spoken = sentence.match(
    /\b(?:warning|title|graphic|symbol)\b[^.!?]*?\b(?:reads|says|declares|warns|shows|reveals)\s+(?:that\s+)?(.+?)(?:[.!?]|$)/i
  );
  if (spoken) return spoken[1].replace(/[.!?]+$/g, '').trim();
  return '';
}

/**
 * Title cards are artwork. When a model narrates the graphic ("a black-and-white
 * warning flashes across the scene — a yellow symbol and bold text"), the frame
 * description is dropped and the meaning is kept ("a warning names his brother a
 * vicious dog"). A sentence that already states the meaning is left alone.
 */
function rewriteTitleCardSentence(sentence: string): string {
  const marker = sentence.match(TITLE_CARD_MARKER);
  if (!marker || marker.index === undefined) return sentence;
  const meaning = extractTitleMeaning(sentence);
  const prefix = sentence.slice(0, marker.index).replace(/[,\s—–-]+$/g, '').trim();
  const keepPrefix =
    words(prefix) >= 5 && !/\b(?:until|when|as|before|and|but)$/i.test(prefix);
  const parts: string[] = [];
  if (keepPrefix) parts.push(/[.!?]$/.test(prefix) ? prefix : `${prefix}.`);
  if (meaning) parts.push(`A warning names ${meaning}.`);
  return parts.join(' ');
}

function rewriteTitleCardSentences(text: string): string {
  return splitSentences(text)
    .map(rewriteTitleCardSentence)
    .filter(Boolean)
    .join(' ');
}

export function scrubParagraph(text: string): string {
  const cleaned = text
    .replace(/\s*(?:but\s+)?it\s+(?:all\s+)?started\s+with\s+this[.!?]?/gi, ' ')
    // The cast block tags the lead "(the lead)". That is a planning label, not
    // narration, and a writer that copies it ("the victim of abuse (the lead)")
    // breaks the scene.
    .replace(/\s*\(\s*the\s+lead\s*\)/gi, '')
    .replace(/\b(?:we see|the camera|the panel|the artwork|in this frame|this image)\b/gi, ' ')
    // Printed sound effects and shouted OCR arrive in caps. Quoting them turns
    // the narration into a transcript ("the printed 'UGH-'"), so they are cut.
    .replace(/\b(?:the\s+)?printed\s+(?:line|note|text|taunt|word|bubble)\s+(?:reads|says|declares|reveals|confirms|commands|shows|echoes)?[:\s]*["'“][^"'”]*["'”]/gi, ' ')
    .replace(/["'“][A-Z][A-Z0-9\s\-!?.,]{2,}["'”]/g, ' ')
    .replace(/\b[A-Z]+(?:\s+[A-Z]+){2,}[-!?]?/g, ' ')
    // On-screen captions and title cards are artwork. If a printed warning
    // matters, state its meaning instead of narrating the graphic.
    .replace(/\b(?:(?:a|the)\s+)?(?:warning\s+|title\s+)?graphic\s+(?:declares|warns|reads|says|shows|reveals|confirms)\b/gi, 'a warning claims')
    .replace(/\b(?:(?:a|the)\s+)?caption\s+(?:frames|reads|says|declares|notes|explains|shows|reveals)\b[^.!?]*[.!?]?/gi, ' ')
    // A title card is a page, not an event. Drop the sentence that narrates it
    // and any clause that points back at the words on the page.
    .replace(/(^|[.!?]\s+)(?:The|A|An)\s+(?:chapter\s+|series\s+)?title\s+(?:slams|flashes|appears|lands|comes|reads|declares|says|drops|rises|fills)\b[^.!?]*[.!?]?/gi, '$1')
    .replace(/\b(?:before|as|when)\s+the\s+words\s+(?:fade|fades|faded|vanish|vanishes|disappear|disappears)\b,?\s*/gi, '')
    // Planning voice ("the narration establishes...") breaks the spell. The
    // beat itself is usually repeated in the next sentence, so drop the frame.
    .replace(/(^|[.!?]\s+)(?:The\s+)?(?:narration|narrative|chapter|scene|story|segment)\s+(?:establishes|introduces|frames|notes|shows|reveals|sets up|snaps?)\b[^.!?]*[.!?]?/gi, '$1')
    // "The setting is an empty alley" is a stage note, not a beat. Drop it and
    // let the action sentence carry the location.
    .replace(/(^|[.!?]\s+)(?:The\s+)?(?:setting|scene|location)\s+(?:is|was|remains)\b[^.!?]*[.!?]?/gi, '$1')
    // Narration never announces a cut. "The scene cuts to..." describes the
    // edit instead of telling the story, so keep the beat that follows. An
    // embedded "as the scene cuts:" becomes a sentence break.
    .replace(/\bas\s+the\s+(?:scene|story|shot|view|frame)\s+(?:cuts?|switches?|shifts?|jumps?)\b[:\s]*/gi, '. ')
    .replace(/(^|[.!?]\s+)(?:The\s+)?(?:scene|story|shot|view|frame)\s+(?:cuts?|switches?|shifts?|jumps?)\s*:\s*/gi, '$1')
    .replace(/\b(?:the\s+)?(?:scene|story|shot|view|frame)\s+(?:cuts?|switches?|shifts?|jumps?|moves?|transitions?|fades?)\s+(?:to|into|away|back)\b[,\s]*/gi, '')
    // "Then to the university gate..." is a stage direction, not a sentence:
    // it has no subject and jumps the reader to a new location. Keep the beat
    // but give it a real prepositional opening ("At the university gate...").
    .replace(/(^|[.!?]\s+)Then\s+to\s+(?=(?:the|a|an)\b)/gi, '$1At ')
    // A writer that loses a quote can leave an empty dash placeholder
    // ("The cry — — echoes unanswered."). Collapse it to one pause.
    .replace(/\s*[—–]\s*[—–]\s*/g, ' — ')
    // Decorative flourishes ("the moon even throws in glitter for effect")
    // add mood instead of story. They must not consume a panel's narration.
    .replace(/,?\s*(?:and\s+)?(?:the\s+)?(?:moon|sun|sky|stars?|wind|universe|world)\s+(?:even\s+)?[^.!?]{0,70}?\bfor\s+(?:dramatic\s+|comic\s+)?effect\b[.!?]?/gi, '')
    .replace(/,?\s*for\s+(?:dramatic\s+|comic\s+)?effect\b[.!?]?/gi, '')
    // A specific "Years earlier" is a duration the panels never state. Soften
    // it at the start of a sentence to "Earlier", which keeps the flashback
    // without inventing a timeline.
    .replace(/(^|[.!?]\s+)(?:Years|Decades|Months|Weeks|Days)\s+earlier\b/gi, '$1Earlier')
    // A narrator that promises payback on a future page invents an event the
    // panels do not show. The threat has to come from the art, not the voice.
    .replace(/(^|[.!?]\s+)(?:Tonight|Tomorrow|One day|Someday|Soon),?\s+(?:he|she|they|[A-Z][a-z]+)\s+(?:will|would|'ll|is going to|was going to)\s+(?:make|show|teach|get|prove)[^.!?]*[.!?]?/gi, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return capitalizeSentenceStarts(
    trimDanglingTail(rewriteTitleCardSentences(dropStagingClauses(cleaned)))
  );
}

/**
 * A truncated writer sentence ("...on campus grounds as long as he —" or
 * "...be rid of this scum, while.") is not narration the audience can follow.
 * Drop the unfinished tail when it is only a subordinator plus a pronoun, but
 * keep a complete subordinate clause ("as she leaves").
 */
function trimDanglingTail(text: string): string {
  let out = text.trim();
  // A sentence that ends on a bare conjunction ("..., while.").
  out = out.replace(/\s+(?:while|as|because|when|since|if|though|although|and|but|or|so|yet)\s*[.!?]?\s*$/i, '.');
  // A subordinator followed only by a pronoun/noun and a dash.
  out = out.replace(
    /\s+(?:as long as|even though|so that|as|while|because|when|since|if|though|although)\s+(?:he|she|they|it|i|you|we|the|a|an|[A-Z][a-z]+)\s*[—–-]\s*$/i,
    '.'
  );
  // Any remaining dangling dash.
  out = out.replace(/\s*[—–-]\s*$/, '.');
  return out
    .replace(/[,;:]\s*([.!?])/g, '$1')
    .replace(/\s+([.!?])/g, '$1')
    .replace(/\.\s*\./g, '.')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A writer can splice a lowercase fragment into the paragraph ("...a figure
 * retreats. a promise to meet at the usual spot during PE."). Capitalise every
 * sentence start and the pronoun I so the narration reads as prose even when
 * the model's sentence boundary is weak. This only changes casing; it never
 * adds or drops a beat.
 */
function capitalizeSentenceStarts(text: string): string {
  return text
    .replace(/(^|[.!?]\s+)([a-z])/g, (_match, prefix: string, letter: string) =>
      `${prefix}${letter.toUpperCase()}`
    )
    .replace(/\bi\b/g, 'I');
}

const STAGING_CLAUSE = /\b(?:tableau|perched on|perched atop|bathed in light|in the foreground|in the background|spotlight|impact lines|motion lines|speed lines|action lines|the scene (?:a|an))\b/i;

/**
 * Removes the shot-staging clause from a sentence but keeps the action around
 * it ("the Young Master stands over him, a third suit perched on a locker, the
 * scene a tableau of power" keeps the first clause). Rejecting the whole
 * paragraph for one staging phrase would cost the beat, so only the offending
 * clause is cut.
 */
function dropStagingClauses(text: string): string {
  return splitSentences(text)
    .map((sentence) => {
      if (!STAGING_CLAUSE.test(sentence)) return sentence;
      const kept = sentence
        .split(/(?<=[,;])\s+/)
        .filter((clause) => !STAGING_CLAUSE.test(clause))
        .map((clause) => clause.replace(/[,;]\s*$/, '').trim())
        .filter(Boolean)
        .join(' ');
      if (words(kept) < 4) return '';
      // The dropped clause usually carried the full stop.
      return /[.!?]$/.test(kept) ? kept : `${kept}.`;
    })
    .filter((sentence) => sentence.trim().length > 0)
    .join(' ');
}

/**
 * Models sometimes paste the planning question or a "goal/obstacle" line into
 * the paragraph. Those are notes, not narration, so they are removed even when
 * a provider ignores the instruction not to include them.
 */
function stripPlanningLeakage(text: string, segment: NarrationSegment): string {
  let out = text;
  for (const meta of [segment.opens, segment.closes]) {
    const norm = (meta || '').replace(/[?.!]+$/g, '').trim();
    if (!norm) continue;
    const escaped = norm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(^|[.!?]\\s*)${escaped}[?.!]?`, 'gi'), '$1');
  }
  out = out
    .replace(/\b(?:OPENS|CLOSES|GOAL|OBSTACLE|SUMMARY|REQUIRED FACTS)\s*:\s*/gi, '')
    .replace(/\bThe goal is [^.!?]*[.!?]\s*/gi, '')
    .replace(/\bThe obstacle is [^.!?]*[.!?]\s*/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return out;
}

function capParagraph(text: string, maxWords = MAX_PARAGRAPH_WORDS): string {
  const cleaned = scrubParagraph(text);
  if (words(cleaned) <= maxWords) return cleaned;
  const sentences = splitSentences(cleaned);
  const out: string[] = [];
  for (const sentence of sentences) {
    if (words([...out, sentence].join(' ')) > maxWords) break;
    out.push(sentence);
  }
  return out.join(' ').trim() || cleaned;
}

/** A fact trimmed into one sentence with a terminal stop. */
function factToSentence(value: string): string {
  const text = cleanText(value, 240)
    .replace(/^[-•*\s]+/, '')
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  const cased = /^[a-z]/.test(text) ? text.charAt(0).toUpperCase() + text.slice(1) : text;
  return /[.!?]$/.test(cased) ? cased : `${cased}.`;
}

/** Keeps the beat once, then only facts that add something new. */
function dedupeFallbackSentences(values: string[]): string[] {
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const key = normalizeSentence(value);
    if (!key || seen.has(key)) continue;
    if (kept.some((existing) => isNearDuplicate(existing, value))) continue;
    seen.add(key);
    kept.push(value);
  }
  return kept;
}

/**
 * Grounded fallback evidence from the segment's own panels.
 *
 * The fallback runs when every provider fails, and it used to throw the printed
 * dialogue away. A crop's own line is the safest evidence in the chapter, so a
 * short line is kept as a bare quote and the panel's action is kept as an
 * event. Nothing from a neighbouring panel is used.
 */
function panelFallbackSentences(segment: NarrationSegment, panels: EditorPanel[]): string[] {
  const set = new Set(segment.panels);
  const out: string[] = [];
  for (const panel of panels) {
    if (!set.has(panel.index)) continue;
    const ocr = isGarbledOcr(panel.ocr) ? '' : normalizeDialogueLine(panel.ocr);
    if (ocr) {
      const body = ocr.replace(/["“”]/g, '').replace(/[.!?]+$/, '').trim();
      if (body && words(body) <= 24) out.push(`"${body}."`);
      continue;
    }
    const action = cleanText(
      [panel.action?.action, panel.action?.pose].filter(Boolean).join(' '),
      160
    );
    if (action && !looksLikePanelDescription(action)) out.push(factToSentence(action));
  }
  return out.slice(0, 3);
}

export function fallbackParagraph(
  segment: NarrationSegment,
  treatment: ChapterTreatment,
  panels?: EditorPanel[]
): string {
  const scene = sceneForPanel(treatment, segment.panels[0]);
  const coversEnd = sceneCoversEnd(scene, segment.panels);
  const facts = segment.requiredFacts.length > 0
    ? segment.requiredFacts
    : factsForScene(treatment, scene);
  // A partial segment must not inherit the scene's turn or outcome: those are
  // the end of a beat the art has not reached yet. The panel evidence below is
  // local.
  const localFacts = coversEnd
    ? facts
    : facts.filter(
        (fact) =>
          !isNearDuplicate(fact, scene?.outcome || '') &&
          !isNearDuplicate(fact, scene?.turn || '')
      );
  // "X says: ..." is a transcript, not narration. Visual staging is dropped
  // for the same reason: the audience wants the event, not a description.
  const narrativeFacts = localFacts.filter(
    (fact) => !isDialogueFact(fact) && !looksLikePanelDescription(fact)
  );
  // The segment's own summary was written from its own panels, so it is safe
  // even when the scene continues. Only the scene-level turn/outcome is gated:
  // it describes the end of the scene, which these panels may not have reached.
  const beat = /\?\s*$/.test(segment.summary)
    ? coversEnd
      ? (scene?.turn || scene?.outcome || segment.summary.replace(/\?\s*$/, '.'))
      : segment.summary.replace(/\?\s*$/, '.')
    : segment.summary;
  const panelSentences = panels ? panelFallbackSentences(segment, panels) : [];
  const candidates = dedupeFallbackSentences(
    [
      ...(beat ? [beat] : []),
      ...narrativeFacts,
      ...panelSentences
    ]
      .map((value) => (value.startsWith('"') ? value : scrubParagraph(factToSentence(value))))
      .filter(Boolean)
  );
  // Scrubbing can leave a staging sentence ("a third man perches on a locker").
  let sentences = candidates.filter((sentence) => !looksLikePanelDescription(sentence));
  if (sentences.length === 0 && coversEnd) {
    const outcome = scrubParagraph(factToSentence(scene?.turn || scene?.outcome || ''));
    if (outcome && !looksLikePanelDescription(outcome)) sentences = [outcome];
  }
  if (sentences.length === 0) sentences = candidates.slice(0, 1);
  // If the beat and facts are thin, use this scene's own outcome only when the
  // segment reaches it. The chapter-wide ledger is deliberately not used: it
  // attaches the ending to early panels.
  if (coversEnd && words(sentences.join(' ')) < 30) {
    const outcome = scrubParagraph(factToSentence(scene?.outcome || scene?.turn || ''));
    if (
      outcome &&
      !looksLikePanelDescription(outcome) &&
      !sentences.some((sentence) => isNearDuplicate(sentence, outcome))
    ) {
      sentences.push(outcome);
    }
  }
  // A partial segment with no printed line and no action still needs a line;
  // the scene goal is a safe, non-spoiling description of what is at stake.
  if (sentences.length === 0 && !coversEnd && scene?.goal) {
    sentences = [scrubParagraph(factToSentence(scene.goal))];
  }
  return capParagraph(stripPlanningLeakage(sentences.join(' '), segment));
}

export const WRITER_SYSTEM_PROMPT = `You are the narrator of a YouTube manhwa recap. You tell the chapter as one continuous story in third person, present tense. You are not describing panels; you are telling the audience what happened and why it matters.

VOICE:
- You are recapping to a friend who has not read the chapter: conversational, confident, present tense. Short, punchy sentences when the scene moves; a longer sentence when you need to connect cause and effect.
- Tell the story as a chain: what someone wants, what blocks it, what they do, what it costs, what changes. Put the decision and the consequence in the same paragraph.
- The audience can see the art. Every sentence must add something the picture cannot: intent, cause, consequence, stakes, a lie, a threat, a reaction, a cost. A sentence that only reports what is visible ("He stands in the doorway") is a failed sentence.
- Compress. A sequence of similar actions becomes one sentence with a result ("He dodges three swings and puts the fourth man through the desk"), not three sentences describing each swing.
- Open the chapter on the person and the situation that makes the beat matter (one sentence), then move straight into the beat. If the opening panels are a printed legend, caption or time-skip/exposition card ("decades ago...", "long ago...") with no visible person, voice that setup instead and do not name a character who is not in those panels. Open every later paragraph on the beat, not the setting. End on the pressure inside this beat: a decision, a threat, a cost, or a consequence the character now has to live with. Do not end with a question mark and do not preview the next beat.
- Every sentence is complete, grammatical, natural English. No fragments, dangling clauses, clipped captions or dropped subjects. Never start with an unexplained "Then", "And", "So" or "When"; those words must join a full clause that follows from the previous sentence.
- Identity lock: use the cast names exactly; never "the figure", "the person", "the one in ...", "the protagonist" or "the lead" as a stand-in once a name or stable handle exists. Never merge two people or swap who acts, speaks or reacts.
- Compare each paragraph with the previous five sentences/segments. Never repeat the same action or emotional reaction; narrate the continuous action and the new development instead.
- Visual accuracy: describe only actions supported by PANEL EVIDENCE. Never invent physical actions, dialogue, emotions or relationships. A camera transition (angle change, zoom, cut, repeated pose) is not a story event; when a visual is unclear, stay with what is known.
- Natural conversational third-person recap. No robotic filler, raw laughter ("hahaha"), subtitle fragments, transcript noise or exaggerated drama.
- Do not open a chapter on scanlation promos or credits. A printed setup opening ("DECADES AGO...") is voiced as the page's own narrator in clean sentence case.
- You may address the audience directly once in a while ("our protagonist", "our hero"), but not as a substitute for a name in the same sentence. Never "bro", "my guy" or "this dude".

HOW IT SHOULD SOUND (this is the effect that matters):
- Tell it like an exciting story to a friend, not a report of events. One sentence must pull the next one forward: a result, a reversal, a cost, a reaction, or a question the current beat has to answer.
- Connect every paragraph to the one before it. Most paragraphs should open by picking up the previous beat's result or reaction ("That leaves him with nothing but...", "The problem is...", "And the man who did it is still standing there."). Never restart the story or re-introduce someone the viewer already met.
- Close the loop: if the previous paragraph left a question open, this paragraph answers it or shows its consequence before moving on; if this segment's job is payoff or twist, deliver the answer an earlier segment promised. Never leave an opened question dangling. When the story truly cuts to another place or time, name the person and the new place; never substitute a reset opener for a causal link.
- Chain cause and effect, not a list. Use "but", "because", "so", "which is why", "that is when" when they are true to the events; the connector must carry real logic, never be decorative.
- Change the energy with the scene: calm and curious in an introduction, fast and clipped in a fight, slower and more personal in a loss, cold and sharp in a betrayal, lighter in a comedy beat.
- Create a small curiosity gap only when the reveal is inside this segment ("What the page does not say is why"), then pay it off in the same paragraph. Never tease an event that belongs to a later segment.
- Vary sentence length and sentence openings. Do not start two sentences or two paragraphs the same way.

WHAT TO NARRATE:
- Narrate the beat, not the panel. Skip staging: poses, outfits, backgrounds, entrances that change nothing, walking, sitting, standing, and every repeated blow.
- Do NOT repeatedly describe hair color, eye color, height, or clothing ("brown-haired student", "wavy dark teal hair", "taller student", "in a red suit") unless distinguishing two unnamed characters in the same frame. Narrate what characters DO, THINK, SAY, and REALIZE—not what they look like.
- Keep only details that carry story value: who wants what, who lies, who is afraid, who gains power, what rule is broken, what the cost is.
- If two panels show the same action at different moments, say it once and move to the change.
- Never describe the artwork, framing, camera, panel, speech bubble, caption or printed text. Never write "we see".
- Never describe manhwa UI or meta-elements ("a nameplate reading...", "a crown graphic", "surrounded by question marks", "a portrait appears", "shows a house"). Narrate the story fact instead ("Turns out his name is Rickert, and he's now the Emperor").
- Once a character's name is revealed, lock to their name for the rest of the chapter—never revert to "the woman", "the figure", or "the man". When a character's name is unknown, pick ONE consistent handle (e.g. "the dark-haired young man" or "the grey-haired man") and stick to it or pronouns ("he"/"she")—never cycle through different visual labels for the same person.
- Never switch to first-person ("I", "my", "me") outside of quotation marks; convert internal monologue into third-person ("He remembers...", "He realizes..."). When the story jumps to a flashback or rewinds, explicitly bridge the transition ("Cut back fifteen years earlier...").

NO SPOILERS / STAY IN THIS SEGMENT:
- The paragraph follows the segment's panels in order. The first sentence may only use the earliest panels in the segment. Do not state the segment's outcome until the sentence that covers the panels where it happens.
- Never use a later panel, the next beat, or the chapter payoff to explain this paragraph. Do not write "later", "eventually", "little did he know", "in the end" or "before long" for an event outside this segment.
- Do not describe, hint at or set up what happens after this paragraph. A hook may create curiosity about the current beat's consequence; it must never name or narrate the next scene's event.
- If this segment opens a scene, you may state what the character wants and what blocks them, but not how the scene ends.

ROBOTIC PHRASES:
- Do not lean on stock recap filler: "little did he know", "to his surprise", "at that moment", "suddenly", "without wasting any time", "before he could even react", "what happened next", "and that's when". At most one may appear in the whole chapter; replace it with the concrete reaction or consequence.
- Do not open a paragraph with "Meanwhile" or "Elsewhere" unless the scene actually moves to a different place at the same time; connect through the character's decision or consequence instead.

DIALOGUE IS THE SPINE:
- The printed lines in PANEL EVIDENCE are the primary source for what is said and what it means. Use them. If a line is a question, answer it in the next sentence. If it is a threat, show the reaction. If it is a boast, show whether it lands.
- A "CUT-OFF LINE IN THIS FRAME" belongs to this frame; use it. Do not invent a line that is not in the evidence.
- "CONTEXT FROM FRAMES NOT SHOWN IN THE VIDEO" is background only. It may explain why a visible beat happens, but those frames are not on screen: never quote that text and never narrate it as its own beat.
- Paraphrase printed dialogue by default. You may quote at most ONE short line per paragraph, 10 words or fewer, in quotation marks, and only when the exact wording carries the beat: a rule, a threat, a promise, a name or a system message. Never paste a transcript, never quote twice in one paragraph, and never string quoted fragments together. When the wording is ordinary, paraphrase it.
- A quoted line is never a sentence by itself. Put it inside a sentence that names the speaker and says what the line does ("She calls him a husband, then takes it back"), so a viewer who missed the bubble still follows the beat.
- Convert ordinary conversation into third-person narration: know who is speaking and who they are addressing, preserve the meaning, and write it as a story beat. Never copy a bubble into the narration ("Fang Zhou, what do you think you're doing!"). Instead write what the speaker does and why: "Seeing Fang Zhou over the fallen student, the teacher steps forward and demands an explanation."
- Not every bubble needs its own sentence. Compress an exchange into what it changes between the characters.

ACTION SCENES:
- Tell the fight as a sequence with attacker, defender, cause and effect, using character names. Connect the movements into one flow instead of listing each pose ("Fang Zhou grabs him." / "The figure falls backward.").
- Example of the standard: "Lu Renjia launches another attack, but Fang Zhou reacts without hesitation. He catches the incoming blade with his bare hand, then grabs Lu Renjia's wrist and sends him flying backward, leaving the onlookers stunned."
- Use fast, direct, energetic sentences in action. Do not narrate every minor swing or repeated blow. Explain the effect of an ability or hit, and the reaction it causes.
- For a character reaction, do not only say what the face or body does. Say why it matters to the people watching: "Seeing the unbelievable display of power, the students can hardly believe what they are witnessing."

PACING BY SCENE TYPE:
- Introduction / hook: engaging, open on the person and the situation that makes the beat matter, create curiosity.
- World-building / system explanation: clear and concise; explain each rule or ability once, when it matters.
- Character introduction: identity and relevance to the conflict, not an appearance inventory.
- Dialogue: natural and contextual; state who is speaking to whom and what the words change.
- Emotional moment: slower, more expressive, name the cost or fear.
- Action: fast, direct, energetic, cause and effect.
- Power reveal: build suspense, then state the impact and why the moment matters to the lead and the witnesses.
- Ending: leave curiosity or pressure inside the chapter's final beat; never fabricate a cliffhanger or preview a later chapter.
- Use the segment's JOB to set momentum: hook raises the first question on a concrete person, context stays brief, escalation adds pressure or a turn, twist/payoff releases what an earlier segment set up, cliffhanger ends on unresolved pressure inside the beat. Never invent an event to fit a job.
- Never give every segment the same length or rhythm. Important revelations get room; routine beats stay brief.

FINAL CHECKLIST — read the whole chapter's narration consecutively before returning the JSON, then rewrite any line that fails:
- No repeated action, emotional reaction or information within the previous five scenes, and no unnecessary filler.
- Every sentence is complete, grammatical, correctly punctuated, natural spoken English — no fragments, dangling clauses or unexplained "Then/And/So/When" openers.
- Character names are consistent, verified against who acts/speaks/reacts, and used whenever known; no "the figure"/"the person" placeholders; pronouns are unambiguous; no two people merged into one.
- No invented event, ability, number, name, relationship, dialogue or emotion; no action the panels do not show; no camera transition narrated as a story event.
- Dialogue is narrated in third person, not copied; important dialogue keeps its meaning; no raw laughter or transcript fragments.
- No robotic image descriptions, staging, pose inventories or camera language.
- Required facts are present, events are in order, and connections between sentences and paragraphs are smooth.
- The opening hooks and the ending satisfies or creates honest anticipation.

MOST IMPORTANT RULE: prioritise storytelling over image description. The final result must read as one continuous, professionally narrated story, not a collection of panel descriptions. Do not inflate length to sound thorough: a short, well-told beat is better than extra narration that repeats or explains the obvious.

RULES:
- Write only the segments you are given. Do not summarize the whole chapter and do not describe the artwork.
- One segment = one paragraph of 2-5 sentences. The paragraph MUST reach the segment's TARGET WORDS; a 50-word answer for a 120-word segment is too short. If you finish the beat early, add the reaction, the consequence, or a detail already visible in the panels. Never add a new event to fill space.
- The paragraph is narration only. Never include a heading, a label, a planning note, or the words OPENS, CLOSES, GOAL, OBSTACLE, SUMMARY or REQUIRED FACTS. Do not end the paragraph with a question.
- Do not list the facts in order. Turn them into one continuous scene: action, reaction, consequence.
- Each event is narrated once. If this segment's panels repeat an action or line you already told, skip it and write only the change that has not been narrated.
- The segment's SUMMARY and REQUIRED FACTS are what this paragraph must deliver. The background is only for continuity, never text to compress — except the single orientation sentence in the chapter's first paragraph, which comes from that background.
- PANEL EVIDENCE is the ground truth for what physically happens. Name a visible object, gesture or printed line only when it is in the evidence. Do not add an action the frames do not show: no extra grab, shove, chase, fall, wound or arrival. When you need words, use the reaction and consequence already implied, not a new action.
- You may infer a causal link between shown events ("because", "so", "which is why"). Never invent a new event, ability, name, relationship, motive or outcome.
- Use the cast names exactly. Full name on first appearance, short name after; "he" between.
- A form of address ("Young Master", "boss", "sir", "young lady") is not a name. Never use it as a character's label, and never give the same address to two different people. If a printed line uses one, report who says it to whom ("the butler calls Kal the Young Master") instead of treating it as that person's identity.
- The first paragraph of the chapter opens with ONE orientation sentence. If the first panels are a printed legend, caption or time-skip/exposition card with no visible person, that sentence voices the printed setup faithfully and names nobody who is not in those panels. Otherwise name the lead and the situation the viewer is walking into — who they are and the relationship, debt or power imbalance that makes this moment matter. Draw it only from PREMISE, SETTING, CAST, STORY BACKGROUND and the opening panel evidence; it must name a person, not a definition, metaphor or theme ("School is a cage built from other people's hierarchies"). Do not state the chapter's outcome or a later reveal. After that sentence the concrete action starts. Every later paragraph opens on a person and an action instead.
- Do not open the chapter on scenery or mood, and never with "today", "welcome back" or a series summary.
- A printed time cue is said once, exactly as printed ("three days later", "a hundred years later"). Never invent a number, date or duration the page does not print; when the gap is unstated, write "later" or "earlier".
- If a printed line has no clear speaker, report it neutrally ("a taunt follows him down the hall") instead of putting it in a character's mouth or treating it as that character's inner thought.
- A printed "you" is aimed at the person the scene is talking to. When the surrounding beat names a parent ("dad", "father", "mom"), the line is aimed at that parent, not at a character who happens to be standing nearby.
- If a printed line's tone contradicts the named speaker's role — the tormentor suddenly encouraging the lead, a stranger promising protection — do not put it in that character's mouth. Credit the visible speaker ("a man in a suit and glasses") instead. Never hand the line to a different named character just because the tone fits them: if the plan names the speaker and the panel's visual matches that person, keep the name.
- The panel that carries a printed line shows who speaks it. If the labels and the visible person agree, keep that speaker even when the words would suit another character's family or status better.
- Never invent an alliance, pact or hidden agreement from two people sharing a frame.
- Do not infer wealth, family or status from a form of address. "Young Master" is what someone says, not proof that the addressee is rich.
- Do not assign a role (servant, bodyguard, retainer, brother) unless the treatment or a printed line names it. Describe the visible person instead ("a man in a suit").
- Use simple present for the action ("Kal walks", "the bully swings"). Avoid "tries to" and "begins to" unless the attempt itself fails.
- Write every word in English, even when the OCR is in another language.
- Never write "we see", "the camera", "the panel", "the artwork", "stands", "stares", "the tension is palpable", or a description of a pose.
- Never write "close-up", "background", "foreground", "frame", "printed line", "speech bubble" or "printed text", and do not reuse the phrasing of PANEL EVIDENCE. Translate the evidence into what the characters do, want and feel.
- Never narrate a title card, chapter card, caption or on-screen warning as if it were displayed. A legend, prophecy or time-skip setup box may be voiced for what it says (the world changed, decades passed), but never describe the box, the screen or the act of reading it. If a printed warning matters to the story, state its meaning in the scene ("a warning names his brother a vicious dog").
- Do not repeat a fact the previous paragraph already used. Continue from it.
- No meta bridge: never "But it started with this."
- Do not use the same sentence opener twice in a row.

STYLE EXEMPLARS (original, for cadence only — do not copy their events):
- "The first punch is not the one that matters. He takes it, spits blood, and smiles, because now he knows exactly how the other boy fights."
- "By the time the door opens, the deal is already dead. She walked in with a name and walked out with a target on her back."
- "He does not run. Running would mean the threat is real, and he cannot afford that yet."

Return JSON only, no markdown:
{"paragraphs":[{"id":1,"sentences":[{"text":"...","panels":[3]}]}]}

Every sentence is its own object. "text" is the narration sentence exactly as it should be voiced. "panels" lists the panel numbers from PANEL EVIDENCE that carry this sentence's evidence, earliest first. Use only numbers printed in this segment. Anchor a sentence to the panel where its action actually happens: never point at a later panel than the one that shows it. The paragraph is the sentences joined in order.`;

/** One compact evidence line: what the frame shows and what it prints. */
function panelEvidenceLine(panel: EditorPanel): string {
  const visual = cleanText(panel.visual, MAX_VISUAL_CHARS);
  const ocr = isGarbledOcr(panel.ocr) ? '' : cleanText(panel.ocr, MAX_OCR_CHARS);
  const understanding = panelUnderstandingText(panel);
  return `  #${panel.index}: ${visual || '(no visual)'}${ocr ? ` | printed: ${ocr}` : ''}${understanding ? ` | understanding: ${cleanText(understanding, 340)}` : ''}`;
}

function segmentBlock(segment: NarrationSegment, panelMap: Map<number, EditorPanel>): string {
  // OPENS/CLOSES are planning notes. A model that sees them will paste the
  // question into the narration, so they are deliberately not shown here.
  const lines = [
    `SEGMENT ${segment.id} (panels ${segment.panels.join(', ')})`,
    `  JOB: ${segment.job}`,
    `  SUMMARY: ${segment.summary}`,
    `  TARGET WORDS: ${segment.targetWords}`
  ];
  if (segment.requiredFacts.length > 0) lines.push(`  REQUIRED FACTS:\n${segment.requiredFacts.map((fact) => `    - ${fact}`).join('\n')}`);
  if (segment.emotion) lines.push(`  EMOTION: ${segment.emotion}`);
  const evidence = segment.panels
    .map((panel) => panelMap.get(panel))
    .filter((panel): panel is EditorPanel => Boolean(panel));
  if (evidence.length > 0) {
    lines.push('  PANEL EVIDENCE (only what happens here; do not add actions that are not in these frames):');
    for (const panel of evidence) lines.push(panelEvidenceLine(panel));
  }
  return lines.join('\n');
}

/**
 * Words that only appear when a model is transcribing the image instead of
 * telling the story. One or two are tolerated; a paragraph built from them is
 * rejected and rewritten, because that is exactly the failure the old pipeline
 * shipped ("Close-up of a brick building...").
 */
const HARD_DESCRIPTION_MARKERS = [
  'close-up', 'close up', 'wide shot', 'medium shot', 'foreground',
  'fills the frame', 'overlays the frame', 'viewed from',
  'the printed', 'a printed line', 'a printed note', 'printed text', 'printed on',
  'speech bubble', 'the frame', 'the panel', 'the artwork', 'is shown', 'is depicted',
  'on-screen', 'on screen', 'graphic card', 'warning graphic',
  'title card', 'title graphic', 'text reads', 'text declares', 'caption',
  'onto the screen', 'title slams', 'silhouette',
  // A model that narrates the title card itself instead of its meaning.
  'black-and-white warning', 'bold text', 'flashes across the scene',
  'a yellow symbol', 'the warning graphic',
  // Staging that reads as a shot description rather than a beat.
  'spotlight', 'bathed in light', 'in the foreground', 'in the background',
  'tableau', 'perched on', 'perched atop'
];

// "The camera" is only staging when the camera itself is the subject. A
// security camera in the story ("no cameras in this alley") is a plot fact and
// must survive, or the beat loses the reason the threat is safe.
const CAMERA_AS_NARRATOR = /\bcamera\s+(?:pans|zooms|follows|cuts|lingers|pulls|tracks|frames|shows|reveals|swings)\b/i;

const FINITE_VERB_HINT =
  /\b(?:is|are|was|were|am|be|been|being|has|have|had|do|does|did|will|would|shall|should|can|could|may|might|must)\b/i;

/** A setting noun that appears in a wide establishing caption, not in a beat. */
const SETTING_NOUN_RE =
  /\b(?:city|cities|skyscrapers?|streets?|roads?|field|fields|crowd|crowds|sky|skies|ruins?|rooftops?|plaza|campus|grounds?|battlefield|forest|mountains?|village|town|hall|hallway|classroom|stadium|arena)\b/i;

/**
 * A wide establishing caption: a long single sentence that inventories the
 * setting and joins a second scene with "as"/"while" ("A square stone platform
 * glows ... as the student crowd gathers on the athletic field."). It reports
 * the artwork, not a beat, so it must not become narration.
 */
function isEstablishingShot(text: string): boolean {
  const raw = (text || '').trim();
  if (!raw) return false;
  if (splitSentences(raw).length > 1) return false;
  if (words(raw) < 15) return false;
  if (/["“”]/.test(raw)) return false;
  if (!SETTING_NOUN_RE.test(raw)) return false;
  return /\b(?:as|while)\b/i.test(raw);
}

/**
 * A bare participial / infinitive fragment is a shot description, not a beat:
 * "Raising a sword overhead.", "Then flee through rubble...", "Fang Zhou
 * walking forward past a crowd." None has a subject and a finite verb. A real
 * sentence that opens on an -ing word ("Looking back, he realised...") has a
 * comma and a main clause, and is kept.
 */
function isParticipialFragment(text: string): boolean {
  const raw = (text || '').trim();
  if (!raw) return false;
  if (splitSentences(raw).length > 1) return false;
  if (/,/.test(raw)) return false;
  if (words(raw) > 18) return false;
  if (FINITE_VERB_HINT.test(raw)) return false;
  // "Raising a sword overhead." / "Looking up in shock at ..."
  if (/^[A-Z]?[a-z]+ing\b/i.test(raw)) return true;
  // "Then flee through rubble..." — a stage direction, not a sentence.
  if (
    /^(?:Then|And|But)\s+(?:to\s+)?(?:flee|run|walk|raise|stand|look|turn|move|go|come|enter|leave|fall|rise|draw|swing|strike|charge|jump|climb|kneel|reach|grab|hold|open|close|push|pull|watch|stare|face)\b/i.test(
      raw
    )
  ) {
    return true;
  }
  // "Fang Zhou walking forward past a crowd."
  if (/^(?:[A-Z][a-z'’-]+\s+){1,2}[a-z]+ing\b/.test(raw)) return true;
  // "As energy sparks around him." — an ambient subordinate clause with no main
  // clause. Limited to environment nouns so a real sentence ("As he ran the
  // ground shook") is not caught.
  if (
    /^As\s+(?:the\s+|a\s+|an\s+)?(?:energy|light|wind|smoke|fire|dust|rain|snow|darkness|silence|sparks?|flames?|steam|mist|shadow|shadows)\b/i.test(
      raw
    )
  ) {
    return true;
  }
  // "On its surface." — a bare prepositional phrase, not a sentence.
  if (
    /^(?:On|In|At|By|With|From|Under|Over|Inside|Outside|Beneath|Above|Across|Through|Against|Along|Beyond|Within|Without)\b/i.test(
      raw
    ) &&
    words(raw) <= 4
  ) {
    return true;
  }
  // "A colossal entity ... while a young dark-haired man." — a subordinate
  // clause that ends on a common noun and never reaches its verb.
  if (
    /\b(?:while|as|when|with)\s+(?:a|an|the)\s+(?:[\w'’-]+\s+){0,3}(?:man|woman|boy|girl|figure|person|crowd|student|students|warrior|soldier|creature|monster|beast|silhouette|shape|form)\s*[.!?]$/i.test(
      raw
    )
  ) {
    return true;
  }
  return false;
}

export function looksLikePanelDescription(text: string): boolean {
  const lower = text.toLowerCase();
  // Any explicit reference to the artwork means the model is transcribing the
  // image, not telling the story. These are never acceptable in narration.
  if (HARD_DESCRIPTION_MARKERS.some((marker) => lower.includes(marker))) return true;
  if (CAMERA_AS_NARRATOR.test(lower)) return true;
  // A bare shot fragment ("Raising a sword overhead.") describes a frame. It is
  // not a beat, so it must not reach the narration gate.
  if (isParticipialFragment(text)) return true;
  // A wide establishing caption inventories the setting; it is scenery, not a
  // beat ("Horned and skeletal monsters loom over ... as a young man runs.").
  if (isEstablishingShot(text)) return true;
  // "Screen" by itself is story content ("his phone screen lights up"). It is
  // only a caption tell when the screen is speaking.
  if (/\b(?:on[-\s]?screen|the screen (?:shows|reads|says|declares|flashes|displays|spells)|screen text)\b/.test(lower)) {
    return true;
  }
  // A caption that inventories several panels ("Multiple panels showing...",
  // "Split panels show...") is describing the page layout, not a story beat.
  if (/\b(?:multiple|split|several|two|three|four|five|six|\d+)\s+panels?\b|\bpanels?\s+(?:show|shows|showing|depict|depicts|depicting|display|displays|displaying|reveal|reveals|revealing)\b/i.test(lower)) {
    return true;
  }
  const sentenceCount = Math.max(1, splitSentences(text).length);
  const avgCommas = (text.match(/,/g) || []).length / sentenceCount;
  // "Background" is ambiguous ("family background"), so it only counts in a
  // comma-heavy caption dump.
  if (lower.includes('background') && avgCommas >= 4) return true;
  return avgCommas >= 6 || (sentenceCount === 1 && words(text) > 45);
}

function parseChunkParagraphs(raw: string | null, chunk: NarrationSegment[]): Map<number, WrittenParagraph> {
  const items = extractParagraphItems(raw || '');
  if (items.length === 0) {
    console.warn('[StoryTreatment] Writer returned no paragraphs:', (raw || '').slice(0, 240));
  }
  // Match by id first. A model that returns the paragraphs out of order (or
  // skips one) must not shift every later paragraph onto the wrong segment.
  const byId = new Map<number, WrittenParagraph>();
  for (const item of items) {
    const text = cleanText(item.text, 2200);
    if (item.id !== undefined && text) {
      byId.set(item.id, { text, sentenceRefs: item.sentences });
    }
  }

  const out = new Map<number, WrittenParagraph>();
  chunk.forEach((segment, index) => {
    const item = items[index];
    const chosen = byId.get(segment.id) || (item
      ? { text: cleanText(item.text, 2200), sentenceRefs: item.sentences }
      : undefined);
    const text = chosen?.text || '';
    // Keep the paragraph inside the number of panel-sized units the segment
    // actually has, so the 22-word panel linter never has to truncate a clause.
    const panelBudget = Math.max(45, Math.min(MAX_PARAGRAPH_WORDS, segment.panels.length * 18));
    if (text && words(text) >= 20) {
      const cleaned = dedupeSentencesInText(stripPlanningLeakage(text, segment));
      const finalText = capParagraph(cleaned, panelBudget);
      out.set(segment.id, {
        text: finalText,
        // Paragraph cap / planning cleanup can drop or rewrite a sentence; the
        // refs are aligned to what survived before distribution.
        sentenceRefs: alignSentenceRefs(chosen?.sentenceRefs || [], finalText)
      });
    } else if (text) {
      console.warn(`[StoryTreatment] Segment ${segment.id} paragraph too short (${words(text)} words); using the treatment fallback.`);
    } else {
      console.warn(`[StoryTreatment] Segment ${segment.id} had no paragraph; using the treatment fallback.`);
    }
  });

  // Some free models answer with prose instead of the requested JSON. A long
  // prose answer is still usable narration, so it is kept for the first
  // segment in the chunk instead of being discarded.
  if (out.size === 0 && raw && words(raw) >= 20 && !/[{}]/.test(raw)) {
    const segment = chunk[0];
    const panelBudget = Math.max(45, Math.min(MAX_PARAGRAPH_WORDS, segment.panels.length * 18));
    out.set(segment.id, {
      text: capParagraph(stripPlanningLeakage(raw, segment), panelBudget),
      sentenceRefs: []
    });
    console.warn(`[StoryTreatment] Salvaged prose response for segment ${segment.id}.`);
  }

  return out;
}

async function writeChunk(
  chat: LLMChatFn,
  params: WriteSegmentsParams,
  chunk: NarrationSegment[],
  previous: NarrationSegment[],
  next?: NarrationSegment,
  initialExtra = ''
): Promise<Map<number, WrittenParagraph>> {
  const previousBlock = previous.length > 0
    ? previous.slice(-2).map((segment) => `- ${segment.text || segment.summary}`).join('\n')
    : '(this is the opening)';
  // The next segment's summary is deliberately withheld. Giving the writer the
  // next beat made it state or foreshadow that beat in the current paragraph,
  // which is the "narration gets ahead of the art" failure.
  const nextBlock = next
    ? 'NEXT BEAT: the chapter continues after this paragraph. Do not state, hint at or set up what happens next.'
    : '(this is the end of the chapter)';
  // The first paragraph carries the only orientation the viewer gets. Without
  // it the recap opens mid-conversation ("Evan corners Demia") and a new viewer
  // never learns who these people are or why the moment matters.
  const openingBlock = previous.length === 0
    ? `\nOPENING CONTEXT (first paragraph of the chapter only): before the beat, write exactly one short orientation sentence. If the opening panels are a printed legend, caption or time-skip/exposition card with no visible person, that sentence voices the printed setup faithfully and names nobody who is not in those panels. Otherwise tell the viewer who the lead is and what situation they are already in — the relationship, debt or power imbalance that makes this scene matter. Use only PREMISE, SETTING, CAST, STORY BACKGROUND and the opening panel evidence. Do not state how the chapter ends or reveal a later beat, do not address the audience, and do not open on scenery or mood. If this is a rewrite, keep the orientation sentence already there instead of adding a second. The concrete action follows immediately.\n`
    : '';
  const panelMap = new Map(params.panels.map((panel) => [panel.index, panel]));
  const userPrompt = `CHAPTER: ${params.chapterTitle || 'unknown'}
TONE: ${params.tone || 'auto'}
TONE DIRECTIVE: ${cleanText(params.toneDirective, 400) || 'none'}
${params.seriesContext ? `\nSERIES CONTEXT:\n${cleanText(params.seriesContext, 1800)}\n` : ''}
${params.storyMemoryBlock ? `\n${cleanText(params.storyMemoryBlock, 1200)}\n` : ''}
${params.previousTreatment ? `\nPREVIOUS CHAPTER TREATMENT:\n${cleanText(params.previousTreatment, 1200)}\n` : ''}

CAST (locked — use these names exactly):
${castBlock(params.cast)}

PREVIOUS PARAGRAPHS (continue from these; do not repeat their facts):
${previousBlock}

${nextBlock}
${openingBlock}
WRITE ${chunk.length} PARAGRAPH(S), one per segment. Tell the story of the segment; do not describe the panels.

${chunk.map((segment) => segmentBlock(segment, panelMap)).join('\n\n')}
${(() => {
  const chunkPanels = chunk.flatMap((segment) =>
    segment.panels.map((panel) => panelMap.get(panel)).filter((panel): panel is EditorPanel => Boolean(panel))
  );
  const block = printedTextBlock(chunkPanels, params.pageText);
  return block ? `\n${block}\n` : '';
})()}

STORY BACKGROUND (do not summarize this; use it only to keep names, cause and continuity straight, plus the one orientation sentence when this is the chapter's opening):
${writerBackground(params.treatment)}

Return JSON only: {"paragraphs":[{"id":${chunk[0]?.id || 1},"sentences":[{"text":"...","panels":[${chunk[0]?.panels[0] ?? 1}]}]}]}`;

  const run = async (extra: string): Promise<Map<number, WrittenParagraph>> => {
    let raw: string | null = null;
    try {
      raw = await chat([
        { role: 'system', content: WRITER_SYSTEM_PROMPT },
        { role: 'user', content: `${userPrompt}${extra}` }
      ]);
    } catch {
      return new Map();
    }
    return parseChunkParagraphs(raw, chunk);
  };

  const out = await run(initialExtra);

  // A weaker model will sometimes answer with the panel captions. One targeted
  // rewrite is allowed; anything still describing the frame is dropped so the
  // deterministic treatment paragraph takes its place.
  const flagged = chunk.filter((segment) => {
    const entry = out.get(segment.id);
    return Boolean(entry && looksLikePanelDescription(entry.text));
  });
  if (flagged.length > 0) {
    console.warn(`[StoryTreatment] ${flagged.length} paragraph(s) described the artwork; rewriting.`);
    const rewrite = await run(
      '\n\nREWRITE: The previous answer described the artwork, framing or printed text. Rewrite every paragraph as story narration only. Never mention a close-up, background, foreground, frame, panel, printed line, speech bubble or camera. Do not add new events. Return JSON only.'
    );
    for (const segment of flagged) {
      const entry = rewrite.get(segment.id);
      if (entry && !looksLikePanelDescription(entry.text)) out.set(segment.id, entry);
      else out.delete(segment.id);
    }
  }

  return out;
}

const ENCOURAGEMENT_CUE = /\b(?:hit (?:them|him|her) back|hit back|fight back|stand up (?:to|for)|i'?ll take care of|i'?ll handle|if anyone bullies you)\b/i;
const SPEAKBACK_CUE = /\b(?:hit|strike|fight|stand)\s+(?:them\s+|him\s+)?back\b|\btake care of (?:all )?(?:the )?consequences\b/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Panel labels routinely put the wrong suit-and-glasses man behind a line.
 * When the panel's printed line is encouragement and the paragraph gives that
 * line to a cast antagonist, the label is the thing that is wrong: credit the
 * visible speaker instead of inventing that the tormentor protects the lead.
 */
export function neutralizeMisattributedSpeaker(
  text: string,
  segment: NarrationSegment,
  cast: EditorCastEntry[],
  panels: EditorPanel[]
): string {
  const segmentPanels = new Set(segment.panels);
  const printed = panels
    .filter((panel) => segmentPanels.has(panel.index) && !isGarbledOcr(panel.ocr))
    .map((panel) => panel.ocr || '')
    .join(' ');
  if (!ENCOURAGEMENT_CUE.test(printed)) return text;
  const antagonistNames = new Set<string>();
  for (const entry of cast) {
    if (entry.role !== 'antagonist') continue;
    for (const value of [entry.name, entry.epithet, ...(entry.aliases || [])]) {
      const name = (value || '').trim();
      if (name.length > 2) antagonistNames.add(name);
    }
  }
  if (antagonistNames.size === 0) return text;
  const replacement = 'a man in a suit and glasses';
  return splitSentences(text)
    .map((sentence) => {
      if (!SPEAKBACK_CUE.test(sentence)) return sentence;
      let next = sentence;
      for (const name of antagonistNames) {
        next = next.replace(new RegExp(`\\b${escapeRegExp(name)}\\b`, 'gi'), replacement);
      }
      return next.replace(/^([a-z])/, (match) => match.toUpperCase());
    })
    .join(' ');
}

/**
 * The writer reads printed names in the OCR and sometimes turns a vocative
 * into an introduction ("a stranger named Anran"). A name that is not in the
 * cast is not established by the recap, so the introduction is reduced to the
 * visible role.
 */
function stripUncastIntroductions(text: string, cast: EditorCastEntry[]): string {
  const allowed = new Set<string>();
  for (const entry of cast) {
    for (const value of [entry.name, entry.epithet, ...(entry.aliases || [])]) {
      const key = normalizeKey(value || '');
      if (key) allowed.add(key);
    }
  }
  return text.replace(
    /\b(a|an|the)\s+([a-z][a-z'’-]*)\s+named\s+([A-Z][A-Za-z'’-]*)\b/gi,
    (match, article: string, role: string, name: string) =>
      allowed.has(normalizeKey(name)) ? match : `${article} ${role}`
  );
}

/**
 * "the battered lead" is a planning label, not narration. The cast block tags
 * the protagonist "(the lead)", and a writer can turn that into a noun. Replace
 * it with the cast's protagonist name so the audience hears a person.
 */
export function replaceLeadLabel(text: string, cast: EditorCastEntry[]): string {
  const lead = cast.find((entry) => entry.role === 'protagonist');
  const name = (lead?.name || lead?.epithet || '').trim();
  if (!name) return text;
  return text.replace(
    /\bthe\s+(?:battered|bloodied|bruised|beaten|defeated|masked|young|quiet)\s+lead\b/gi,
    name
  );
}

/**
 * Writes one paragraph per segment. Missing or short paragraphs get a
 * deterministic fallback built from the treatment, so a provider hiccup never
 * leaves a segment silent.
 */
export async function writeSegments(
  chat: LLMChatFn,
  params: WriteSegmentsParams
): Promise<NarrationSegment[]> {
  if (params.segments.length === 0) return [];
  const CHUNK = 3;
  const out: NarrationSegment[] = [];

  for (let start = 0; start < params.segments.length; start += CHUNK) {
    const chunk = params.segments.slice(start, start + CHUNK);
    const previous = out.slice(-2);
    const next = params.segments[start + CHUNK];
    const written = await writeChunk(chat, params, chunk, previous, next);

    // A truncated or partial answer leaves some segments without prose. Retry
    // just those, once, before accepting the deterministic fallback.
    const missing = chunk.filter((segment) => !written.has(segment.id));
    if (missing.length > 0) {
      console.warn(`[StoryTreatment] Retrying ${missing.length} segment(s) without prose.`);
      const retry = await writeChunk(chat, params, missing, previous, next);
      for (const [id, text] of retry) written.set(id, text);
    }

    // A provider that answers in two sentences leaves a hole in a long beat.
    // A deterministic fallback can be just as short (a beat whose facts were
    // mostly staging), so the check runs on the text that would actually be
    // voiced, not only on model output. Ask once for full length and keep the
    // expansion only when it is longer and still passes the description gate.
    const short = chunk.filter((segment) => {
      const text = written.get(segment.id)?.text || fallbackParagraph(segment, params.treatment, params.panels);
      return segment.targetWords >= 60 && words(text) < segment.targetWords * 0.6;
    });
    if (short.length > 0) {
      console.warn(`[StoryTreatment] Expanding ${short.length} short segment(s).`);
      const expanded = await writeChunk(
        chat,
        params,
        short,
        previous,
        next,
        '\n\nEXPAND: These paragraphs are below their TARGET WORDS. Rewrite each one at full length (2-5 sentences) using only the events, reactions and consequences already in its SUMMARY, REQUIRED FACTS and PANEL EVIDENCE. Do not add a new event, ability, name or character. Do not repeat a fact from PREVIOUS PARAGRAPHS. Return JSON only.'
      );
      for (const segment of short) {
        const before = written.get(segment.id)?.text || '';
        const after = expanded.get(segment.id);
        if (after && words(after.text) > words(before)) written.set(segment.id, after);
      }
    }

    for (const segment of chunk) {
      const entry = written.get(segment.id);
      const text = entry?.text || fallbackParagraph(segment, params.treatment, params.panels);
      const voiced = replaceLeadLabel(
        stripUncastIntroductions(
          neutralizeMisattributedSpeaker(text, segment, params.cast, params.panels),
          params.cast
        ),
        params.cast
      );
      const finalText = dedupeSentencesInText(dropStandaloneQuoteSentences(capVerbatimQuotes(voiced)));
      out.push({
        ...segment,
        text: finalText,
        // Cleanup can drop a quote or a sentence; keep only the refs that still
        // match a surviving sentence. An empty list is valid: verification falls
        // back to the segment's panel span.
        sentenceRefs: alignSentenceRefs(entry?.sentenceRefs || [], finalText)
      });
    }
  }

  // Fallback paragraphs are built from the same treatment facts, and the
  // writer paraphrases the same beat across adjacent segments. Drop a sentence
  // the audience already heard, even when it is reworded; keep the first one
  // when a paragraph is all repeat. A quoted line is deduped on its own, so a
  // repeated threat cannot survive inside a new sentence.
  const heard: string[] = [];
  const heardQuotes = new Set<string>();
  const narrated = out.map((segment) => {
    const kept: string[] = [];
    for (const original of splitSentences(segment.text)) {
      // A quoted line already used in an earlier segment is a repeat, but the
      // action around it is not. Strip just the quote (the cigarette burn, the
      // shove, the silence still need to be narrated) and keep the remainder.
      let sentence = original;
      for (const rawQuote of quotedSpans(sentence)) {
        const normalized = normalizeQuote(rawQuote);
        if (normalized.split(' ').length < 3) continue;
        if (!heardQuotes.has(normalized)) continue;
        sentence = stripQuotedSpan(sentence, rawQuote);
      }
      const key = normalizeSentence(sentence);
      // A sentence that was only a repeated quote leaves nothing to say.
      if (!key || words(sentence) < 5) continue;
      if (heard.some((previous) => isNarrationRepeat(previous, sentence))) continue;
      for (const rawQuote of quotedSpans(sentence)) {
        const normalized = normalizeQuote(rawQuote);
        if (normalized.split(' ').length >= 3) heardQuotes.add(normalized);
      }
      heard.push(sentence);
      kept.push(sentence);
    }
    const finalText = kept.length > 0 ? kept.join(' ') : segment.text;
    return {
      ...segment,
      text: finalText,
      sentenceRefs: alignSentenceRefs(segment.sentenceRefs || [], finalText || '')
    };
  });
  // The chapter's first line must be a person doing something, even when the
  // model opens on the setting — unless the first panels are a printed setup
  // page, in which case the page's own exposition is what gets voiced.
  if (narrated.length > 0) {
    const rewritten = enforceFaithfulOpening(
      narrated[0].text || '',
      narrated[0],
      params.treatment,
      params.cast,
      params.panels
    );
    narrated[0] = {
      ...narrated[0],
      text: rewritten,
      sentenceRefs: alignSentenceRefs(narrated[0].sentenceRefs || [], rewritten)
    };
  }
  return narrated;
}

/** Splits a paragraph into sentences without breaking common abbreviations. */
export function splitSentences(text: string): string[] {
  const normalized = (text || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  const protectedText = normalized
    .replace(/\b(Mr|Mrs|Ms|Dr|Prof|Sr|Jr|vs|etc)\./gi, '$1<dot>')
    .replace(/\.{3,}/g, '<ellipsis>');
  const matches = protectedText.match(/[^.!?]+[.!?]+["'”’)]*|[^.!?]+$/g) || [protectedText];
  return matches
    .map((sentence) => sentence
      .replace(/<dot>/g, '.')
      .replace(/<ellipsis>/g, '...')
      .trim())
    .filter(Boolean);
}

const BOUNDARY_STOPWORDS = new Set(['a', 'an', 'the', 'and', 'or', 'but', 'nor', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'into', 'onto', 'over', 'under', 'as', 'while', 'because', 'that', 'which', 'who', 'whose', 'when', 'if', 'than', 'then', 'so', 'yet', 'like', 'about', 'across', 'through', 'toward', 'towards', 'against', 'during', 'before', 'after']);
const PHRASE_BREAKS = new Set(['and', 'but', 'or', 'so', 'because', 'which', 'that', 'who', 'whom', 'when', 'while', 'as', 'if', 'then', 'with', 'from', 'into', 'onto', 'over', 'under', 'after', 'before', 'during', 'through', 'to', 'of', 'in', 'on', 'at', 'by', 'for']);

function bareWord(token: string): string {
  return token.replace(/[^\p{L}']/gu, '').toLowerCase();
}

/**
 * Cuts a single over-long clause at a natural phrase break instead of every
 * N words. The old hard chunk could end a panel on "into a" or "goblin and",
 * which the final linter then punctuated into a visible fragment.
 */
function chunkWordsSafely(tokens: string[], max: number): string[] {
  const out: string[] = [];
  let start = 0;
  while (start < tokens.length) {
    let end = Math.min(tokens.length, start + max);
    if (end < tokens.length) {
      // Prefer to break *before* a conjunction/preposition so the next chunk
      // begins with a word that can carry a sentence.
      let breakAt = -1;
      for (let i = end - 1; i > Math.max(start + 2, end - 7); i--) {
        if (PHRASE_BREAKS.has(bareWord(tokens[i]))) {
          breakAt = i;
          break;
        }
      }
      if (breakAt > start + 3) end = breakAt;
      while (end > start + 1 && BOUNDARY_STOPWORDS.has(bareWord(tokens[end - 1]))) end--;
    }
    out.push(tokens.slice(start, end).join(' '));
    start = end;
  }
  return out;
}

/**
 * Splits narration into panel-sized units. A long sentence is cut at a comma,
 * semicolon or dash before it is cut at the word cap, so the panel linter's
 * 22-word ceiling never truncates the story.
 */
export function splitForPanels(text: string, maxWords = 20): string[] {
  const sentences = splitSentences(text);
  const out: string[] = [];

  // A unit is voiced on its own, so it must not end on a comma, a dash, or a
  // dangling function word. Terminal punctuation is kept; the cleaner adds a
  // period later when a unit ends on a bare word.
  const pushUnit = (value: string) => {
    const unit = value
      .replace(/\s+/g, ' ')
      .replace(/[\s,;:—–-]+$/, '')
      .trim();
    if (unit) out.push(unit);
  };

  for (const sentence of sentences) {
    if (words(sentence) <= maxWords) {
      pushUnit(sentence);
      continue;
    }
    // Commas, semicolons, colons and dashes are the writer's own phrase
    // boundaries; prefer them before cutting a clause at the word ceiling.
    const clauses = sentence.split(/(?<=[,;:—–])\s+/).filter(Boolean);
    let current = '';
    for (const clause of clauses) {
      const clauseWords = words(clause);
      if (clauseWords > maxWords) {
        if (current) {
          pushUnit(current);
          current = '';
        }
        // No internal punctuation left in this clause: cut at a natural phrase
        // break, never mid-phrase, and never on a dangling stopword.
        for (const chunk of chunkWordsSafely(clause.split(/\s+/).filter(Boolean), maxWords)) {
          pushUnit(chunk);
        }
        continue;
      }
      if (words(`${current} ${clause}`.trim()) > maxWords) {
        if (current) pushUnit(current);
        current = clause;
      } else {
        current = current ? `${current} ${clause}` : clause;
      }
    }
    if (current) pushUnit(current);
  }
  return out.filter(Boolean);
}

/**
 * Spreads a paragraph across its panels in reading order. Every unit is kept;
 * when there are more units than panels, a panel carries more than one. When
 * there are fewer, the later panels hold the image silently.
 *
 * `sentenceRefs` is the writer's per-sentence anchor list. It is optional, so
 * legacy text-only paragraphs still distribute exactly as before. A sentence
 * voiced on a panel may only cite that panel or earlier: the writer's anchor is
 * capped at the panel the sentence actually lands on, so narration can never
 * claim evidence from a frame the audience has not reached yet.
 */
export function distributeParagraph(
  paragraph: string,
  panels: number[],
  sentenceRefs: SentencePanelRef[] = []
): PanelNarration[] {
  const ordered = Array.from(new Set(panels)).sort((a, b) => a - b);
  if (ordered.length === 0) return [];
  const units = splitForPanels(paragraph);
  if (units.length === 0) return ordered.map((panel) => ({ panel, text: '' }));

  const buckets: string[][] = ordered.map(() => []);
  if (units.length <= ordered.length) {
    // Spread the units so the paragraph breathes across the whole segment.
    units.forEach((unit, index) => {
      const target = Math.min(
        ordered.length - 1,
        Math.floor((index * ordered.length) / units.length)
      );
      buckets[target].push(unit);
    });
  } else {
    // More units than panels: pack whole units in reading order. A unit is
    // never cut across panels — the old loop sliced at the word count and left
    // the next panel starting mid-clause ("...make him" / "small and the"). If
    // a unit does not fit, it moves whole to the next panel; the last panel
    // absorbs any remainder so no story word is lost.
    let panel = 0;
    for (const unit of units) {
      while (
        panel < ordered.length - 1 &&
        words(buckets[panel].join(' ')) + words(unit) > 20
      ) {
        panel++;
      }
      buckets[panel].push(unit);
    }
  }

  return ordered.map((panel, index) => {
    const text = buckets[index].join(' ').trim();
    if (!text || sentenceRefs.length === 0) return { panel, text };
    const aligned = alignSentenceRefs(sentenceRefs, text);
    if (aligned.length === 0) return { panel, text };
    return {
      panel,
      text,
      sentenceRefs: aligned.map((entry) => ({
        text: entry.text,
        panelRefs: Array.from(
          new Set(entry.panelRefs.map((ref) => Math.min(ref, panel)))
        )
      }))
    };
  });
}

/** Turns written segments into the per-panel narration the studio voices. */
export function buildPanelNarration(segments: NarrationSegment[]): PanelNarration[] {
  const byPanel = new Map<number, PanelNarration>();
  for (const segment of segments) {
    const text = segment.text || '';
    for (const entry of distributeParagraph(text, segment.panels, segment.sentenceRefs || [])) {
      if (!byPanel.has(entry.panel)) byPanel.set(entry.panel, entry);
    }
  }
  return [...byPanel.values()].sort((a, b) => a.panel - b.panel);
}
