/**
 * Shared name validity.
 *
 * OCR is set in capitals, so every consumer used to accept any capitalised
 * fragment as a person: "YoL" (a failed read of a call-sign), "Strong Hunter"
 * (half of a sentence on the page) and "Healer Zaini" (a job title glued to a
 * real name). Each module had its own slightly different "looks like a name"
 * check, so a bad name could pass one gate and fail another.
 *
 * This module is the one place that decides what a printed person name is.
 * It is deliberately high precision:
 *   - OCR garble and mixed-case name fragments ("YoL", "Yol", "llcky") fail,
 *   - role, occupation, species, title and appearance phrases ("Strong Hunter",
 *     "Young Master", "Sword Saint") are not birth names,
 *   - "Healer Zaini" is repaired to the actual name "Zaini"; "Chairman Go"
 *     (honorific + name) stays a valid printed identity,
 *   - real names that merely share an ordinary word ("Hana Park", "Go") stay.
 */
import { hasGarbledOcrToken } from '../utils/printedVoice.js';

/**
 * Single tokens that are sentence words, not personal names. Kept in sync with
 * the lists the editor and the registry used before; a single-token name has to
 * clear this set.
 */
export const COMMON_SENTENCE_WORDS = new Set([
  'the', 'a', 'an', 'and', 'but', 'or', 'if', 'so', 'then', 'than', 'when', 'while',
  'after', 'before', 'this', 'that', 'these', 'those', 'there', 'here', 'now',
  'suddenly', 'meanwhile', 'however', 'yes', 'no', 'okay', 'what', 'who', 'why',
  'how', 'day', 'night', 'not', 'of', 'in', 'on', 'at', 'to', 'for', 'with', 'from',
  'by', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'it', 'its', 'he', 'she',
  'they', 'we', 'you', 'i', 'his', 'her', 'their', 'our', 'my', 'your', 'me', 'him',
  'them', 'us', 'up', 'out', 'off', 'over', 'under', 'about', 'into', 'onto', 'too',
  'very', 'just', 'only', 'also', 'even', 'still', 'again', 'once', 'ever', 'never',
  'always', 'one', 'two', 'three', 'all', 'some', 'any', 'many', 'much', 'more',
  'most', 'other', 'another', 'each', 'every', 'both', 'few', 'own', 'same', 'such',
  'do', 'does', 'did', 'done', 'have', 'has', 'had', 'would', 'could', 'should',
  'shall', 'must', 'say', 'says', 'said', 'tell', 'told', 'ask', 'asks', 'asked',
  'look', 'looks', 'looked', 'see', 'sees', 'saw', 'seen', 'come', 'comes', 'came',
  'goes', 'went', 'gone', 'get', 'gets', 'got', 'make', 'makes', 'made', 'take',
  'takes', 'took', 'know', 'knows', 'knew', 'think', 'thinks', 'thought', 'want',
  'wants', 'give', 'gives', 'gave', 'let', 'put', 'keep', 'keeps', 'kept', 'find',
  'finds', 'found', 'run', 'runs', 'turn', 'turns', 'start', 'starts', 'stop', 'stops',
  'open', 'opens', 'close', 'closes', 'stand', 'stands', 'sit', 'sits', 'walk',
  'walks', 'move', 'moves', 'hands', 'heads', 'faces', 'eyes', 'body', 'men', 'women',
  'boys', 'girls', 'people', 'person', 'someone', 'something', 'nothing', 'everything',
  'anything', 'nobody', 'everyone', 'anyone', 'friends', 'school', 'home', 'house',
  'room', 'door', 'street', 'city', 'world', 'life', 'death', 'love', 'war', 'time',
  'way', 'thing', 'things', 'part', 'place', 'end', 'chapter', 'scene', 'panel',
  'story', 'recap', 'manga', 'manhwa'
]);

/**
 * Roles, occupations, species and scene positions. These describe what someone
 * is, never who they are, so they never belong inside a person's name.
 */
