/**
 * Printed-line voicing.
 *
 * Manhwa dialogue reaches the pipeline as OCR, so most lines are lettered in
 * capitals ("AWAKENING SUCCESSFUL, CLASS— NECROMANCER"). The writer paraphrases
 * most of them, but a silent panel that still carries a real printed line used
 * to stay silent: the raw capitals read as a shouted bubble to the script gates
 * and were cleared. This module turns a printed line into the sentence a
 * narrator can actually say, and rejects lines that carry no story (site tags,
 * sound effects, one-word bubbles).
 *
 * It is shared by the server's printed-text pass and the tests, and it never
 * invents content: every word comes from the page.
 */
import { isPrintedSetupLine, printedSetupText } from './printedSetup';

const SITE_TAG_RE =
  /(?:qi\s*manhwa(?:\.?\s*com)?|qimanhwa(?:\.?\s*com)?|https?:\/\/\S+|www\.\S+|\bscans?\b)/gi;

/** Words that carry no story signal when judging whether a line is new. */
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'any', 'can', 'had',
  'her', 'was', 'one', 'our', 'out', 'day', 'get', 'has', 'him', 'his', 'how',
  'its', 'may', 'new', 'now', 'old', 'see', 'two', 'who', 'boy', 'did', 'she',
  'use', 'way', 'were', 'what', 'when', 'with', 'this', 'that', 'from', 'have',
  'they', 'will', 'your', 'just', 'like', 'then', 'than', 'them', 'into', 'over',
  'some', 'more', 'very', 'also', 'been', 'here', 'there', 'about', 'would',
  'could', 'should', 'said', 'says', 'tell', 'told', 'know', 'well', 'back',
  'down', 'only', 'even', 'still', 'mine', 'ours', 'isn', 'don', 'didn'
]);

/** OCR merges that are common enough to repair without guessing. */
const MERGED_WORDS: Array<[RegExp, string]> = [
  [/\bihope\b/gi, 'I hope'],
  [/\bim\b/gi, "I'm"],
  [/\byouguys\b/gi, 'you guys'],
  [/\bsummona\b/gi, 'summon a'],
  [/\bthist\b/gi, 'this'],
  [/\bhtis\b/gi, 'this'],
  [/\bhs\b/gi, 'his']
];

/**
 * Proper nouns a sentence-cased line must keep. Names from the chapter roster
 * are added at call time; this list covers the world terms OCR lowercases.
 */
const DEFAULT_PROPER_NOUNS = [
  'Fang Zhou',
  'Bai Xiaochan',
  'Lu Renjia',
  'Xiaochan',
  'Lu Hu',
  'Blue Star',
  'Undead World',
  'Skeleton Avatar',
  'Mythical Era',
  'Haicheng',
  'Necromancer',
  'Awakeners'
];

const TRAILING_STOP_RE =
  /\s+(?:(?:a|an|the|and|or|but|nor|of|with|from|into|onto|over|under|as|while|because|that|which|who|whose|when|than|so|yet|about|to)\s*)+(?:[.!?])?\s*$/i;

const DANGLE_VERB_RE = /\b(?:underwent|entered|invaded|consumed|awakened|transformed|destroyed|reached|brought|created|took|found|held|lost)\s*$/i;

function letters(text: string): string {
  return text.replace(/[^A-Za-z]/g, '');
}

