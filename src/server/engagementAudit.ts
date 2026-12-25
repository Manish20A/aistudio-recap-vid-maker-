/**
 * Story-arc and engagement audit for the finished narration.
 *
 * The planner and writer are prompted to build a rising arc (hook through
 * escalation/twist to payoff/cliffhanger), to link every curiosity gap to a
 * payoff, and to avoid panel-by-panel captions, quote stuffing and reset
 * transitions. Those are properties of the whole chapter, so the writer cannot
 * grade them one segment at a time.
 *
 * This module measures them deterministically and never edits the script. It
 * returns a report plus Step 4 warnings; nothing is cut or rewritten here.
 */
import type { NarrationJob } from './storyTreatment.js';

export interface EngagementSegmentInput {
  id?: number;
  job: NarrationJob;
  opens?: string;
  closes?: string;
  text?: string;
}

export interface EngagementSceneInput {
  narration: string;
}

export interface EngagementAuditParams {
  /** Planned narration segments (from the story editor), when available. */
  segments?: EngagementSegmentInput[];
  /** Final scenes, in timeline order, including silent holds. */
  scenes: EngagementSceneInput[];
  maxWarnings?: number;
}

export type EngagementStatus = 'engaging' | 'needs-attention';

export interface EngagementAuditReport {
  segments: number;
  jobSequence: NarrationJob[];
  /** Planned questions raised through `opens`. */
  openQuestions: number;
  /** Planned questions answered through `closes`. */
  closedQuestions: number;
  /** `opens` raised after the last segment that closes or pays off. */
  danglingQuestions: number;
  silentScenes: number;
  voicedScenes: number;
  /** Silent share of all scenes, 0-100. */
  silentPercent: number;
  sentences: number;
  /** Sentences of four words or fewer. */
  shortSentences: number;
  /** Share of sentences that are four words or fewer, 0-100. */
  shortSentencePercent: number;
  /** Paragraphs quoting more than one line or a quote over ten words. */
  heavyQuoteSegments: number;
  /** Paragraph/scene openings that reset the scene ("Meanwhile", "Elsewhere"). */
  resetOpeners: number;
  status: EngagementStatus;
  warnings: string[];
}

const DEFAULT_MAX_WARNINGS = 4;
const SHORT_SENTENCE_WORDS = 4;
const QUOTE_MAX_WORDS = 10;
const RESET_OPENER_RE =
  /^(?:meanwhile|elsewhere|at the same time|in the meantime|somewhere else|in another (?:place|part|corner))\b/i;