const ROLE_WORDS = new Set([
  'protagonist', 'antagonist', 'villain', 'hero', 'heroine', 'bully', 'leader',
  'rival', 'enemy', 'adversary', 'student', 'classmate', 'schoolmate', 'teacher',
  'principal', 'counselor', 'nurse', 'guard', 'soldier', 'thug', 'gangster',
  'delinquent', 'attacker', 'aggressor', 'rescuer', 'fighter', 'hunter', 'healer',
  'mage', 'wizard', 'sorcerer', 'sorceress', 'witch', 'warlock', 'warrior', 'knight',
  'swordsman', 'swordswoman', 'spearman', 'archer', 'assassin', 'thief', 'rogue',
  'priest', 'priestess', 'cleric', 'paladin', 'monk', 'nun', 'summoner', 'necromancer',
  'alchemist', 'blacksmith', 'merchant', 'innkeeper', 'bartender', 'maid', 'butler',
  'servant', 'slave', 'prisoner', 'captive', 'hostage', 'villager', 'citizen',
  'stranger', 'bystander', 'witness', 'figure', 'person', 'individual', 'character',
  'narrator', 'monster', 'demon', 'beast', 'goblin', 'orc', 'troll', 'ogre', 'titan',
  'giant', 'spirit', 'ghost', 'zombie', 'skeleton', 'vampire', 'werewolf', 'dragon',
  'god', 'goddess', 'angel', 'devil', 'deity', 'immortal', 'mortal', 'human',
  'creature', 'mutant', 'alien', 'robot', 'cyborg', 'android', 'elemental', 'familiar',
  'man', 'woman', 'boy', 'girl', 'kid', 'child', 'baby', 'guy', 'lady', 'gentleman',
  'adult', 'teen', 'teenager', 'youth', 'elderly', 'old', 'young', 'friend',
  'classmate', 'roommate', 'neighbor', 'colleague', 'boss', 'employee', 'worker',
  'manager', 'director', 'president', 'chairman', 'chairwoman', 'captain', 'commander',
  'general', 'colonel', 'lieutenant', 'sergeant', 'major', 'admiral', 'marshal',
  'detective', 'inspector', 'officer', 'police', 'doctor', 'professor', 'teacher',
  'coach', 'monitor', 'parent', 'father', 'mother', 'brother', 'sister', 'sibling',
  'son', 'daughter', 'uncle', 'aunt', 'cousin', 'grandfather', 'grandmother', 'grandpa',
  'grandma', 'husband', 'wife', 'bride', 'groom', 'fiance', 'fiancee', 'boyfriend',
  'girlfriend', 'king', 'queen', 'prince', 'princess', 'lord', 'lady', 'duke', 'duchess',
  'count', 'countess', 'baron', 'baroness', 'emperor', 'empress', 'master', 'mistress',
  'saint', 'sir', 'madam', 'madame', 'mister', 'miss', 'monarch', 'ruler', 'sovereign',
  'chief', 'veteran', 'rookie', 'apprentice', 'recruit', 'novice', 'beginner', 'ace'
]);

/**
 * Honorifics and ranks that can legitimately precede a name ("Chairman Go",
 * "Dr. Lee", "Captain Kim"). They are not names on their own.
 */
const TITLE_WORDS = new Set([
  'mr', 'mrs', 'ms', 'miss', 'mister', 'madam', 'madame', 'sir', 'dr', 'doctor',
  'prof', 'professor', 'captain', 'capt', 'commander', 'general', 'colonel',
  'lieutenant', 'sergeant', 'major', 'admiral', 'marshal', 'detective', 'inspector',
  'officer', 'chairman', 'chairwoman', 'president', 'director', 'manager', 'chief',
  'boss', 'coach', 'principal', 'dean', 'judge', 'mayor', 'senator', 'governor',
  'minister', 'king', 'queen', 'prince', 'princess', 'lord', 'lady', 'duke', 'duchess',
  'count', 'countess', 'baron', 'baroness', 'emperor', 'empress', 'saint', 'elder',
  'master', 'mistress', 'aunt', 'uncle', 'sister', 'brother', 'father', 'mother',
  'nurse', 'agent', 'detective'
]);

/** Prefixes that turn a title into a form of address ("Young Master", "Elder Brother"). */
const HONORIFIC_PREFIXES = new Set([
  'the', 'young', 'old', 'elder', 'big', 'little', 'dear', 'grand', 'great', 'first',
  'second', 'third', 'senior', 'junior'
]);

