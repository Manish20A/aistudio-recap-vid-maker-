/**
 * Sentence-level grounding.
 *
 * The reconstruction and the beat plan decide what the chapter is. This module
 * checks what the script actually says against that plan, scene by scene:
 *
 *   temporal leakage   - a sentence narrates an event that has not happened yet
 *   inference as fact  - a labelled guess is narrated as a certain fact
 *   unsupported number - a number appears in the narration but nowhere in the
 *                        panel evidence or the reconstruction
 *
 * It is deterministic and cheap, so it can run on every generated script. The
 * default is report-only; `repairTemporal` removes a sentence that clearly
 * belongs to a later scene so the recap does not spoil itself.
 *
 * A sentence is only matched to an event when most of its content words appear
 * in that event or one of its claims, so ordinary connective prose is not
 * flagged. The verifier is a guardrail, not a writer.
 *
 * A scene may carry `panelRefs`: the panels its story beat spans. The writer is
 * shown the beat, not only the scene's own frame, so a legitimate summary can
 * name an event that begins a few panels later. The refs widen the temporal
 * frontier and bound which reconstruction units may vouch for a number. Without
 * refs the scene's own panel is the frontier and the old all-evidence window is
 * kept, so the writer contract does not change.
 *
 * A scene may also carry `sentenceRefs`: the writer's per-sentence panel
 * anchors. When a sentence has one, it overrides the scene/beat span and is
 * capped at the panel that actually voices the sentence, so a summary cannot
 * borrow evidence from a later frame in the same beat. A sentence with no ref,
 * or one changed by cleanup/repair, keeps the scene-level behavior.
 */
import type { StoryReconstruction } from './storyReconstruction.js';

export type VerificationProblem =
  | 'temporal_leakage'
  | 'inference_as_fact'
  | 'unsupported_number';

export type TemporalStatus = 'valid' | 'early' | 'unknown';

export interface SentenceVerdict {
  /** Position of the scene in the input array. */
  sceneIndex: number;
  panelIndex: number;
  /** Panels the scene was allowed to cover, when the caller supplied them. */
  panelRefs?: number[];
  /** Per-sentence anchors actually used for this sentence, when supplied. */
  sentencePanelRefs?: number[];
  sentence: string;
  status: 'supported' | 'flagged';
  temporalStatus: TemporalStatus;
  problems: VerificationProblem[];
  reason?: string;
  evidencePanels: number[];
  matchedEventId?: number;
}

export interface ScriptVerificationReport {
  sentences: SentenceVerdict[];
  flagged: number;
  temporalLeaks: number;
  inferenceAsFact: number;
  unsupportedNumbers: number;
  /** Sentences removed by a repair pass. */
  repaired: number;
  /** Sentences judged in total (including any that were repaired). */
  total: number;
  /** Judged sentences that are still in the final narration. */
  kept: number;
  /** Kept sentences that passed every check. */
  supported: number;
  /**
   * Percentage of kept sentences that are grounded, 0-100. Repaired sentences
   * are not counted against the final script, and a script with no sentences
   * scores 100 (there is nothing ungrounded to report).
   */
  groundingScore: number;
}

export interface SentencePanelRef {
  /** The sentence as written. */
  text: string;
  /** Panels its evidence comes from, earliest first. */
  panelRefs: number[];
}

export interface VerifySceneInput {
  panelIndex: number;
  /**
   * Panels this scene is meant to cover, usually the span of its story beat.
   * Optional: when omitted the scene's own panel is the only frontier.
   */
  panelRefs?: number[];
  /**
   * Per-sentence anchors from the treatment writer. When a sentence has a ref,
   * verification uses it instead of the whole scene/beat span, so a sentence
   * cannot borrow evidence from a panel later than the one it is voiced on.
   * Sentences with no ref keep the scene-level behavior.
   */
  sentenceRefs?: SentencePanelRef[];
  narration: string;
  ocrText?: string;
  visualDescription?: string;
  characters?: string[];
}

export interface VerifyScriptParams {
  scenes: VerifySceneInput[];
  reconstruction?: StoryReconstruction;
  /** Names that are allowed even when they do not appear in panel evidence. */
  knownNames?: string[];
}

