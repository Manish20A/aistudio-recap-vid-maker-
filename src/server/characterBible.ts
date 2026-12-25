/**
 * Character bible.
 *
 * The reconstruction records what happened; this stage records what the panels
 * establish about the people in it. It turns the locked cast plus the chapter's
 * evidence into a small, provenance-tagged dossier:
 *
 *   ability       what a person can do, when the panels state or show it
 *   goal          what they are trying to do, only from stated intent
 *   relationship  how two people are connected, only from stated/shown evidence
 *   state         condition, location and last action (chapter-scoped)
 *
 * Two rules keep it honest:
 *  - a fact exists only when a panel, a printed line or a reconstruction claim
 *    supports it; nothing is inferred from genre or from a role label;
 *  - every fact keeps its provenance, so an `inferred` claim stays a hypothesis
 *    and an unconfirmed `unknown` claim can never be narrated as a fact.
 *
 * `series` is durable memory for the next chapter; `chapter` is this chapter's
 * reading and the only place transient state belongs. The stage is deterministic
 * and text-only, so it is safe to run on the default path.
 */
import type {
  ActionRead,
  BibleEvidenceType,
  BibleFactKind,
  CharacterBible,
  CharacterBibleEntry,
  CharacterBibleFact,
  CharacterRegistryEntry
} from '../types/recap.js';
import type { PanelUnderstanding } from './storyEditor.js';
import type { StoryReconstruction } from './storyReconstruction.js';
import type { CastIdentity } from './castIdentity.js';
import {
  isCaptionName,
  isGroupCastName,
  isPlaceholderCastName,
  normalizeCastKey
} from './castIdentity.js';
import { INJURY_PATTERN, detectLocation } from './storyMemory.js';

export interface BiblePanel {
  index: number;
  visual: string;
  ocr: string;
  characters: string[];
  action?: ActionRead;
  understanding?: PanelUnderstanding;
}

export interface BuildCharacterBibleParams {
  /** Editor/vision cast, used when no registry exists yet. */
  cast?: CastIdentity[];
  /** Locked series cast. Wins over `cast` when both are present. */
  registry?: CharacterRegistryEntry[];
  /** Every panel read this chapter, before pruning. */
  panels: BiblePanel[];
  /** Verified timeline; claims supply provenance and panel refs. */
  reconstruction?: StoryReconstruction | null;
  /** Carried series memory from the previous chapter. */
  previous?: CharacterBible | null;
  maxCharacters?: number;
}

const MAX_CHARACTERS = 10;
const MAX_FACTS_PER_KIND = 3;
const MAX_STATE_FACTS = 4;
const MAX_FACT_CHARS = 200;

/** Intent words. Only stated text or a claim can support a goal. */
const GOAL_RE = /\b(?:i|he|she|they|we)\s+(?:will|must|have to|has to|need to|want(?:s)? to|plan(?:s)? to|intend(?:s)? to|swore|promised|vowed)\b|\b(?:goal|objective|mission|revenge|avenge|protect|save|find|kill|destroy|stop|become|take back|get stronger)\b/i;

/** Capability words. An observed ability is still an observed fact. */
const ABILITY_RE = /\b(?:abilit(?:y|ies)|powers?|skills?|techniques?|magic|mana|awaken(?:ed|ing)?|curse|blessing|talent|system|level|quest|aura|swordsmanship|martial arts|regenerat\w*|summon\w*|heal\w*)\b/i;

/** Kinship / alliance words. A relationship needs a shown or stated link. */
const RELATION_RE = /\b(?:brother|sister|father|mother|son|daughter|parent|husband|wife|fianc\w*|friend|ally|enemy|rival|teacher|student|master|servant|guardian|comrade|partner|boss|subordinate|king|queen|prince|princess|uncle|aunt|cousin|grandfather|grandmother)\b/i;

const EVIDENCE_RANK: Record<BibleEvidenceType, number> = {
  observed: 3,
  stated: 2,
  inferred: 1,
  unknown: 0
};

