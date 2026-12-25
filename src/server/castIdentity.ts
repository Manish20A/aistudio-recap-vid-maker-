/**
 * Cast identity layer.
 *
 * The recap pipeline used to treat every panel batch as an island: each one
 * invented its own label for whoever it saw. That is how one stern guardian
 * became "the protective figure" in one scene and "the stern figure" in the
 * next, and how "The Protagonist" and "The Bullied Student" ended up as two
 * separate people in the cast sheet.
 *
 * This module keeps one authoritative identity per person (canonical name +
 * nicknames / titles / masks + visual identifiers) and gives the scriptwriter a
 * deterministic way to resolve the generic labels it still writes.
 */
import {
  cleanCastAlias,
  cleanPersonName,
  isDescriptorNamePhrase,
  isOcrGarbledName,
  isValidPersonName
} from './nameValidity.js';

export interface CastIdentity {
  name: string;
  role?: string;
  aliases?: string[];
  visualIdentifiers?: string[];
  /** Current stance in the story. Characters may turn during a chapter. */
  allegiance?: string;
}

export interface CastMerge {
  cast: CastIdentity[];
  merged: Array<{ keptAs: string; absorbed: string; reason: string }>;
}

/** Role words that describe a position, not a person. */
const PLACEHOLDER_NAMES = new Set([
  'the protagonist',
  'protagonist',
  'the hero',
  'hero',
  'the lead',
  'lead',
  'the main character',
  'main character',
  'the main lead',
  'the antagonist',
  'antagonist',
  'the villain',
  'villain',
  'the character',
  'character',
  'the person',
  'person',
  'the figure',
  'figure',
  'unknown',
  'unnamed',
  'the adversary',
  'adversary',
  'the enemy',
  'enemy'
]);

export function normalizeCastKey(value: string): string {
  return (value || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A collective label ("Hostile Forces", "the bullies", "the guards") is not a
 * person. The vision pass emits these as `characters`, and treating one as the
 * protagonist gave the whole chapter to a group with no face.
 */
const COLLECTIVE_LABEL = /\b(?:forces|hostiles|bullies|thugs|gang|gangsters|guards|students|men|kids|classmates|enemies|soldiers|minions|henchmen|attackers|assailants|brothers|sisters|girls|boys|mob|crowd|group|members)\b/i;

export function isGroupCastName(name?: string): boolean {
  const key = normalizeCastKey(name);
  return !!key && COLLECTIVE_LABEL.test(key);
}

/**
 * Vision captions are not names. The panel describer writes "Close-up of a Man"
 * or "Wide shot of a person", and character discovery dutifully files those as
 * cast members — which then teaches the scriptwriter that a camera shot is a
 * person, and lets the name audit accept "Close-up" as a known name.
 */
export function isCaptionName(name?: string): boolean {
  const raw = (name || '').trim();
  if (!raw) return false;
  if (/^(?:close[- ]?up|extreme close|wide|medium|full|establishing|overhead|aerial|macro|shot|view|image|picture|panel)\b/i.test(raw)) return true;
  return /^(?:a|an|the)\s+(?:man|woman|boy|girl|person|figure|student|guy|lady|kid|hand|arm|face|stranger)\b/i.test(raw);
}

/**
 * Descriptive monikers the vision model writes for a character's position in a
 * scene, not a handle. "The Bully Leader", "the one who hits", "the leader",
 * "the rescuer" are all scene positions — the same person gets a different
 * label in the next panel. They must never become cast aliases.
 */
export function isRoleDescriptorName(name?: string): boolean {
  const raw = (name || '').trim();
  if (!raw) return true;
  if (isCaptionName(raw)) return true;
  if (isPlaceholderCastName(raw)) return true;
  if (isOcrGarbledName(raw)) return true;
  if (isDescriptorNamePhrase(raw)) return true;
  return /\b(?:bully|antagonist|villain|enemy|thug|rival|leader|attacker|aggressor|rescuer|fighter|guardian|henchman|goon|thief|kidnapper|assassin)\b/i.test(raw);
}

export function isPlaceholderCastName(name?: string): boolean {
  if (!name) return true;
  if (isCaptionName(name)) return true;
  const key = normalizeCastKey(name);
  if (!key) return true;
  if (PLACEHOLDER_NAMES.has(key)) return true;
  // "The Protagonist (Male Lead)" style leftovers.
  return PLACEHOLDER_NAMES.has(key.replace(/\s*\(.*?\)\s*/g, '').trim());
}

function identityKeys(entry: CastIdentity): string[] {
  return [entry.name, ...(entry.aliases || [])]
    .map(normalizeCastKey)
    .filter(Boolean);
}

/** Token-boundary phrase check: "hana" is in "hana park"; "art" is never in "party". */
function keyTokensContain(haystackKey: string, needleKey: string): boolean {
  const haystack = haystackKey.split(' ').filter(Boolean);
  const needle = needleKey.split(' ').filter(Boolean);
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let i = 0; i <= haystack.length - needle.length; i += 1) {
    let all = true;
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        all = false;
        break;
      }
    }
    if (all) return true;
  }
  return false;
}