export interface VerifyScriptOptions {
  /** Remove a sentence that clearly narrates a later event. Default false. */
  repairTemporal?: boolean;
  /** How many panels early a sentence may run before it counts as a leak. Default 2. */
  earlyTolerance?: number;
}

export interface ScriptVerificationResult {
  report: ScriptVerificationReport;
  /** Scenes with repaired narration (identical to the input when nothing changed). */
  scenes: VerifySceneInput[];
  changed: boolean;
}

const CONTENT_STOP = new Set([
  'the', 'and', 'but', 'for', 'not', 'with', 'from', 'into', 'onto', 'over',
  'under', 'after', 'before', 'then', 'than', 'they', 'them', 'their', 'there',
  'these', 'those', 'have', 'has', 'had', 'been', 'being', 'were', 'was', 'are',
  'will', 'would', 'could', 'should', 'about', 'while', 'when', 'where', 'what',
  'which', 'who', 'whom', 'your', 'yours', 'its', 'our', 'ours', 'him', 'her',
  'she', 'you', 'this', 'that', 'just', 'like', 'even', 'still', 'also', 'very',
  'much', 'more', 'most', 'some', 'such', 'only', 'own', 'same', 'too', 'can',
  'may', 'might', 'must', 'does', 'did', 'doing', 'done', 'get', 'got', 'gets',
  'one', 'two', 'three', 'because', 'through', 'against', 'toward', 'towards',
  'without', 'within', 'during', 'between', 'across', 'around', 'along'
]);

const HEDGE = /\b(?:seems?|seemed|seemingly|appears?|appeared|apparently|perhaps|maybe|likely|probably|possibly|might|could|as if|looks like|looked like|suggests?|suggested|must have|may have)\b/i;

interface EvidenceUnit {
  text: string;
  tokens: Set<string>;
  panels: number[];
  eventId: number;
  evidenceType?: 'observed' | 'stated' | 'inferred' | 'unknown';
  kind: 'event' | 'claim';
}

function stemToken(token: string): string {
  return token
    .replace(/ies$/i, 'y')
    .replace(/(?:ing|ed)$/i, '')
    .replace(/es$/i, '')
    .replace(/s$/i, '');
}

function contentTokens(text: string): Set<string> {
  const tokens = (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length >= 4 && !CONTENT_STOP.has(word))
    .map(stemToken)
    .filter(Boolean);
  return new Set(tokens);
}

/** Split narration into sentences without breaking on "Mr." or an ellipsis. */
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

function expandRange(range: [number, number]): number[] {
  const out: number[] = [];
  for (let i = Math.min(range[0], range[1]); i <= Math.max(range[0], range[1]); i++) out.push(i);
  return out;
}

function buildUnits(reconstruction?: StoryReconstruction): EvidenceUnit[] {
  if (!reconstruction) return [];
  const units: EvidenceUnit[] = [];
  for (const event of reconstruction.events) {
    const panels = expandRange(event.panelRange);
    const eventText = [event.event, event.result].filter(Boolean).join('. ');
    if (eventText) {
      units.push({
        text: eventText,
        tokens: contentTokens(eventText),
        panels,
        eventId: event.eventId,
        kind: 'event'
      });
    }
    for (const claim of event.claims) {
      const claimPanels = claim.panelRefs.length > 0 ? claim.panelRefs : panels;
      units.push({
        text: claim.claim,
        tokens: contentTokens(claim.claim),
        panels: claimPanels,
        eventId: event.eventId,
        evidenceType: claim.evidenceType,
        kind: 'claim'
      });
    }
  }
  return units;
}

function unitMatch(sentenceTokens: Set<string>, unit: EvidenceUnit): { shared: number; score: number } {
  if (sentenceTokens.size === 0) return { shared: 0, score: 0 };
  let shared = 0;
  for (const token of sentenceTokens) if (unit.tokens.has(token)) shared += 1;
  return { shared, score: shared / sentenceTokens.size };
}