const QUOTED_SPAN_RE = /["“][^"”]{2,}["”]/g;
const ESCALATING_JOBS = new Set<NarrationJob>(['escalation', 'twist', 'payoff']);

function normalizeText(value: string | undefined): string {
  return (value || '').replace(/\s+/g, ' ').trim();
}

function wordCount(value: string): number {
  const text = normalizeText(value);
  return text ? text.split(' ').length : 0;
}

function splitSentences(text: string): string[] {
  const value = normalizeText(text);
  if (!value) return [];
  return value.split(/(?<=[.!?…])\s+/).map((part) => part.trim()).filter(Boolean);
}

function quoteWordCount(quoted: string): number {
  return quoted.replace(/^["“]|["”]$/g, '').trim().split(/\s+/).filter(Boolean).length;
}

export function auditEngagement(params: EngagementAuditParams): EngagementAuditReport {
  const maxWarnings = Math.max(0, params.maxWarnings ?? DEFAULT_MAX_WARNINGS);
  const scenes = params.scenes || [];
  const segments = (params.segments || []).filter(Boolean);
  const warnings: string[] = [];

  // ---- Arc jobs and curiosity loops -------------------------------------
  const jobSequence = segments.map((segment) => segment.job);
  const openQuestions = segments.filter((segment) => normalizeText(segment.opens).length > 0).length;
  const closedQuestions = segments.filter((segment) => normalizeText(segment.closes).length > 0).length;

  // A question is satisfied when the same segment or a later one closes it,
  // or when a payoff segment lands at or after it. Report the unresolved tail.
  let lastReleaseIndex = -1;
  segments.forEach((segment, index) => {
    if (normalizeText(segment.closes).length > 0 || segment.job === 'payoff') lastReleaseIndex = index;
  });
  const danglingIds: Array<number | string> = [];
  segments.forEach((segment, index) => {
    if (normalizeText(segment.opens).length > 0 && index > lastReleaseIndex) {
      danglingIds.push(segment.id ?? index + 1);
    }
  });
  const danglingQuestions = danglingIds.length;

  if (segments.length >= 2) {
    if (jobSequence[0] !== 'hook') {
      warnings.push(
        `Story arc: the first planned segment is "${jobSequence[0]}" rather than a hook; open the chapter on a concrete person and question.`
      );
    }
    if (jobSequence[jobSequence.length - 1] !== 'cliffhanger') {
      warnings.push(
        `Story arc: the last planned segment is "${jobSequence[jobSequence.length - 1]}" rather than a cliffhanger; end on unresolved pressure inside the final beat.`
      );
    }
  }
  if (segments.length >= 3 && !segments.some((segment) => ESCALATING_JOBS.has(segment.job))) {
    warnings.push(
      'Story arc: the plan has no escalation, twist or payoff segment; the middle only repeats setup instead of rising.'
    );
  }
  if (danglingQuestions > 0) {
    warnings.push(
      `Story arc: ${danglingQuestions} curiosity gap(s) opened by segment ${danglingIds.join(', ')} have no later closes or payoff; link every open question to its answer.`
    );
  }

  // ---- Finished-script momentum -----------------------------------------
  const voiced = scenes.filter((scene) => normalizeText(scene.narration).length > 0);
  const silentScenes = scenes.length - voiced.length;
  const silentPercent = scenes.length > 0 ? Math.round((silentScenes / scenes.length) * 100) : 0;

  const sentences = voiced.flatMap((scene) => splitSentences(scene.narration));
  const shortSentences = sentences.filter((sentence) => wordCount(sentence) <= SHORT_SENTENCE_WORDS).length;
  const shortSentencePercent = sentences.length > 0
    ? Math.round((shortSentences / sentences.length) * 100)
    : 0;

  if (scenes.length >= 6 && silentScenes >= 3 && silentPercent >= 30) {
    warnings.push(
      `Engagement: ${silentScenes} of ${scenes.length} scenes (${silentPercent}%) are silent; long silent spans stall the recap's momentum.`
    );
  }
  if (sentences.length >= 8 && shortSentencePercent >= 40) {
    warnings.push(
      `Engagement: ${shortSentences} of ${sentences.length} sentences (${shortSentencePercent}%) are ${SHORT_SENTENCE_WORDS} words or fewer; merge choppy captions into cause-and-effect beats.`
    );
  }

  // ---- Selective dialogue and natural transitions -----------------------
  const paragraphs = segments
    .map((segment) => normalizeText(segment.text))
    .filter((text) => text.length > 0);
  const quoteBodies = paragraphs.length > 0
    ? paragraphs
    : voiced.map((scene) => normalizeText(scene.narration));

  let heavyQuoteSegments = 0;
  let resetOpeners = 0;
  for (const text of quoteBodies) {
    const quotes = text.match(QUOTED_SPAN_RE) || [];
    if (quotes.length > 1 || (quotes.length === 1 && quoteWordCount(quotes[0]) > QUOTE_MAX_WORDS)) {
      heavyQuoteSegments += 1;
    }
    if (RESET_OPENER_RE.test(text)) resetOpeners += 1;
  }
  if (heavyQuoteSegments > 0) {
    warnings.push(
      `Engagement: ${heavyQuoteSegments} paragraph(s) quote more than one line or a quote over ${QUOTE_MAX_WORDS} words; narrate the exchange in third person instead.`
    );
  }
  if (resetOpeners >= 2) {
    warnings.push(
      `Engagement: ${resetOpeners} paragraphs open with a reset transition ("Meanwhile"/"Elsewhere"); connect through the previous beat's consequence unless the story truly cuts away.`
    );
  }

  const limitedWarnings = warnings.slice(0, maxWarnings);
  return {
    segments: segments.length,
    jobSequence,
    openQuestions,
    closedQuestions,
    danglingQuestions,
    silentScenes,
    voicedScenes: voiced.length,
    silentPercent,
    sentences: sentences.length,
    shortSentences,
    shortSentencePercent,
    heavyQuoteSegments,
    resetOpeners,
    status: limitedWarnings.length > 0 ? 'needs-attention' : 'engaging',
    warnings: limitedWarnings
  };
}
