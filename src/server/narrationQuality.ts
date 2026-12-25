/**
 * Narration quality review, rewrite and silent-panel fill.
 *
 * The recap writer is instructed well, but a prompt cannot guarantee that the
 * finished script sounds like a professional YouTube narrator. This module is
 * the deterministic reviewer plus a bounded, strictly validated rewrite / fill
 * layer:
 *
 *  - `reviewNarrationQuality` scores the script on narration quality alone
 *    (repetition, image description, copied dialogue, broken sentences, stock
 *    filler, repeated openings, fragments, analysis voice). Panel accuracy is
 *    verified separately by `scriptVerification`.
 *  - `improveNarrationQuality` sends only flagged lines to a model with their
 *    neighbour lines and panel evidence, and accepts a rewrite only when it is
 *    complete, grounded, invents no name or number and is not a new caption.
 *  - `fillSilentNarration` writes a grounded story line for silent frames that
 *    the writer left without narration, using the frame's own evidence and the
 *    narration around it. It never fills printed panels intended to be silent.
 *
 * Every model call is best-effort: a provider error, bad JSON or an empty
 * answer leaves the script unchanged.
 */
import type { LLMChatFn } from './aiCharacterLearner.js';
import {
  detectAnalysisVoice,
  detectGrammarIssue,
  detectVagueNarration,
  findNearDuplicateNarration,
  findPlaceholderReference,
  hasRawLaughter,
  isBrokenNarration,
  isDescriptiveLine,
  isInstructionLine,
  isNarrationFragment,
  isSceneryCaption,
  isShoutedTranscript,
  isStagingLine,
  isThemeOnlyLine
} from './scriptDoctor.js';
import { looksLikePanelDescription } from './storyTreatment.js';
import { isPrintedSetupLine } from '../utils/printedSetup.js';
import { hasGarbledOcrToken } from '../utils/printedVoice.js';

export type QualityIssueKind =
  | 'repetition'
  | 'image_description'
  | 'dialogue_copy'
  | 'broken_sentence'
  | 'robotic_phrase'
  | 'filler'
  | 'repeated_opening'
  | 'short_fragment'
  | 'analysis_voice'
  | 'instruction'
  | 'character_placeholder'
  | 'vague_wording'
  | 'grammar'
  | 'name_consistency'
  | 'set_silent';

export type QualityIssueSeverity = 'high' | 'medium' | 'low';

export interface QualityIssue {
  panelIndex: number;
  kind: QualityIssueKind;
  severity: QualityIssueSeverity;
  detail: string;
}

export interface QualityScene {
  panelIndex: number;
  narration: string;
  ocrText?: string;
  visualDescription?: string;
  action?: string;
  characters?: string[];
  /** True when the line is the chapter's own printed setup/page text. */
  printed?: boolean;
}

export interface QualityReviewOptions {
  /** Confirmed protagonist name (full or short form), when the roster has one. */
  protagonistName?: string;
  /** All confirmed cast names the script is allowed to refer to. */
  castNames?: string[];
}

export interface QualityReview {
  /** Narration-quality score, 0-100. Panel accuracy is scored elsewhere. */
  score: number;
  issues: QualityIssue[];
  counts: Partial<Record<QualityIssueKind, number>>;
  flaggedPanels: number[];
  /** Coverage is reported separately so quality and completeness are not mixed. */
  coverage: {
    total: number;
    voiced: number;
    silent: number;
    voicedRatio: number;
  };
}

const ISSUE_WEIGHTS: Record<QualityIssueSeverity, number> = {
  high: 6,
  medium: 3,
  low: 1
};

const STOP_WORDS = new Set(
  (
    'the a an and or but if then so as while for to of in on at by with from into onto over under about after ' +
    'before again still just only very much more most some such no not nor own same too can will would could ' +
    'should may might must shall have has had do does did doing done be been being am is are was were ' +
    'his her their its him them he she they it this that these those there here who whom whose which what ' +
    'when where why how all any both each few other another than own up down out off also even ever never ' +
    'always once now away back'
  ).split(/\s+/)
);

const COMMON_CAPITALIZED = new Set(
  (
    'i earth heaven hell god gods system lord master young miss sir madam mister mr mrs ms academy guild city ' +
    'humanity mana skill skills level rank hunter hunters awakening monarch demon demons king queen prince ' +
    'princess teacher teachers student students boss father mother brother sister dad mom school class ' +
    'awakening dungeon gate gates tower world empire kingdom village'
  ).split(/\s+/)
);

const NUMBER_WORDS =
  /\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\b/gi;