function cleanLine(value: string, max = MAX_FACT_CHARS): string {
  return (value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function uniqueStrings(values: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const text = (value || '').trim();
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function uniqueNumbers(values: number[]): number[] {
  return Array.from(new Set(values.filter((value) => Number.isFinite(value)))).sort((a, b) => a - b);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function usableName(name: string | undefined): boolean {
  const text = (name || '').trim();
  return !!text && !isCaptionName(text) && !isGroupCastName(text);
}

function keysOf(entry: CharacterBibleEntry): string[] {
  return uniqueStrings([entry.name, entry.shortName, ...entry.aliases])
    .map(normalizeCastKey)
    .filter(Boolean);
}

function samePerson(a: CharacterBibleEntry, b: CharacterBibleEntry): boolean {
  const bKeys = new Set(keysOf(b));
  return keysOf(a).some((key) => bKeys.has(key));
}

function containsWords(outer: string, inner: string): boolean {
  if (!outer || !inner) return false;
  return new RegExp(`(?:^| )${escapeRegExp(inner)}(?: |$)`).test(outer);
}

/** A vision label ("the bully", "Kai") resolved to a known person. */
function matchesLabel(label: string, entry: CharacterBibleEntry): boolean {
  const key = normalizeCastKey(label);
  if (!key || key.length < 2) return false;
  return keysOf(entry).some((candidate) =>
    candidate === key ||
    (candidate.length >= 3 && containsWords(key, candidate)) ||
    (key.length >= 3 && containsWords(candidate, key))
  );
}

/** The person is named in this text (word-boundary match on a real key). */
function mentioned(text: string, entry: CharacterBibleEntry): boolean {
  const lower = (text || '').toLowerCase();
  return keysOf(entry).some((key) =>
    key.length >= 3 && new RegExp(`\\b${escapeRegExp(key)}\\b`).test(lower)
  );
}

function otherPerson(
  text: string,
  self: CharacterBibleEntry,
  entries: CharacterBibleEntry[]
): string | undefined {
  return entries.find((entry) => entry !== self && mentioned(text, entry))?.name;
}

function factKey(fact: CharacterBibleFact): string {
  return `${fact.kind}|${normalizeCastKey(fact.text)}|${normalizeCastKey(fact.with || '')}`;
}

function addFact(
  list: CharacterBibleFact[],
  fact: CharacterBibleFact,
  maxPerKind = MAX_FACTS_PER_KIND
): void {
  const text = cleanLine(fact.text);
  if (!text) return;
  const normalized: CharacterBibleFact = {
    ...fact,
    text,
    panelRefs: uniqueNumbers(fact.panelRefs)
  };
  const key = factKey(normalized);
  const existing = list.find((item) => factKey(item) === key);
  if (existing) {
    // Stronger provenance wins; a confirmed copy beats an unresolved one.
    const stronger = EVIDENCE_RANK[normalized.evidence] > EVIDENCE_RANK[existing.evidence];
    if (stronger) existing.evidence = normalized.evidence;
    existing.panelRefs = uniqueNumbers([...existing.panelRefs, ...normalized.panelRefs]);
    if (normalized.confirmed === true || existing.confirmed === true) existing.confirmed = true;
    else if (normalized.confirmed === false) existing.confirmed = false;
    else if (stronger) existing.confirmed = undefined;
    return;
  }
  if (list.filter((item) => item.kind === normalized.kind).length >= maxPerKind) return;
  list.push(normalized);
}

function classify(text: string, allowGoal: boolean): BibleFactKind | null {
  if (allowGoal && GOAL_RE.test(text)) return 'goal';
  if (ABILITY_RE.test(text)) return 'ability';
  if (RELATION_RE.test(text)) return 'relationship';
  return null;
}

function addState(
  entry: CharacterBibleEntry,
  text: string,
  evidence: BibleEvidenceType,
  panelIndex: number
): void {
  addFact(
    entry.state,
    { kind: 'state', text, evidence, panelRefs: [panelIndex] },
    MAX_STATE_FACTS
  );
}

function addStateFromText(
  entry: CharacterBibleEntry,
  text: string,
  evidence: BibleEvidenceType,
  panelIndex: number
): void {
  const injury = (text || '').match(INJURY_PATTERN);
  if (injury) addState(entry, `condition: ${injury[0].toLowerCase()}`, evidence, panelIndex);
  const location = detectLocation(text || '');
  if (location) addState(entry, `at ${location}`, evidence, panelIndex);
}

/**
 * A line is attributed to the people it names. When it names nobody, it can only
 * be attributed to a panel with exactly one cast member; a crowd panel is never
 * allowed to invent a speaker.
 */
function attributedEntries(
  text: string,
  present: CharacterBibleEntry[]
): CharacterBibleEntry[] {
  const named = present.filter((entry) => mentioned(text, entry));
  if (named.length > 0) return named;
  return present.length === 1 ? present : [];
}

function splitText(value: string): string[] {
  return (value || '')
    .split(/\r?\n|\s\|\s|\s{3,}/)
    .map((line) => cleanLine(line))
    .filter((line) => line.length >= 6);
}

function seedEntries(params: BuildCharacterBibleParams): CharacterBibleEntry[] {
  const seeds: CharacterBibleEntry[] = [];
  const push = (entry: CharacterBibleEntry) => {
    if (!usableName(entry.name)) return;
    const existing = seeds.find((candidate) => samePerson(candidate, entry));
    if (!existing) {
      seeds.push(entry);
      return;
    }
    existing.shortName = existing.shortName || entry.shortName;
    existing.role = existing.role || entry.role;
    existing.appearance = existing.appearance || entry.appearance;
    existing.aliases = uniqueStrings([...existing.aliases, ...entry.aliases]);
  };

  if (params.registry && params.registry.length > 0) {
    for (const entry of params.registry) {
      const name = (entry.name || entry.epithet || entry.aliases[0] || '').trim();
      const aliases = uniqueStrings([
        ...(entry.aliases || []),
        entry.epithet || '',
        entry.shortName || ''
      ]).filter((alias) => normalizeCastKey(alias) !== normalizeCastKey(name));
      push({
        id: entry.id || `char_${normalizeCastKey(name)}`,
        name,
        shortName: entry.shortName || undefined,
        role: entry.role,
        aliases,
        appearance: entry.appearance,
        facts: [],
        state: [],
        firstPanel: -1,
        lastPanel: -1
      });
    }
    return seeds;
  }

  for (const entry of params.cast || []) {
    const name = (entry.name || '').trim();
    if (isPlaceholderCastName(name)) continue;
    push({
      id: `cast_${normalizeCastKey(name) || seeds.length}`,
      name,
      role: entry.role,
      aliases: uniqueStrings(entry.aliases || []).filter(
        (alias) => normalizeCastKey(alias) !== normalizeCastKey(name)
      ),
      appearance: uniqueStrings(entry.visualIdentifiers || []).join(', ') || undefined,
      facts: [],
      state: [],
      firstPanel: -1,
      lastPanel: -1
    });
  }
  return seeds;
}

function panelTexts(panel: BiblePanel): { stated: string[]; observed: string[] } {
  return {
    stated: uniqueStrings([
      ...(panel.understanding?.stated || []),
      ...splitText(panel.ocr || '')
    ]),
    observed: uniqueStrings([
      ...(panel.understanding?.observed || []),
      ...splitText(panel.visual || '')
    ])
  };
}

function readPanels(panels: BiblePanel[], entries: CharacterBibleEntry[]): void {
  for (const panel of panels) {
    const present = entries.filter((entry) =>
      (panel.characters || []).some((label) => matchesLabel(label, entry))
    );
    if (present.length === 0) continue;

    for (const entry of present) {
      entry.firstPanel = entry.firstPanel < 0 ? panel.index : Math.min(entry.firstPanel, panel.index);
      entry.lastPanel = Math.max(entry.lastPanel, panel.index);
    }

    const { stated, observed } = panelTexts(panel);
    for (const entry of present) {
      // Location and a visible condition belong to everyone on the panel; a
      // named injury only to the person the line names.
      const location = detectLocation(`${panel.visual} ${panel.ocr}`);
      if (location) addState(entry, `at ${location}`, 'observed', panel.index);
    }

    for (const line of stated) {
      for (const entry of attributedEntries(line, present)) {
        const kind = classify(line, true);
        if (kind) {
          addFact(entry.facts, {
            kind,
            text: line,
            evidence: 'stated',
            panelRefs: [panel.index],
            with: kind === 'relationship' ? otherPerson(line, entry, entries) : undefined
          });
        }
        addStateFromText(entry, line, 'stated', panel.index);
      }
    }

    for (const line of observed) {
      for (const entry of attributedEntries(line, present)) {
        const kind = classify(line, false);
        if (kind) {
          addFact(entry.facts, {
            kind,
            text: line,
            evidence: 'observed',
            panelRefs: [panel.index],
            with: kind === 'relationship' ? otherPerson(line, entry, entries) : undefined
          });
        }
        addStateFromText(entry, line, 'observed', panel.index);
      }
    }

    const action = cleanLine(panel.action?.action || '', 90);
    if (action) {
      const targets = attributedEntries(`${panel.visual} ${panel.action?.contact || ''}`, present);
      for (const entry of targets) {
        addState(entry, `last action: ${action}`, 'observed', panel.index);
      }
    }
  }
}

function readReconstruction(
  reconstruction: StoryReconstruction | null | undefined,
  entries: CharacterBibleEntry[]
): void {
  if (!reconstruction) return;
  for (const event of reconstruction.events) {
    const eventPeople = entries.filter((entry) =>
      (event.characters || []).some((label) => matchesLabel(label, entry))
    );
    for (const claim of event.claims || []) {
      const text = cleanLine(claim.claim || '');
      if (!text) continue;
      const named = entries.filter((entry) => mentioned(text, entry));
      const targets = named.length > 0
        ? named.slice(0, 3)
        : eventPeople.length === 1
          ? eventPeople
          : [];
      if (targets.length === 0) continue;
      const panelIndex = claim.panelRefs[0] ?? event.panelRange[0];
      for (const entry of targets) {
        const kind = classify(text, true);
        if (kind) {
          addFact(entry.facts, {
            kind,
            text,
            evidence: claim.evidenceType,
            panelRefs: claim.panelRefs,
            with: kind === 'relationship' ? otherPerson(text, entry, entries) : undefined,
            confirmed: claim.confirmed
          });
        }
        addStateFromText(entry, text, claim.evidenceType, panelIndex);
      }
    }
  }
}

function cloneSeriesEntries(entries: CharacterBibleEntry[]): CharacterBibleEntry[] {
  return entries
    .filter((entry) => usableName(entry.name))
    .map((entry) => ({
      ...entry,
      aliases: uniqueStrings(entry.aliases || []),
      facts: (entry.facts || []).map((fact) => ({
        ...fact,
        panelRefs: [...(fact.panelRefs || [])]
      })),
      state: [],
      firstPanel: -1,
      lastPanel: -1
    }));
}

/**
 * Series merge. Durable facts accumulate; chapter state is dropped; a person who
 * is not in this chapter keeps their series facts so the writer does not
 * re-introduce them as a stranger in the next one.
 */
function mergeSeries(
  previous: CharacterBibleEntry[],
  chapter: CharacterBibleEntry[],
  maxCharacters: number
): CharacterBibleEntry[] {
  const out = cloneSeriesEntries(previous);
  for (const entry of chapter) {
    const match = out.find((candidate) => samePerson(candidate, entry));
    if (!match) {
      out.push({
        ...entry,
        aliases: uniqueStrings(entry.aliases),
        facts: entry.facts.map((fact) => ({ ...fact, panelRefs: [...fact.panelRefs] })),
        state: [],
        firstPanel: -1,
        lastPanel: -1
      });
      continue;
    }
    match.shortName = match.shortName || entry.shortName;
    match.role = match.role || entry.role;
    match.appearance = match.appearance || entry.appearance;
    match.aliases = uniqueStrings([...match.aliases, ...entry.aliases]);
    for (const fact of entry.facts) addFact(match.facts, fact);
    match.firstPanel = entry.firstPanel;
    match.lastPanel = entry.lastPanel;
  }
  return out.slice(0, maxCharacters);
}

/**
 * Builds the chapter reading and merges it into series memory.
 *
 * Deterministic and non-fatal by construction: malformed data is skipped, and
 * the result is derived only from the panels and claims it was given.
 */
export function buildCharacterBible(params: BuildCharacterBibleParams): CharacterBible {
  const maxCharacters = Math.max(1, params.maxCharacters ?? MAX_CHARACTERS);
  const panels = (params.panels || [])
    .filter((panel) => panel && Number.isFinite(panel.index))
    .slice()
    .sort((a, b) => a.index - b.index);
  const entries = seedEntries(params).slice(0, maxCharacters);

  readPanels(panels, entries);
  readReconstruction(params.reconstruction, entries);

  const chapter = entries
    .filter((entry) => entry.firstPanel >= 0 || entry.facts.length > 0 || entry.state.length > 0)
    .sort((a, b) => {
      const aFirst = a.firstPanel < 0 ? Number.MAX_SAFE_INTEGER : a.firstPanel;
      const bFirst = b.firstPanel < 0 ? Number.MAX_SAFE_INTEGER : b.firstPanel;
      return aFirst - bFirst || a.name.localeCompare(b.name);
    })
    .slice(0, maxCharacters);

  return {
    chapter,
    series: mergeSeries(params.previous?.series || [], chapter, maxCharacters)
  };
}

function formatFact(fact: CharacterBibleFact): string {
  let provenance: string;
  if (fact.confirmed === false) provenance = 'UNCONFIRMED — do not state as fact';
  else if (fact.evidence === 'inferred') provenance = 'inferred — hypothesis, not a fact';
  else if (fact.evidence === 'unknown') provenance = 'unknown — do not state as fact';
  else provenance = fact.evidence;
  const refs = fact.panelRefs.length > 0
    ? ` #${fact.panelRefs.slice(0, 4).join(', #')}`
    : '';
  const withWho = fact.with ? ` (with ${fact.with})` : '';
  return `${fact.text}${withWho} [${provenance}${refs}]`;
}

export interface RenderCharacterBibleOptions {
  /** Include chapter state (condition, location, last action). */
  includeState?: boolean;
  /** Include people known from earlier chapters but absent from this one. */
  includeSeriesOnly?: boolean;
  maxChars?: number;
  maxEntries?: number;
}

/**
 * Compact block for the treatment / writer context. Provenance tags are part of
 * the block so a downstream model cannot treat an inference as a fact.
 */
export function renderCharacterBibleBlock(
  bible: CharacterBible | null | undefined,
  options: RenderCharacterBibleOptions = {}
): string {
  if (!bible) return '';
  const {
    includeState = true,
    includeSeriesOnly = true,
    maxChars = 1800,
    maxEntries = 8
  } = options;

  const chapter = (bible.chapter || []).slice(0, maxEntries);
  const present = new Set(chapter.map((entry) => normalizeCastKey(entry.name)));
  const seriesOnly = includeSeriesOnly
    ? (bible.series || []).filter((entry) => !present.has(normalizeCastKey(entry.name)))
    : [];
  if (chapter.length === 0 && seriesOnly.length === 0) return '';

  const header = 'CHARACTER BIBLE (facts read from the panels; bracket tags are provenance, never narration):';
  const lines: string[] = [header];
  let used = header.length;
  let omitted = 0;

  const append = (line: string) => {
    if (used + line.length + 1 > maxChars) {
      omitted += 1;
      return;
    }
    lines.push(line);
    used += line.length + 1;
  };

  const renderEntry = (entry: CharacterBibleEntry, seriesOnlyEntry: boolean) => {
    const bits: string[] = [];
    if (entry.role) {
      const roleLabel = entry.role === 'protagonist' ? 'the lead' : entry.role;
      if (normalizeCastKey(roleLabel) !== normalizeCastKey(entry.name)) bits.push(roleLabel);
    }
    const aliases = entry.aliases
      .filter((alias) => {
        const key = normalizeCastKey(alias);
        return key && key !== normalizeCastKey(entry.name) && !isCaptionName(alias);
      })
      .slice(0, 3);
    if (aliases.length > 0) bits.push(`also called ${aliases.join(', ')}`);
    if (entry.appearance) bits.push(`looks like ${entry.appearance}`);
    if (seriesOnlyEntry) bits.push('series facts');
    append(`- ${entry.name}${bits.length > 0 ? ` (${bits.join('; ')})` : ''}`);

    for (const fact of entry.facts) append(`  ${fact.kind}: ${formatFact(fact)}`);
    if (!seriesOnlyEntry && includeState) {
      for (const fact of entry.state) append(`  state: ${formatFact(fact)}`);
    }
    if (entry.facts.length === 0 && (seriesOnlyEntry || !includeState || entry.state.length === 0)) {
      append('  no grounded facts yet');
    }
  };

  for (const entry of chapter) renderEntry(entry, false);
  for (const entry of seriesOnly) renderEntry(entry, true);
  if (omitted > 0) lines.push(`… plus ${omitted} more line(s) omitted.`);

  return lines.join('\n');
}

/** Counts for the coverage report and the pipeline log. */
export function summarizeCharacterBible(
  bible: CharacterBible | null | undefined
): { characters: number; facts: number; state: number } {
  const chapter = bible?.chapter || [];
  return {
    characters: chapter.length,
    facts: chapter.reduce((sum, entry) => sum + entry.facts.length, 0),
    state: chapter.reduce((sum, entry) => sum + entry.state.length, 0)
  };
}