/** True when two labels refer to the same name phrase at token boundaries. */
export function castLabelMatches(a: string, b: string): boolean {
  const ak = normalizeCastKey(a);
  const bk = normalizeCastKey(b);
  if (!ak || !bk) return false;
  if (ak === bk) return true;
  const shorter = ak.length <= bk.length ? ak : bk;
  const longer = ak.length <= bk.length ? bk : ak;
  return shorter.length >= 4 && keyTokensContain(longer, shorter);
}

/**
 * True only for a full-name / short-name pair of the same person
 * ("Yoo Hwayeong" / "Hwayeong", "Hana Park" / "Hana"). Two multi-token names
 * never merge merely because they share a family-name token, and placeholders
 * are handled separately.
 */
function namesShareCanonicalIdentity(a: string, b: string): boolean {
  const aName = (a || '').trim();
  const bName = (b || '').trim();
  if (!aName || !bName) return false;
  if (isPlaceholderCastName(aName) || isPlaceholderCastName(bName)) return false;
  const ak = normalizeCastKey(aName);
  const bk = normalizeCastKey(bName);
  if (!ak || !bk) return false;
  if (ak === bk) return true;
  const aTokens = ak.split(' ').filter(Boolean);
  const bTokens = bk.split(' ').filter(Boolean);
  if (aTokens.length > 1 && bTokens.length > 1) return false;
  const single = aTokens.length === 1 ? aTokens[0] : bTokens[0];
  const fullTokens = aTokens.length === 1 ? bTokens : aTokens;
  if (single.length < 3) return false;
  return fullTokens.includes(single);
}

/**
 * A printed-looking proper name ("Park Taejun", "Sojeong"). Used to stop a
 * merge from smuggling a different real character's name into aliases. Uses the
 * shared name rules, so OCR fragments ("YoL", "Strong Hunter", "Healer Zaini")
 * are never mistaken for another character's birth name.
 */
function looksLikeProperName(value: string): boolean {
  return isValidPersonName(value);
}

function sharesIdentity(a: CastIdentity, b: CastIdentity): { match: boolean; reason: string } {
  const aKeys = identityKeys(a);
  const bKeys = identityKeys(b);
  const aSet = new Set(aKeys);
  const bSet = new Set(bKeys);

  // A declared lead and a declared villain are never the same person, even if a
  // vision label put one name on both. Merging them gives the hero the bully's
  // identity and rewrites the chapter around the wrong character.
  const aRole = normalizeCastKey(a.role || '');
  const bRole = normalizeCastKey(b.role || '');
  const aLead = /\b(?:protagonist|hero|main|lead)\b/.test(aRole);
  const bLead = /\b(?:protagonist|hero|main|lead)\b/.test(bRole);
  const aVillain = /\b(?:antagonist|villain|bully|enemy)\b/.test(aRole);
  const bVillain = /\b(?:antagonist|villain|bully|enemy)\b/.test(bRole);
  if ((aLead && bVillain) || (aVillain && bLead)) {
    return { match: false, reason: '' };
  }

  const aPlaceholder = isPlaceholderCastName(a.name);
  const bPlaceholder = isPlaceholderCastName(b.name);

  // Two proper-named identities collapse only when their own names are the
  // same person's full/short form. A shared alias is never enough: stale
  // registries stored one character's real name as another's alias.
  if (!aPlaceholder && !bPlaceholder) {
    if (namesShareCanonicalIdentity(a.name, b.name)) {
      return { match: true, reason: `shares the printed name "${normalizeCastKey(a.name)}"` };
    }
    return { match: false, reason: '' };
  }

  // Two placeholder labels only merge when they are literally the same label.
  if (aPlaceholder && bPlaceholder) {
    const sameLabel = aKeys.some((key) => bSet.has(key));
    return sameLabel
      ? { match: true, reason: 'same role placeholder' }
      : { match: false, reason: '' };
  }

  // One side is only a role placeholder. If the roles agree, they are the same
  // person; if not, leave them alone rather than inventing a merge.
  if (aPlaceholder !== bPlaceholder) {
    const placeholder = aPlaceholder ? a : b;
    const real = aPlaceholder ? b : a;
    const pRole = normalizeCastKey(placeholder.role || '');
    const rRole = normalizeCastKey(real.role || '');
    if (!pRole || !rRole || pRole === rRole || pRole.includes(rRole) || rRole.includes(pRole)) {
      return { match: true, reason: `role placeholder "${placeholder.name}" folded into the named character` };
    }
  }

  // Deliberately NOT merging two named identities on visual overlap alone.
  // Two students in the same uniform with the same hair colour would collapse
  // into one person, which is worse than carrying an extra name. Visual
  // identifiers are still used for label resolution and the prompt block.

  return { match: false, reason: '' };
}