/** OCR returns a mostly-uppercase line with a few failed letters. */
function mostlyCaps(text: string): boolean {
  const chars = letters(text);
  if (!chars) return false;
  const upper = chars.replace(/[^A-Z]/g, '').length;
  return upper / chars.length >= 0.5;
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function restoreProperNouns(text: string, names: string[]): string {
  let out = text;
  for (const name of names) {
    if (!name || name.length < 3) continue;
    out = out.replace(new RegExp(`\\b${escapeRe(name)}\\b`, 'gi'), name);
  }
  return out;
}

/** Line-break artifacts a scanlation's capital lettering leaves behind. */
function repairCapsArtifacts(text: string): string {
  return text
    // A trailing "I" is the letterer's line break ("CLASS-HOLDERSI",
    // "SUCH AN INTENSE REACTIONi"). Strip it only after a consonant, so a real
    // pronoun ("I") is never touched.
    .replace(/\b([a-z]{4,}[stnlrhd])i\b/g, '$1')
    // "GOOd LOOKSL" lost the final letter and gained an L.
    .replace(/\b([a-z]{3,}s)l\b/g, '$1')
    // "(NECROMANCERJI" keeps the question mark as a J.
    .replace(/\b([a-z]{5,})ji\b/g, '$1')
    // Laughter is a sound effect, never narration.
    .replace(/\b(?:ha){2,}h?i?\b/gi, ' ')
    .replace(/\b(?:he){2,}h?i?\b/gi, ' ')
    .replace(/\bpfft\b/gi, ' ')
    // Removing a laugh can leave its punctuation stranded behind a comma
    // ("like crap too, !"), which would be read as a stumble.
    .replace(/,\s*([.!?])/g, '$1');
}

const VALID_ONSETS = new Set([
  'bl', 'br', 'ch', 'cl', 'cr', 'dr', 'dw', 'fl', 'fr', 'gl', 'gr', 'gh', 'll',
  'ph', 'pl', 'pr', 'sc', 'sh', 'sk', 'sl', 'sm', 'sn', 'sp', 'st', 'sw',
  'th', 'tr', 'tw', 'wh', 'wr', 'kn', 'gn', 'pn', 'ps', 'ts', 'dz', 'zh',
  'sq', 'rh', 'kh', 'sh'
]);

/** A word that begins with a consonant pair English does not use is an OCR slip. */
function hasImplausibleOnset(word: string): boolean {
  const clean = word.toLowerCase().replace(/[^a-z]/g, '');
  if (clean.length < 3) return false;
  const first = clean[0];
  const second = clean[1];
  if (!/[bcdfghjklmnpqrstvwxz]/.test(first) || !/[bcdfghjklmnpqrstvwxz]/.test(second)) return false;
  return !VALID_ONSETS.has(first + second);
}

/** Short interjections, abbreviations and initialisms that carry no vowel. */
const VOWELLESS_ALLOWLIST = new Set([
  'mrs', 'ms', 'nth', 'mph', 'kph', 'ltd', 'phd', 'rpg', 'npc', 'cnn', 'bbc',
  'cbs', 'nbc', 'tnt', 'hbo', 'xp', 'hp', 'mp', 'gps', 'cctv', 'dvd', 'html',
  'css', 'sql', 'mvp', 'bmw', 'kfc', 'sms', 'pdf', 'shh', 'shhh', 'shhhh',
  'hmm', 'hmmm', 'hmmmm', 'hm', 'hmph', 'mhmm', 'mm', 'mmm', 'mmmm', 'tsk',
  'tskk', 'tch', 'pfft', 'pffft', 'pff', 'pft', 'grr', 'grrr', 'grrrr', 'brr',
  'brrr', 'brrrr', 'zzz', 'zzzz', 'zzzzz', 'psst', 'pssst', 'pssht', 'pshh',
  'pssh', 'psshh', 'psh'
]);

/** OCR slips seen in the wild that are never real words. */
const KNOWN_GARBLED_TOKENS = new Set(['preffered', 'yol', 'yorl', 'yolr', 'llcky']);

const CONSONANT_CHAR_RE = /[bcdfghjklmnpqrstvwxz]/;

/**
 * True when a line carries a token that OCR clearly failed to read. Token-level
 * and deliberately high precision: it rejects word salad ("Yol mlst battle",
 * "See, congeratlla tions", "preffered") without touching real narration,
 * names or short interjections.
 */
export function hasGarbledOcrToken(text: string | undefined): boolean {
  const raw = (text || '').toLowerCase();
  if (!raw.trim()) return false;
  const tokens = raw.split(/[^a-z]+/).filter(Boolean);
  for (const token of tokens) {
    if (token.length < 3) continue;
    if (KNOWN_GARBLED_TOKENS.has(token)) return true;
    if (VOWELLESS_ALLOWLIST.has(token)) continue;
    // A word cannot open on a doubled consonant followed by another consonant
    // ("llcky"); "Lloyd" keeps a vowel after its leading pair.
    if (/^([bcdfghjklmnpqrstvwxz])\1[bcdfghjklmnpqrstvwxz]/.test(token)) return true;
    // A long token with no vowel at all ("mlst", "shlt", "lplll").
    if (!/[aeiouy]/.test(token)) return true;
    // A consonant followed by a doubled l/r/s ("congeratlla" -> "tll").
    // English only doubles these after a vowel ("really", "boss", "worry");
    // double h ("withhold") and ordinary compounds ("nighttime") are excluded.
    for (const pair of ['ll', 'rr', 'ss']) {
      let at = token.indexOf(pair);
      while (at > 0) {
        const before = token[at - 1];
        if (before !== pair[0] && CONSONANT_CHAR_RE.test(before)) return true;
        at = token.indexOf(pair, at + 1);
      }
    }
  }
  return false;
}

/** True when two neighbouring sentences say the same thing. */
function sharesMostTokens(a: string, b: string): boolean {
  const left = printedContentTokens(a);
  const right = printedContentTokens(b);
  if (left.size === 0 || right.size === 0) return false;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  const min = Math.min(left.size, right.size);
  return shared >= 2 && shared / min >= 0.6;
}

/** OCR sometimes repeats a line with a different typo ("CORRECT. BEFORE ... COPRECT."). */
function dedupeAdjacentSentences(text: string): string {
  const parts = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    const previous = out[out.length - 1];
    if (previous && sharesMostTokens(part, previous)) {
      if (part.split(/\s+/).length > previous.split(/\s+/).length) out[out.length - 1] = part;
      continue;
    }
    out.push(part);
  }
  return out.join(' ');
}

