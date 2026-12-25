/**
 * Script rules for the "Manhua Fresh" style recap.
 *
 * This module owns the deterministic parts of the script pass:
 *  - dead-card detection (promos, credits, scanlation, title / end cards)
 *  - junk-closeup detection (bare fist / arm panels with no story value)
 *  - story-budget scoring (0-3) and the density quota
 *  - hallucinated-name audit against the cast roster
 *  - the batched punch-up pass that applies the six retention rules
 *
 * The model is never trusted to purge cards: `keep` from the vision pass can
 * be wrong, so every discard happens here on the text itself.
 */

import type { LLMChatFn } from './aiCharacterLearner.js';
import type { StoryTone } from '../types/recap.js';
import { isScanlationOrPromoText } from '../utils/scanlationCleaner.js';
import { isPrintedSetupLine } from '../utils/printedSetup.js';
import { isDescriptiveLine } from './scriptDoctor.js';

export type { StoryTone };

export type ScreenBeat = 'action' | 'dialogue' | 'reaction' | 'reveal';

export interface PanelEvidence {
  panelIndex?: number;
  ocrText?: string;
  visualDescription?: string;
  narration?: string;
  characters?: string[];
  flagReason?: string;
  /**
   * Pure speech-bubble panel on a dark / empty background (see panelQuality):
   * its OCR is dialogue evidence, but it is never preferred over drawn artwork.
   */
  bubbleOnly?: boolean;
}

// ============================================================================
// Dead cards (promos / credits / titles / end cards)
// ============================================================================