/**
 * Folds duplicate discoveries into one identity per person.
 *
 * A named identity always wins over a placeholder, and a descriptive moniker
 * from dialogue/art wins over a generic role title.
 */
export function mergeCastRoster(entries: CastIdentity[]): CastMerge {
  const cast: CastIdentity[] = [];
  const merged: CastMerge['merged'] = [];

  const absorb = (into: CastIdentity, from: CastIdentity, reason: string) => {
    const intoPlaceholder = isPlaceholderCastName(into.name);
    const fromPlaceholder = isPlaceholderCastName(from.name);
    const absorbedName = intoPlaceholder && !fromPlaceholder ? into.name : from.name;

    if (intoPlaceholder && !fromPlaceholder) {
      // Promote the descriptive name, keep the old one as an alias only if it
      // is more than a bare role word.
      const oldName = into.name;
      into.name = from.name;
      if (!isPlaceholderCastName(oldName)) {
        into.aliases = Array.from(new Set([...(into.aliases || []), oldName]));
      }
      into.role = from.role || into.role;
    } else if (!fromPlaceholder && normalizeCastKey(from.name) !== normalizeCastKey(into.name)) {
      // Don't absorb antagonist/bully descriptors into the protagonist. A role
      // descriptor from the vision model ("The Bully Leader", "the one who
      // hits") describes the scene position, not the person's identity, and
      // letting it become an alias of the protagonist teaches the scriptwriter
      // that the protagonist is the bully.
      const intoRole = (into.role || '').toLowerCase();
      const intoIsProtagonist = intoRole.includes('protagonist') || intoRole.includes('hero') || intoRole.includes('main');
      if (namesShareCanonicalIdentity(into.name, from.name)) {
        // Same person's full/short form: prefer the fuller printed name and
        // keep the short form as an alias.
        const intoTokens = normalizeCastKey(into.name).split(' ').filter(Boolean).length;
        const fromTokens = normalizeCastKey(from.name).split(' ').filter(Boolean).length;
        if (fromTokens > intoTokens) {
          const oldName = into.name;
          into.name = from.name;
          into.aliases = Array.from(new Set([...(into.aliases || []), oldName]));
        } else {
          into.aliases = Array.from(new Set([...(into.aliases || []), from.name]));
        }
      } else if (
        !(intoIsProtagonist && isRoleDescriptorName(from.name)) &&
        !looksLikeProperName(from.name)
      ) {
        into.aliases = Array.from(new Set([...(into.aliases || []), from.name]));
      }
    }

    const ownNameKey = normalizeCastKey(into.name);
    const aliasAllowed = (alias: string): boolean => {
      const clean = (alias || '').trim();
      if (!clean) return false;
      if (isPlaceholderCastName(clean)) return false;
      if (normalizeCastKey(clean) === ownNameKey) return false;
      if (!looksLikeProperName(clean)) return true;
      // A proper-name alias is only kept when it is this same person's own
      // full/short form — never another real character's name.
      return namesShareCanonicalIdentity(into.name, clean);
    };

    into.aliases = Array.from(new Set([
      ...(into.aliases || []),
      ...(from.aliases || [])
    ].filter(aliasAllowed)));

    into.visualIdentifiers = Array.from(new Set([
      ...(into.visualIdentifiers || []),
      ...(from.visualIdentifiers || [])
    ].filter(Boolean))).slice(0, 8);

    if (!into.role && from.role) into.role = from.role;
    if (!into.allegiance && from.allegiance) into.allegiance = from.allegiance;

    merged.push({ keptAs: into.name, absorbed: absorbedName, reason });
  };

  for (const raw of entries) {
    const rawName = (raw.name || '').trim();
    if (!rawName) continue;
    // A camera caption ("Close-up of a Man") never becomes a cast member.
    if (isCaptionName(rawName)) continue;
    // A collective ("Hostile Forces") is not a person, and never gets a name.
    if (isGroupCastName(rawName)) continue;

    // OCR fragments and role phrases are not identities: "Healer Zaini" loses
    // the job label and becomes "Zaini"; "YoL" and "Strong Hunter" are dropped
    // to placeholders so they can never be narrated as a person's name.
    const cleanedName = cleanPersonName(rawName);
    const cleanedAliases = Array.from(new Set(
      (raw.aliases || []).map((a) => cleanCastAlias(a)).filter(Boolean)
    ));
    const entry: CastIdentity = {
      name: cleanedName,
      role: (raw.role || '').trim() || undefined,
      aliases: cleanedAliases,
      visualIdentifiers: Array.from(new Set((raw.visualIdentifiers || []).map((v) => (v || '').trim()).filter(Boolean))),
      allegiance: (raw.allegiance || '').trim() || undefined
    };

    const existing = cast.find((c) => sharesIdentity(c, entry).match);
    if (existing) {
      absorb(existing, entry, sharesIdentity(existing, entry).reason);
    } else {
      cast.push(entry);
    }
  }

  // Even entries that were never merged must not carry a placeholder alias or
  // another real character's name in their alias list.
  for (const entry of cast) {
    const ownKey = normalizeCastKey(entry.name);
    entry.aliases = Array.from(new Set((entry.aliases || []).filter((alias) => {
      const clean = (alias || '').trim();
      if (!clean) return false;
      if (isPlaceholderCastName(clean)) return false;
      if (normalizeCastKey(clean) === ownKey) return false;
      if (!looksLikeProperName(clean)) return true;
      return namesShareCanonicalIdentity(entry.name, clean);
    })));
  }

  return { cast, merged };
}

