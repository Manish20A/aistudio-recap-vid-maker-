/**
 * Locked cast for a series.
 *
 * Manhwa art rarely prints names, so the writer used to fall back to "the
 * student" / "the man in the suit" for everyone — and swapped them between
 * panels. This module assigns one identity per person, once, and keeps it for
 * the whole series:
 *
 *  - a name is used only when the page or the roster actually prints one,
 *  - everyone else gets a stable, collision-checked visible handle
 *    ("the bully", "the man in the grey suit"),
 *  - the studio never fabricates a proper noun for an unnamed character.
 */
import type { CastIdentity } from './castIdentity.js';
import type { CharacterRegistryEntry } from '../types/recap.js';
import type { MemoryPanel } from './storyMemory.js';
import { cleanCastAlias, cleanPersonName, isValidPersonName } from './nameValidity.js';

/** "Kim Jae-min" -> "Jae-min"; "Jae-min" -> "Jae-min". */
function shortNameOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1] : name.trim();
}

type Role = CharacterRegistryEntry['role'];

const ROLE_TESTS: Array<[Role, RegExp]> = [
  ['protagonist', /\b(protagonist|hero|lead|main character|main lead)\b/i],
  ['antagonist', /\b(antagonist|villain|bully|bullying|thug|delinquent|enforcer)\b/i],
  ['authority', /\b(teacher|professor|guard|officer|principal|security|monitor|adult)\b/i]
];

function classify(label: string): Role {
  for (const [role, test] of ROLE_TESTS) {
    if (test.test(label)) return role;
  }
  return 'side';
}

const TRAITS: Array<[RegExp, string]> = [
  [/\bblond|blonde\b/i, 'blond'],
  [/\bglasses|bespectacled|spectacles\b/i, 'glasses'],
  [/\bsuit|tie\b/i, 'suit'],
  [/\bmask|hood\b/i, 'masked'],
  [/\bscar\b/i, 'scarred'],
  [/\bbald\b/i, 'bald'],
  [/\btall\b/i, 'tall'],
  [/\bbeard\b/i, 'bearded']
];

/**
 * Neutral noun used only when a person has neither a printed name nor a visible
 * role/trait the panels can ground. It must not assume a school, a genre or a
 * setting: a new manhwa gets its own labels from its own art.
 */
const ROLE_NOUN: Record<Role, string> = {
  protagonist: 'lead',
  antagonist: 'rival',
  authority: 'official',
  side: 'bystander'
};

function traitsOf(label: string): string[] {
  return TRAITS.filter(([test]) => test.test(label)).map(([, trait]) => trait);
}

interface Bucket {
  role: Role;
  aliases: string[];
  aliasCounts: Map<string, number>;
  panels: number;
  firstScene: number;
  traits: string[];
  /** Present in the roster (or resolved to it), not a one-off vision label. */
  declared: boolean;
}

/**
 * A plural antagonist label ("The Bullies", "the guards") is a group, not a
 * person. Giving the group a Korean name reads as a brand-new character.
 */
const GROUP_LABEL = /\b(?:bullies|thugs|gang|gangsters|guards|students|men|kids|classmates|enemies|soldiers|minions|henchmen|attackers|assailants|brothers|sisters|girls|boys|forces|hostiles|mob|crowd)\b/i;

function isGroupBucket(bucket: Bucket): boolean {
  return bucket.aliases.some((alias) => GROUP_LABEL.test(alias));
}

/** "Kim Jae-min", "Chairman Go", "Jay", "Johnny" — a printed identity. */
function isRealPersonName(name: string): boolean {
  return isValidPersonName(name);
}

/** Declared cast role, when it says something more specific than the label does. */
function declaredRoleOf(entry: CastIdentity): Role | undefined {
  const declared = (entry.role || '').toLowerCase();
  if (/protagonist|hero|lead|main character/.test(declared)) return 'protagonist';
  if (/antagonist|villain/.test(declared)) return 'antagonist';
  if (/teacher|professor|guard|officer|principal|security/.test(declared)) return 'authority';
  return undefined;
}