function bestMatch(
  sentenceTokens: Set<string>,
  units: EvidenceUnit[],
  predicate: (unit: EvidenceUnit) => boolean
): { unit: EvidenceUnit; shared: number; score: number } | null {
  let best: { unit: EvidenceUnit; shared: number; score: number } | null = null;
  for (const unit of units) {
    if (!predicate(unit)) continue;
    const match = unitMatch(sentenceTokens, unit);
    if (!best || match.score > best.score || (match.score === best.score && match.shared > best.shared)) {
      best = { unit, ...match };
    }
  }
  return best;
}

function sceneFrontier(panelIndex: number, panelRefs: number[] | undefined): number {
  let frontier = panelIndex;
  for (const ref of panelRefs || []) {
    if (Number.isFinite(ref) && ref > frontier) frontier = ref;
  }
  return frontier;
}

/**
 * Evidence a number may draw from.
 *
 * Without `panelRefs` the legacy window is kept: every reconstruction unit plus
 * the scene's own OCR/visual text. With refs the reconstruction is scoped to
 * units that begin at or before the scene's frontier (plus tolerance), so a
 * number that only appears in a later event cannot vouch for the same number
 * now. The scene's own panel text is always allowed.
 */
function numberEvidenceText(
  scene: VerifySceneInput,
  units: EvidenceUnit[],
  frontier: number,
  tolerance: number,
  scoped: boolean
): string {
  const relevant = scoped
    ? units
      .filter((unit) =>
        unit.panels.length === 0 || Math.min(...unit.panels) <= frontier + tolerance
      )
      .map((unit) => unit.text)
    : units.map((unit) => unit.text);
  return [
    scene.ocrText || '',
    scene.visualDescription || '',
    (scene.characters || []).join(' '),
    ...relevant
  ].join(' ').toLowerCase();
}

const TEMPORAL_MIN_SCORE = 0.62;
const TEMPORAL_MIN_SHARED = 4;
const TEMPORAL_MARGIN = 0.12;
const INFERENCE_MIN_SCORE = 0.6;
const INFERENCE_MIN_SHARED = 3;