/** In-world titles ("The King", "The Captain") are usable from scene one. */
const TITLE_LAST_WORD = new Set([
  'king', 'queen', 'prince', 'princess', 'lord', 'lady', 'duke', 'duchess',
  'emperor', 'empress', 'general', 'captain', 'commander', 'master', 'boss',
  'chief', 'doctor', 'professor', 'president', 'saint', 'god', 'demon',
  'guardian', 'warden', 'elder'
]);

/**
 * "The Unawakened" and "The Suited Man" are scene positions dressed as names.
 * They must never appear in the prompt as a person the writer can use.
 */
export function isEpithetLikeName(name: string): boolean {
  const words = normalizeCastKey(name).split(' ').filter(Boolean);
  if (words.length < 2 || words[0] !== 'the') return false;
  return !TITLE_LAST_WORD.has(words[words.length - 1]);
}

/**
 * The protagonist is referred to by their real name once the chapter has printed
 * it, and by a pronoun the rest of the time. The old "our boy / bro / my guy"
 * slang handles read as a placeholder and produced lines like "our boy warehouse
 * is empty", so they are gone.
 */
const GENERIC_HANDLES = ['he'];

/** Role words that name a person's place in the story. */
const ROLE_NOUNS = [
  'bully', 'brother', 'sister', 'father', 'mother', 'parent', 'teacher',
  'student', 'classmate', 'guard', 'guardian', 'king', 'queen', 'prince',
  'princess', 'captain', 'general', 'doctor', 'nurse', 'officer', 'boss',
  'manager', 'friend', 'stranger', 'thug', 'merchant', 'elder', 'coach'
];

/** Appearance words that can stand in for a name the page has not printed yet. */
const APPEARANCE_WORDS = [
  'red-haired', 'blond', 'blonde', 'black-haired', 'white-haired', 'silver-haired',
  'dark-haired', 'bald', 'bearded', 'scarred', 'tattooed', 'masked', 'glasses',
  'tall', 'short', 'fat', 'skinny', 'muscular', 'older', 'younger', 'suited',
  'uniformed', 'hooded', 'bandaged', 'one-eyed'
];