const ROBOTIC_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'little did he know', re: /\blittle did (?:he|she|they|[a-z]+) (?:know|realize|realise)\b/i },
  { label: 'to his surprise', re: /\bto (?:his|her|their|its) (?:surprise|shock|amazement)\b/i },
  { label: 'at that moment', re: /\b(?:at|in) (?:that|this) (?:moment|instant)\b/i },
  { label: 'suddenly', re: /\bsuddenly\b/i },
  { label: 'without wasting any time', re: /\bwithout wasting (?:any )?time\b/i },
  { label: 'before he could even react', re: /\bbefore (?:he|she|they|[a-z]+) could even react\b/i },
  { label: 'what happened next', re: /\bwhat happened next\b/i },
  { label: "and that's when", re: /\band that(?:'s| is| was) when\b/i },
  { label: 'unbeknownst to him', re: /\bunbeknownst to (?:him|her|them)\b/i },
  { label: 'in the blink of an eye', re: /\bin the blink of an eye\b/i },
  { label: 'needless to say', re: /\bneedless to say\b/i },
  { label: 'it is worth noting', re: /\b(?:it is|it's) worth noting\b/i }
];

const FILLER_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'basically', re: /\bbasically\b/i },
  { label: 'essentially', re: /\bessentially\b/i },
  { label: 'literally', re: /\bliterally\b/i },
  { label: 'as mentioned', re: /\bas (?:mentioned|previously (?:stated|said))\b/i },
  { label: 'in other words', re: /\bin other words\b/i },
  { label: 'in conclusion', re: /\b(?:in conclusion|to sum up|at the end of the day)\b/i },
  { label: 'furthermore/moreover', re: /\b(?:furthermore|moreover)\b/i },
  { label: 'as we can see', re: /\bas (?:we|you) can see\b/i },
  { label: 'this shows that', re: /\bthis (?:shows|proves|means) that\b/i },
  { label: 'begin/start to', re: /\b(?:begins?|starts?) to\b/i }
];

const ATTRIBUTION_VERB =
  /\b(?:says?|said|asks?|asked|demands?|demanded|tells?|told|warns?|warned|calls?|called|shouts?|shouted|replies?|replied|answers?|answered|yells?|yelled|orders?|ordered|insists?|insisted|snaps?|snapped|mutters?|muttered|whispers?|whispered|adds?|added|explains?|explained|declares?|declared|claims?|claimed|admits?|admitted|taunts?|taunted|mocks?|mocked|cries|cried|roars?|roared)\b/i;

const PLANNING_LEAK =
  /\b(?:OPENS|CLOSES|GOAL|OBSTACLE|SUMMARY|REQUIRED FACTS|TARGET WORDS|PANEL EVIDENCE|SEGMENT)\b/;

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function wordCount(text: string): number {
  return normalizeText(text).split(' ').filter(Boolean).length;
}

function contentWords(text: string): Set<string> {
  const words = (text || '').toLowerCase().match(/[a-z']+/g) || [];
  return new Set(words.filter((word) => word.length >= 3 && !STOP_WORDS.has(word)));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

function splitSentences(text: string): string[] {
  return normalizeText(text)
    .split(/(?<=[.!?…])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function quotedRatio(text: string): number {
  const line = normalizeText(text);
  if (!line) return 0;
  const quoted: string[] = Array.from(line.match(/["“”][^"“”]{2,}["“”]/g) || []);
  const chars = quoted.reduce((sum: number, part: string) => sum + part.length, 0);
  return chars / line.length;
}

const FIRST_SECOND_PERSON_RE =
  /\b(?:(?:I)(?!\.e\.)(?:['’](?:m|ve|ll|d))?|me|my|mine|myself|you|your|yours|yourself|you['’](?:re|ve|ll|d)|we|our|ours|us|ourselves)\b/i;

// Unattributed spoken questions/exclamations and short imperatives.
const QUESTION_OR_EXCLAMATION_OPENER_RE =
  /^(?:ah+|oh+|huh|hah?|heh|hey|whoa|wow|ugh|argh|hmm+|tsk|damn|dammit|shoot|crap|ouch|yikes|ew+|gross|gah+|no|yes|wait|stop|shut|get|go|come|look|listen|help|leave|let|don['’]t|do not|please|what|why|how|who|where|when|are|is|do|did|can|could|will|would)\b/i;

const SHORT_IMPERATIVE_OPENER_RE =
  /^(?:wait|stop|shut|get|go|come|look|listen|help|leave|let|don['’]t|do not|please|enough|quiet|silence|give|take|tell|keep|move|run|hurry|watch|stay|put|open|close|quit|forget|calm|hold|stand|sit)\b/i;

const INTERJECTION_ONLY_RE =
  /^(?:ah+|oh+|huh|hah?|heh|hey|whoa|wow|ugh|argh|hmm+|tsk|damn|dammit|shoot|crap|ouch|yikes|ew+|gross|gah+|a+rgh+|pfft|pshh+|what|why|how|who|where|when)(?:[\s,]+(?:the|a|an|is|are|was|were|he|she|they|it|this|that|you|your|my|me|i|do|did|can|could|will|would|not|no|so|now|just|really|even|ever)\b)*[.!?…]*$/i;

/** Raw dialogue pasted into narration instead of being reported in third person. */
export function hasRawDialogueCopy(text: string): boolean {
  const line = normalizeText(text);
  if (!line) return false;
  // A line carrying an OCR garble token ("mlst", "congeratlla") was copied
  // from broken lettering, not written as narration.
  if (hasGarbledOcrToken(line)) return true;
  if (isShoutedTranscript(line)) return true;
  if (hasRawLaughter(line)) return true;
  if (INTERJECTION_ONLY_RE.test(line)) return true;
  if (quotedRatio(line) >= 0.4) return true;
  // Starts with an opening quote and has no reporting verb around it.
  if (/^["“]/.test(line) && !ATTRIBUTION_VERB.test(line)) return true;
  // A vocative + "you" with no attribution: "Fang Zhou, what do you think you're doing!"
  if (
    !ATTRIBUTION_VERB.test(line) &&
    /^[A-Z][A-Za-z'’-]+(?:\s+[A-Z][A-Za-z'’-]+)?,/.test(line) &&
    /\b(?:you|your|you're|you'll|you've)\b/i.test(line)
  ) {
    return true;
  }
  // Unattributed unquoted first/second person ("I can't believe you did this!",
  // "Why would you do that?"). Third-person narration never speaks as "I/you",
  // and a reporting verb does not make it narration: "He warns that his
  // license is gone unless you kneel" is still the bubble's voice.
  const withoutQuotes = line.replace(/["“][^"”]*["”]/g, ' ');
  if (FIRST_SECOND_PERSON_RE.test(withoutQuotes)) {
    return true;
  }
  // A bare exclamation, question or imperative with no subject and no reporting verb.
  if (
    !ATTRIBUTION_VERB.test(line) &&
    /[!?]["”']?$/.test(line) &&
    QUESTION_OR_EXCLAMATION_OPENER_RE.test(line)
  ) {
    return true;
  }
  if (
    !ATTRIBUTION_VERB.test(line) &&
    wordCount(line) <= 4 &&
    SHORT_IMPERATIVE_OPENER_RE.test(line)
  ) {
    return true;
  }
  return false;
}

function isHardArtDescription(text: string): boolean {
  return isStagingLine(text) || looksLikePanelDescription(text) || isSceneryCaption(text);
}

function leaksPlanningLabels(text: string): boolean {
  return PLANNING_LEAK.test(text) || /\b(?:this segment|this chapter|the reader|the panel|the frame|the artwork|speech bubble|we see|the camera)\b/i.test(text);
}

function extractNumbers(text: string): Set<string> {
  const out = new Set<string>();
  for (const match of (text || '').match(/\d+(?:[.,]\d+)?/g) || []) out.add(match.replace(',', '.'));
  for (const match of (text || '').match(NUMBER_WORDS) || []) out.add(match.toLowerCase());
  return out;
}

function hasUnsupportedNumbers(rewritten: string, allowedText: string): boolean {
  const allowed = extractNumbers(allowedText);
  for (const value of extractNumbers(rewritten)) {
    if (!allowed.has(value)) return true;
  }
  return false;
}

/** Returns the first capitalised name not present in the allowed context, else null. */
function properNounViolation(rewritten: string, allowedText: string): string | null {
  const allowedTokens = new Set((allowedText || '').toLowerCase().match(/[a-z'’-]+/g) || []);
  for (const sentence of splitSentences(rewritten)) {
    const tokens = sentence.split(/\s+/).filter(Boolean);
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index].replace(/^[^A-Za-z'’-]+|[^A-Za-z'’-]+$/g, '');
      if (!/^[A-Z][a-z'’-]{2,}/.test(token)) continue;
      const lower = token.toLowerCase();
      if (COMMON_CAPITALIZED.has(lower) || allowedTokens.has(lower)) continue;
      // Sentence-initial capitalisation is ordinary unless the word is a name
      // the context never mentioned. Multi-word names are caught on the
      // second token, which is not sentence-initial.
      if (index === 0) continue;
      return token;
    }
  }
  return null;
}

function sharesThread(rewritten: string, sourceText: string): boolean {
  const source = contentWords(sourceText);
  if (source.size === 0) return true;
  const words = contentWords(rewritten);
  for (const word of words) if (source.has(word)) return true;
  return false;
}

/** Articles/determiners are not an opening signature; "The ... The ..." is ordinary English. */
const OPENING_SKIP = new Set(['the', 'a', 'an', 'his', 'her', 'their', 'its', 'this', 'that', 'these', 'those']);

function openingWords(text: string): { first: string; pair: string } {
  const words = (text || '').toLowerCase().match(/[a-z'’-]+/g) || [];
  let start = 0;
  while (start < words.length - 1 && OPENING_SKIP.has(words[start])) start += 1;
  const first = words[start] || '';
  const pair = words.length >= start + 2 ? `${first} ${words[start + 1]}` : first;
  return { first, pair };
}

function addIssue(issues: QualityIssue[], issue: QualityIssue): void {
  issues.push(issue);
}

function normalizeNameKey(value: string): string {
  return (value || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function canonicalNameForms(name: string): string[] {
  const key = normalizeNameKey(name);
  if (!key) return [];
  const forms = new Set<string>([key]);
  const tokens = key.split(' ').filter(Boolean);
  if (tokens.length > 1) {
    if (tokens[0].length >= 3) forms.add(tokens[0]);
    if (tokens[tokens.length - 1].length >= 3) forms.add(tokens[tokens.length - 1]);
  }
  return Array.from(forms);
}

function textHasNameForm(textKey: string, forms: string[]): boolean {
  const tokens = textKey.split(' ').filter(Boolean);
  if (tokens.length === 0) return false;
  for (const form of forms) {
    const f = form.split(' ').filter(Boolean);
    if (f.length === 0 || f.length > tokens.length) continue;
    for (let i = 0; i <= tokens.length - f.length; i += 1) {
      let ok = true;
      for (let j = 0; j < f.length; j += 1) {
        if (tokens[i + j] !== f[j]) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
  }
  return false;
}

interface NameConsistencyContext {
  protagonistForms: string[];
  supporting: Array<{ name: string; forms: string[] }>;
}

const ROLE_OR_GROUP_NAME_RE =
  /\b(?:students?|classmates?|bullies|guards?|teachers?|group|forces|mob|crowd|people|officials?|bystanders?|rivals?|leads?|figure|person)\b/i;

function buildNameConsistencyContext(options: QualityReviewOptions | undefined): NameConsistencyContext | null {
  const protagonistForms = canonicalNameForms(options?.protagonistName || '');
  const protagonistSet = new Set(protagonistForms);
  const supporting: Array<{ name: string; forms: string[] }> = [];
  for (const raw of options?.castNames || []) {
    const clean = (raw || '').trim();
    if (!clean || /^the\b/i.test(clean)) continue;
    if (ROLE_OR_GROUP_NAME_RE.test(clean)) continue;
    const forms = canonicalNameForms(clean);
    if (forms.length === 0) continue;
    // Skip the protagonist's own name and any short/full form of it.
    if (protagonistForms.length > 0 && forms.some((form) => protagonistSet.has(form))) continue;
    supporting.push({ name: clean, forms });
  }
  if (protagonistForms.length === 0 && supporting.length === 0) return null;
  return { protagonistForms, supporting };
}

/**
 * Advisory identity check: a supporting character's name opens a line even
 * though that panel's own evidence never mentions them, and the next line
 * immediately continues with a lead pronoun ("Sojeong sits on the steps. She
 * rests her head..."). That is the shape of a swapped protagonist name and
 * deserves an editor rewrite; the rewrite validator does not hard-reject it.
 */
function detectNameConsistencyIssue(
  text: string,
  nextText: string,
  evidence: string,
  context: NameConsistencyContext | null
): string | null {
  if (!context || context.supporting.length === 0) return null;
  const textKey = normalizeNameKey(text);
  if (!textKey) return null;
  const openingWords = textKey.split(' ').slice(0, 6).join(' ');
  const evidenceKey = normalizeNameKey(evidence);
  const nextTrimmed = (nextText || '').trim();
  const nextFollowsLead =
    /^(?:He|She|His|Her|Him|They|Them|Their)\b/.test(nextTrimmed) ||
    (context.protagonistForms.length > 0 &&
      textHasNameForm(normalizeNameKey(nextTrimmed).split(' ').slice(0, 6).join(' '), context.protagonistForms));
  if (!nextFollowsLead) return null;
  for (const person of context.supporting) {
    const startsWithName = person.forms.some((form) => openingWords === form || openingWords.startsWith(`${form} `));
    if (!startsWithName) continue;
    if (textHasNameForm(evidenceKey, person.forms)) continue;
    return person.name;
  }
  return null;
}

/**
 * Deterministic review of narration quality. It does not look at whether the
 * line is accurate to the panel — that is the grounding / verification pass.
 */
export function reviewNarrationQuality(
  scenes: QualityScene[],
  options: QualityReviewOptions = {}
): QualityReview {
  const issues: QualityIssue[] = [];
  const previousNarrations: string[] = [];
  const phraseCounts = new Map<string, number>();
  const pairCounts = new Map<string, number>();
  const firstWordCounts = new Map<string, number>();
  const nameContext = buildNameConsistencyContext(options);
  let previousFirstWord = '';
  let voiced = 0;
  let silent = 0;

  const nearestVoicedNarration = (startIndex: number, direction: -1 | 1): string => {
    for (let i = startIndex + direction; i >= 0 && i < scenes.length; i += direction) {
      const text = normalizeText(scenes[i]?.narration);
      if (text) return text;
    }
    return '';
  };

  scenes.forEach((scene, index) => {
    const text = normalizeText(scene.narration);
    if (!text) {
      silent += 1;
      return;
    }
    voiced += 1;

    const duplicate = findNearDuplicateNarration(text, previousNarrations, 5);
    if (duplicate) {
      addIssue(issues, {
        panelIndex: scene.panelIndex,
        kind: 'repetition',
        severity: 'high',
        detail: 'Repeats the same information as a nearby line.'
      });
    }
    previousNarrations.push(text);
    if (previousNarrations.length > 12) previousNarrations.shift();

    const opening = openingWords(text);
    const pairSeen = pairCounts.get(opening.pair) || 0;
    const firstSeen = firstWordCounts.get(opening.first) || 0;
    if (opening.first && previousFirstWord && opening.first === previousFirstWord) {
      addIssue(issues, {
        panelIndex: scene.panelIndex,
        kind: 'repeated_opening',
        severity: 'medium',
        detail: `Opens with the same word as the previous line ("${opening.first}").`
      });
    } else if (opening.pair && pairSeen >= 2) {
      addIssue(issues, {
        panelIndex: scene.panelIndex,
        kind: 'repeated_opening',
        severity: 'medium',
        detail: `Opening phrase used ${pairSeen + 1} times ("${opening.pair}").`
      });
    } else if (opening.first && firstSeen >= 4) {
      addIssue(issues, {
        panelIndex: scene.panelIndex,
        kind: 'repeated_opening',
        severity: 'low',
        detail: `Line opens on "${opening.first}" for the ${firstSeen + 1}th time.`
      });
    }
    if (opening.pair) pairCounts.set(opening.pair, pairSeen + 1);
    if (opening.first) firstWordCounts.set(opening.first, firstSeen + 1);
    previousFirstWord = opening.first || previousFirstWord;

    // The chapter's own printed setup is not the writer's prose, so only
    // repetition applies to it.
    if (scene.printed || isPrintedSetupLine(text)) return;

    const placeholder = findPlaceholderReference(text);
    if (placeholder) {
      addIssue(issues, {
        panelIndex: scene.panelIndex,
        kind: 'character_placeholder',
        severity: 'high',
        detail: `Uses the generic placeholder "${placeholder}" instead of a grounded name or role.`
      });
    }

    const vague = detectVagueNarration(text);
    if (vague) {
      addIssue(issues, {
        panelIndex: scene.panelIndex,
        kind: 'vague_wording',
        severity: 'medium',
        detail: `Vague abstract phrasing ("${vague}") instead of concrete story action.`
      });
    }

    if (detectGrammarIssue(text)) {
      addIssue(issues, {
        panelIndex: scene.panelIndex,
        kind: 'grammar',
        severity: 'medium',
        detail: 'Grammar error in the narration sentence.'
      });
    }

    if (nameContext) {
      const evidence = [scene.ocrText || '', scene.visualDescription || '', scene.action || ''].join(' ');
      const swappedName = detectNameConsistencyIssue(
        text,
        nearestVoicedNarration(index, 1),
        evidence,
        nameContext
      );
      if (swappedName) {
        addIssue(issues, {
          panelIndex: scene.panelIndex,
          kind: 'name_consistency',
          severity: 'medium',
          detail: `Possible identity swap: names "${swappedName}" although this panel's evidence does not mention them and the next line continues with the lead.`
        });
      }
    }

    const staged = isStagingLine(text) || looksLikePanelDescription(text) || isSceneryCaption(text);
    if (staged) {
      addIssue(issues, {
        panelIndex: scene.panelIndex,
        kind: 'image_description',
        severity: 'high',
        detail: 'Describes the artwork or framing instead of the story.'
      });
    } else if (isDescriptiveLine(text)) {
      addIssue(issues, {
        panelIndex: scene.panelIndex,
        kind: 'image_description',
        severity: 'medium',
        detail: 'Reads as a pose or expression caption rather than story narration.'
      });
    }

    if (hasRawDialogueCopy(text)) {
      addIssue(issues, {
        panelIndex: scene.panelIndex,
        kind: 'dialogue_copy',
        severity: 'high',
        detail: 'Pastes dialogue or lettering instead of narrating who said it and what it means.'
      });
    }

    if (detectAnalysisVoice(text)) {
      addIssue(issues, {
        panelIndex: scene.panelIndex,
        kind: 'analysis_voice',
        severity: 'high',
        detail: 'Reads like script analysis instead of story narration.'
      });
    }

    if (isInstructionLine(text)) {
      addIssue(issues, {
        panelIndex: scene.panelIndex,
        kind: 'instruction',
        severity: 'high',
        detail: 'Reads like a game instruction or quest line.'
      });
    }

    // A complete but very short line ("He runs.") is a fragment, not a broken
    // sentence; the hard sentence gate still treats under-three-word lines as
    // unsalvageable.
    const totalWords = wordCount(text);
    const tinyCompleteLine = totalWords < 3 && !isShoutedTranscript(text);
    if (isBrokenNarration(text) && !tinyCompleteLine) {
      addIssue(issues, {
        panelIndex: scene.panelIndex,
        kind: 'broken_sentence',
        severity: 'high',
        detail: 'Incomplete or grammatically broken sentence.'
      });
    } else if (isNarrationFragment(text) || totalWords < 4) {
      addIssue(issues, {
        panelIndex: scene.panelIndex,
        kind: 'short_fragment',
        severity: 'low',
        detail: 'Too short to stand as a complete narration thought.'
      });
    }

    for (const pattern of ROBOTIC_PATTERNS) {
      if (!pattern.re.test(text)) continue;
      const seen = (phraseCounts.get(pattern.label) || 0) + 1;
      phraseCounts.set(pattern.label, seen);
      if (seen > 1) {
        addIssue(issues, {
          panelIndex: scene.panelIndex,
          kind: 'robotic_phrase',
          severity: 'medium',
          detail: `Stock recap phrase repeated: "${pattern.label}".`
        });
      }
    }
    for (const pattern of FILLER_PATTERNS) {
      if (!pattern.re.test(text)) continue;
      addIssue(issues, {
        panelIndex: scene.panelIndex,
        kind: 'filler',
        severity: 'medium',
        detail: `Filler that does not advance the story: "${pattern.label}".`
      });
    }
  });

  const counts: Partial<Record<QualityIssueKind, number>> = {};
  let penalty = 0;
  for (const issue of issues) {
    counts[issue.kind] = (counts[issue.kind] || 0) + 1;
    penalty += ISSUE_WEIGHTS[issue.severity];
  }

  // Density, not raw weight: a 40-line script with two weak lines should not
  // score the same as a 4-line script with two weak lines, and a long script
  // should still show progress instead of saturating at 0. In a 40-line script
  // one medium issue costs ~1.5 points; in a 4-line script a high issue costs 30.
  const density = voiced > 0 ? (20 * penalty) / voiced : 0;
  const score = Math.max(0, Math.min(100, Math.round(100 - density)));
  const flaggedPanels = Array.from(new Set(issues.map((issue) => issue.panelIndex)));
  return {
    score,
    issues,
    counts,
    flaggedPanels,
    coverage: {
      total: scenes.length,
      voiced,
      silent,
      voicedRatio: scenes.length ? voiced / scenes.length : 0
    }
  };
}

// ---------------------------------------------------------------------------
// Bounded rewrite pass
// ---------------------------------------------------------------------------

const QUALITY_SYSTEM_PROMPT = `You are a senior story editor for a YouTube manhwa recap. Rewrite ONLY the flagged narration lines so the recap sounds like a professional human narrator telling one continuous third-person story, not an AI describing comic panels.

RULES FOR EVERY REWRITE:
- Keep the exact story beat and meaning. Never add or remove an event, ability, relationship, motive or outcome.
- Never invent a name, number, place or time. Use only names and facts present in the line, its panel evidence, the cast list or its neighbour lines.
- CHARACTER TRACKING: use the established cast names exactly as given. Check the panel evidence to see who actually acts, speaks or reacts. Never swap one character's name onto another person, never give one person two different names and never assume two people are the same person.
- Never write "the figure", "the person", "the protagonist", "the individual", "the character", "the lead" or "the one in ...". Name the character or use their grounded role ("the guard", "the teacher") or a pronoun.
- Write natural, conversational third-person present tense. Complete grammatical sentences, 1-2 sentences, at most 40 words. Vary sentence openings. No dangling clauses, no dropped words and no missing possessives ("classmates' cruel whispers").
- Never begin a sentence with an unexplained "Then", "And", "So" or "When"; a connector must join a complete clause that follows from the previous line. Fix punctuation and capitalization.
- Describe only actions supported by the panel evidence. Never invent physical actions, dialogue, emotions or relationships, and never turn a camera transition (zoom, cut, angle change, repeated pose) into a story event. When the evidence is unclear, stay with what is certain.
- Convert dialogue into narration: say who speaks, who they address and what the line means. Do not paste speech bubbles, all-caps shouting, quoted conversations, raw laughter ("hahaha") or unquoted first/second-person dialogue ("I can't believe you...").
- Do not describe the artwork, pose, expression, framing or camera. Explain intent, reaction, cause, consequence or stakes instead. A character reaction must tell the audience why it matters.
- Be concrete. Never use vague filler such as "the reality sinks in", "the resolve cracks", "the confrontation lands", "the quiet settles around her", "tension is palpable", "a wave of emotion", "the air is thick with" or "eyes speak volumes". Say what visibly happens and what it changes.
- Do not repeat or restate a line from the previous five panels; narrate the next development instead.
- Remove stock filler ("little did he know", "suddenly", "at that moment", "without wasting any time", "basically", "essentially") and repeated sentence openings.
- No planning notes, headings, labels or meta commentary.
- Read the surrounding lines consecutively before returning; fix any character inconsistency, repeated beat, abrupt transition or unnatural phrase.
- If a line cannot be improved without inventing something, return its original text unchanged.

Return JSON only, no markdown:
{"rewrites":[{"panel":12,"original":"the exact current line","rewritten":"the improved line"}]}`;

const FILL_SYSTEM_PROMPT = `You write the missing narration for silent frames in a YouTube manhwa recap so no story beat is left silent. You are a professional narrator telling one continuous third-person present-tense story.

RULES FOR EVERY FRAME:
- Write ONE natural, complete sentence of story narration, at most 32 words, grounded ONLY in that frame's evidence and the narration around it. Never begin with an unexplained "Then", "And", "So" or "When"; use a complete sentence with its subject. Fix punctuation and capitalization.
- Say what happens and why it matters: intent, reaction, cause, consequence or stakes. Do not describe the artwork, pose, framing or camera.
- Describe only actions supported by the frame's evidence (visual, action, printed text, characters). Never invent physical actions, dialogue, emotions or relationships, and never treat a camera transition (zoom, cut, angle change, repeated pose) as a story event. When the frame is unclear, state only what is certain or return an empty string.
- CHARACTER TRACKING: use only the established cast names exactly as listed. Never describe anyone as "the figure", "the person", "the protagonist" or "the one in ...". Never swap one character's name onto another or invent a relationship.
- Be concrete and grammatical. No vague phrases like "the reality sinks in", "the resolve cracks", "the confrontation lands", "the quiet settles", "tension is palpable" or "a wave of emotion"; no dangling clauses or missing possessives.
- Convert any printed dialogue into third-person narration (who says it and what it means). Never paste a bubble transcript, all-caps shouting, raw laughter ("hahaha") or unquoted first/second-person dialogue ("I...", "you...").
- Use only names already established in the cast, evidence or neighbour lines. Never invent a name, event, ability, number or relationship.
- Do not repeat or restate information a neighbour line already told — including the previous five lines.
- Do not begin with "Meanwhile" or "Suddenly" unless the evidence makes it unavoidable.
- Read the neighbouring lines consecutively before returning; keep names, tense and continuity consistent.
- If the frame truly has no story content, return an empty string for it.

Return JSON only, no markdown:
{"lines":[{"panel":12,"text":"the narration sentence"}]}`;

function parseJsonLoose(raw: string | null): any | null {
  if (!raw) return null;
  const text = raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const first = text.indexOf('{');
    const last = text.lastIndexOf('}');
    if (first >= 0 && last > first) {
      try {
        return JSON.parse(text.slice(first, last + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function evidenceText(scene: QualityScene): string {
  return normalizeText(
    [
      scene.ocrText || '',
      scene.visualDescription || '',
      scene.action || '',
      ...(scene.characters || [])
    ].join(' ')
  );
}

interface RewriteTarget {
  sceneIndex: number;
  scene: QualityScene;
  narration: string;
  evidence: string;
  before: string;
  after: string;
  kinds: QualityIssueKind[];
}

function issueLabel(kind: QualityIssueKind): string {
  switch (kind) {
    case 'image_description':
      return 'image description / pose caption';
    case 'dialogue_copy':
      return 'copied dialogue';
    case 'broken_sentence':
      return 'broken sentence';
    case 'robotic_phrase':
      return 'stock robotic phrase';
    case 'repeated_opening':
      return 'repeated sentence opening';
    case 'filler':
      return 'filler wording';
    case 'repetition':
      return 'repeats a nearby line';
    case 'short_fragment':
      return 'short fragment';
    case 'analysis_voice':
      return 'analysis voice';
    case 'instruction':
      return 'instruction / quest line';
    case 'character_placeholder':
      return 'generic character placeholder';
    case 'vague_wording':
      return 'vague abstract wording';
    case 'grammar':
      return 'grammar error';
    case 'name_consistency':
      return 'possible character identity / name swap';
    default:
      return kind;
  }
}

function normalizeRewrite(raw: unknown): string {
  let text = normalizeText(raw);
  if (!text) return '';
  if (text.length > 480) return '';
  if (!/[.!?…]["'”’]?$/.test(text)) text += '.';
  if (/^[a-z]/.test(text)) text = text[0].toUpperCase() + text.slice(1);
  return text;
}

type ValidationResult = { text: string | null; reason: string };

function reject(reason: string): ValidationResult {
  return { text: null, reason };
}

function bumpReason(counts: Record<string, number>, reason: string): void {
  const key = reason || 'unknown';
  counts[key] = (counts[key] || 0) + 1;
}

function validateRewritten(
  raw: unknown,
  target: RewriteTarget,
  allowedText: string,
  previousLines: string[] = []
): ValidationResult {
  const rewritten = normalizeRewrite(raw);
  if (!rewritten) return reject('empty');
  if (rewritten === target.narration) return reject('unchanged');

  const totalWords = wordCount(rewritten);
  if (totalWords < 4 || totalWords > 48) return reject('word_count');
  const sentences = splitSentences(rewritten);
  if (sentences.length < 1 || sentences.length > 3) return reject('sentence_count');
  if (sentences.some((sentence) => wordCount(sentence) < 3)) return reject('short_sentence');

  if (isShoutedTranscript(rewritten)) return reject('shout');
  if (isBrokenNarration(rewritten) || isNarrationFragment(rewritten)) return reject('broken');
  if (detectAnalysisVoice(rewritten) || isInstructionLine(rewritten)) return reject('analysis');
  if (leaksPlanningLabels(rewritten)) return reject('planning_leak');
  if (isThemeOnlyLine(rewritten)) return reject('theme_only');
  if (findPlaceholderReference(rewritten)) return reject('placeholder');
  if (detectVagueNarration(rewritten)) return reject('vague_wording');
  if (detectGrammarIssue(rewritten)) return reject('grammar');
  if (isHardArtDescription(rewritten)) return reject('art_description');
  if (target.kinds.includes('image_description') && isDescriptiveLine(rewritten)) {
    return reject('still_descriptive');
  }
  if (hasRawDialogueCopy(rewritten)) return reject('dialogue_copy');
  if (hasUnsupportedNumbers(rewritten, allowedText)) return reject('invented_number');
  if (properNounViolation(rewritten, allowedText)) return reject('invented_name');
  if (!sharesThread(rewritten, `${target.narration} ${target.evidence} ${target.before} ${target.after}`)) {
    return reject('off_thread');
  }
  if (findNearDuplicateNarration(rewritten, previousLines, 5)) return reject('duplicate');
  if (jaccard(contentWords(rewritten), contentWords(target.narration)) >= 0.85) {
    return reject('too_similar');
  }

  return { text: rewritten, reason: '' };
}

export interface ImproveQualityParams {
  scenes: QualityScene[];
  chat: LLMChatFn;
  castNames?: string[];
  /** Confirmed protagonist name, used for advisory identity-swap checks. */
  protagonistName?: string;
  chapterContext?: string;
  /** Maximum flagged lines sent for a rewrite across the whole chapter. */
  maxTargets?: number;
  /** Lines per model call. */
  batchSize?: number;
}

export interface ImproveQualityResult {
  scenes: QualityScene[];
  reviewBefore: QualityReview;
  reviewAfter: QualityReview;
  requested: number;
  rewritten: number;
  rejected: number;
  /** Validator reasons, so a run's rejects are diagnosable without a debugger. */
  rejectionReasons: Record<string, number>;
  changedPanels: number[];
}

const SEVERITY_RANK: Record<QualityIssueSeverity, number> = { high: 3, medium: 2, low: 1 };

/**
 * Rewrites flagged lines once, in bounded batches. Accepted rewrites are
 * applied to a copy of the scenes; rejected proposals leave the original line.
 */
export async function improveNarrationQuality(
  params: ImproveQualityParams
): Promise<ImproveQualityResult> {
  const scenes = params.scenes.map((scene) => ({ ...scene }));
  const reviewOptions: QualityReviewOptions = {
    protagonistName: params.protagonistName,
    castNames: params.castNames
  };
  const reviewBefore = reviewNarrationQuality(scenes, reviewOptions);
  const maxTargets = Math.max(0, params.maxTargets ?? 24);
  const batchSize = Math.max(1, params.batchSize ?? 8);
  const chaptersContext = normalizeText(params.chapterContext || '');
  const cast = (params.castNames || []).map((name) => name.trim()).filter(Boolean);

  if (maxTargets === 0 || !params.chat) {
    return {
      scenes,
      reviewBefore,
      reviewAfter: reviewBefore,
      requested: 0,
      rewritten: 0,
      rejected: 0,
      rejectionReasons: {},
      changedPanels: []
    };
  }

  const byPanel = new Map<number, { kinds: Set<QualityIssueKind>; rank: number }>();
  for (const issue of reviewBefore.issues) {
    if (issue.severity === 'low') continue;
    const entry = byPanel.get(issue.panelIndex) || { kinds: new Set<QualityIssueKind>(), rank: 0 };
    entry.kinds.add(issue.kind);
    entry.rank = Math.max(entry.rank, SEVERITY_RANK[issue.severity]);
    byPanel.set(issue.panelIndex, entry);
  }

  const nonEmpty = scenes.map((scene, index) => ({ scene, index })).filter(({ scene }) => normalizeText(scene.narration) && !scene.printed);
  const nonEmptyIndexByPanel = new Map<number, number>();
  nonEmpty.forEach(({ scene }, order) => nonEmptyIndexByPanel.set(scene.panelIndex, order));

  const targets: RewriteTarget[] = [];
  for (const { scene } of nonEmpty) {
    const entry = byPanel.get(scene.panelIndex);
    if (!entry) continue;
    // The chapter's printed setup line is the page's own narrator, never rewritten.
    if (isPrintedSetupLine(scene.narration)) continue;
    const order = nonEmptyIndexByPanel.get(scene.panelIndex) ?? 0;
    targets.push({
      sceneIndex: scenes.findIndex((candidate) => candidate.panelIndex === scene.panelIndex),
      scene,
      narration: normalizeText(scene.narration),
      evidence: evidenceText(scene).slice(0, 420),
      before: order > 0 ? normalizeText(nonEmpty[order - 1].scene.narration) : '',
      after: order + 1 < nonEmpty.length ? normalizeText(nonEmpty[order + 1].scene.narration) : '',
      kinds: Array.from(entry.kinds)
    });
  }

  targets.sort((a, b) => {
    const rankA = byPanel.get(a.scene.panelIndex)?.rank || 0;
    const rankB = byPanel.get(b.scene.panelIndex)?.rank || 0;
    return rankB - rankA || a.scene.panelIndex - b.scene.panelIndex;
  });
  const selected = targets.slice(0, maxTargets);

  let rewrittenCount = 0;
  let rejected = 0;
  const rejectionReasons: Record<string, number> = {};
  const changedPanels: number[] = [];

  for (let start = 0; start < selected.length; start += batchSize) {
    const batch = selected.slice(start, start + batchSize);
    const targetBlock = batch
      .map((target) => {
        const lines = [
          `PANEL ${target.scene.panelIndex} — problems: ${target.kinds.map(issueLabel).join(', ')}`,
          `  CURRENT: ${target.narration}`,
          target.evidence ? `  PANEL EVIDENCE: ${target.evidence}` : '',
          target.before ? `  PREVIOUS LINE: ${target.before}` : '',
          target.after ? `  NEXT LINE: ${target.after}` : ''
        ];
        return lines.filter(Boolean).join('\n');
      })
      .join('\n\n');
    const protagonist = (params.protagonistName || '').trim();
    const joinedContext = [
      chaptersContext ? `CHAPTER CONTEXT:\n${chaptersContext}` : '',
      protagonist ? `PROTAGONIST (the lead; keep this identity consistent): ${protagonist}` : '',
      cast.length ? `CAST (use these names exactly; invent no others):\n${cast.join(', ')}` : '',
      `LINES TO REWRITE:\n${targetBlock}`,
      'Return JSON only: {"rewrites":[{"panel":<number>,"original":"<CURRENT line>","rewritten":"<improved line>"}]}'
    ]
      .filter(Boolean)
      .join('\n\n');

    let raw: string | null = null;
    try {
      raw = await params.chat([
        { role: 'system', content: QUALITY_SYSTEM_PROMPT },
        { role: 'user', content: joinedContext }
      ]);
    } catch {
      raw = null;
    }
    const parsed = parseJsonLoose(raw);
    const proposals: any[] = Array.isArray(parsed?.rewrites)
      ? parsed.rewrites
      : Array.isArray(parsed?.lines)
        ? parsed.lines.map((line: any) => ({
            panel: line?.panel ?? line?.panel_index ?? line?.panelIndex,
            original: line?.original,
            rewritten: line?.rewritten ?? line?.text
          }))
        : [];

    for (const target of batch) {
      const matches = proposals.filter((proposal) => {
        const panelRaw = proposal?.panel ?? proposal?.panel_index ?? proposal?.panelIndex;
        const panel = typeof panelRaw === 'number' ? Math.trunc(panelRaw) : Number.parseInt(String(panelRaw), 10);
        return Number.isFinite(panel) && panel === target.scene.panelIndex;
      });
      if (matches.length === 0) {
        rejected += 1;
        bumpReason(rejectionReasons, 'missing');
        continue;
      }
      const proposal = matches[0];
      const original = normalizeText(proposal?.original);
      // `original` is optional in some model replies, but when provided it must
      // quote the line we asked to rewrite.
      if (original && original !== target.narration) {
        rejected += 1;
        bumpReason(rejectionReasons, 'original_mismatch');
        continue;
      }
      const allowedText = [
        target.narration,
        target.evidence,
        target.before,
        target.after,
        chaptersContext,
        ...cast
      ].join(' ');
      // Validate a rewrite against earlier scenes only: a rewrite must not
      // restate a line already told, but is never compared against its own
      // original target line or lines that have not been narrated yet.
      const previousLines = scenes
        .slice(0, Math.max(0, target.sceneIndex))
        .map((scene) => normalizeText(scene.narration))
        .filter(Boolean);
      const accepted = validateRewritten(proposal?.rewritten, target, allowedText, previousLines);
      if (!accepted.text) {
        rejected += 1;
        bumpReason(rejectionReasons, accepted.reason);
        continue;
      }
      const scene = scenes[target.sceneIndex];
      if (scene) scene.narration = accepted.text;
      rewrittenCount += 1;
      changedPanels.push(target.scene.panelIndex);
    }
  }

  const reviewAfter = reviewNarrationQuality(scenes, reviewOptions);
  return {
    scenes,
    reviewBefore,
    reviewAfter,
    requested: selected.length,
    rewritten: rewrittenCount,
    rejected,
    rejectionReasons,
    changedPanels
  };
}

// ---------------------------------------------------------------------------
// Silent-panel fill
// ---------------------------------------------------------------------------

export interface FillSilentParams {
  scenes: QualityScene[];
  chat: LLMChatFn;
  castNames?: string[];
  /** Confirmed protagonist name, so silent-frame lines keep the lead's identity. */
  protagonistName?: string;
  chapterContext?: string;
  /** Maximum silent frames filled in this pass. */
  maxLines?: number;
  /** Frames per model call. */
  batchSize?: number;
}

export interface FillSilentResult {
  scenes: QualityScene[];
  requested: number;
  filled: number;
  rejected: number;
  /** Validator reasons, so a run's rejects are diagnosable without a debugger. */
  rejectionReasons: Record<string, number>;
  filledPanels: number[];
}

function normalizeFillLine(raw: unknown): string {
  let text = normalizeText(raw);
  if (!text) return '';
  if (text.length > 360) return '';
  if (!/[.!?…]["'”’]?$/.test(text)) text += '.';
  if (/^[a-z]/.test(text)) text = text[0].toUpperCase() + text.slice(1);
  return text;
}

function validateFilledLine(
  raw: unknown,
  scene: QualityScene,
  evidence: string,
  neighbours: string[],
  allowedText: string,
  usedLines: string[]
): ValidationResult {
  const line = normalizeFillLine(raw);
  if (!line) return reject('empty');
  const words = wordCount(line);
  if (words < 4 || words > 38) return reject('word_count');
  const sentences = splitSentences(line);
  if (sentences.length !== 1) return reject('sentence_count');

  if (isShoutedTranscript(line)) return reject('shout');
  if (isBrokenNarration(line) || isNarrationFragment(line)) return reject('broken');
  if (detectAnalysisVoice(line) || isInstructionLine(line)) return reject('analysis');
  if (leaksPlanningLabels(line)) return reject('planning_leak');
  if (isThemeOnlyLine(line)) return reject('theme_only');
  if (findPlaceholderReference(line)) return reject('placeholder');
  if (detectVagueNarration(line)) return reject('vague_wording');
  if (detectGrammarIssue(line)) return reject('grammar');
  if (isHardArtDescription(line)) return reject('art_description');
  if (isDescriptiveLine(line)) return reject('descriptive');
  if (hasRawDialogueCopy(line)) return reject('dialogue_copy');
  if (/^(?:Meanwhile|Suddenly)\b/.test(line)) return reject('transition_opener');
  if (hasUnsupportedNumbers(line, allowedText)) return reject('invented_number');
  if (properNounViolation(line, allowedText)) return reject('invented_name');

  // Grounded in this frame: a content word from its evidence, or a named
  // character present in the frame.
  const lower = line.toLowerCase();
  const nameHit = (scene.characters || []).some((name) => {
    const normalized = name.trim().toLowerCase();
    return normalized.length >= 2 && lower.includes(normalized);
  });
  if (!nameHit && !sharesThread(line, evidence)) return reject('ungrounded');

  const lineWords = contentWords(line);
  for (const other of [...neighbours, ...usedLines]) {
    if (!normalizeText(other)) continue;
    const otherWords = contentWords(other);
    if (jaccard(lineWords, otherWords) >= 0.5) return reject('duplicate');
    // A short neighbour ("The crowd erupts.") must not be restated with extra
    // decoration: if every content word of that neighbour is reused, the fill
    // is saying what the neighbour already said.
    if (otherWords.size > 0 && otherWords.size <= 3) {
      let shared = 0;
      for (const word of otherWords) if (lineWords.has(word)) shared += 1;
      if (shared === otherWords.size) return reject('duplicate');
    }
  }
  if (findNearDuplicateNarration(line, [...neighbours, ...usedLines], 5)) return reject('duplicate');
  return { text: line, reason: '' };
}

function hasFrameEvidence(scene: QualityScene): boolean {
  if (normalizeText(scene.visualDescription) || normalizeText(scene.action) || normalizeText(scene.ocrText)) {
    return true;
  }
  return (scene.characters || []).some((name) => normalizeText(name).length > 0);
}

/**
 * Writes grounded narration for silent frames. Printed panels are never filled
 * here (the printed-text pass owns them), and a frame the model judges to have
 * no story content stays silent.
 */
export async function fillSilentNarration(
  params: FillSilentParams
): Promise<FillSilentResult> {
  const scenes = params.scenes.map((scene) => ({ ...scene }));
  const maxLines = Math.max(0, params.maxLines ?? params.scenes.length);
  const batchSize = Math.max(1, params.batchSize ?? 8);
  const chaptersContext = normalizeText(params.chapterContext || '');
  const cast = (params.castNames || []).map((name) => name.trim()).filter(Boolean);
  const protagonist = (params.protagonistName || '').trim();
  const usedLines: string[] = [];
  const filledPanels: number[] = [];
  const rejectionReasons: Record<string, number> = {};
  let requested = 0;
  let rejected = 0;

  if (maxLines === 0 || !params.chat) {
    return { scenes, requested, filled: 0, rejected, rejectionReasons, filledPanels };
  }

  const targets = scenes
    .map((scene, index) => ({ scene, index }))
    .filter(({ scene }) => !normalizeText(scene.narration) && !scene.printed && hasFrameEvidence(scene));
  // maxLines is a hard budget for this pass: never ask the model about more
  // silent frames than we are willing to fill.
  const pending = targets.slice(0, maxLines);
  requested = pending.length;

  const nearestLine = (startIndex: number, direction: -1 | 1): string => {
    for (let i = startIndex + direction; i >= 0 && i < scenes.length; i += direction) {
      const text = normalizeText(scenes[i].narration);
      if (text) return text;
    }
    return '';
  };

  for (let start = 0; start < pending.length; start += batchSize) {
    const batch = pending.slice(start, start + batchSize);
    const block = batch
      .map(({ scene, index }) => {
        const before = nearestLine(index, -1);
        const after = nearestLine(index, 1);
        return [
          `PANEL ${scene.panelIndex}`,
          `  VISUAL: ${normalizeText(scene.visualDescription || '(none)').slice(0, 280)}`,
          scene.action ? `  ACTION: ${normalizeText(scene.action).slice(0, 200)}` : '',
          scene.ocrText ? `  PRINTED: ${normalizeText(scene.ocrText).slice(0, 220)}` : '',
          scene.characters && scene.characters.length ? `  CHARACTERS: ${scene.characters.join(', ')}` : '',
          before ? `  PREVIOUS NARRATION: ${before}` : '',
          after ? `  NEXT NARRATION: ${after}` : ''
        ]
          .filter(Boolean)
          .join('\n');
      })
      .join('\n\n');
    const prompt = [
      chaptersContext ? `CHAPTER CONTEXT:\n${chaptersContext}` : '',
      protagonist ? `PROTAGONIST (the lead; keep this identity consistent): ${protagonist}` : '',
      cast.length ? `CAST (use these names exactly; invent no others):\n${cast.join(', ')}` : '',
      `SILENT FRAMES TO NARRATE:\n${block}`,
      'Return exactly one JSON entry for every listed panel. For any panel with action, dialogue, a character decision, consequence, or a new fact, write one grounded sentence. Empty text is allowed only when the evidence truly contains no story beat.'
    ]
      .filter(Boolean)
      .join('\n\n');

    let raw: string | null = null;
    try {
      raw = await params.chat([
        { role: 'system', content: FILL_SYSTEM_PROMPT },
        { role: 'user', content: prompt }
      ]);
    } catch {
      raw = null;
    }
    const parsed = parseJsonLoose(raw);
    const proposals: any[] = Array.isArray(parsed?.lines)
      ? parsed.lines
      : Array.isArray(parsed?.panels)
        ? parsed.panels
        : [];

    for (const { scene, index } of batch) {
      const matches = proposals.filter((proposal) => {
        const panelRaw = proposal?.panel ?? proposal?.panel_index ?? proposal?.panelIndex;
        const panel = typeof panelRaw === 'number' ? Math.trunc(panelRaw) : Number.parseInt(String(panelRaw), 10);
        return Number.isFinite(panel) && panel === scene.panelIndex;
      });
      if (matches.length === 0) {
        rejected += 1;
        bumpReason(rejectionReasons, 'missing');
        continue;
      }
      const evidence = evidenceText(scene);
      const neighbours = [nearestLine(index, -1), nearestLine(index, 1)].filter(Boolean);
      const allowedText = [
        evidence,
        ...neighbours,
        chaptersContext,
        ...cast
      ].join(' ');
      // A model sometimes returns more than one candidate for a frame. Take the
      // first valid one; count every rejected candidate so the log shows how
      // much of the model's output the validator refused.
      for (const proposal of matches) {
        const rawText = proposal?.text ?? proposal?.narration ?? proposal?.line;
        if (rawText === '' || rawText === null || rawText === undefined) {
          // An empty model proposal is not enough to mark an evidence-bearing
          // panel as an intentional hold. It remains unfilled for the retry.
          break;
        }
        const accepted = validateFilledLine(rawText, scene, evidence, neighbours, allowedText, usedLines);
        if (!accepted.text) {
          rejected += 1;
          bumpReason(rejectionReasons, accepted.reason);
          continue;
        }
        scenes[index].narration = accepted.text;
        usedLines.push(accepted.text);
        filledPanels.push(scene.panelIndex);
        break;
      }
    }
  }

  return {
    scenes,
    requested,
    filled: filledPanels.length,
    rejected,
    rejectionReasons,
    filledPanels
  };
}
