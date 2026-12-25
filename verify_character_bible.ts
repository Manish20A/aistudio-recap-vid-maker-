/**
 * Character-bible harness.
 *
 * Proves the Phase 2 character-bible contract:
 *   1. identity comes from the locked registry (names, aliases, appearance),
 *   2. facts are derived only from stated text, observed panel evidence or
 *      reconstruction claims that name the person,
 *   3. an injury/location/action becomes chapter state, not a durable fact,
 *   4. a stated relationship records the other person,
 *   5. inferred claims stay labelled hypotheses,
 *   6. unconfirmed unknown claims are labelled and never promoted,
 *   7. a line that names nobody on a shared panel is not attributed to anyone,
 *   8. group labels and camera captions never become people,
 *   9. series memory keeps durable facts, drops state, and keeps absent people,
 *  10. rendering exposes provenance tags, can omit state/series-only people,
 *      and stays inside its character budget,
 *  11. building is deterministic and does not mutate its input.
 *
 * Run with: npx tsx verify_character_bible.ts  (or npm run verify:bible)
 */
import {
  buildCharacterBible,
  renderCharacterBibleBlock,
  summarizeCharacterBible
} from './src/server/characterBible.js';
import type { BiblePanel } from './src/server/characterBible.js';
import type {
  CharacterBible,
  CharacterBibleEntry,
  CharacterRegistryEntry
} from './src/types/recap.js';
import type { StoryReconstruction } from './src/server/storyReconstruction.js';
import type { CastIdentity } from './src/server/castIdentity.js';

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` -> got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`}`);
};

const registry: CharacterRegistryEntry[] = [
  {
    id: 'char_protagonist_0',
    name: 'Kai',
    shortName: 'Kai',
    role: 'protagonist',
    assigned: false,
    aliases: ['the lead'],
    appearance: 'dark-haired',
    firstScene: 0
  },
  {
    id: 'char_antagonist_1',
    name: 'Rook',
    shortName: 'Rook',
    role: 'antagonist',
    assigned: false,
    aliases: ['the bully'],
    firstScene: 1
  }
];

const panels: BiblePanel[] = [
  {
    index: 0,
    visual: 'Kai enters the dungeon, bleeding from a cut on his arm.',
    ocr: 'I will find my brother.',
    characters: ['Kai'],
    understanding: {
      observed: ['Kai stands in a dark dungeon'],
      stated: ['My power is awakening.', 'I will find my brother.']
    }
  },
  {
    index: 1,
    visual: 'Rook towers over the fallen lead.',
    ocr: 'You are weak.',
    characters: ['Rook', 'Kai'],
    action: { action: 'raises a fist' },
    understanding: {
      observed: ['Rook clenches his fist'],
      stated: ['You are weak.']
    }
  }
];

const reconstruction: StoryReconstruction = {
  events: [
    {
      eventId: 1,
      panelRange: [0, 1],
      event: 'Rook confronts Kai',
      characters: ['Kai', 'Rook'],
      claims: [
        {
          claim: "Kai is Rook's younger brother",
          evidenceType: 'stated',
          panelRefs: [1]
        },
        {
          claim: 'Kai will avenge his father',
          evidenceType: 'inferred',
          panelRefs: [1]
        },
        {
          claim: 'Rook plans to kill the king',
          evidenceType: 'unknown',
          panelRefs: [1],
          confirmed: false
        }
      ]
    }
  ],
  openQuestions: []
};

const build = (overrides: Partial<Parameters<typeof buildCharacterBible>[0]> = {}) =>
  buildCharacterBible({ registry, panels, reconstruction, ...overrides });

const entry = (bible: CharacterBible, name: string): CharacterBibleEntry | undefined =>
  bible.chapter.find((candidate) => candidate.name === name);

const hasFact = (value: CharacterBibleEntry | undefined, kind: string, text: string): boolean =>
  !!value && value.facts.some((fact) => fact.kind === kind && fact.text.includes(text));

const hasState = (value: CharacterBibleEntry | undefined, text: string): boolean =>
  !!value && value.state.some((fact) => fact.text.includes(text));

// --- 1. Identity -------------------------------------------------------------
console.log('\n# Identity');
const bible = build();
const kai = entry(bible, 'Kai');
const rook = entry(bible, 'Rook');

check('two people were read', bible.chapter.length, 2);
check('the registry name is used', kai?.name, 'Kai');
check('the registry id is carried', kai?.id, 'char_protagonist_0');
check('the role is carried', kai?.role, 'protagonist');
check('the appearance is carried', kai?.appearance, 'dark-haired');
check('the registry alias is carried', kai?.aliases.includes('the lead'), true);
check('the vision label is not a second person', bible.chapter.map((e) => e.name), ['Kai', 'Rook']);

// --- 2. Stated and observed facts -------------------------------------------
console.log('\n# Stated and observed facts');
check('a stated ability is recorded', hasFact(kai, 'ability', 'My power is awakening'), true);
check('a stated goal is recorded', hasFact(kai, 'goal', 'I will find my brother'), true);
check('the ability is tagged stated', kai?.facts.find((f) => f.text.includes('power is awakening'))?.evidence, 'stated');
check('the goal keeps its panel', kai?.facts.find((f) => f.text.includes('will find'))?.panelRefs, [0]);

// --- 3. Chapter state --------------------------------------------------------
console.log('\n# Chapter state');
check('the observed injury is state', hasState(kai, 'condition: bleeding'), true);
check('the location is state', hasState(kai, 'at the dungeon'), true);
check('the injury is observed', kai?.state.find((f) => f.text.includes('bleeding'))?.evidence, 'observed');
check('the visible action belongs to the actor', hasState(rook, 'last action: raises a fist'), true);
check('the action is not given to the bystander', hasState(kai, 'last action: raises a fist'), false);
check('state is not a durable fact', kai?.facts.some((f) => f.kind === 'state'), false);

// --- 4. Relationships --------------------------------------------------------
console.log('\n# Relationships');
check('a stated relationship is recorded', hasFact(kai, 'relationship', "Rook's younger brother"), true);
check('the relationship names the other person', kai?.facts.find((f) => f.kind === 'relationship')?.with, 'Rook');
check('the relationship is mutual', hasFact(rook, 'relationship', "Rook's younger brother"), true);
check('the relationship is stated', kai?.facts.find((f) => f.kind === 'relationship')?.evidence, 'stated');

// --- 5. Inferred and unconfirmed claims -------------------------------------
console.log('\n# Inferred and unconfirmed claims');
const inferred = kai?.facts.find((f) => f.text.includes('avenge his father'));
check('an inferred goal is kept', !!inferred, true);
check('the inferred goal stays inferred', inferred?.evidence, 'inferred');
check('the inferred goal renders as a hypothesis', renderCharacterBibleBlock(bible).includes('inferred — hypothesis'), true);

const unconfirmed = rook?.facts.find((f) => f.text.includes('kill the king'));
check('an unconfirmed claim is kept', !!unconfirmed, true);
check('the unconfirmed claim stays unknown', unconfirmed?.evidence, 'unknown');
check('the unconfirmed claim is marked', unconfirmed?.confirmed, false);
const rendered = renderCharacterBibleBlock(bible);
check('the block warns about the unconfirmed claim', rendered.includes('UNCONFIRMED — do not state as fact'), true);

// --- 6. No false attribution -------------------------------------------------
console.log('\n# No false attribution');
const sharedPanel: BiblePanel = {
  index: 2,
  visual: 'Two figures stand in the rain.',
  ocr: 'Your father begged for his life.',
  characters: ['Kai', 'Rook'],
  understanding: { stated: ['Your father begged for his life.'] }
};
const shared = build({ panels: [sharedPanel], reconstruction: null });
const sharedPeople = shared.chapter;
check('both people are present', sharedPeople.length, 2);
check('an unnamed line creates no relationship', sharedPeople.every((person) => !person.facts.some((f) => f.kind === 'relationship')), true);
check('an unnamed line creates no goal', sharedPeople.every((person) => !person.facts.some((f) => f.kind === 'goal')), true);

// --- 7. Captions and groups --------------------------------------------------
console.log('\n# Captions and groups');
const noiseCast: CastIdentity[] = [
  { name: 'Hostile Forces', role: 'antagonist' },
  { name: 'Close-up of a Man', role: 'side' },
  { name: 'The Protagonist', role: 'protagonist' },
  { name: '', role: 'side' }
];
const noise = buildCharacterBible({ cast: noiseCast, panels: [] });
check('no group or caption becomes a person', noise.chapter.length, 0);
check('an empty bible renders nothing', renderCharacterBibleBlock(noise), '');

// --- 8. Epithet-only registry entry -----------------------------------------
console.log('\n# Epithet-only entry');
const epithetRegistry: CharacterRegistryEntry[] = [
  {
    id: 'char_side_0',
    name: '',
    shortName: '',
    role: 'side',
    assigned: false,
    epithet: 'the bully',
    aliases: [],
    firstScene: 0
  }
];
const epithet = buildCharacterBible({
  registry: epithetRegistry,
  panels: [{ index: 0, visual: '', ocr: '', characters: ['the bully'] }]
});
check('an unnamed person keeps their visible handle', epithet.chapter[0]?.name, 'the bully');
check('their presence is recorded', epithet.chapter[0]?.firstPanel, 0);

// --- 9. Series memory --------------------------------------------------------
console.log('\n# Series memory');
const previous: CharacterBible = {
  series: [
    {
      id: 'char_protagonist_0',
      name: 'Kai',
      shortName: 'Kai',
      role: 'protagonist',
      aliases: ['the lead'],
      facts: [
        { kind: 'ability', text: 'regeneration', evidence: 'stated', panelRefs: [3] }
      ],
      state: [
        { kind: 'state', text: 'condition: bleeding', evidence: 'observed', panelRefs: [3] }
      ],
      firstPanel: 3,
      lastPanel: 4
    },
    {
      id: 'char_side_9',
      name: 'Mira',
      role: 'side',
      aliases: [],
      facts: [
        { kind: 'relationship', text: "Mira is Kai's sister", evidence: 'stated', panelRefs: [2], with: 'Kai' }
      ],
      state: [],
      firstPanel: 2,
      lastPanel: 2
    }
  ],
  chapter: []
};

const carried = build({ previous });
const carriedKai = carried.series.find((e) => e.name === 'Kai');
const carriedMira = carried.series.find((e) => e.name === 'Mira');
check('the old durable fact survives', carriedKai?.facts.some((f) => f.text === 'regeneration'), true);
check('the new durable facts merge in', carriedKai?.facts.some((f) => f.text.includes('power is awakening')), true);
check('series state is dropped', carriedKai?.state.length, 0);
check('an absent person stays in series memory', carriedMira?.name, 'Mira');
check('an absent person is not in the chapter', carried.chapter.some((e) => e.name === 'Mira'), false);
check('series panels are reset for the new chapter', carriedMira?.firstPanel, -1);

// --- 10. Rendering -----------------------------------------------------------
console.log('\n# Rendering');
check('the block names the stage', renderCharacterBibleBlock(carried).includes('CHARACTER BIBLE'), true);
check('the block shows a provenance tag', renderCharacterBibleBlock(carried).includes('[stated #0]'), true);
check('the block includes chapter state', renderCharacterBibleBlock(carried).includes('state:'), true);
check('state can be omitted', renderCharacterBibleBlock(carried, { includeState: false }).includes('state:'), false);
check('series-only people can be included', renderCharacterBibleBlock(carried).includes('Mira'), true);
check('series-only people can be omitted', renderCharacterBibleBlock(carried, { includeSeriesOnly: false }).includes('Mira'), false);
check('a series-only entry is marked', renderCharacterBibleBlock(carried).includes('series facts'), true);

const capped = renderCharacterBibleBlock(carried, { maxChars: 160 });
check('the cap is enforced', capped.length <= 200, true);
check('the cap is visible', capped.includes('more line(s) omitted'), true);

// --- 11. Summaries, determinism, immutability --------------------------------
console.log('\n# Summaries, determinism, immutability');
const summary = summarizeCharacterBible(bible);
check('the summary counts people', summary.characters, 2);
check('the summary counts facts', summary.facts > 0, true);
check('the summary counts state', summary.state > 0, true);

const first = JSON.stringify(build());
const second = JSON.stringify(build());
check('building is deterministic', first, second);

const snapshot = JSON.stringify({ registry, panels, reconstruction });
build();
check('the input is not mutated', JSON.stringify({ registry, panels, reconstruction }), snapshot);

const twice = build({ previous: carried });
const twiceKai = twice.series.find((e) => e.name === 'Kai');
check(
  'merging twice does not duplicate facts',
  twiceKai?.facts.filter((f) => f.text === 'regeneration').length,
  1
);

// --- 12. Summary -------------------------------------------------------------
console.log('');
if (failures > 0) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All character-bible checks passed.');