const APPEARANCE_SOURCE: Array<[RegExp, string]> = [
  [/\bred\s*(?:hair|haired)\b/i, 'red-haired'],
  [/\bblond[e]?\s*(?:hair|haired)?\b/i, 'blond'],
  [/\b(?:black|dark)\s*(?:hair|haired)\b/i, 'dark-haired'],
  [/\b(?:white|silver|grey|gray)\s*(?:hair|haired)\b/i, 'white-haired'],
  [/\bbald\b/i, 'bald'],
  [/\bbeard(?:ed)?\b/i, 'bearded'],
  [/\bscar(?:red)?\b/i, 'scarred'],
  [/\btattoo(?:ed)?\b/i, 'tattooed'],
  [/\bmask(?:ed)?\b/i, 'masked'],
  [/\bglasses\b/i, 'glasses'],
  [/\btall\b/i, 'tall'],
  [/\bshort\b/i, 'short'],
  [/\bfat\b|\bheavy\s+set\b|\bstout\b/i, 'heavy-set'],
  [/\bskinny\b|\bthin\b|\bslim\b/i, 'thin'],
  [/\bmuscular\b|\bbuff\b|\bbuilt\b/i, 'muscular'],
  [/\bsuit(?:ed)?\b/i, 'suited'],
  [/\buniform(?:ed)?\b/i, 'uniformed'],
  [/\bhood(?:ed)?\b/i, 'hooded']
];

/**
 * Stable, non-shared descriptors for the supporting cast, so two people the page
 * has not named yet cannot both collapse into "the guy" in the same scene. A
 * chapter with two quiet characters was reading as one person because every
 * pre-reveal name became the same fallback.
 *
 * Order of preference: a role noun ("the bully"), then a visible trait
 * ("the red-haired guy"), so the label is at least stable per person.
 */
export function buildCharacterHandles(cast: CastIdentity[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of cast) {
    const rawCorpus = [entry.role || '', ...(entry.aliases || []), ...(entry.visualIdentifiers || [])].join(' ');
    const corpus = normalizeCastKey(rawCorpus);
    const noun = ROLE_NOUNS.find((word) => new RegExp(`\\b${word}\\b`).test(corpus));
    let handle: string | undefined;
    if (noun) {
      handle = `the ${noun}`;
    } else {
      const appearance = APPEARANCE_SOURCE.map(([test, label]) => (test.test(rawCorpus) ? label : null))
        .find((label): label is string => !!label && APPEARANCE_WORDS.includes(label));
      if (appearance) handle = `the ${appearance} guy`;
    }
    if (!handle) continue;
    // Key by the printed name when there is one, and by every alias so the
    // linter can resolve a vision label to the same handle. An unnamed cast
    // member still gets its aliases mapped; the old `!entry.name` early return
    // left every unnamed person with no handle at all.
    for (const key of [entry.name, ...(entry.aliases || [])]) {
      if (!key || isGroupCastName(key)) continue;
      map.set(key, handle);
    }
  }
  return map;
}

/** The person the recap follows, chosen once and used for every name lock. */
export function pickProtagonistEntry(cast: CastIdentity[]): CastIdentity | null {
  const usable = cast.filter((c) =>
    c.name &&
    !isRoleDescriptorName(c.name) &&
    !isEpithetLikeName(c.name) &&
    !isGroupCastName(c.name)
  );
  const byRole = usable.find((c) => {
    const role = (c.role || '').toLowerCase();
    return role.includes('protagonist') || role.includes('hero') || role.includes('main') || role.includes('lead');
  });
  if (byRole) return byRole;
  // A chapter with exactly one real name has exactly one person to follow.
  return usable.length === 1 ? usable[0] : null;
}

/** Subject references for the lead: the real name, then a pronoun. */
export function buildProtagonistHandles(hero: CastIdentity | null): string[] {
  if (!hero) return GENERIC_HANDLES;
  const aliases = (hero.aliases || []).filter(
    (a) => a && !isEpithetLikeName(a) && !isRoleDescriptorName(a) && !GENERIC_HANDLES.includes(a.toLowerCase())
  );
  // Name first: the recap names the lead for emphasis and uses "he" between.
  const handles = Array.from(new Set([hero.name, ...aliases, ...GENERIC_HANDLES]));
  return handles.slice(0, 3);
}