/** Appearance and trait words that describe how someone looks, not who they are. */
const DESCRIPTOR_WORDS = new Set([
  'hair', 'haired', 'eyed', 'eyes', 'eye', 'face', 'faced', 'headed', 'head',
  'skinned', 'skin', 'glasses', 'bespectacled', 'masked', 'hooded', 'armored',
  'armoured', 'horned', 'bearded', 'scarred', 'tattooed', 'tall', 'short', 'thin',
  'skinny', 'fat', 'muscular', 'buff', 'pale', 'tan', 'blonde', 'blond', 'brunette',
  'redhead', 'ginger', 'handsome', 'beautiful', 'pretty', 'cute', 'ugly', 'mysterious',
  'quiet', 'silent', 'angry', 'cheerful', 'calm', 'cold', 'stern', 'fierce', 'wild',
  'brave', 'cruel', 'kind', 'evil', 'little', 'big', 'small', 'large', 'young', 'old',
  'strong', 'weak', 'powerful', 'mighty', 'great', 'legendary', 'ancient', 'supreme',
  'ultimate', 'chosen', 'awakened', 'unawakened', 'unknown', 'unnamed', 'blue', 'red',
  'green', 'purple', 'pink', 'orange', 'yellow', 'violet', 'crimson', 'scarlet',
  'azure', 'golden', 'silver', 'white', 'black', 'grey', 'gray', 'brown', 'sword',
  'blade', 'spear', 'lance', 'bow', 'arrow', 'shield', 'axe', 'hammer', 'dagger',
  'staff', 'wand', 'magic', 'shadow', 'flame', 'fire', 'ice', 'frost', 'lightning',
  'thunder', 'storm', 'wind', 'earth', 'water', 'light', 'darkness', 'dark', 'death',
  'blood', 'iron', 'steel', 'rune'
]);