/** Short words that are complete sentence endings ("hearts set on"). */
const SHORT_ENDINGS = new Set([
  'on', 'in', 'to', 'of', 'up', 'out', 'off', 'down', 'back', 'over', 'away',
  'again', 'now', 'then', 'home', 'here', 'there', 'well', 'too', 'so', 'no',
  'yes', 'all', 'both', 'each', 'more', 'most', 'less', 'just', 'only', 'even',
  'still', 'very', 'when', 'what', 'with', 'from', 'into', 'onto', 'upon',
  'than', 'that', 'this', 'they', 'them', 'their', 'you', 'your', 'our', 'his',
  'her', 'its', 'my', 'me', 'us', 'we', 'he', 'she', 'it', 'i', 'be', 'do',
  'go', 'is', 'as', 'at', 'by', 'or', 'an', 'a', 'the', 'and', 'but', 'for',
  'nor', 'not', 'day', 'way', 'man', 'boy', 'girl', 'life', 'world', 'time',
  'war', 'god', 'king', 'lord', 'class', 'rank', 'star', 'power', 'death',
  'hand', 'eyes', 'face', 'door', 'room', 'city', 'school', 'group', 'team',
  'one', 'two', 'three', 'four', 'five', 'six', 'ten', 'who', 'how', 'why'
]);

/** "...how could he" is a cut question, not a finished line. */
const INCOMPLETE_QUESTION_RE =
  /\b(?:how|why|what|where|who|when)\s+(?:could|would|should|can|will|did|do|does|is|are|was|were)\s+(?:he|she|it|they|we|i|you)\s*$/i;