/** Prompt block: everything the scriptwriter needs to keep one person one person. */
export function buildCastPromptBlock(cast: CastIdentity[], limit = 14): string {
  const EMPTY_BLOCK = 'No cast confirmed. Do NOT invent names. Use "he" for the lead and a visible role for everyone else ("the King", "the guard"). Never call the lead "our boy".';

  const usable = cast.filter((c) =>
    c.name &&
    !isRoleDescriptorName(c.name) &&
    !isEpithetLikeName(c.name) &&
    !isGroupCastName(c.name)
  );
  if (usable.length === 0) return EMPTY_BLOCK;

  const lines = usable
    .slice(0, limit)
    .map((c) => {
      const bits: string[] = [];
      if (c.role) bits.push(c.role);
      if (c.aliases && c.aliases.length > 0) {
        const aliases = c.aliases.filter((a) => a && !isEpithetLikeName(a) && !isRoleDescriptorName(a));
        if (aliases.length > 0) bits.push(`also called ${aliases.slice(0, 3).join(', ')}`);
      }
      if (c.visualIdentifiers && c.visualIdentifiers.length > 0) {
        bits.push(`looks like ${c.visualIdentifiers.slice(0, 4).join(', ')}`);
      }
      if (c.allegiance) bits.push(`current stance: ${c.allegiance}`);
      return `- ${c.name}${bits.length > 0 ? ` (${bits.join('; ')})` : ''}`;
    })
    .join('\n');

  // The protagonist keeps one handle after the reveal. The name itself is not
  // permission to use it: the chapter has to say it first (enforced in code).
  const hero = pickProtagonistEntry(usable);
  const heroAlias = hero ? buildProtagonistHandles(hero)[0] : null;
  const aliasLine = hero
    ? `PROTAGONIST: ${hero.name} is the lead. Full name on first appearance, then the short name when the subject changes, when two people of the same gender share a scene, or after a long absence; use "he" in between. Clarity beats variety. The name may appear once the chapter has printed it on the page; never invent a new name. Never call the lead "our boy", "bro", "my guy", "the glasses kid" or "the protagonist".`
    : 'PROTAGONIST: no protagonist confirmed — use "he" for the lead and a visible role for everyone else. Never invent a name.';

  return `${lines}\n\n${aliasLine}`;
}

function resolvePanelCast(raw: string, cast: CastIdentity[]): CastIdentity | null {
  const key = normalizeCastKey(raw);
  if (!key) return null;

  const exact = cast.find((c) =>
    [c.name, ...(c.aliases || [])].some((n) => normalizeCastKey(n) === key)
  );
  if (exact) return exact;

  if (isPlaceholderCastName(raw)) {
    const role = key.includes('antagonist') || key.includes('villain') || key.includes('enemy')
      ? 'antagonist'
      : key.includes('protagonist') || key.includes('hero') || key.includes('lead')
        ? 'protagonist'
        : '';
    if (role) {
      const matches = cast.filter((c) => normalizeCastKey(c.role || '').includes(role));
      if (matches.length === 1) return matches[0];
    }
    return null;
  }

  // Partial name: "Hana" vs "Hana Park", or a nickname embedded in a longer tag.
  // Token-boundary only, so "art" never matches "party".
  const partial = cast.find((c) =>
    [c.name, ...(c.aliases || [])].some((n) => castLabelMatches(n, raw))
  );
  return partial || null;
}

interface DescriptorMatch {
  start: number;
  end: number;
  text: string;
}