function registryKey(value: string): string {
  return (value || '')
    .toLowerCase()
    .replace(/^the\s+/, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Token-boundary phrase check: "hana" is in "hana park", "art" is not in "party". */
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

/** True when two cast labels/forms refer to the same name phrase at token boundaries. */
export function castKeysMatch(a: string, b: string): boolean {
  const ak = registryKey(a);
  const bk = registryKey(b);
  if (!ak || !bk) return false;
  if (ak === bk) return true;
  const shorter = ak.length <= bk.length ? ak : bk;
  const longer = ak.length <= bk.length ? bk : ak;
  if (shorter.length < 4) return false;
  return keyTokensContain(longer, shorter);
}

const REGISTRY_PLACEHOLDER_RE =
  /^(?:the\s+)?(?:figure|person|individual|character|protagonist|antagonist|villain|hero|heroine|lead|main character|main lead|adversary|enemy)(?:\s*\(.*\))?$/i;

function isRegistryPlaceholderName(value: string | undefined): boolean {
  const clean = (value || '').replace(/\s+/g, ' ').trim();
  if (!clean) return true;
  if (/^(?:unknown|unnamed|the one\b)/i.test(clean)) return true;
  return REGISTRY_PLACEHOLDER_RE.test(clean);
}

function canonicalFormsOfName(name: string): string[] {
  const key = registryKey(name);
  if (!key) return [];
  const tokens = key.split(' ').filter(Boolean);
  const forms = new Set<string>([key]);
  if (tokens.length > 1) {
    const short = tokens[tokens.length - 1];
    if (short.length >= 3) forms.add(short);
  }
  return Array.from(forms);
}

function namesCanonicallyOverlap(a: string, b: string): boolean {
  const af = canonicalFormsOfName(a);
  const bf = canonicalFormsOfName(b);
  for (const x of af) {
    for (const y of bf) {
      if (x === y) return true;
      const shorter = x.length <= y.length ? x : y;
      const longer = x.length <= y.length ? y : x;
      if (shorter.length >= 3 && keyTokensContain(longer, shorter)) return true;
    }
  }
  return false;
}

function dedupeRegistryStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const clean = (value || '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

/**
 * Repairs a carried registry before it is reused. Prompt-era registries (and
 * stale autosaves from before identity locks) can contain:
 *  - a placeholder as an epithet or alias ("the figure"),
 *  - another real character's name stored as an alias,
 *  - an unnamed copy of a named character, or a short-name copy of the lead,
 *  - duplicate side entries for the protagonist.
 *
 * The sanitizer folds same-name copies, drops cross-person aliases, promotes an
 * unnamed entry only when it carries a real printed name, and replaces generic
 * "the figure" epithets with neutral role nouns. It never invents a proper name.
 */
export function sanitizeCharacterRegistry(
  existing: CharacterRegistryEntry[] | undefined
): CharacterRegistryEntry[] {
  if (!Array.isArray(existing) || existing.length === 0) return [];
  const roles: Role[] = ['protagonist', 'antagonist', 'authority', 'side'];
  type Clean = CharacterRegistryEntry & { aliases: string[] };

  const cleaned: Clean[] = [];
  for (const raw of existing) {
    if (!raw || typeof raw !== 'object') continue;
    const role: Role = roles.includes(raw.role as Role) ? (raw.role as Role) : 'side';
    // Stale registries can carry OCR fragments ("YoL") or role phrases
    // ("Strong Hunter") as names, and job labels glued to a name
    // ("Healer Zaini") as aliases. Clean them before any merging happens.
    let name = cleanPersonName(raw.name);
    let shortName = cleanPersonName(raw.shortName);
    const rawAliases = (Array.isArray(raw.aliases) ? raw.aliases : [])
      .map((alias) => cleanCastAlias(alias))
      .filter((alias) => alias && !isRegistryPlaceholderName(alias));
    if (isRegistryPlaceholderName(name)) name = '';
    if (isRegistryPlaceholderName(shortName)) shortName = '';
    if (!name && !shortName && rawAliases.length === 0) continue;
    if (!shortName && name) shortName = shortNameOf(name);
    if (!name && isRealPersonName(shortName)) name = shortName;
    let epithet = (raw.epithet || '').replace(/\s+/g, ' ').trim() || undefined;
    if (epithet && isRegistryPlaceholderName(epithet)) epithet = undefined;
    const aliases = dedupeRegistryStrings([name, shortName, ...rawAliases].filter(Boolean));
    cleaned.push({
      id: String(raw.id || ''),
      name,
      shortName,
      role,
      assigned: !!raw.assigned,
      ...(epithet ? { epithet } : {}),
      ...(raw.appearance ? { appearance: raw.appearance } : {}),
      firstScene: Number.isFinite(raw.firstScene) ? Math.max(0, Number(raw.firstScene)) : 0,
      aliases
    });
  }
  if (cleaned.length === 0) return [];

  const roleRank: Record<Role, number> = { protagonist: 0, antagonist: 1, authority: 2, side: 3 };
  const absorbEntry = (into: Clean, from: Clean) => {
    into.aliases = dedupeRegistryStrings([
      ...into.aliases,
      ...from.aliases,
      from.name,
      from.shortName
    ].filter(Boolean));
    if (!into.name && from.name) into.name = from.name;
    if (!into.shortName && from.shortName) into.shortName = from.shortName;
    if (!into.epithet && from.epithet) into.epithet = from.epithet;
    if (!into.appearance && from.appearance) into.appearance = from.appearance;
    into.firstScene = Math.min(into.firstScene, from.firstScene);
    if (!from.assigned) into.assigned = false;
  };

  // Named entries whose names canonically overlap ("Yoo Hwayeong" /
  // "Hwayeong") are the same person; the strongest role/fullest name wins.
  const namedInputs = cleaned.filter((entry) => !!entry.name);
  const unnamedInputs = cleaned.filter((entry) => !entry.name);
  const groups: Clean[][] = [];
  for (const entry of namedInputs) {
    const group = groups.find((members) =>
      members.some((member) => namesCanonicallyOverlap(member.name, entry.name))
    );
    if (group) group.push(entry);
    else groups.push([entry]);
  }
  const keptNamed: Clean[] = [];
  for (const group of groups) {
    const ordered = [...group].sort((a, b) =>
      roleRank[a.role] - roleRank[b.role] ||
      b.name.split(/\s+/).length - a.name.split(/\s+/).length
    );
    const keeper = ordered[0];
    for (const member of ordered.slice(1)) absorbEntry(keeper, member);
    keptNamed.push(keeper);
  }

  // Unnamed entries that carry an alias matching a kept named entry fold into
  // that person. An unnamed entry whose alias is itself a real printed name is
  // promoted only when no entry owns that name yet.
  const unnamedKept: Clean[] = [];
  for (const entry of unnamedInputs) {
    const properAliases = entry.aliases.filter((alias) => isRealPersonName(alias));
    const owner = keptNamed.find((named) =>
      properAliases.some((alias) => namesCanonicallyOverlap(named.name, alias)) ||
      namesCanonicallyOverlap(named.name, entry.shortName)
    );
    if (owner) {
      absorbEntry(owner, entry);
      continue;
    }
    if (properAliases.length > 0) {
      const promotedName = properAliases[0];
      const existingOwner = keptNamed.find((named) =>
        namesCanonicallyOverlap(named.name, promotedName)
      );
      if (existingOwner) {
        absorbEntry(existingOwner, { ...entry, name: promotedName, shortName: shortNameOf(promotedName) });
        continue;
      }
      entry.name = promotedName;
      entry.shortName = entry.shortName || shortNameOf(promotedName);
      entry.aliases = dedupeRegistryStrings([entry.name, entry.shortName, ...entry.aliases]);
      keptNamed.push(entry);
      continue;
    }
    unnamedKept.push(entry);
  }
  const kept: Clean[] = [...keptNamed, ...unnamedKept];

  // Remove aliases that belong to a different real character, and normalize
  // the generic "the figure" epithet that used to be the fallback.
  for (const entry of kept) {
    const ownProper = isRealPersonName(entry.name);
    const otherNames = kept
      .filter((other) => other !== entry && isRealPersonName(other.name) && !namesCanonicallyOverlap(other.name, entry.name))
      .map((other) => other.name);
    entry.aliases = dedupeRegistryStrings(
      entry.aliases.filter((alias) => {
        if (isRegistryPlaceholderName(alias)) return false;
        if (!isRealPersonName(alias)) return true;
        if (otherNames.some((otherName) => namesCanonicallyOverlap(otherName, alias))) return false;
        // A real-looking proper name is only kept as an alias when it is the
        // person's own name/short form; otherwise it is a second person.
        if (ownProper && !namesCanonicallyOverlap(entry.name, alias)) return false;
        return true;
      }).concat([entry.name, entry.shortName].filter(Boolean))
    );
    if (!entry.epithet) {
      // A named protagonist needs no epithet; an unnamed lead or any supporting
      // entry gets a neutral role noun instead of the old generic "the figure".
      if (!(entry.role === 'protagonist' && entry.name)) {
        entry.epithet = `the ${ROLE_NOUN[entry.role]}`;
      }
    } else if (isRegistryPlaceholderName(entry.epithet)) {
      if (entry.role === 'protagonist' && entry.name) delete entry.epithet;
      else entry.epithet = `the ${ROLE_NOUN[entry.role]}`;
    }
  }

  // Unique ids, even after folds.
  const usedIds = new Set<string>();
  return kept.map((entry, index) => {
    let id = entry.id || `char_${entry.role}_${index}`;
    if (usedIds.has(id)) {
      let suffix = 1;
      while (usedIds.has(`${id}_${suffix}`)) suffix += 1;
      id = `${id}_${suffix}`;
    }
    usedIds.add(id);
    return { ...entry, id, aliases: dedupeRegistryStrings(entry.aliases) };
  });
}

/**
 * Builds (or extends) the registry. Existing entries win: a series keeps the
 * same names from chapter to chapter, and a new manhwa starts from scratch.
 */
export function buildCharacterRegistry(params: {
  cast: CastIdentity[];
  panels: MemoryPanel[];
  /**
   * Series scoping happens at the caller (see geminiService `carryMemory`): a
   * registry is only handed in when it belongs to the same series. This module
   * never fabricates a name, so it needs no series key of its own.
   */
  existing?: CharacterRegistryEntry[];
  /** Real lead name from the roster, when the chapter actually has one. */
  protagonistName?: string;
  /** Real antagonist name from the roster, when the chapter actually has one. */
  antagonistName?: string;
  /**
   * When the story editor produced the cast, unresolved panel labels are not
   * new people: they are vision noise ("Hostile Forces", "The Bespectacled
   * Student") that would otherwise enter the sheet beside the real cast.
   */
  strict?: boolean;
}): CharacterRegistryEntry[] {
  const { cast, panels, protagonistName, antagonistName, strict = false } = params;
  const existing = sanitizeCharacterRegistry(params.existing);
  // Only real printed names may seed the registry; a stale carried value such
  // as "YoL" or "Strong Hunter" must not become a character's name.
  const cleanProtagonistName = cleanPersonName(protagonistName || '');
  const cleanAntagonistName = cleanPersonName(antagonistName || '');
  const buckets = new Map<string, Bucket>();

  // A panel label ("the bullied student") usually names the same person the
  // roster already knows ("The Student"). Without this resolution the lead gets
  // a second identity as a side character in his own chapter. Match whole name
  // tokens only ("Hana" matches "Hana Park"; "art" never matches "party").
  const resolveCast = (label: string): CastIdentity | undefined => {
    const key = registryKey(label);
    if (!key) return undefined;
    return cast.find((entry) => {
      const forms = [entry.name, ...(entry.aliases || [])];
      return forms.some((form) => {
        const formKey = registryKey(form || '');
        return !!formKey && (formKey === key || (formKey.length >= 4 && castKeysMatch(formKey, key)));
      });
    });
  };

  // The registry needs a non-empty seed even when the editor knows a person only
  // by a visible role ("the father"). The seed is the bucket's first alias.
  const castSeed = (entry: CastIdentity): string =>
    entry.name || (entry.aliases || []).find((alias) => /^the\b/i.test(alias || '')) || '';

  const note = (
    label: string,
    panelIndex: number,
    roleOverride?: Role,
    extraAlias?: string,
    keyOverride?: string
  ) => {
    const clean = (label || '').trim();
    if (!clean || clean.length < 2) return;
    const role = roleOverride || classify(clean);
    const key = keyOverride || `label:${registryKey(clean)}`;
    const bucket = buckets.get(key) || {
      role,
      aliases: [],
      aliasCounts: new Map<string, number>(),
      panels: 0,
      firstScene: panelIndex,
      traits: [],
      declared: false
    };
    for (const alias of [clean, extraAlias]) {
      if (!alias) continue;
      if (!bucket.aliases.includes(alias)) bucket.aliases.push(alias);
    }
    bucket.aliasCounts.set(clean, (bucket.aliasCounts.get(clean) || 0) + 1);
    bucket.panels += 1;
    bucket.firstScene = Math.min(bucket.firstScene, panelIndex);
    bucket.traits = Array.from(new Set([...bucket.traits, ...traitsOf(`${clean} ${extraAlias || ''}`)]));
    buckets.set(key, bucket);
  };

  for (const panel of panels) {
    for (const label of panel.characters || []) {
      const resolved = resolveCast(label);
      if (resolved) {
        const seed = castSeed(resolved);
        if (!seed) continue;
        const key = `cast:${registryKey(seed)}`;
        note(
          seed,
          panel.index,
          declaredRoleOf(resolved) || classify(seed),
          label,
          key
        );
        const bucket = buckets.get(key);
        if (bucket) bucket.declared = true;
      } else {
        if (!strict) note(label, panel.index);
      }
    }
  }
  for (const entry of cast) {
    // The story editor may know a person only by their visible role ("the
    // father"). Seed that role as the bucket so the registry does not fall back
    // to the most-seen vision label and promote a group to the lead.
    const seed = castSeed(entry);
    if (!seed) continue;
    const key = `cast:${registryKey(seed)}`;
    note(seed, 0, declaredRoleOf(entry), undefined, key);
    const bucket = buckets.get(key);
    if (bucket) bucket.declared = true;
  }

  const ordered = Array.from(buckets.values()).sort((a, b) => {
    const rank: Record<Role, number> = { protagonist: 0, antagonist: 1, authority: 2, side: 3 };
    if (rank[a.role] !== rank[b.role]) return rank[a.role] - rank[b.role];
    return b.panels - a.panels;
  });

  // A chapter with no labelled lead: the most-seen person is the lead. A group
  // ("Hostile Forces") is never a person, so it is never promoted.
  if (!ordered.some((b) => b.role === 'protagonist') && ordered.length > 0) {
    const people = ordered.filter((bucket) => !isGroupBucket(bucket));
    const top = [...people].sort((a, b) => b.panels - a.panels)[0];
    if (top) {
      top.role = 'protagonist';
      ordered.sort((a, b) => {
        const rank: Record<Role, number> = { protagonist: 0, antagonist: 1, authority: 2, side: 3 };
        if (rank[a.role] !== rank[b.role]) return rank[a.role] - rank[b.role];
        return b.panels - a.panels;
      });
    }
  }

  const used = new Set<string>(existing.map((e) => e.name.toLowerCase()).filter(Boolean));
  const result: CharacterRegistryEntry[] = [];
  const kept: Bucket[] = [];

  for (const bucket of ordered) {
    // A collective is not a person and never enters the cast sheet.
    if (isGroupBucket(bucket)) continue;
    if (bucket.role === 'side' && !bucket.declared && bucket.panels < 3) continue;
    if (result.length >= 5) break;
    kept.push(bucket);
  }

  for (const bucket of kept) {
    const prior = existing.find((entry) =>
      entry.role === bucket.role &&
      entry.aliases.some((alias) => bucket.aliases.some((label) => castKeysMatch(alias, label)))
    );
    const appearance = bucket.traits.length > 0 ? bucket.traits.join(', ') : undefined;
    // Only a name the roster or the page actually provides is a name. When the
    // art prints none, the person stays unnamed and is referred to by a visible
    // role/trait ("the bully", "the man in the grey suit"). The studio never
    // fabricates a proper noun: an invented Korean name is indistinguishable
    // from a real character and poisons the cast sheet for the whole series.
    const rosterName = bucket.aliases
      .map((alias) => cleanCastAlias(alias))
      .find(isRealPersonName);
    const realName = bucket.role === 'protagonist'
      ? cleanProtagonistName || rosterName
      : bucket.role === 'antagonist'
        ? cleanAntagonistName || rosterName
        : rosterName;
    const group = isGroupBucket(bucket);
    const realKey = realName && !group && !used.has(realName.toLowerCase()) ? realName : undefined;
    if (realKey) used.add(realKey.toLowerCase());
    // A prior invented stand-in (assigned: true) is discarded; a prior printed
    // name is kept so the series does not rename someone between chapters.
    const priorRealName = prior && !prior.assigned && prior.name ? prior.name : '';
    const base = priorRealName
      ? { name: priorRealName, shortName: prior.shortName || shortNameOf(priorRealName), assigned: false }
      : realKey
        ? { name: realKey, shortName: shortNameOf(realKey), assigned: false }
        : { name: '', shortName: '', assigned: false };

    const entry: CharacterRegistryEntry = {
      id: prior?.id || `char_${bucket.role}_${result.length}`,
      name: base.name,
      shortName: base.shortName,
      role: bucket.role,
      assigned: base.assigned,
      appearance: prior?.appearance || appearance,
      firstScene: prior ? prior.firstScene : bucket.firstScene,
      aliases: Array.from(new Set([
        ...(prior?.aliases || []),
        ...bucket.aliases.map((alias) => cleanCastAlias(alias))
      ].filter(Boolean)))
    };

    // The lead also needs a grounded handle when no name is printed; otherwise
    // the writer falls back to "our boy" or invents a name of its own.
    if (entry.role !== 'protagonist' || !entry.name) {
      entry.epithet = buildEpithet(bucket, result);
    }
    result.push(entry);
  }

  return sanitizeCharacterRegistry(result);
}

/** "the blond enforcer", "the man in the grey suit" — never "the glasses kid". */
function buildEpithet(bucket: Bucket, already: CharacterRegistryEntry[]): string {
  const usedTraits = new Set(
    already.map((entry) => (entry.epithet || '').toLowerCase()).join(' ').split(/[^a-z]+/).filter(Boolean)
  );
  const trait = bucket.traits.find((t) => !usedTraits.has(t));
  const noun = ROLE_NOUN[bucket.role];
  if (!trait) {
    // A side bucket that is mostly one visible role ("the father", "the coach")
    // should keep that role, not fall back to the generic noun.
    const label = dominantRoleLabel(bucket);
    if (label) return label;
    return `the ${noun}`;
  }
  if (trait === 'suit') return 'the man in the grey suit';
  if (trait === 'blond') return `the blond ${noun}`;
  if (trait === 'glasses') return `the ${noun} with glasses`;
  if (trait === 'masked') return 'the masked stranger';
  return `the ${trait} ${noun}`;
}

/**
 * The visible role this bucket is mostly made of. A bucket that mixes many
 * one-off classmates has no stable role, and inventing one ("the classmate" for
 * the father) is worse than leaving the generic noun.
 */
function dominantRoleLabel(bucket: Bucket): string | undefined {
  const labels = [...bucket.aliasCounts.entries()]
    .map(([label, count]) => ({ label: label.trim(), count }))
    .filter(({ label }) => /^the\b/i.test(label) && label.split(/\s+/).length <= 4)
    .sort((a, b) => b.count - a.count);
  if (labels.length === 0) return undefined;
  const total = labels.reduce((sum, item) => sum + item.count, 0);
  if (total === 0 || labels[0].count / total < 0.5) return undefined;
  return labels[0].label.toLowerCase();
}

export function protagonistOf(registry: CharacterRegistryEntry[]): CharacterRegistryEntry | null {
  return registry.find((entry) => entry.role === 'protagonist') || null;
}

/** Prompt block: one person, one name, one way to refer to them. */
export function renderCharacterRegistry(registry: CharacterRegistryEntry[]): string {
  if (registry.length === 0) {
    return 'CAST: no cast confirmed. Use "he" for the lead and a visible role for everyone else. Never invent a name.';
  }
  const lines = registry.map((entry) => {
    const bits: string[] = [];
    if (entry.role === 'protagonist') bits.push('the lead');
    else if (entry.epithet && entry.name) bits.push(entry.epithet);
    if (entry.appearance) bits.push(entry.appearance);
    const seen = entry.aliases
      .filter((alias) => {
        const key = registryKey(alias);
        return key && key !== registryKey(entry.name) && key !== registryKey(entry.epithet || '');
      })
      .slice(0, 2);
    if (seen.length > 0) bits.push(`seen as ${seen.join(' / ')}`);
    const identity = entry.role === 'protagonist'
      ? entry.name && entry.shortName && entry.shortName !== entry.name
        ? `${entry.name} (say "${entry.name}" once, then "${entry.shortName}")`
        : entry.name || entry.epithet || 'the lead'
      : entry.name
        ? `${entry.name}${entry.epithet ? ` / ${entry.epithet}` : ''}`
        : entry.epithet || 'a side character';
    return `- ${identity}${bits.length ? ` — ${bits.join('; ')}` : ''}`;
  });

  return `CAST (locked — one person, one way to refer to them):
${lines.join('\n')}
Only names printed on the page or already printed earlier in the series are real names. When the art prints no name, refer to that person with the visible role or trait shown above ("the bully", "the man in the grey suit"); never invent a proper name, and never call the lead "the student", "the glasses kid" or "our boy".
NAME USE: name a person when they first appear or when the subject changes; use "he"/"she"/"they" in between. Clarity beats repetition.`;
}

/**
 * Deterministic name introduction. The model is asked to name people; this
 * makes sure a real printed name is actually spoken the first time the chapter
 * reaches that person. Only a leading pronoun is swapped, so no sentence is
 * restructured, and there is no words-since-name timer.
 */
export function applyNameCadence(
  lines: Array<{ narration: string; characters?: string[]; panelIndex?: number }>,
  registry: CharacterRegistryEntry[]
): string[] {
  const out = lines.map((line) => line.narration);
  if (registry.length === 0) return out;

  const labelMatches = (label: string, entry: CharacterRegistryEntry) => {
    const key = label.toLowerCase().replace(/^the\s+/, '').trim();
    return entry.aliases.some((alias) => {
      const aliasKey = alias.toLowerCase().replace(/^the\s+/, '').trim();
      return aliasKey === key || (aliasKey.length >= 3 && castKeysMatch(aliasKey, key));
    });
  };

  for (const entry of registry) {
    if (!entry.name) continue;
    // A card can print the name in capitals ("XIAOCHAN"). The voice track reads
    // the name, not the lettering style, so the cadence uses sentence case.
    const displayName = (value?: string) => {
      const name = (value || '').trim();
      if (!name) return '';
      return /^[A-Z][A-Z\s'’-]{1,}$/.test(name)
        ? name.toLowerCase().replace(/\b[a-z]/g, (char) => char.toUpperCase())
        : name;
    };
    const forms = [displayName(entry.name), displayName(entry.shortName), entry.epithet].filter(Boolean) as string[];

    for (let i = 0; i < out.length; i++) {
      const line = out[i];
      const mentions = forms.some((form) => new RegExp(`\\b${escapeRegExp(form)}\\b`, 'i').test(line));
      if (mentions) continue;

      // Only name a person when they are the only locked cast member on the
      // panel. A pronoun over a two-person panel is ambiguous, and guessing is
      // exactly the misidentification this module exists to prevent.
      const onPanel = registry.filter((candidate) =>
        (lines[i].characters || []).some((label) => labelMatches(label, candidate))
      );
      if (onPanel.length !== 1 || onPanel[0] !== entry) continue;

      // One introduction per person: the first time the chapter reaches them.
      // There is no numeric re-name cadence; repeating a name on a words-since
      // timer was reading as a machine and fighting the writer's cadence.
      const isFirst = (lines[i].panelIndex ?? i) === entry.firstScene;
      if (!isFirst) continue;
      if (!/^(He|She|They)\s+/.test(line)) continue;
      out[i] = line.replace(/^(He|She|They)\s+/, `${displayName(entry.name)} `);
    }
  }

  return out;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