function endsInFragment(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || /[.!?]$/.test(trimmed)) return false;
  if (INCOMPLETE_QUESTION_RE.test(trimmed)) return true;
  const lastWord = (trimmed.split(/\s+/).pop() || '').replace(/[^\p{L}\p{N}']/gu, '');
  if (!lastWord) return false;
  if (/\d/.test(lastWord)) return true;
  return lastWord.length <= 4 && !SHORT_ENDINGS.has(lastWord.toLowerCase());
}

function trimToWordCap(text: string, maxWords: number): string {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return text;
  const window = words.slice(0, maxWords).join(' ');
  // Prefer a sentence end, then a comma, so the cut is never mid-clause when
  // the line gives us a natural break.
  const sentenceEnd = Math.max(window.lastIndexOf('. '), window.lastIndexOf('! '), window.lastIndexOf('? '));
  if (sentenceEnd > window.length * 0.55) return window.slice(0, sentenceEnd + 1).trim();
  const commaEnd = window.lastIndexOf(', ');
  if (commaEnd > window.length * 0.7) return window.slice(0, commaEnd).trim();
  return window;
}

export interface PrintedVoiceOptions {
  /** Chapter roster names; their casing is restored after lowercasing. */
  castNames?: string[];
  /** Extra proper nouns (locations, classes) to keep capitalised. */
  properNouns?: string[];
  /** Hard cap for a spoken printed line (default 26 words). */
  maxWords?: number;
}

/**
 * A narration-ready line from a printed caption / bubble, or '' when the text
 * is not worth voicing.
 */
export function cleanPrintedNarration(text: string | undefined, options?: PrintedVoiceOptions): string {
  const maxWords = options?.maxWords ?? 26;
  let raw = (text || '')
    .replace(SITE_TAG_RE, ' ')
    .replace(/[【】\[\]{}()]/g, ' ')
    .replace(/[“”]/g, '"')
    .replace(/[‘’`]/g, "'")
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return '';

  // The page's own setup caption has an established cleaner (sentence case,
  // decorative brackets, dashed OCR line breaks, terminal punctuation).
  if (isPrintedSetupLine(raw)) {
    const setup = printedSetupText(raw);
    if (!setup) return '';
    if (hasGarbledOcrToken(raw) || hasGarbledOcrToken(setup)) return '';
    const repaired = repairCapsArtifacts(setup);
    return restoreProperNouns(repaired, [
      ...DEFAULT_PROPER_NOUNS,
      ...(options?.properNouns || []),
      ...(options?.castNames || [])
    ]);
  }

  // Numeric stat windows ("STRENGTH 1, CONSTITUTION 1") and OCR's mangled
  // digits ("6LAX") do not narrate. The writer handles numbers when the story
  // needs them; this pass only voices prose.
  if (/\d/.test(raw)) return '';

  const caps = mostlyCaps(raw);
  if (caps) {
    raw = raw.toLowerCase();
    for (const [pattern, replacement] of MERGED_WORDS) raw = raw.replace(pattern, replacement);
    raw = repairCapsArtifacts(raw);
    // Standalone pronoun casing survives the lowercase.
    raw = raw
      .replace(/\bi\b/g, 'I')
      .replace(/\bi'm\b/g, "I'm")
      .replace(/\bi've\b/g, "I've")
      .replace(/\bi'll\b/g, "I'll")
      .replace(/\bi'd\b/g, "I'd");
  }

  // OCR uses semicolons where the letterer used a comma or full stop, and long
  // dash runs are line breaks rather than punctuation.
  raw = raw
    .replace(/\s*[-–—]{2,}\s*/g, ' ')
    .replace(/\s+[-–—]\s+/g, ' ')
    .replace(/;/g, ',')
    .replace(/\s*,\s*,+/g, ',')
    .replace(/\.{2,}/g, '.')
    .replace(/\bsystem\s+(it|you|and)\b/gi, 'system, $1')
    .replace(/\s+/g, ' ')
    .replace(TRAILING_STOP_RE, '')
    .trim();
  if (!raw) return '';

  // A sentence with an impossible consonant pair ("BPIEFLY") is an OCR slip;
  // drop that sentence rather than reading the slip aloud.
  raw = raw
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !sentence.split(/\s+/).some(hasImplausibleOnset) && !hasGarbledOcrToken(sentence))
    .join(' ');
  raw = dedupeAdjacentSentences(raw).trim();
  if (!raw) return '';

  // A final two-word stub ("...but has a fatal flaw. Connection.") is a caption
  // cut by the crop, not a sentence. Keep the complete sentences before it.
  {
    const parts = raw.split(/(?<=[.!?])\s+/).filter(Boolean);
    if (parts.length > 1) {
      const lastWords = parts[parts.length - 1].split(/\s+/).filter(Boolean);
      if (lastWords.length < 3 && !/[?!]$/.test(parts[parts.length - 1])) {
        parts.pop();
        raw = parts.join(' ');
      }
    }
  }
  if (!raw) return '';

  // A line cut on a transitive verb is a fragment ("...THE WORLD SUDDENLY
  // UNDERWENT"); the object lives on the next panel. Hold this frame.
  if (DANGLE_VERB_RE.test(raw) && raw.split(/\s+/).length < 6) return '';

  // A crop can cut the line in the middle of its last sentence. Keep the whole
  // sentences and drop the trailing fragment; a line with no complete sentence
  // is cut back to its last comma, and rejected when that leaves too little.
  const sentences = raw.split(/(?<=[.!?])\s+/).filter(Boolean);
  if (sentences.length > 1) {
    const last = sentences[sentences.length - 1];
    if (endsInFragment(last)) {
      sentences.pop();
      raw = sentences.join(' ');
    }
  }
  if (endsInFragment(raw)) {
    // Cut back to the last clause boundary only when that leaves a sentence;
    // an incomplete question is rejected outright ("...how could he").
    const commaEnd = Math.max(raw.lastIndexOf(', '), raw.lastIndexOf(': '));
    raw = commaEnd > 0 && !INCOMPLETE_QUESTION_RE.test(raw) ? raw.slice(0, commaEnd) : '';
  }
  if (!raw) return '';

  raw = trimToWordCap(raw, maxWords)
    .replace(/[,;:\-\s]+$/g, '')
    .trim();
  if (!raw) return '';

  const names = [...DEFAULT_PROPER_NOUNS, ...(options?.properNouns || []), ...(options?.castNames || [])];
  raw = restoreProperNouns(raw, names);

  // Two clauses lettered without punctuation: "...A VISION OF HEAVEN AND EARTH
  // JUST WHAT KIND OF INCREDIBLE GUY..." needs a break before the question.
  raw = raw
    .replace(/\s+(just\s+(?:what|who|how|where|why))\b/gi, (_match, tail: string) =>
      `. ${tail.charAt(0).toUpperCase()}${tail.slice(1)}`)
    .replace(/\bwithout a doubt\s+(?=[A-Z])/g, 'Without a doubt, ');
  // Sentence starts after an internal full stop / question mark.
  raw = raw.replace(/(^|[.!?]\s+)([a-z])/g, (_match, lead: string, first: string) =>
    `${lead}${first.toUpperCase()}`);

  // Sentence case. A page line that begins with an apostrophe or a dash has no
  // usable first letter; leave it for the caller's gates to reject.
  const first = raw.charAt(0);
  if (/[a-z]/.test(first)) raw = first.toUpperCase() + raw.slice(1);
  if (!/[.!?]$/.test(raw)) raw = `${raw}.`;

  // Final rejection: a line has to carry at least two content words and must
  // not be a site tag, a raw URL, a garbled read or punctuation noise.
  if (SITE_TAG_RE.test(raw)) return '';
  SITE_TAG_RE.lastIndex = 0;
  if (/https?:|www\.|<\/?[a-z]/i.test(raw)) return '';
  if (hasGarbledOcrToken(raw)) return '';
  const words = raw.split(/\s+/).filter(Boolean);
  if (words.length < 3) return '';
  const content = words
    .map((word) => word.toLowerCase().replace(/[^a-z0-9']/g, ''))
    .filter((word) => word.length >= 3 && !STOP_WORDS.has(word));
  if (content.length < 2 && !/[?!]$/.test(raw)) return '';

  return raw;
}

/** Content-bearing tokens, used to recognise a line that was already told. */
export function printedContentTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const word of (text || '').toLowerCase().replace(/[^a-z0-9\s']/g, ' ').split(/\s+/)) {
    const clean = word.replace(/^'+|'+$/g, '');
    if (clean.length >= 3 && !STOP_WORDS.has(clean)) tokens.add(clean);
  }
  return tokens;
}

/**
 * True when `line` repeats something already narrated. Containment is checked
 * as well as Jaccard because a short caption ("Please wait a moment.") can be
 * fully contained in a longer line the writer already wrote.
 */
export function repeatsNarration(line: string, narrated: string[], threshold = 0.5): boolean {
  const a = printedContentTokens(line);
  if (a.size === 0) return true;
  for (const other of narrated) {
    const b = printedContentTokens(other);
    if (b.size === 0) continue;
    let shared = 0;
    for (const token of a) if (b.has(token)) shared += 1;
    const union = a.size + b.size - shared;
    const jaccard = union > 0 ? shared / union : 0;
    const containment = shared / Math.min(a.size, b.size);
    if (jaccard >= threshold || containment >= 0.75) return true;
  }
  return false;
}