/** Strong markers: one hit is enough. */
const PROMO_PATTERNS: RegExp[] = [
  /support\s+(?:our|the|us\s+on)\s+(?:website|site|translator|scanlation|team)/i,
  /(?:read|view)\s+(?:this|it|more)\s+(?:at|on)\s+(?:www\.|https?:|\w+\.(?:com|net|org|xyz|me|io|cc|to))/i,
  /\bdiscord(?:\.gg|\.com)?\b/i,
  /\bpatreon\b/i,
  /\bko-?fi\b/i,
  /\bbuy\s*me\s*a\s*coffee\b/i,
  /\bscanlat(?:ion|or|ed|es)\b/i,
  /\b(?:raws?|raw)\s*(?:provider|source)\b/i,
  /\ben[-\s]?thunder\s*scans?\b/i,
  /\btranslator(?:'s)?\s*(?:note|notes)\b/i,
  /\b(?:join|follow)\s+(?:us|our)\s+(?:discord|server|channel|group)\b/i,
  /\b(?:like|share)\s+and\s+(?:subscribe|follow)\b/i,
  /\bsubscribe\s+to\s+(?:our|the)\s+(?:channel|youtube)\b/i,
  /\ball\s+rights\s+reserved\b/i,
  /©|\(c\)\s*\d{4}/i,
  /\b(?:read|buy)\s+the\s+official\b/i,
  /\bsupport\s+the\s+(?:author|artist|creator)\b/i,
  /\bnot\s+for\s+(?:sale|resale)\b/i,
  // Aggregator promo cards seen in the wild (roliascan, etc.)
  /find\s+all\s+chapters\s+(?:exclusively\s+)?(?:at|on)\s+(?:our|the)\s+website/i,
  /exclusively\s+on\s+(?:our|the)\s+website/i,
  /chapters?\s+exclusively\s+(?:at|on)\s+(?:our|the)\s+(?:site|website)/i,
  /en-?thunder\s*scans?/i,
  /en-?thunderscans?/i,
  /ou?bwebsite/i
];

/** Anti-scraper / age-gate interstitials injected by aggregator sites. */
const ANTI_SCRAPER_PATTERNS: RegExp[] = [
  /reader\s+(?:that\s+)?does\s+not\s+support/i,
  /website\s+has\s+been\s+detected/i,
  /not\s+support\s+our\s+website/i,
  /stolen\s+from/i,
  /scraper\s+detected/i,
  /anti-?(?:bot|scraper|piracy)/i,
  /not\s+sui?table\s+for\s+(?:any\s+)?age/i,
  /not\s+sui?table\s+for\s+(?:minors|children)/i,
  /content\s+warning/i,
  /viewer\s+discretion/i,
  /age\s+rating/i
];

const CREDIT_ROLE_PATTERN = /\b(translator|proofreader|proof\s*reader|typesetter|redrawer|cleaner|editor|scanlator|raw\s*provider|quality\s*checker|writer|encoder)\b/gi;

const TITLE_CARD_PATTERN = /^\s*(?:chapter|episode|ch\.?|ep\.?|season|act|prologue|epilogue)\s*(?:[0-9]+|[ivxlcdm]+|[a-z]+)\b/i;

const END_CARD_PATTERN = /\b(?:to\s+be\s+continued|end\s+of\s+(?:chapter|episode|season|volume)|next\s+chapter|next\s+episode|see\s+you\s+next|thanks?\s+for\s+reading|thank\s+you\s+for\s+reading)\b/i;

const BLANK_PATTERN = /\b(?:blank|empty)\s+(?:panel|gutter|frame|space)\b|\ball[- ]black\s+(?:panel|frame|page)\b|\ball[- ]white\s+(?:panel|frame|page)\b|\bno\s+artwork\b/i;

/**
 * True when the panel is not story content and must never be narrated,
 * regardless of what the vision model put in `keep`.
 *
 * `broad` enables the legacy scanlation-detector, which has very loose
 * patterns (`/staff/`, `/shinigami/`). Pass `{ broad: false }` for visual
 * descriptions, where "the staff room" is not a credits page.
 */
export function isDeadCard(text: string, options: { broad?: boolean } = {}): boolean {
  const raw = (text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return false;

  if (options.broad !== false && raw.length <= 200 && isScanlationOrPromoText(raw)) return true;
  if (PROMO_PATTERNS.some((r) => r.test(raw))) return true;
  if (ANTI_SCRAPER_PATTERNS.some((r) => r.test(raw))) return true;

  const creditRoles = new Set(
    (raw.match(CREDIT_ROLE_PATTERN) || []).map((m) => m.toLowerCase().replace(/\s+/g, ' '))
  );
  if (creditRoles.size >= 2) return true;
  if (creditRoles.size === 1 && raw.length < 120 && !/[.!?]\s+\S/.test(raw)) {
    // "Translator: Kyo" style credit line, not a sentence that happens to
    // mention a translator.
    return /[:|·—–-]/.test(raw);
  }
  if (/\bcredits?\b/i.test(raw) && raw.length < 160) return true;
  if (END_CARD_PATTERN.test(raw) && raw.length < 140) return true;
  if (BLANK_PATTERN.test(raw)) return true;

  return false;
}

/**
 * Chapter / episode title card: folded into the next real scene, never its own beat.
 *
 * Deliberately English-only: interior panels of a translated chapter can keep
 * untranslated non-Latin title/signage lettering, and purging those globally
 * deletes real story panels. Non-Latin cover titles are handled by the
 * opening-only guard in `isCardLikeScene` (`scanlationCleaner.ts`).
 */
export function isTitleCardText(text: string): boolean {
  const raw = (text || '').replace(/\s+/g, ' ').trim();
  if (!raw || raw.length > 120) return false;
  if (TITLE_CARD_PATTERN.test(raw)) return true;
  // A short line that STARTS like a title and has no sentence punctuation.
  // "This chapter is over" is dialogue, not a card, so a mid-sentence mention
  // never qualifies.
  const words = raw.split(' ').filter(Boolean);
  return (
    words.length <= 12 &&
    !/[.!?]/.test(raw) &&
    /^(?:chapter|episode|prologue|epilogue|season|act)\b/i.test(raw)
  );
}

// ============================================================================
// Junk closeups
// ============================================================================

const BODY_PART_PATTERN = /\b(?:arm|arms|forearm|hand|hands|fist|fists|finger|fingers|knuckle|knuckles|thumb|leg|legs|foot|feet|shoe|shoes|shin|knee|thigh|toe|toes|torso|waist|hip|hips|shoulder|shoulders|neck|jaw|mouth|lips|teeth)\b/i;

const FACE_OR_EMOTION_PATTERN = /\b(?:face|faces|facial|expression|smil\w*|smirk\w*|grin\w*|frown\w*|glare|glares|glaring|stare|stares|staring|gaze|gazes|gazing|tear\w*|sobbing|crying|shock\w*|surpris\w*|terrif\w*|afraid|scared|angry|anger|rage|determin\w*|sad\w*|pain\w*|winc\w*)\b/i;

const PLOT_OBJECT_PATTERN = /\b(?:phone|knife|blade|sword|gun|pistol|key|letter|note|photo|picture|ring|badge|id\s*card|weapon|contract|money|cash|envelope|bag|book|diary|necklace|watch|glasses|can|bottle|cup|tray|drink|soda|juice|bucket|ball|food|lunch|trash)\b/i;

const CLOSEUP_FRAMING_PATTERN = /\b(?:close[- ]?up|extreme\s+close|macro|detail\s+shot|isolated|only\s+(?:his|her|their|the)|just\s+(?:his|her|their|the))\b/i;

/**
 * Role words. A label built from these ("Protagonist", "Bystander (Dark Hair)",
 * "Bully Leader") identifies a *position in the scene*, not a person the story
 * has named. The vision pass puts one on almost every panel, so treating them as
 * characters made every panel look like it had an actor in it.
 */
const ROLE_WORD_PATTERN = /^(?:the\s+)?(?:protagonist|antagonist|hero|heroine|villain|main character|main lead|lead|deuteragonist|bully|bullying leader|bully leader|student|classmate|side character|supporting character|love interest|narrator|unknown|figure|man|woman|guy|girl|boy|person|bystander|stranger|character|unawakened|awakened|suited man|masked man|hooded man)$/i;

/**
 * "The unawakened", "the suited man", "the smirking guy": a scene position
 * dressed as a name. The vision pass produces them constantly and the model
 * then narrates them as if they were people. A status or an appearance is never
 * a handle.
 */
const ROLE_STATUS_PATTERN = /^(?:the\s+)?[a-z]+(?:ed|ing)\s+(?:man|woman|guy|girl|boy|figure|person|one)$/i;

/** True when a character label is a role/position, not a real handle. */
export function isRoleLabel(value: string): boolean {
  const base = (value || '').replace(/[（(][^)）]*[)）]\s*$/, '').trim();
  if (!base) return true;
  return ROLE_WORD_PATTERN.test(base) || ROLE_STATUS_PATTERN.test(base);
}

/**
 * A body-part-only panel with no face, no dialogue and no story object.
 * These are the "bare arm + clenched fist" panels that read as dead air.
 */
export function isJunkCloseup(panel: PanelEvidence): boolean {
  const ocr = (panel.ocrText || '').trim();
  if (ocr.length >= 3) return false;

  const desc = (panel.visualDescription || '').trim();
  if (desc.length < 8) return false;
  // Only a *named* character keeps the panel; "Protagonist" is on everything.
  if ((panel.characters || []).some((c) => c && c.trim().length > 1 && !isRoleLabel(c))) return false;

  // A face or an emotion makes it a reaction beat, not a junk closeup.
  if (FACE_OR_EMOTION_PATTERN.test(desc)) return false;
  // An object that carries the plot keeps the panel.
  if (PLOT_OBJECT_PATTERN.test(desc)) return false;

  const bodyOnly = BODY_PART_PATTERN.test(desc);
  if (!bodyOnly) return false;

  const framed = CLOSEUP_FRAMING_PATTERN.test(desc);
  const short = desc.split(/\s+/).length <= 18;
  return framed || short;
}

/**
 * Sound effects, interjections and onomatopoeia are not dialogue. The vision
 * pass transcribes them as OCR text, which made "WH-WHAT?!" count as a line of
 * dialogue and lifted a junk panel into the plot tier. Nobody speaks a sound
 * effect and nobody changes because of one.
 */
const SFX_WORDS = new Set([
  'whwhat', 'what', 'the', 'huh', 'ha', 'haha', 'hahaha', 'heh', 'hehe', 'hm',
  'hmm', 'hmph', 'tch', 'tsk', 'gah', 'argh', 'ugh', 'grr', 'shing', 'slash',
  'swish', 'whoosh', 'bang', 'boom', 'clash', 'thud', 'thwack', 'smack',
  'crash', 'ding', 'beep', 'nod', 'gasp', 'sigh', 'ahem', 'oh', 'ah', 'eh',
  'mm', 'hey', 'yo', 'curses', 'damn', 'dammit', 'shit', 'fuck', 'kek', 'lol'
]);

/** True when the OCR text is only a sound effect or an interjection. */
export function isSfxOnlyText(text: string): boolean {
  const raw = (text || '').trim();
  // Incomplete curse fragments ("curses YOU MOTHER-") are transcribed as
  // dialogue but carry no information; they are noise, not a beat.
  if (/^(?:curses?|damn|dammit)?[\s,]*you(?:\s+(?:mother(?:f\w*)?|bastard|bitch|son\s+of\s+a\s+bitch))?[\s!?.,~—–-]*$/i.test(raw)) {
    return true;
  }
  const cleaned = raw
    .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  if (!cleaned) return true;
  const words = cleaned.split(' ').filter(Boolean);
  if (words.length === 0) return true;
  // A real line has more than a handful of words; anything longer is dialogue.
  if (words.length > 5) return false;
  return words.every((w) => {
    const key = w.replace(/[^a-z0-9]/g, '');
    if (SFX_WORDS.has(key)) return true;
    // "GRRRR", "AAAAH", "HMMMM": one letter stretched out.
    if (/^([a-z])\1{2,}$/.test(key)) return true;
    // "WH-WHAT", "TH-THAT": a stutter fragment.
    if (/^[a-z]{1,3}-[a-z]{1,6}$/.test(w)) return true;
    return false;
  });
}

/**
 * Billboards, shop signs, posters and system windows are set dressing, not plot.
 * Their text is often the only OCR on a panel, so treating it as dialogue made
 * "WAL-MART / JIANGNAN CITY" read as a line a character said.
 */
const SIGNAGE_WORD_PATTERN = /\b(?:mart|market|store|shop|supermarket|mall|plaza|cafe|coffee|restaurant|hotel|motel|bank|hospital|clinic|pharmacy|academy|school|university|college|station|airport|street|avenue|road|boulevard|city|district|county|tower|building|center|centre|gate|exit|entrance|parking|floor|room|office|company|group|corp|corporation|inc|ltd|sale|discount|open|closed|welcome|notice|warning|danger|emergency|police|fire|push|pull)\b/i;
const SIGNAGE_GRAMMAR_PATTERN = /\b(?:i|you|we|he|she|they|it|is|are|was|were|am|will|would|can|could|did|does|do|don't|can't|won't|why|how|who|what|please|sorry|thank)\b/i;

/** True when the text reads like a sign, poster or system label, not speech. */
export function isSignageText(text: string): boolean {
  const raw = (text || '').trim();
  if (raw.length < 4) return false;
  const letters = raw.replace(/[^\p{L}]/gu, '');
  if (letters.length < 3) return false;

  const words = raw.split(/[\s/\-|·•]+/).filter(Boolean);
  if (words.length === 0) return false;

  // "WAL-MART / JIANGNAN CITY": a slash-separated, all-caps location card.
  if (raw.includes('/') && letters === letters.toUpperCase() && words.length >= 2) return true;
  // A trade word with no sentence grammar is a shopfront. Require more than one
  // word and no terminal question/exclamation so a shouted "Fire!" stays dialogue.
  if (
    words.length >= 2 &&
    !/[!?]$/.test(raw) &&
    SIGNAGE_WORD_PATTERN.test(raw) &&
    !SIGNAGE_GRAMMAR_PATTERN.test(raw)
  ) {
    return true;
  }
  return false;
}

/** OCR text that carries a spoken line rather than a sign or a sound effect. */
export function isSpokenDialogue(text: string): boolean {
  const ocr = (text || '').trim();
  if (ocr.length < 3) return false;
  if (isSfxOnlyText(ocr)) return false;
  if (isSignageText(ocr)) return false;
  return true;
}

// ============================================================================
// Story budget
// ============================================================================

const ACTION_PATTERN = /\b(?:punch\w*|hit|hits|hitting|slap\w*|kick\w*|stab\w*|shoot\w*|grab\w*|seiz\w*|throw\w*|slam\w*|shov\w*|push\w*|pull\w*|drag\w*|strik\w*|block\w*|dodg\w*|duck\w*|run\w*|chase\w*|fall\w*|tumble\w*|slide\w*|roll\w*|collaps\w*|bleed\w*|die|dies|dying|kill\w*|break\w*|shatter\w*|arriv\w*|enter\w*|leav\w*|escap\w*|appear\w*|transform\w*|burn\w*|tear\w*|rip\w*|swing\w*|charg\w*|blast\w*|explod\w*|crash\w*|wreck\w*|spill\w*|flee\w*|attack\w*|defend\w*|counter\w*)\b/i;

/**
 * An action aimed at another person or object: "the bully throws a can at him",
 * "she dumps the tray over his head". These are causal setup beats — without
 * them the next panel ("he is covered in soda") has no explanation, so they are
 * plot even when nobody in the cast is named in the caption.
 */
const TARGETED_ACTION_PATTERN = new RegExp(
  [
    // verb ... preposition (aimed at a person)
    String.raw`\b(?:throws?|threw|toss(?:es|ed)?|hurl(?:s|ed)?|splash(?:es|ed)?|dump(?:s|ed)?|pour(?:s|ed)?|spill(?:s|ed)?|smear(?:s|ed)?|wip(?:es|ed)|kick(?:s|ed)?|punch(?:es|ed)?|slap(?:s|ped)?|smack(?:s|ed)?|shov(?:es|ed)?|push(?:es|ed)?|hit(?:s)?|strik(?:es|ing)?|swing(?:s|ing)?|swung|aim(?:s|ed)?|point(?:s|ed)?)\b[^.!?]{0,48}\b(?:at|into|onto|over|on|toward|towards|across)\b`,
    // verb ... a throwable object (setup: the object lands on someone later)
    String.raw`\b(?:throws?|threw|toss(?:es|ed)?|hurl(?:s|ed)?|splash(?:es|ed)?|dump(?:s|ed)?|pour(?:s|ed)?|spill(?:s|ed)?|picks?\s+up|grabs?|winds?\s+up)\b[^.!?]{0,30}\b(?:can|bottle|cup|tray|drink|soda|juice|water|bucket|ball|book|bag|chair|desk|food|coffee|mud|paint|trash|garbage)\b`
  ].join('|'),
  'i'
);

/** States that are the visible result of an earlier action (the missing setup). */
const STATE_EFFECT_PATTERN = /\b(?:covered\s+(?:in|with)|drenched|soaked|sodden|stained|smeared|plastered|dripping|wet\s+(?:with|from)|bruis(?:ed|es)|black\s+eye|bloody\s+nose|bleeding|bleeds|limping|slumped|knocked\s+(?:out|down)|on\s+the\s+(?:floor|ground))\b/i;

const REVEAL_PATTERN = /\b(?:reveal\w*|truth|secret\w*|real\s+name|turns?\s+out|identity|confess\w*|betray\w*|system|notification|quest|rank|level|diagnos\w*|pregnan\w*|accus\w*|blackmail\w*)\b/i;

const EMOTIONAL_DIALOGUE_PATTERN = /\b(?:please|sorry|help|stop|why|don'?t|can'?t|won'?t|leave|stay|come back|hate|love|afraid|scared|hurt|kill|die|brother|sister|mom|dad|father|mother|son|daughter)\b/i;

const COMMON_SENTENCE_START = new Set([
  'the', 'a', 'an', 'he', 'she', 'they', 'it', 'this', 'that', 'these', 'those',
  'then', 'when', 'but', 'and', 'so', 'now', 'before', 'after', 'once', 'every',
  'nobody', 'everyone', 'someone', 'his', 'her', 'their', 'our', 'my', 'your',
  'if', 'as', 'at', 'in', 'on', 'for', 'with', 'from', 'to', 'not', 'no', 'yes',
  'even', 'only', 'still', 'just', 'later', 'meanwhile', 'suddenly', 'instead',
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'chapter', 'scene', 'moments', 'seconds', 'hours', 'days', 'weeks', 'years',
  'today', 'tonight', 'tomorrow', 'yesterday', 'outside', 'inside', 'back',
  'first', 'last', 'next', 'another', 'his', 'there', 'here', 'what', 'who',
  'how', 'where', 'why', 'because', 'while', 'until', 'without', 'around'
]);

/**
 * Words that open a camera caption, not a person's name: "Close-up of...",
 * "Wide shot of...", "School hallway...". A raw vision description almost always
 * starts with one of these, and reading it as a name made every panel "named".
 */
const CAPTION_WORDS = new Set([
  'close', 'closeup', 'wide', 'medium', 'extreme', 'establishing', 'overhead', 'aerial',
  'shot', 'view', 'angle', 'frame', 'background', 'foreground', 'left', 'right',
  'top', 'bottom', 'center', 'centre', 'full', 'half', 'upper', 'lower', 'zoomed',
  'school', 'hallway', 'campus', 'building', 'room', 'classroom', 'street', 'rooftop',
  'two', 'three', 'four', 'five', 'several', 'group', 'students', 'people', 'crowd',
  'dark', 'bright', 'light', 'black', 'white', 'red', 'blue', 'green', 'brick',
  'closeupof', 'person', 'figure'
]);

/** Lower-cased token set of the real cast, used to tell a name from a caption. */
function knownNameSet(names?: string[]): Set<string> {
  const set = new Set<string>();
  for (const raw of names || []) {
    const key = (raw || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!key) continue;
    if (key.length >= 2) set.add(key);
    for (const part of key.split(' ')) if (part.length >= 2) set.add(part);
  }
  return set;
}

function hasNamedActor(panel: PanelEvidence, known?: Set<string>): boolean {
  const text = `${panel.narration || ''} ${panel.visualDescription || ''} ${panel.ocrText || ''}`;

  if (known && known.size > 0) {
    const tokens = text.match(/\b[A-Za-z][A-Za-z'’]{1,}\b/g) || [];
    for (const token of tokens) {
      const key = token.toLowerCase().replace(/['’]s$/, '').replace(/[^a-z0-9]/g, '');
      if (key.length >= 2 && known.has(key)) return true;
    }
    // The cast is authoritative: a label only counts when it is a real handle.
    return (panel.characters || []).some((c) => c && c.trim().length > 1 && !isRoleLabel(c));
  }

  // No cast supplied: a capitalised token that is neither a sentence opener nor a
  // camera caption reads as a name.
  const capitalised = text.match(/\b[A-Z][A-Za-z'’]{1,}\b/g) || [];
  return capitalised.some((t) => {
    // "HT", "CCTV", "ID" are signage and acronyms, not people.
    if (/^[A-Z]{2,5}$/.test(t)) return false;
    const key = t.toLowerCase().replace(/['’]s$/, '');
    return !COMMON_SENTENCE_START.has(key) && !isCommonWord(key) && !CAPTION_WORDS.has(key) && !ROLE_WORD_PATTERN.test(key);
  });
}

/**
 * Story value of a panel.
 *  3 = plot-moving (an action with a known actor, a reveal, plot dialogue)
 *  2 = character / reaction beat with a person or an action in it
 *  1 = texture: scenery, atmosphere, no change
 *  0 = dead card, junk closeup or no evidence at all
 *
 * Pass `knownNames` (the merged cast) so a role label on the panel cannot
 * pretend to be an actor.
 */
export function scorePanelValue(panel: PanelEvidence, options: { knownNames?: string[] } = {}): number {
  const ocr = (panel.ocrText || '').trim();
  const desc = (panel.visualDescription || '').trim();
  const narration = (panel.narration || '').trim();
  const all = `${ocr} ${desc} ${narration}`.toLowerCase();

  if (!ocr && !desc && !narration) return 0;
  if (isJunkCloseup(panel)) return 0;

  const named = hasNamedActor(panel, knownNameSet(options.knownNames));
  const hasDialogue = isSpokenDialogue(ocr);
  const action = ACTION_PATTERN.test(all);
  const reveal = REVEAL_PATTERN.test(all);
  const personInFrame = (panel.characters || []).some((c) => c && c.trim().length > 1);
  const targetedAction = TARGETED_ACTION_PATTERN.test(all);
  const stateEffect = STATE_EFFECT_PATTERN.test(all);

  let score = 1;
  if (reveal && (named || hasDialogue)) score = 3;
  else if (action && named) score = 3;
  else if (action && hasDialogue) score = 3;
  // A causal setup ("throws a can at him") and its visible result ("covered in
  // soda") are the chapter's continuity. Without the setup the result reads as
  // a non-sequitur, so both are plot even when the caption names nobody.
  else if (targetedAction && (named || hasDialogue || personInFrame)) score = 3;
  else if (stateEffect && (named || hasDialogue || personInFrame)) score = 3;
  // A consequence is plot even when the caption never names anyone: someone is
  // on the ground, bleeding, out cold. Those panels are the chapter's payload.
  else if (CONSEQUENCE_PATTERN.test(all) && (named || hasDialogue || personInFrame)) score = 3;
  else if (hasDialogue) score = EMOTIONAL_DIALOGUE_PATTERN.test(ocr) ? 3 : 2;
  // An action with no named actor still moves the frame — it is a real beat that
  // the budget may trim, but it must outrank static scenery.
  else if (action) score = 2;
  // A person doing nothing is texture. "Protagonist" on a wide shot of a campus
  // is not a character beat.
  else if (named) score = 2;
  else if (personInFrame && !isRoleLabel((panel.characters || [])[0] || '')) score = 2;

  // A pure speech-bubble frame on a dark / empty background is dialogue
  // evidence, not artwork: keep it out of the plot tier so the drawn panel next
  // to it wins the budget slot. Its OCR still reaches the writer as dropped
  // continuity context, so the line is not lost.
  return panel.bubbleOnly ? Math.min(score, 1) : score;
}

function evidenceText(panel: PanelEvidence): string {
  return `${panel.ocrText || ''} ${panel.visualDescription || ''} ${panel.narration || ''}`.toLowerCase();
}

/** True when the panel shows an action aimed at someone/something. */
export function isCausalSetup(panel: PanelEvidence): boolean {
  return TARGETED_ACTION_PATTERN.test(evidenceText(panel));
}

/** True when the panel shows the visible aftermath of an earlier action. */
export function isStateEffect(panel: PanelEvidence): boolean {
  return STATE_EFFECT_PATTERN.test(evidenceText(panel));
}

export function classifyBeat(panel: PanelEvidence): ScreenBeat {  const all = `${panel.ocrText || ''} ${panel.visualDescription || ''} ${panel.narration || ''}`.toLowerCase();
  if (REVEAL_PATTERN.test(all)) return 'reveal';
  if (isSpokenDialogue(panel.ocrText || '')) return 'dialogue';
  if (ACTION_PATTERN.test(all)) return 'action';
  return 'reaction';
}

export interface BudgetPlan<T> {
  kept: T[];
  dropped: Array<{ item: T; score: number }>;
  targetCount: number;
  /** Panels that move the plot and are kept regardless of the target. */
  hardCount: number;
}

/**
 * Beats that show a consequence — someone on the ground, bleeding, out cold —
 * carry more story than a static pose even when no name appears in the caption.
 * Used only to choose *which* character beat to keep, never to change a score.
 */
const CONSEQUENCE_PATTERN = /\b(?:lies\s+(?:broken|still|motionless|dead|dying|sprawled|unconscious|crumbled)|lying\s+(?:broken|still|motionless|dead|dying|sprawled|unconscious)|motionless|unconscious|collaps\w*|sprawl\w*|bleed\w*|bloodied|bloody|blood[- ]soaked|blood[- ]stained|broken|shattered|defeat\w*|pained|crawl\w*|kneel\w*|knocked\s+out|passed\s+out|dead|dying|sobbing)\b/i;

/**
 * How much a non-plot panel earns its place. Higher keeps. Deliberately additive
 * and cheap: dialogue beats outrank reaction shots, and a consequence outranks
 * both, because that is what the viewer came for.
 */
export function editorialRank(panel: PanelEvidence): number {
  const ocr = (panel.ocrText || '').trim();
  const desc = (panel.visualDescription || '').trim();
  const text = `${desc} ${panel.narration || ''} ${ocr}`.toLowerCase();
  let rank = 0;
  if (ocr.length >= 3) rank += 3;
  if (CONSEQUENCE_PATTERN.test(text)) rank += 3;
  if (ACTION_PATTERN.test(text)) rank += 2;
  if ((panel.characters || []).some((c) => c && c.trim().length > 1 && !isRoleLabel(c))) rank += 1;
  if (desc.split(/\s+/).filter(Boolean).length >= 20) rank += 1;
  // A bubble-only frame never outranks a nearby drawn artwork panel.
  if (panel.bubbleOnly) rank -= 5;
  return rank;
}

/**
 * Picks `want` items out of `items` while covering the whole run: the list is cut
 * into `want` windows and the best item in each window wins. This is what stops
 * the budget from keeping the first half of a chapter and deleting the ending.
 * The last window always yields the final item so the chapter still lands.
 */
function pickEvenlyByValue<T>(
  items: Array<{ item: T; score: number }>,
  want: number,
  rank: (item: T) => number
): Array<{ item: T; score: number }> {
  if (want <= 0) return [];
  if (want >= items.length) return items;

  const picked: Array<{ item: T; score: number }> = [];
  const window = items.length / want;
  for (let i = 0; i < want; i++) {
    const start = Math.floor(i * window);
    const end = Math.max(start + 1, Math.floor((i + 1) * window));
    const slice = items.slice(start, end);
    if (slice.length === 0) continue;
    if (i === want - 1) {
      picked.push(items[items.length - 1]);
      continue;
    }
    let best = slice[0];
    for (const candidate of slice.slice(1)) {
      if (rank(candidate.item) > rank(best.item)) best = candidate;
    }
    picked.push(best);
  }
  return picked;
}

/**
 * Three tiers, in priority order:
 *   3 = plot / reveal — always kept, even past the density target
 *   2 = character / action — fills the remaining room, best beat per region
 *   1 = texture — only if room is left after every 2 is placed
 *
 * Output keeps the input order, because the caller turns this straight into a
 * video timeline. Dropping a 2 only happens when the chapter is over its target.
 */
export function planStoryBudget<T>(
  candidates: Array<{ item: T; score: number }>,
  options: { totalSliced: number; targetRatio?: number; rank?: (item: T) => number }
): BudgetPlan<T> {
  // "Cut roughly a third" is the brief. Blank, promo and junk panels are already
  // gone before this runs, so the ratio applies to real beats: 0.62 keeps about
  // two thirds of the story and trims drag, instead of throwing away continuity.
  const ratio = Math.min(0.9, Math.max(0.25, options.targetRatio ?? 0.62));
  const targetCount = Math.max(3, Math.round(Math.max(1, options.totalSliced) * ratio));
  const rank = options.rank ?? (() => 0);

  const plot = candidates.filter((c) => c.score >= 3);
  const mid = candidates.filter((c) => c.score === 2);
  const soft = candidates.filter((c) => c.score === 1);
  const zero = candidates.filter((c) => c.score <= 0);

  const roomAfterPlot = Math.max(0, targetCount - plot.length);
  // A chapter where almost every panel is a plot beat would otherwise lose every
  // reaction shot, which leaves the narrator nothing to breathe or joke with.
  // Reserve a small slice of the target for character beats regardless.
  const textureReserve = Math.max(2, Math.round(targetCount * 0.1));
  const midRoom = plot.length >= targetCount
    ? Math.min(mid.length, textureReserve)
    : roomAfterPlot;

  const keptMid = pickEvenlyByValue(mid, midRoom, rank);
  const roomAfterMid = Math.max(0, roomAfterPlot - keptMid.length);
  const keptSoft = plot.length >= targetCount ? [] : pickEvenlyByValue(soft, roomAfterMid, rank);

  const keepSet = new Set([...plot, ...keptMid, ...keptSoft]);
  const keptMidSet = new Set(keptMid);
  const keptSoftSet = new Set(keptSoft);
  return {
    kept: candidates.filter((c) => keepSet.has(c)).map((c) => c.item),
    dropped: [
      ...mid.filter((c) => !keptMidSet.has(c)),
      ...soft.filter((c) => !keptSoftSet.has(c)),
      ...zero
    ].map(({ item, score }) => ({ item, score })),
    targetCount,
    hardCount: plot.length
  };
}

// ============================================================================
// Hallucinated-name audit
// ============================================================================

const COMMON_WORDS = new Set([
  ...COMMON_SENTENCE_START,
  'manhwa', 'manga', 'manhua', 'anime', 'chapter', 'episode', 'season', 'part',
  'youtube', 'tiktok', 'instagram', 'twitter', 'reddit', 'google',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
  'september', 'october', 'november', 'december',
  'god', 'heaven', 'hell', 'earth', 'school', 'hospital', 'police', 'doctor',
  'university', 'college', 'academy', 'high',
  'sir', 'miss', 'mister', 'mrs', 'mr', 'ms', 'okay', 'ok', 'yeah', 'well',
  // Places and titles are not invented people. "Combat Club" and "Master" were
  // being counted as repeated unknown names and replaced with the protagonist.
  'combat', 'club', 'master', 'young', 'senior', 'leader', 'guardian', 'figure',
  'bully', 'bullies', 'thug', 'student', 'teacher', 'classmate', 'principal',
  'headmaster', 'cafeteria', 'hallway', 'locker', 'rooftop', 'campus',
  'classroom', 'gym', 'library', 'office',
  // Appearance and colour labels are descriptions, not invented people.
  // "Blonde" / "Green" / "Bearded" were being counted as repeated unknown names
  // and replaced with the lead, which renamed a green-haired student "Fang Zhou".
  'blond', 'blonde', 'bearded', 'green', 'red', 'blue', 'black', 'white',
  'silver', 'golden', 'pink', 'purple', 'grey', 'gray', 'brown', 'masked',
  'hooded', 'bald', 'scarred', 'spiky', 'tall', 'short', 'pale', 'dark',
  'tattered', 'robed', 'cloaked', 'armored', 'armoured',
  // Generic person nouns are labels too. Once "Blonde" stopped counting, its
  // leftover "Man" was read as a fabricated person and replaced with the lead.
  'man', 'men', 'woman', 'women', 'boy', 'girl', 'person', 'people', 'kid',
  'guy', 'lady', 'child', 'children', 'teen', 'youth', 'stranger', 'onlooker'
]);

const PLACE_SUFFIX_PATTERN = /\b(?:city|high|academy|school|university|college|street|avenue|road|station|tower|island|kingdom|empire|guild|clan|corp|corporation|company|group|family|squad|team|unit|hospital|district|bridge|river|mountain|forest|park|mall|store|shop|building|room|floor|class|grade)\b/i;

/**
 * True for an ordinary noun, including its plural. The list holds singulars
 * ("student", "guard"), but the writer opens sentences with the plural
 * ("Students discuss his awakening"), and without this the audit counted
 * "Students" as a fabricated person and replaced it with the lead — producing
 * "Fang Zhou discuss Fang Zhou's upcoming awakening".
 */
function isCommonWord(lower: string): boolean {
  if (!lower) return false;
  if (COMMON_WORDS.has(lower)) return true;
  if (lower.length > 3) {
    if (lower.endsWith('s') && COMMON_WORDS.has(lower.slice(0, -1))) return true;
    if (lower.endsWith('es') && COMMON_WORDS.has(lower.slice(0, -2))) return true;
  }
  return false;
}

/**
 * Words that belong to the setting, the power system or a role, never to a
 * person. The invented-name sweep used to read "Undead World" as a character
 * and replace it with the lead, which produced lines like "observes his Skeleton
 * Avatar in the Fang Zhou". A run that contains one of these is the story's own
 * vocabulary, so it is left exactly as the page printed it.
 */
const SETTING_OR_ROLE_WORDS = new Set([
  'world', 'era', 'age', 'system', 'interface', 'experience', 'avatar', 'undead',
  'necromancer', 'apprentice', 'tier', 'holder', 'summoner', 'healer', 'warrior',
  'mage', 'archer', 'assassin', 'tank', 'priest', 'skeletal', 'skeleton', 'wraith',
  'low', 'mid', 'middle', 'basic', 'advanced',
  'realm', 'dungeon', 'gate', 'tower', 'class', 'classes', 'skill', 'status',
  'level', 'mana', 'mythical', 'ceremony', 'trial', 'rank', 'awakening',
  'ghost', 'ghosts', 'monster', 'monsters', 'demon', 'demons', 'skeleton',
  'summon', 'summons', 'continent', 'kingdom', 'empire', 'village', 'guild',
  'overseer', 'examiner', 'instructor', 'announcer', 'attendant', 'referee',
  'judge', 'host', 'elder', 'doctor', 'nurse', 'guard', 'guards', 'officer',
  'soldier', 'soldiers', 'knight', 'knights', 'principal', 'headmaster',
  // Power-system vocabulary. A skill or an item is not a person: "Bone
  // Armament" and "Soul Power" were both read as invented names and replaced
  // with the lead, which shipped "zero Fang Zhou" in a stat line.
  'power', 'armament', 'soul', 'essence', 'aura', 'energy', 'orb', 'barrier',
  'rune', 'runes', 'sigil', 'crest', 'mastery', 'technique', 'curse', 'blessing',
  'domain', 'strike', 'slash', 'blast', 'beam', 'flame', 'frost', 'lightning',
  'shadow', 'blood', 'bone', 'spirit', 'core', 'seal', 'chain', 'chains',
  'storm', 'shield', 'blade', 'devour', 'necromancy', 'necromantic'
]);

/** "FANG ZHOU" is a card label, not a way to shout a name in prose. */
function normalizeDisplayName(name: string): string {
  const value = (name || '').trim();
  if (!value) return value;
  if (/^[A-Z][A-Z\s'’-]{1,}$/.test(value)) {
    return value.toLowerCase().replace(/\b[a-z]/g, (char) => char.toUpperCase());
  }
  return value;
}

function castTokenSet(castNames: string[]): Set<string> {
  const tokens = new Set<string>();
  for (const name of castNames) {
    const lowerName = (name || '').toLowerCase().trim();
    if (lowerName.length >= 2) tokens.add(lowerName); // Full name as-is
    for (const part of lowerName.split(/[^a-z0-9]+/)) {
      if (part.length >= 2) tokens.add(part);
    }
  }
  return tokens;
}

export interface NameAuditResult {
  narration: string;
  warnings: string[];
}

/**
 * Capitalised words that repeat across the chapter but exist nowhere in the
 * cast are the other shape a hallucinated character takes ("Arthur" used five
 * times, never discovered). Places and common words are filtered out.
 */
export function findRepeatedUnknownNames(narrations: string[], castNames: string[]): string[] {
  const known = castTokenSet(castNames);
  const counts = new Map<string, number>();

  for (const text of narrations) {
    const tokens = (text || '').match(/\b[A-Z][a-z']{2,}\b/g) || [];
    for (const token of tokens) {
      // Strip trailing possessive 's before checking against known tokens
      const stripped = token.replace(/'s$/i, '');
      const lower = stripped.toLowerCase();
      if (known.has(lower) || isCommonWord(lower)) continue;
      counts.set(stripped, (counts.get(stripped) || 0) + 1);
    }
  }

  return [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .map(([name]) => name);
}

/**
 * Finds capitalised multi-word names that are not in the cast and replaces them
 * with a neutral descriptor. A character who is absent from this chapter is not
 * blocklisted — only a name invented out of nothing is rewritten.
 *
 * `suspectNames` carries single-word names that were flagged as repeated
 * unknowns by `findRepeatedUnknownNames`.
 */
/**
 * Replaces one name occurrence while keeping its possessive. The old code
 * matched `Name(?:'s)?` and emitted the substitute alone, so "Bully's grip"
 * became "our boy grip" and "Our boy face contorts" landed in the script.
 *
 * When the substitute is the pronoun "he", the sentence position decides the
 * form: "shoved toward him", not "shoved toward he".
 */
function replaceNameInText(text: string, name: string, replacement: string): { text: string; changed: boolean } {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`\\b${escaped}(?:['’]s)?\\b`, 'g');
  let changed = false;
  const next = text.replace(pattern, (match, offset: number, whole: string) => {
    changed = true;
    if (/['’]s$/.test(match)) {
      return replacement.toLowerCase() === 'he' ? 'his' : `${replacement}'s`;
    }
    if (replacement.toLowerCase() === 'he') {
      return objectPositionPronoun(whole.slice(0, offset));
    }
    return replacement;
  });
  return { text: next, changed };
}

/**
 * "he" or "him" depending on the words immediately before the subject. A
 * preposition or a transitive verb means the pronoun is the object.
 */
function objectPositionPronoun(prefix: string): 'he' | 'him' {
  const tail = (prefix || '').slice(-52);
  if (/\b(?:at|to|toward|towards|for|with|on|of|from|into|onto|over|about|around|behind|beside|near|after|before|against|like|as|than|by)\s+$/i.test(tail)) {
    return 'him';
  }
  if (/\b(?:[a-z]{3,}ed|saw|met|hit|told|asked|helped|called|watched|found|left|kept|made|took|gave|threw|shoved|shoves|pushed|pushes|grabbed|grabs|pulled|pulls|stopped|stops|thanked|thanks|kicked|kicks|punched|punches|slapped|slaps|hugged|hugs|confronted|confronts|threatened|threatens|chased|chases|dragged|drags|held|holds|carried|carries|caught|catches|struck|strikes|attacked|attacks|defended|defends|saved|saves|protected|protects|followed|follows|led|leads|brought|brings|sent|sends|showed|shows|taught|teaches|warned|warns|mocked|mocks|insulted|insults|blamed|blames|accused|accuses|ignored|ignores|met|meets|greeted|greets|kissed|kisses|loved|loves|hated|hates|feared|fears|respected|respects|betrayed|betrays|killed|kills|wounded|wounds|beat|beats|defeated|defeats|pinned|pins|tackled|tackles|thanked|thanks)\s+$/i.test(tail)) {
    return 'him';
  }
  return 'he';
}

/** True when two substitute placeholders ended up side by side ("our boy our boy"). */
function collapseRepeatedPlaceholder(text: string, placeholder: string): string {
  if (!placeholder) return text;
  const escaped = placeholder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`\\b${escaped}(?:\\s+${escaped})+\\b`, 'gi'), placeholder);
}

/**
 * "Fang Zhou and Fang Zhou stand outdoors" is a failed name replacement, not two
 * people. When the audit replaces an unresolved label with the lead and the lead
 * is already the line's other subject, keep one name and give the second person
 * the neutral peer label the scene implies.
 */
function collapseDuplicateSubject(text: string): string {
  return text.replace(
    /\b([A-Z][A-Za-z'’-]*(?:\s+[A-Z][A-Za-z'’-]*)?)\s+and\s+\1\b/g,
    (match, name: string) => {
      if (!name || /^(?:He|She|They|It|We|You|I)$/.test(name)) return match;
      const peer = /\b(?:student|students|school|class|classmate|classmates|ceremony|academy|freshman)\b/i.test(text)
        ? 'another student'
        : 'another figure';
      return `${name} and ${peer}`;
    }
  );
}

/**
 * Runs an audit over the prose but never inside quoted speech. A character
 * addressing someone ("Young Master?") is dialogue, not the narrator inventing a
 * name, and rewriting it produced "the chauffeur calls out our boy our boy?".
 */
function auditOutsideQuotes(text: string, audit: (segment: string) => string): string {
  return text
    .split(/("[^"]*"|“[^”]*”)/g)
    .map((segment, index) => (index % 2 === 1 ? segment : audit(segment)))
    .join('');
}

export function auditNarrationNames(
  narration: string,
  castNames: string[],
  fallbackRaw = 'he',
  suspectNames: string[] = []
): NameAuditResult {
  const fallback = normalizeDisplayName(fallbackRaw);
  const text = (narration || '').trim();
  if (!text) return { narration: text, warnings: [] };

  // The page's own setup card is not the writer inventing a cast member. Its
  // vocabulary ("MYTHICAL ERA") read as a fabricated name and was replaced with
  // the lead, which both deleted the setup and produced nonsense.
  if (isPrintedSetupLine(text)) return { narration: text, warnings: [] };

  const known = castTokenSet(castNames);
  // Map known tokens back to full names for proper replacement
  const knownFullNames = castNames.map(n => n.trim()).filter(Boolean);
  const warnings: string[] = [];
  const normalizeCastKeyLocal = (v: string) =>
    (v || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

  const auditSegment = (segment: string): string => {
    let output = segment;

    // The old prompt taught the model to call the lead "our boy", "bro" or
    // "my guy". Even with the prompt fixed, a cached script or a rewrite pass can
    // carry the slang through, and it reads as the placeholder it always was
    // ("our boy warehouse is empty"). Replace it with the lead reference before
    // the name audit runs, so the result reads like a person telling the story.
    const slangSweep = (text: string): string =>
      text.replace(/\b(?:our boy|my guy|bro)(?:['’]s)?\b/gi, (match, offset: number, whole: string) => {
        if (/['’]s$/i.test(match)) {
          return fallback.toLowerCase() === 'he' ? 'his' : `${fallback}'s`;
        }
        if (fallback.toLowerCase() === 'he') return objectPositionPronoun(whole.slice(0, offset));
        return fallback;
      });
    const beforeSlang = output;
    output = auditOutsideQuotes(output, slangSweep);
    if (output !== beforeSlang) {
      warnings.push(`Slang handle replaced with "${fallback}".`);
    }

    if (suspectNames.length > 0) {
      for (const suspect of suspectNames) {
        // Strip possessive 's from suspect for matching
        const strippedSuspect = suspect.replace(/['’]s$/i, '');
        const lower = strippedSuspect.toLowerCase();
        if (known.has(lower) || isCommonWord(lower)) {
          // The stripped suspect is a known name or common word
          // Find the full known name it maps to for proper replacement
          const knownName = knownFullNames.find(n => n.toLowerCase() === lower);
          if (knownName) {
            const res = replaceNameInText(output, strippedSuspect, knownName);
            if (res.changed) {
              warnings.push(`Possessive form "${suspect}" normalized to "${knownName}".`);
              output = res.text;
            }
          }
          continue;
        }
        // A setting term or a role is not a fabricated person ("the Ceremony
        // Overseer" is the ceremony's overseer, not a new cast member). A rank
        // label can be hyphenated ("Apprentice-Low"), so each part is checked.
        if (
          lower
            .split(/[^a-z]+/)
            .filter(Boolean)
            .some((word) => SETTING_OR_ROLE_WORDS.has(word))
        ) {
          continue;
        }
        // Match both possessive and non-possessive forms for truly unknown names
        const res = replaceNameInText(output, strippedSuspect, fallback);
        if (res.changed) {
          warnings.push(`Invented name "${suspect}" replaced with "${fallback}".`);
          output = res.text;
        }
      }
    }

    // Multi-word capitalised runs ("Lee Jin-Woo", "Arthur Pendragon") and
    // hyphenated names ("Jin-Woo") are the shapes a hallucinated full name takes.
    // A run where the model glued the slang onto a known word ("Young our boy?")
    // is handled by a separate targeted pattern below.
    const namePattern = /\b[A-Z][a-z'’]*(?:[-\s][A-Z][a-z'’]*){1,3}\b/g;

    const source = output;
    output = source.replace(namePattern, (match, offset: number) => {
      const words = match.split(/[\s-]+/).filter(Boolean);
      if (words.length < 2) return match;

      const lower = words.map((w) => w.toLowerCase());
      const allKnown = lower.every((w) => known.has(w) || isCommonWord(w));
      if (allKnown) return match;

      // "Undead World", "Mythical Era", "Status Window": the run is setting or
      // system vocabulary, not a person. Replacing it with the lead produced
      // "observes his Skeleton Avatar in the Fang Zhou". Hyphenated rank labels
      // ("Apprentice-Low") are checked part by part.
      if (
        lower.some((word) =>
          word
            .split(/[^a-z]+/)
            .filter(Boolean)
            .some((part) => SETTING_OR_ROLE_WORDS.has(part))
        )
      ) {
        return match;
      }

      // "New York", "S-Class Academy", "Black Dragon Clan" are places/orgs.
      const after = source.slice(offset + match.length, offset + match.length + 24);
      if (PLACE_SUFFIX_PATTERN.test(after) || PLACE_SUFFIX_PATTERN.test(match)) return match;

      const slangLower = fallback.toLowerCase();
      // If the slang is inside the run, the run is one invented identity and the
      // slang is the part the cast owns — keep just that.
      const slangWords = slangLower.split(/\s+/);
      const strippedLower = lower.map((w) => w.replace(/[^a-z0-9]+$/, ''));
      const hasSlang = slangWords.length === 1
        ? strippedLower.some((w) => w === slangLower)
        : strippedLower.some((w, i) => slangWords.every((sw, k) => strippedLower[i + k] === sw));
      if (hasSlang) {
        warnings.push(`Invented name "${match}" replaced with "${fallback}".`);
        return fallback;
      }

      // At least one word has to look like a real name for this to be a name.
      const looksNamed = lower.some((w) => w.length >= 3 && !isCommonWord(w));
      if (!looksNamed) return match;

      // Don't replace a run that starts with a known name (e.g., "Anran approaches...").
      // The first word of a proper name run should not be an already-established cast name.
      // Strip trailing possessive 's and punctuation before checking.
      const firstWordLower = lower[0].replace(/['’]s$/, '').replace(/[^a-z0-9]+$/, '');
      if (known.has(firstWordLower) || isCommonWord(firstWordLower)) return match;

      // Don't replace a run that is a known alias of a cast member. "Spiky-haired
      // man" is a cast member, and "Serious-spirited man" is the same person —
      // collapsing the alias to the slang taught the script that "our boy" is a
      // real person and left "our boy-spirited man" in the narration.
      const aliasMatch = knownFullNames.find((n) => {
        const key = normalizeCastKeyLocal(n);
        if (!key) return false;
        // "Spiky-haired man" must not match "Spiky-haired man's grip" — require
        // the alias to be a whole-word prefix of the run, not just a substring.
        const aliasWords = key.split(' ').filter(Boolean);
        const runWords = lower;
        return aliasWords.every((aw, i) => runWords[i] && (runWords[i] === aw || runWords[i].startsWith(aw)));
      });
      if (aliasMatch) return match;

      warnings.push(`Invented name "${match}" replaced with "${fallback}".`);
      return fallback;
    });

    // Additional pass: catch capitalized-word + slang glue that the namePattern
    // misses because it's in the middle of a sentence (e.g., "Young our boy?").
    // This only fires when the slang is directly glued to a capitalized word
    // that is NOT a known name. If the capitalized word IS a known name (like an
    // antagonist's name), we keep the real name and strip the slang.
    if (fallback) {
      const slangEscaped = fallback.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const gluedPattern = new RegExp(`\\b([A-Z][a-z'’]*)(?:\\s+${slangEscaped}(?:['’]s)?\\b)`, 'g');
      output = output.replace(gluedPattern, (match, capitalizedWord) => {
        const lower = capitalizedWord.toLowerCase();
        if (known.has(lower) || isCommonWord(lower)) {
          // The capitalized word is a known name (antagonist, etc.). Keep it,
          // drop the slang that was incorrectly glued to it.
          return capitalizedWord;
        }
        warnings.push(`Glued slang "${match}" replaced with "${fallback}".`);
        return fallback;
      });
    }

    return output;
  };

  const audited = auditOutsideQuotes(text, auditSegment);
  const output = collapseDuplicateSubject(collapseRepeatedPlaceholder(audited, fallback));
  // A replacement can land at the start of a sentence ("our boy walks in").
  // Capitalise it here; the later lint does this too, but this function is also
  // used on its own by the batched rewrite.
  return {
    narration: output
      .replace(/\s{2,}/g, ' ')
      .trim()
      .replace(/(^|[.!?]\s+)([a-z])/g, (_match, lead: string, first: string) => `${lead}${first.toUpperCase()}`),
    warnings
  };
}

// ============================================================================
// Tone
// ============================================================================

const DARK_MOOD_PATTERN = /\b(?:dark|horror|revenge|betray\w*|bully\w*|crime|murder|brutal|grim|tragedy|tragic|abuse|violence|blood|gang|mafia|prison|high-stakes|urban drama|assault|attack|confrontation)\b/i;
const PLAYFUL_MOOD_PATTERN = /\b(?:romance|romcom|comedy|slice[- ]of[- ]life|school\s+life|cooking|food|club|harem|wholesome|family)\b/i;
const ACTION_MOOD_PATTERN = /\b(?:action|battle|fight\w*|martial|fantasy|adventure|dungeon|hunter|level\w*|power|combat)\b/i;

/**
 * Turns the project tone + the chapter's own mood into a short humor directive.
 * `auto` is the default: the joke style follows the story, so a brutal chapter
 * gets gallows humor and a light chapter gets teasing.
 */
export function buildToneDirective(tone: StoryTone | undefined, genreTone?: string, synopsis?: string): string {
  const moodText = `${genreTone || ''} ${synopsis || ''}`;
  const resolved: Exclude<StoryTone, 'auto'> =
    tone && tone !== 'auto'
      ? tone
      : DARK_MOOD_PATTERN.test(moodText)
        ? 'dark'
        : PLAYFUL_MOOD_PATTERN.test(moodText)
          ? 'wholesome'
          : 'edgy';

  const style: Record<Exclude<StoryTone, 'auto'>, string> = {
    dark:
      'Gallows texture. Deadpan observations about how badly this is going, the stupid decision that started it, or the fact that nobody here makes good choices.',
    edgy:
      'Cocky, dry asides about the character and the absurdity of the situation. Roast the decision or the timing, never the person for existing.',
    wholesome:
      'Warm, playful observation about characters being awkward or oblivious. Keep it light; never undercut a genuinely sincere moment.',
    serious:
      'Almost no jokes. At most one dry, understated aside in the whole chapter, and only if the panel makes it obvious. Do not break the tension.'
  };

  return `TEXTURE (the channel signature — dry asides, NOT jokes):
- ${style[resolved]}
- Aim for one small observational aside every two or three scenes, never one per line and never two in a row.
- A texture line is one short deadpan clause that observes the situation or the decision behind it. It is an observation, not a setup and not a punchline.
- NEVER append a slang tag ("bro", "my guy") to the end of a sentence to sound casual. The handle is a subject, never punctuation.
- Never explain the aside and never announce that something is funny.
- Adult-adjacent innuendo is allowed when the panel invites it. Suggestive, never explicit.
- The butt of the aside is always the character in the panel or the situation. Edgy is fine; no slurs and nothing aimed at real-world groups.
- If a scene does not invite one, write none. A forced aside is worse than silence.`;
}

// ============================================================================
// Batched punch-up pass (the six retention rules)
// ============================================================================

const POLISH_SYSTEM_PROMPT = `You are the final script doctor for a YouTube manhua recap channel.
You rewrite narration lines produced by a vision model. Your job is retention and continuity, not coverage.

Write as if you are telling one continuous story to a friend, in third person:
- never make every panel sound like a separate event; connect it to the one before;
- remember what already happened and never re-introduce a character;
- explain motive only when the panel supports it;
- never invent an event, ability, dialogue, name or outcome, and never change the storyline;
- build suspense when the chapter calls for it, and never repeat information the audience already has.

Every line must do exactly one of four jobs:
- state a DECISION,
- state a CONSEQUENCE,
- state a REVEAL,
- or state a THREAT.

If a line only describes what is on screen, it has failed. The viewer can see the panel. A pose, an expression, or a camera angle is not narration.

You may only sharpen, cut, or reinterpret facts already present in the line or the dialogue you are given.`;

const POLISH_RULES = `RETENTION AND CONTINUITY RULES (apply to every line):
1. THE COLD OPEN — opening scene only. The FIRST LINE is the chapter's most concrete inciting event, in twelve words or fewer: who this is and what actually changes. It is not a mood, not an image, not a pose ("the world ending" is a mood), and it is not a summary of the chapter. There is no bridge line: the next scene simply continues. Do not re-order panels.
2. ONE CONTINUOUS STORY — the chapter is one story, not a slideshow. Every line continues the line before it. Before writing a line, know what just happened, who is present, what they want and what the current conflict is. Never restart the story at a new panel.
3. THE DESCRIPTION ILLUSION — the viewer is looking at the panel. Never write "he stands", "she stares", "surveys the ruins", "we see", "the panel shows". Write what the image MEANS, what it COSTS, what it SETS UP. If nothing changes in the panel, say the smallest true thing and move on.
4. GROUND EVERY LINE IN ITS OWN PANEL — the line must use something the panel actually shows: a person, an object, an action, or the printed dialogue. A line that could sit on any panel in the chapter is drift; rewrite it against what is visible.
5. NAME FOR CLARITY, PRONOUN IN BETWEEN — a name is spoken once on first appearance (full form if it has one), then the short form. Repeat the name when the subject changes, when two people of the same gender share a scene, and after a long absence; otherwise use "he" / "she". Clarity beats variety, and there is no fixed every-N-lines quota. Never call the lead "our boy", "bro", "my guy", "the boy", "the glasses kid" or "the protagonist". Side characters keep one stable, visible role ("the blond enforcer", "the man in the grey suit"); never two people with the same role in one line. Never invent a name.
6. REMEMBER, DO NOT REPEAT — use the STORY MEMORY block. Never re-introduce someone already in the scene, never contradict an injury or a relationship, and never explain again what the audience already knows. Continue an unfinished action instead of starting a new one.
7. ANCHOR WITH SOMETHING FAMILIAR — when a comparison lands instantly, use it: "went flying like a rag doll", "folded like a cheap chair". One anchor every eight to ten scenes at most. Never force a reference that needs explaining, and never reuse the same anchor twice.
8. TEXTURE, NOT JOKES — small deadpan observations, one every two or three scenes. Never a setup/punchline, never a slang tag bolted onto the end of a sentence, never an announcement that something is funny. Banned words: "powerful", "sinister", "ominous", "dark aura", "high-stakes", "lethal", "unprecedented", "grim satisfaction", "menacing".
9. CUT THE DRAG — remove setup words, repeated information and anything the image already carries. Never drop the action, the name reveal, or what changes.

LENGTH: 8-18 words. Hard cap 20. If a line runs long, cut the clause that explains a feeling, never the clause that states the fact.

BEAT HANDLING (do not flatten every line into the same voice):
- action: short and kinetic, 10-16 words.
- dialogue: convert the speech into a third-person consequence, 10-18 words.
- reaction: the inner state plus why it matters, 8-14 words.
- reveal: the fact plainly, then its implication, 12-20 words.

HARD BANS:
- No "little did he know", "in this panel", "the camera pans", "and so the story continues", "what he didn't realize was", "But it started with this".
- No quotation marks, no sound-effect-only lines, no describing artwork.
- No new characters, names, events, promises, plans, or off-panel consequences.
- No repeating the same sentence as the previous scene.`;

export interface PolishSceneInput {
  id: number;
  narration: string;
  beat: ScreenBeat;
  visual?: string;
  ocr?: string;
  characters?: string[];
}

export interface PolishOptions {
  chat: LLMChatFn;
  castBlock: string;
  castNames: string[];
  toneDirective: string;
  seriesTitle?: string;
  chapterPayoff?: string;
  openingSceneId?: number;
  batchSize?: number;
  /**
   * The chapter's on-page name reveals. Before `fromId` (or always, when null)
   * the name must not appear in the narration, no matter what the summary says.
   */
  nameLocks?: Array<{ name: string; fromId: number | null }>;
  protagonistHandles?: string[];
}

export interface PolishResult {
  narrations: Map<number, string>;
  warnings: string[];
  polished: number;
  attempted: number;
}

function parseJsonLoose(raw: string): any | null {
  if (!raw) return null;
  const cleaned = raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const first = cleaned.indexOf('{');
    const last = cleaned.lastIndexOf('}');
    if (first !== -1 && last > first) {
      try {
        return JSON.parse(cleaned.slice(first, last + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function buildPolishPrompt(
  batch: PolishSceneInput[],
  opts: PolishOptions,
  jokeSlot: boolean
): string {
  const sceneBlock = batch
    .map((s) => {
      const parts = [
        `[id ${s.id} | ${s.beat}]`,
        s.visual ? `VISIBLE: ${s.visual.slice(0, 220)}` : '',
        s.ocr ? `DIALOGUE: ${s.ocr.slice(0, 220)}` : '',
        `CURRENT: ${s.narration}`
      ].filter(Boolean);
      return parts.join('\n');
    })
    .join('\n\n');

  const opening = opts.openingSceneId !== undefined && batch.some((s) => s.id === opts.openingSceneId)
    ? `This batch contains the opening scene (id ${opts.openingSceneId}). Its FIRST LINE is the chapter's most concrete inciting event — where he ends up by the end of the chapter — in twelve words or fewer, with a real name or a concrete change verb. There is no bridge sentence; the next scene continues directly.${
        opts.chapterPayoff ? ` The chapter's payoff, for the hook: ${opts.chapterPayoff}` : ''
      }`
    : 'This batch does not contain the opening scene. Do not write an opening hook here, and never use the phrase "but it started with this".';

  const nameLocks = (opts.nameLocks || []).length > 0
    ? `NAME REVEALS (the chapter itself is the only proof a name exists):
${opts.nameLocks!.map((lock) => `- ${lock.name}: ${lock.fromId === null
      ? 'never said on the page in this chapter — do NOT use this name anywhere'
      : `first said on the page at scene #${lock.fromId + 1} — do NOT use it before that scene`}`).join('\n')}`
    : '';

  const handles = (opts.protagonistHandles || []).length > 0
    ? `PROTAGONIST HANDLES (rotate, never two scenes in a row): ${opts.protagonistHandles!.join(', ')}`
    : '';

  return `SERIES: ${opts.seriesTitle || 'Manga Recap'}

CAST (identity only — this list does NOT mean the name was revealed):
${opts.castBlock || '(no cast confirmed — do not invent names; use "he" for the lead and a visible role for everyone else)'}

${POLISH_RULES}

${opts.toneDirective}

${nameLocks}

${handles}

JOKE SLOT: ${jokeSlot
    ? 'This is one of the two texture slots in the chapter. If — and only if — a panel genuinely invites a dry aside, land exactly one across this batch. Never force it.'
    : 'This is not a texture slot. Write no aside in this batch, even where a line could be funny.'}

${opening}

Rewrite every scene below. Keep the id. Keep the order. Each line must stand on its own over its own panel.
Return strictly valid JSON: {"scenes":[{"id":number,"narration":"..."}]}

SCENES:
${sceneBlock}`;
}

function isUsableLine(line: string, original: string): boolean {
  const text = (line || '').trim();
  if (!text) return false;
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < 5 || words.length > 70) return false;
  // A line that is byte-identical to the input means the model did not rewrite
  // it. The punch-up pass exists to rewrite, so an unchanged line is a miss.
  if (text === original.trim()) return false;
  if (/\b(?:in this panel|the panel shows|scene \d|camera pans|as an ai)\b/i.test(text)) return false;
  // The strongest quality gate: a line that still only describes the pose or
  // the artwork is rejected and retried, instead of being shipped as narration.
  if (isDescriptiveLine(text)) return false;
  return true;
}

/**
 * The cold-open bridge. The model keeps copying it into later scenes even when
 * the prompt forbids it, so it is enforced here instead of trusted.
 */
const HOOK_TAIL_PATTERN = /\s*(?:[,;:—–-]\s*)?(?:and\s+)?but\s+it\s+(?:all\s+)?started\s+with\s+this\.?\s*$/i;

/** True when a line still carries the cold-open bridge. */
export function hasHookTail(line: string): boolean {
  return HOOK_TAIL_PATTERN.test(line || '');
}

/** Removes the cold-open bridge and repairs the trailing punctuation. */
export function stripHookTail(line: string): string {
  const stripped = (line || '').replace(HOOK_TAIL_PATTERN, '').trim();
  if (!stripped) return (line || '').trim();
  let out = stripped.replace(/[\s,;:—–-]+$/, '');
  if (!/[.!?]$/.test(out)) out += '.';
  return out;
}

/**
 * The word cap in the prompt is a request; this is the enforcement. A line that
 * runs long loses its final clause — the comma/dash clause that explains a
 * feeling — and keeps the clause that states the fact. If the line has no
 * clause boundary to cut at, it is trimmed at the word cap itself.
 */
export function capLineLength(line: string, maxWords = 22): string {
  const text = (line || '').replace(/\s+/g, ' ').trim();
  if (!text) return text;
  const words = text.split(' ').filter(Boolean);
  if (words.length <= maxWords) return text;

  // Segments end at sentence or clause punctuation; the trailing ones are the
  // ones worth losing.
  const segments = text.split(/(?<=[.!?;:,—–])\s+/).filter((s) => s.trim().length > 0);
  if (segments.length > 1) {
    for (let keep = segments.length - 1; keep >= 1; keep--) {
      const candidate = segments.slice(0, keep).join(' ').trim();
      const count = candidate.split(' ').filter(Boolean).length;
      if (count > maxWords) continue;
      if (count < Math.min(8, Math.floor(maxWords * 0.5))) continue;
      return ensureSentenceEnd(candidate);
    }
  }

  return ensureSentenceEnd(words.slice(0, maxWords).join(' '));
}

function ensureSentenceEnd(text: string): string {
  const trimmed = text.trim().replace(/[\s,;:—–-]+$/, '');
  if (!trimmed) return trimmed;
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * Rewrites the script in small batches. Degrades gracefully: a batch that fails
 * keeps its original lines, so a flaky provider can never delete the chapter.
 */
export async function polishScript(
  scenes: PolishSceneInput[],
  options: PolishOptions
): Promise<PolishResult> {
  const narrations = new Map<number, string>();
  const warnings: string[] = [];
  if (scenes.length === 0) {
    return { narrations, warnings, polished: 0, attempted: 0 };
  }

  const byId = new Map(scenes.map((s) => [s.id, s]));
  const pending = new Map<number, PolishSceneInput>(scenes.map((s) => [s.id, s]));
  let attempted = 0;

  const runBatch = async (
    batch: PolishSceneInput[],
    batchOrdinal: number,
    batchTotal: number,
    allowJoke = true
  ): Promise<void> => {
    if (batch.length === 0) return;
    attempted += batch.length;
    for (const scene of batch) pending.delete(scene.id);

    const midSlot = Math.floor(Math.max(1, batchTotal - 1) / 2);
    const jokeSlot = allowJoke && (batchOrdinal === 0 || batchOrdinal === midSlot);

    let raw: string | null = null;
    try {
      raw = await options.chat([
        { role: 'system', content: POLISH_SYSTEM_PROMPT },
        { role: 'user', content: buildPolishPrompt(batch, options, jokeSlot) }
      ]);
    } catch (err: any) {
      warnings.push(`Punch-up call failed: ${err?.message || 'unknown error'}`);
    }

    const parsed = raw ? parseJsonLoose(raw) : null;
    const items: any[] = Array.isArray(parsed?.scenes) ? parsed.scenes : Array.isArray(parsed) ? parsed : [];
    const returned = new Set<number>();

    for (const item of items) {
      const id = Number(item?.id);
      const original = byId.get(id);
      if (!original || !Number.isFinite(id)) continue;
      returned.add(id);
      const line = typeof item?.narration === 'string' ? item.narration : '';
      if (isUsableLine(line, original.narration)) {
        narrations.set(id, capLineLength(line.trim()));
      }
    }

    // Anything the model skipped goes back in the queue for a smaller retry.
    for (const scene of batch) {
      if (!returned.has(scene.id) && !narrations.has(scene.id)) pending.set(scene.id, scene);
    }
  };

  const size = Math.max(1, Math.min(10, options.batchSize ?? 8));

  const runGroups = async (
    list: PolishSceneInput[],
    groupSize: number,
    allowJoke: boolean
  ): Promise<void> => {
    const total = Math.ceil(list.length / groupSize);
    for (let i = 0, ordinal = 0; i < list.length; i += groupSize, ordinal++) {
      await runBatch(list.slice(i, i + groupSize), ordinal, total, allowJoke);
    }
  };

  await runGroups(scenes, size, true);

  const retry = [...pending.values()].sort((a, b) => a.id - b.id);
  if (retry.length > 0) {
    warnings.push(`Punch-up missed ${retry.length} scene(s); retrying in smaller batches.`);
    // Retries never add jokes: the joke slot already belonged to the first pass.
    await runGroups(retry, 4, false);
  }

  const finalRetry = [...pending.values()].sort((a, b) => a.id - b.id);
  if (finalRetry.length > 0) {
    warnings.push(`Punch-up retrying ${finalRetry.length} scene(s) individually.`);
    for (const scene of finalRetry) {
      await runBatch([scene], 0, 1, false);
    }
  }

  const missing = scenes.length - narrations.size;
  if (missing > 0) {
    warnings.push(`${missing} scene(s) kept their original line after the punch-up pass.`);
  }

  // The bridge is retired. A cached or stubborn rewrite can still carry it, so
  // strip it from every line, the opening included.
  let hookRemovals = 0;
  for (const [id, line] of narrations) {
    if (!hasHookTail(line)) continue;
    narrations.set(id, stripHookTail(line));
    hookRemovals++;
  }
  if (hookRemovals > 0) {
    warnings.push(`Removed a stray cold-open bridge from ${hookRemovals} scene(s).`);
  }

  return { narrations, warnings, polished: narrations.size, attempted };
}