const normalizeRefText = (value: string): string =>
  (value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Finds the writer's refs for one sentence. The treatment writer's stored refs
 * are already aligned to the voiced text, so an exact normalized match is the
 * normal path; the token fallback covers an API caller or a cleanup that
 * changed punctuation or a word.
 */
function sentenceRefPanels(
  sentence: string,
  refs: SentencePanelRef[] | undefined
): number[] {
  if (!refs || refs.length === 0) return [];
  const key = normalizeRefText(sentence);
  if (!key) return [];
  const sentenceTokens = new Set(key.split(' ').filter((word) => word.length > 2));
  let best: number[] = [];
  let bestScore = 0;
  for (const ref of refs) {
    const refKey = normalizeRefText(ref?.text || '');
    if (!refKey) continue;
    const panels = Array.from(
      new Set((ref.panelRefs || []).filter((panel) => Number.isFinite(panel)))
    ).sort((a, b) => a - b);
    if (refKey === key) return panels;
    if (sentenceTokens.size === 0) continue;
    const refTokens = new Set(refKey.split(' ').filter((word) => word.length > 2));
    if (refTokens.size === 0) continue;
    let shared = 0;
    for (const token of sentenceTokens) if (refTokens.has(token)) shared += 1;
    const score = shared / Math.min(sentenceTokens.size, refTokens.size);
    if (score > bestScore) {
      bestScore = score;
      best = panels;
    }
  }
  return bestScore >= 0.6 ? best : [];
}

/**
 * Verify a generated script against the reconstruction timeline.
 *
 * `repairTemporal` removes a sentence when the best evidence for it belongs to a
 * later scene and no earlier/current event explains it nearly as well.
 */
export function verifyScript(
  params: VerifyScriptParams,
  options: VerifyScriptOptions = {}
): ScriptVerificationResult {
  const tolerance = Math.max(0, options.earlyTolerance ?? 2);
  const units = buildUnits(params.reconstruction);
  const scenes = params.scenes.map((scene) => ({ ...scene, narration: scene.narration || '' }));
  const sentences: SentenceVerdict[] = [];
  let repaired = 0;

  for (let sceneIndex = 0; sceneIndex < scenes.length; sceneIndex++) {
    const scene = scenes[sceneIndex];
    const panelIndex = Number.isFinite(scene.panelIndex) ? scene.panelIndex : sceneIndex;
    const sceneSentences = splitSentences(scene.narration);
    if (sceneSentences.length === 0) continue;

    const sceneRefs = Array.isArray(scene.panelRefs)
      ? Array.from(new Set(scene.panelRefs.filter((ref) => Number.isFinite(ref))))
        .sort((a, b) => a - b)
      : [];
    const keptSentences: string[] = [];

    for (const sentence of sceneSentences) {
      // A per-sentence anchor is the panel where this sentence is actually
      // voiced. It is capped there: an anchor to a later frame is not evidence
      // the audience has seen yet. Sentences without a ref fall back to the
      // scene/beat span, preserving the legacy contract.
      const perSentence = sentenceRefPanels(sentence, scene.sentenceRefs)
        .map((ref) => Math.min(ref, panelIndex));
      const refs = perSentence.length > 0 ? perSentence : sceneRefs;
      const scoped = refs.length > 0;
      const frontier = scoped ? sceneFrontier(panelIndex, refs) : panelIndex;
      const evidenceText = numberEvidenceText(scene, units, frontier, tolerance, scoped);
      const tokens = contentTokens(sentence);
      const problems: VerificationProblem[] = [];
      let temporalStatus: TemporalStatus = 'unknown';
      let matchedEventId: number | undefined;
      let evidencePanels: number[] = [];
      let reason: string | undefined;

      if (tokens.size > 0) {
        const futureBest = bestMatch(tokens, units, (unit) =>
          unit.panels.length > 0 && Math.min(...unit.panels) > frontier + tolerance
        );
        const currentBest = bestMatch(tokens, units, (unit) =>
          unit.panels.length > 0 && Math.min(...unit.panels) <= frontier + tolerance
        );
        const overallBest = bestMatch(tokens, units, () => true);

        // Temporal leakage: the sentence is strongly about a later event, and no
        // current/earlier event explains it nearly as well.
        if (
          futureBest &&
          futureBest.shared >= TEMPORAL_MIN_SHARED &&
          futureBest.score >= TEMPORAL_MIN_SCORE &&
          (!currentBest || futureBest.score >= currentBest.score + TEMPORAL_MARGIN)
        ) {
          problems.push('temporal_leakage');
          temporalStatus = 'early';
          matchedEventId = futureBest.unit.eventId;
          evidencePanels = futureBest.unit.panels;
          const windowLabel = frontier === panelIndex
            ? `panel ${panelIndex}`
            : `panels ${panelIndex}–${frontier}`;
          reason = `This sentence matches event ${futureBest.unit.eventId}, which begins at panel ${Math.min(...futureBest.unit.panels)}, after ${windowLabel}.`;
        } else if (overallBest && overallBest.shared >= 1) {
          temporalStatus = 'valid';
          matchedEventId = overallBest.unit.eventId;
          evidencePanels = overallBest.unit.panels;
        }

        // Inference as fact: the best evidence is a labelled guess and the
        // sentence asserts it without a hedge.
        if (
          overallBest &&
          overallBest.unit.kind === 'claim' &&
          (overallBest.unit.evidenceType === 'inferred' || overallBest.unit.evidenceType === 'unknown') &&
          overallBest.shared >= INFERENCE_MIN_SHARED &&
          overallBest.score >= INFERENCE_MIN_SCORE &&
          !HEDGE.test(sentence)
        ) {
          problems.push('inference_as_fact');
          matchedEventId = overallBest.unit.eventId;
          evidencePanels = overallBest.unit.panels;
          reason = reason || 'This sentence states a claim the reconstruction tagged as inferred or unknown, without hedging it.';
        }
      }

      // Unsupported number: the digit string appears nowhere in the panel
      // evidence or the reconstruction. Match on digit boundaries so "3" is not
      // satisfied by "34" or "3rd".
      const numbers = sentence.match(/\b\d+(?:[.,]\d+)?\b/g) || [];
      for (const number of numbers) {
        const escaped = number.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const present = new RegExp(`(^|[^0-9])${escaped}([^0-9]|$)`).test(evidenceText);
        if (!present) {
          problems.push('unsupported_number');
          reason = reason || `The number "${number}" does not appear in the panel evidence or the reconstruction.`;
        }
      }

      const uniqueProblems = Array.from(new Set(problems));
      const flagged = uniqueProblems.length > 0;
      const remove = flagged && options.repairTemporal === true && uniqueProblems.includes('temporal_leakage');

      sentences.push({
        sceneIndex,
        panelIndex,
        ...(sceneRefs.length > 0 ? { panelRefs: sceneRefs } : {}),
        ...(perSentence.length > 0 ? { sentencePanelRefs: perSentence } : {}),
        sentence,
        status: flagged ? 'flagged' : 'supported',
        temporalStatus,
        problems: uniqueProblems,
        reason,
        evidencePanels,
        matchedEventId
      });

      if (remove) {
        repaired += 1;
      } else {
        keptSentences.push(sentence);
      }
    }

    scene.narration = keptSentences.join(' ').trim();
  }

  // The score only reflects what is still in the final narration: a repaired
  // sentence was removed and must not count against the shipped script.
  const keptVerdicts = sentences.filter((verdict) => {
    const narration = scenes[verdict.sceneIndex]?.narration || '';
    return narration.includes(verdict.sentence);
  });
  const kept = keptVerdicts.length;
  const supported = keptVerdicts.filter((verdict) => verdict.status === 'supported').length;
  const groundingScore = kept === 0 ? 100 : Math.round((supported / kept) * 100);

  const report: ScriptVerificationReport = {
    sentences,
    flagged: sentences.filter((sentence) => sentence.status === 'flagged').length,
    temporalLeaks: sentences.filter((sentence) => sentence.problems.includes('temporal_leakage')).length,
    inferenceAsFact: sentences.filter((sentence) => sentence.problems.includes('inference_as_fact')).length,
    unsupportedNumbers: sentences.filter((sentence) => sentence.problems.includes('unsupported_number')).length,
    repaired,
    total: sentences.length,
    kept,
    supported,
    groundingScore
  };

  return {
    report,
    scenes,
    changed: repaired > 0
  };
}

const PROBLEM_LABEL: Record<VerificationProblem, string> = {
  temporal_leakage: 'narrates a later event',
  inference_as_fact: 'states an inference as fact',
  unsupported_number: 'uses a number that is not in the evidence'
};

/**
 * Turn a verification result into operator-facing warnings for Step 4's
 * existing warnings list. Only sentences that are still in the script are
 * reported; a repaired sentence was already removed and is covered by the
 * removal warning. Examples are capped so a long chapter cannot flood the list.
 */
export function verificationWarnings(
  result: ScriptVerificationResult,
  maxExamples = 6
): string[] {
  const remaining = result.report.sentences.filter((verdict) => {
    if (verdict.status !== 'flagged') return false;
    const narration = result.scenes[verdict.sceneIndex]?.narration || '';
    return narration.includes(verdict.sentence);
  });
  if (remaining.length === 0) return [];

  const warnings: string[] = [];
  const counts = new Map<VerificationProblem, number>();
  for (const verdict of remaining) {
    for (const problem of verdict.problems) {
      counts.set(problem, (counts.get(problem) || 0) + 1);
    }
  }
  const summary = Array.from(counts.entries())
    .map(([problem, count]) => `${count} ${PROBLEM_LABEL[problem]}`)
    .join('; ');
  warnings.push(`Grounding review: ${remaining.length} sentence(s) need a look — ${summary}.`);

  for (const verdict of remaining.slice(0, Math.max(0, maxExamples))) {
    const problems = verdict.problems.map((problem) => PROBLEM_LABEL[problem]).join('; ');
    const text = verdict.sentence.replace(/\s+/g, ' ').trim().slice(0, 120);
    warnings.push(`Panel ${verdict.panelIndex + 1}: ${problems} — "${text}"`);
  }
  if (remaining.length > maxExamples) {
    warnings.push(`${remaining.length - maxExamples} more flagged sentence(s) not listed.`);
  }
  return warnings;
}