const DESCRIPTOR_PATTERN = /\b(?:the|a|an)\s+((?:[a-z][a-z'-]*\s+){0,3})(figure|man|woman|boy|girl|student|protagonist|antagonist|stranger|guardian|adult|teen|teenager|person|youth|kid|bully|bullies|leader|teacher|father|mother|parent|elder|savior|rescuer|thug|official|doctor|officer|merchant|gang member|gang)\b/gi;

const ROLE_SCORES: Array<{ test: RegExp; role: string; score: number }> = [
  { test: /\bprotagonist\b|\bhero\b|\blead\b/i, role: 'protagonist', score: 8 },
  { test: /\bantagonist\b|\bvillain\b|\benemy\b/i, role: 'antagonist', score: 7 },
  { test: /\bbully\b|\bbullies\b|\bthug\b|\bgang\b/i, role: 'antagonist', score: 5 },
  { test: /\bguardian\b|\bfather\b|\bmother\b|\bparent\b|\bparental\b|\belder\b|\badult\b|\bteacher\b|\bstern\b|\bprotective\b|\bsavior\b|\brescuer\b/i, role: '', score: 0 }
];

const GROUP_LABEL_PATTERN = /\b(members|member|gang|group|bullies|students|guards|soldiers|classmates|thugs|forces|hostiles|mob|crowd|enemies)\b/;

function isGroupLabel(value: string): boolean {
  return GROUP_LABEL_PATTERN.test(normalizeCastKey(value));
}

/**
 * Scores a generic descriptor ("the stern figure") against the cast, restricted
 * to the people actually in the panel when the vision pass identified them.
 */
function matchDescriptorToCast(
  descriptor: string,
  panelCast: CastIdentity[],
  cast: CastIdentity[]
): CastIdentity | null {
  const pool = panelCast.length > 0 ? panelCast : cast;
  if (pool.length === 0) return null;

  const descKey = normalizeCastKey(descriptor);
  if (!descKey) return null;
  const descWords = descKey.split(' ').filter((w) => w.length > 2);

  // Never collapse a group into one person: "the bully gang" is not the bully
  // leader, and renaming them would delete the gang from the story.
  if (isGroupLabel(descKey)) {
    return null;
  }

  let best: CastIdentity | null = null;
  let bestScore = 0;
  let secondScore = 0;

  for (const entry of pool) {
    let score = 0;
    const entryRole = normalizeCastKey(entry.role || '');

    for (const rule of ROLE_SCORES) {
      if (!rule.test.test(descKey)) continue;
      if (rule.role && entryRole.includes(rule.role)) score += rule.score;
      if (!rule.role) {
        const corpus = normalizeCastKey([
          entry.name,
          ...(entry.aliases || []),
          ...(entry.visualIdentifiers || []),
          entry.role || ''
        ].join(' '));
        if (rule.test.test(corpus)) score += 4;
      }
    }

    const corpus = normalizeCastKey([
      entry.name,
      ...(entry.aliases || []),
      ...(entry.visualIdentifiers || []),
      entry.role || ''
    ].join(' '));
    for (const word of descWords) {
      if (corpus.includes(word)) score += 3;
    }
    // A role survivor in a panel with exactly one supporting adult is almost
    // always that adult.
    if (pool.length === 1) score += 2;

    if (score > bestScore) {
      secondScore = bestScore;
      bestScore = score;
      best = entry;
    } else if (score > secondScore) {
      secondScore = score;
    }
  }

  if (!best || bestScore < 4) return null;
  if (secondScore > 0 && bestScore - secondScore < 2) return null;
  return best;
}

export interface LabelEnforcementResult {
  narration: string;
  issues: string[];
}

/**
 * Replaces leftover generic role labels with the real cast name when the match
 * is unambiguous. Never guesses when two cast members fit equally.
 */
export function enforceCastLabels(
  narration: string,
  panelCharacterNames: string[] | undefined,
  cast: CastIdentity[]
): LabelEnforcementResult {
  const text = (narration || '').trim();
  if (!text || cast.length === 0) return { narration: text, issues: [] };

  const panelCast = (panelCharacterNames || [])
    .map((name) => resolvePanelCast(name, cast))
    .filter((c): c is CastIdentity => !!c);

  const knownNameKeys = new Set(
    cast.flatMap((c) => [c.name, ...(c.aliases || [])]).map(normalizeCastKey).filter(Boolean)
  );

  const issues: string[] = [];
  const matches: DescriptorMatch[] = [];
  let match: RegExpExecArray | null;
  DESCRIPTOR_PATTERN.lastIndex = 0;
  while ((match = DESCRIPTOR_PATTERN.exec(text)) !== null) {
    matches.push({ start: match.index, end: match.index + match[0].length, text: match[0] });
  }
  if (matches.length === 0) return { narration: text, issues };

  // Never touch a descriptor that is itself a known name/alias.
  const candidates = matches.filter((m) => {
    const key = normalizeCastKey(m.text);
    if (knownNameKeys.has(key)) return false;
    return true;
  });
  if (candidates.length === 0) return { narration: text, issues };

  // If the narration already names someone, only replace labels that resolve to
  // a *different* character than the named one.
  const namedInText = cast.filter((c) =>
    [c.name, ...(c.aliases || [])].some((n) => {
      const nk = normalizeCastKey(n);
      return nk.length >= 3 && text.toLowerCase().includes(nk);
    })
  );

  let output = '';
  let cursor = 0;
  for (const candidate of candidates) {
    // A group label is already correct — leave "the bully gang" as a collective.
    if (isGroupLabel(candidate.text)) continue;

    const target = matchDescriptorToCast(candidate.text, panelCast, cast);
    if (!target) {
      issues.push(`Unresolved cast label "${candidate.text}" — narration may rename a known character.`);
      continue;
    }
    if (namedInText.length === 1 && namedInText[0] === target) {
      continue;
    }

    output += text.slice(cursor, candidate.start);
    // Sentence start or after a full stop -> capitalise the name. Mid-sentence
    // "The ..." monikers keep a lowercase article ("judged by the Stern Guardian").
    const before = text.slice(0, candidate.start).trimEnd();
    const atSentenceStart = before.length === 0 || /[.!?]$/.test(before);
    let replacement = target.name;
    if (atSentenceStart) {
      replacement = replacement.charAt(0).toUpperCase() + replacement.slice(1);
    } else if (/^The\s/.test(replacement)) {
      replacement = `the ${replacement.slice(4)}`;
    }
    output += replacement;
    cursor = candidate.end;
  }
  output += text.slice(cursor);

  return { narration: output.replace(/\s{2,}/g, ' ').trim(), issues };
}

/**
 * Finds recurring people described only by appearance ("the stern guardian",
 * "the blonde bully leader") that discovery missed, so they can still be part
 * of the cast instead of living as anonymous labels in narration.
 */
export function discoverRecurringDescriptors(
  panels: Array<{ visualDescription?: string; characters?: string[] }>,
  cast: CastIdentity[]
): CastIdentity[] {
  const counts = new Map<string, { display: string; count: number }>();
  const known = new Set(cast.flatMap((c) => [c.name, ...(c.aliases || [])]).map(normalizeCastKey));

  for (const panel of panels) {
    const text = (panel.visualDescription || '');
    if (!text) continue;
    const seenInPanel = new Set<string>();
    let match: RegExpExecArray | null;
    DESCRIPTOR_PATTERN.lastIndex = 0;
    while ((match = DESCRIPTOR_PATTERN.exec(text)) !== null) {
      const full = match[0].replace(/\s+/g, ' ').trim();
      const key = normalizeCastKey(full);
      if (!key || seenInPanel.has(key)) continue;
      // Skip bare "the man"/"a woman": too generic to be an identity.
      if (key.split(' ').length < 3 && !/\b(protagonist|antagonist|guardian|bully|leader|father|mother|teacher|elder)\b/.test(key)) continue;
      if (isPlaceholderCastName(full)) continue;
      if (known.has(key)) continue;
      seenInPanel.add(key);
      const entry = counts.get(key) || { display: full, count: 0 };
      entry.count += 1;
      counts.set(key, entry);
    }
  }

  const discovered: CastIdentity[] = [];
  const GENERIC_TOKENS = new Set([
    'the', 'a', 'an', 'figure', 'person', 'man', 'woman', 'boy', 'girl',
    'student', 'adult', 'member', 'members', 'group', 'leader', 'young',
    'older', 'elderly', 'tall', 'short'
  ]);
  const knownCorpus = cast.map((c) => normalizeCastKey([
    c.name,
    ...(c.aliases || []),
    ...(c.visualIdentifiers || []),
    c.role || ''
  ].join(' ')));

  for (const [key, entry] of counts) {
    // A strong role noun ("the stern guardian") is an identity after a single
    // appearance; a generic "the tall figure" needs to recur.
    const strongRole = /\b(guardian|father|mother|parent|teacher|elder|bully|leader|headmaster|principal)\b/.test(key);
    if (entry.count < 2 && !strongRole) continue;

    // If a named cast member already carries one of these distinctive traits
    // ("blonde", "masked", "grey"), this is probably the same person under a
    // description. Do not create a second identity.
    const distinctive = key.split(' ').filter((w) => w.length > 3 && !GENERIC_TOKENS.has(w));
    const alreadyKnown = knownCorpus.some((corpus) =>
      distinctive.some((token) => corpus.split(' ').includes(token)) ||
      distinctive.filter((token) => corpus.includes(token)).length >= 2
    );
    if (alreadyKnown) continue;
    const role = /\bbully\b|\bbullies\b|\bthug\b|\bgang\b/i.test(key)
      ? 'antagonist'
      : /\bguardian\b|\bfather\b|\bmother\b|\bparent\b|\bteacher\b|\belder\b|\badult\b/i.test(key)
        ? 'supporting'
        : 'supporting';
    const display = entry.display
      .replace(/^(the|a|an)\s+/i, '')
      .split(/\s+/)
      .map((word, i) => (i === 0 || !/^(of|the|and|a|an)$/i.test(word))
        ? word.charAt(0).toUpperCase() + word.slice(1)
        : word)
      .join(' ');
    discovered.push({
      name: display,
      role,
      aliases: [],
      visualIdentifiers: [normalizeCastKey(entry.display)]
    });
  }
  return discovered;
}