const PROPER_WORD_RE = /^[A-Z][A-Za-z'’-]*$/;
const NAME_PARTICLES = new Set(['de', 'del', 'della', 'da', 'van', 'von', 'bin', 'al', 'el', 'la', 'le', 'di', 'du', 'y']);
const HYPHEN_APPEARANCE_PARTS = new Set(['haired', 'eyed', 'skinned', 'headed', 'faced', 'armored', 'armoured', 'masked', 'hooded']);

function lcWord(word: string): string {
  return (word || '').toLowerCase().replace(/['’]s$/, '').replace(/[^a-z]/g, '');
}

/** "YoL", "McDonald" is fine, "Yol" is caught by the OCR garble check. */
export function hasMixedCaseName(value: string): boolean {
  const raw = (value || '').trim();
  if (!raw) return false;
  return raw.split(/\s+/).some((word) => {
    const clean = word.replace(/[^A-Za-z'’-]/g, '');
    if (clean.length < 2) return false;
    if (/^(?:Mc|Mac|O')/.test(clean)) return false;
    return /[a-z][A-Z]/.test(clean);
  });
}

/** OCR garble or a mixed-case fragment such as "YoL"/"Yol"/"Strong HUNTER". */
export function isOcrGarbledName(value: string): boolean {
  const raw = (value || '').trim();
  if (!raw) return false;
  if (hasGarbledOcrToken(raw)) return true;
  if (hasMixedCaseName(raw)) return true;
  return false;
}

function hasDescriptorToken(word: string): boolean {
  const clean = lcWord(word);
  if (!clean) return true;
  if (ROLE_WORDS.has(clean) || DESCRIPTOR_WORDS.has(clean)) return true;
  if (word.includes('-')) {
    const parts = word.toLowerCase().split('-').filter(Boolean);
    if (parts.some((part) => ROLE_WORDS.has(part) || DESCRIPTOR_WORDS.has(part) || HYPHEN_APPEARANCE_PARTS.has(part))) {
      return true;
    }
  }
  return false;
}

/** "Young Master", "The King", "Master": every token is a title or honorific. */
export function isTitleOnlyPhrase(value: string): boolean {
  const words = (value || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 3) return false;
  let hasTitle = false;
  for (const word of words) {
    const clean = lcWord(word);
    if (TITLE_WORDS.has(clean)) {
      hasTitle = true;
      continue;
    }
    if (HONORIFIC_PREFIXES.has(clean)) continue;
    return false;
  }
  return hasTitle;
}

/**
 * Role/title/appearance label: "Strong Hunter", "Healer Zaini", "Young Master",
 * "blue-haired girl", "YoL". Used to keep non-names out of cast sheets, aliases
 * and prompts.
 */
export function isDescriptorNamePhrase(value: string): boolean {
  const raw = (value || '').trim();
  if (!raw) return true;
  if (isValidPersonName(raw)) return false;
  if (isOcrGarbledName(raw)) return true;
  const words = raw.split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  if (words.length === 1) {
    const clean = lcWord(words[0]);
    return ROLE_WORDS.has(clean) || TITLE_WORDS.has(clean) || DESCRIPTOR_WORDS.has(clean);
  }
  if (words.some((word) => hasDescriptorToken(word) || TITLE_WORDS.has(lcWord(word)))) return true;
  if (words.some((word) => HONORIFIC_PREFIXES.has(lcWord(word)) && lcWord(word) !== 'the')) return true;
  return false;
}

/**
 * Strict shape test for a printed proper name. No repair, no stripping.
 * Accepts "Zaini", "Yoo Hwayeong", "Kim Jae-min", "Chairman Go", "Jay", "Mo".
 * Rejects "YoL", "Strong Hunter", "Healer Zaini", "Young Master", "Sword Saint".
 */
export function isValidPersonName(value: string): boolean {
  const clean = (value || '').replace(/\s+/g, ' ').trim();
  if (!clean) return false;
  if (isOcrGarbledName(clean)) return false;
  const words = clean.split(' ').filter(Boolean);
  if (words.length === 0 || words.length > 3) return false;

  if (words.length === 1) {
    const word = words[0];
    if (!PROPER_WORD_RE.test(word)) return false;
    if (word.length < 2) return false;
    const lc = lcWord(word);
    if (!lc) return false;
    if (COMMON_SENTENCE_WORDS.has(lc)) return false;
    if (ROLE_WORDS.has(lc) || TITLE_WORDS.has(lc)) return false;
    if (hasDescriptorToken(word)) return false;
    return true;
  }

  // A single leading honorific/rank may sit in front of the actual name.
  let start = 0;
  if (TITLE_WORDS.has(lcWord(words[0]))) start = 1;
  if (start >= words.length) return false;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (i < start) {
      if (!TITLE_WORDS.has(lcWord(word))) return false;
      continue;
    }
    if (i > start && NAME_PARTICLES.has(word.toLowerCase())) continue;
    if (!PROPER_WORD_RE.test(word)) return false;
    const lc = lcWord(word);
    if (!lc) return false;
    if (COMMON_SENTENCE_WORDS.has(lc)) return false;
    if (hasDescriptorToken(word)) return false;
    if (TITLE_WORDS.has(lc)) return false;
    if (HONORIFIC_PREFIXES.has(lc) && i === start) return false;
  }
  return true;
}

/** Drop leading role/title words until a name core remains ("Healer Zaini" -> "Zaini"). */
function stripLeadingRoleTitle(value: string): string {
  const words = (value || '').trim().split(/\s+/).filter(Boolean);
  let start = 0;
  while (
    start < words.length - 1 &&
    (ROLE_WORDS.has(lcWord(words[start])) || TITLE_WORDS.has(lcWord(words[start])))
  ) {
    start += 1;
  }
  return words.slice(start).join(' ');
}

/**
 * Repairs a candidate cast name: returns the valid printed name, or '' when the
 * text is garble or a descriptor phrase. "Healer Zaini" -> "Zaini";
 * "Strong Hunter", "YoL", "Young Master", "Sword Saint" -> ''.
 */
export function cleanPersonName(value: unknown): string {
  const raw = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  if (isValidPersonName(raw)) return raw;
  if (isOcrGarbledName(raw)) return '';
  // A leading role/title before a real name is a job label glued to the name.
  const core = stripLeadingRoleTitle(raw);
  if (core && core !== raw && isValidPersonName(core)) return core;
  return '';
}

/**
 * Cleans an alias attached to a person.
 *  - Descriptive epithets ("the bully leader", "the horned entity") stay.
 *  - Title-only handles ("Young Master") stay usable as epithets.
 *  - "Healer Zaini" loses its leading role and becomes "Zaini".
 *  - Garble, mixed-case fragments and bare descriptor phrases ("Strong Hunter")
 *    are dropped.
 */
export function cleanCastAlias(value: unknown): string {
  const raw = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  if (isOcrGarbledName(raw)) return '';
  if (/^the\b/i.test(raw)) return raw;
  const words = raw.split(' ').filter(Boolean);
  if (words.length >= 2 && ROLE_WORDS.has(lcWord(words[0]))) {
    const core = stripLeadingRoleTitle(raw);
    if (core && core !== raw && isValidPersonName(core)) return core;
  }
  if (isValidPersonName(raw)) return raw;
  if (isTitleOnlyPhrase(raw)) return raw;
  // Descriptive labels and plain words ("Night", "the quiet boy", "red hair")
  // are fine as labels/handles on an unnamed character; only garble, role
  // fragments and title+name splices are removed above.
  if (isDescriptorNamePhrase(raw)) return '';
  return raw;
}
