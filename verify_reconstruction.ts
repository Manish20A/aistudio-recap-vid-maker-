/**
 * Story reconstruction harness.
 *
 * Proves the Phase 1 contract:
 *   1. every event is normalized to a panel range and ordered,
 *   2. observed / stated / inferred / unknown survive parsing,
 *   3. out-of-window panel references are dropped,
 *   4. overlapping windows are merged, not duplicated,
 *   5. a provider failure is non-fatal (returns null),
 *   6. the rendered block carries the provenance rules and a size cap.
 *
 * Run with: npx tsx verify_reconstruction.ts  (or npm run verify:reconstruction)
 */
import {
  reconstructStory,
  renderReconstructionBlock,
  type StoryReconstruction
} from './src/server/storyReconstruction.js';
import type { EditorPanel } from './src/server/storyEditor.js';
import type { LLMChatFn } from './src/server/aiCharacterLearner.js';

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` -> got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`}`);
};

const panel = (index: number, overrides: Partial<EditorPanel> = {}): EditorPanel => ({
  index,
  visual: `panel ${index} visual`,
  ocr: '',
  characters: [],
  ...overrides
});

// --- 1. Normalization + provenance -----------------------------------------
console.log('\n# Normalization and provenance');

const singlePanels: EditorPanel[] = [
  panel(0, {
    visual: 'A boy stands before a dungeon gate',
    characters: ['Kai'],
    understanding: {
      observed: ['a tall stone gate'],
      stated: ['the system says the dungeon is open'],
      inferred: ['he is afraid'],
      unknown: ['what waits inside'],
      location: 'dungeon gate',
      storyFunction: 'setup',
      confidence: 0.8
    }
  }),
  panel(1, { visual: 'A status window glows', characters: ['Kai'] }),
  panel(2, { visual: 'A creature steps out of the dark' })
];

let capturedMessages: Array<{ role: string; content: string }> = [];

const singleChat: LLMChatFn = async (messages) => {
  capturedMessages = messages;
  return JSON.stringify({
    events: [
      {
        panel_range: [0, 1],
        event: 'Kai enters the dungeon',
        cause: null,
        result: 'Exploration begins',
        characters: ['Kai'],
        claims: [
          { claim: 'Kai walks toward the gate', evidence_type: 'observed', panel_refs: [0] },
          { claim: 'The system announces the dungeon', evidence_type: 'printed', panel_refs: [1] },
          { claim: 'Kai is afraid', evidence_type: 'guess', panel_refs: [0, 1] },
          { claim: 'Something waits inside', evidence_type: 'uncertain', panel_refs: [1] }
        ],
        confidence: 0.82
      },
      {
        panel_range: [2, 99],
        event: 'A creature appears',
        claims: [
          { claim: 'A creature steps out', evidence_type: 'observed', panel_refs: [2, 99] }
        ],
        confidence: 0.7
      },
      {
        event: 'An event with no panel reference',
        claims: []
      }
    ],
    through_line: 'Kai enters a dungeon he cannot leave.',
    open_questions: ['What is the creature?'],
    notes: 'The creature identity is unresolved.'
  });
};

const single = await reconstructStory(singleChat, {
  panels: singlePanels,
  seriesTitle: 'Test Series',
  chapterTitle: 'Chapter 1'
});

check('returns a reconstruction', Boolean(single), true);
check('two usable events (range-less event dropped)', single?.events.length, 2);
check('event ids are sequential', single?.events.map((event) => event.eventId), [1, 2]);
check('first event panel range', single?.events[0].panelRange, [0, 1]);
check('second event range clamped to allowed panels', single?.events[1].panelRange, [2, 2]);
check('second event claim drops out-of-window ref', single?.events[1].claims[0].panelRefs, [2]);
check('null cause is removed', single?.events[0].cause, undefined);
check('result is kept', single?.events[0].result, 'Exploration begins');
check(
  'evidence types preserved (observed, stated, inferred, unknown)',
  single?.events[0].claims.map((claim) => claim.evidenceType),
  ['observed', 'stated', 'inferred', 'unknown']
);
check('through line kept', single?.throughLine, 'Kai enters a dungeon he cannot leave.');
check('open questions kept', single?.openQuestions, ['What is the creature?']);
check('prompt includes structured understanding', capturedMessages[1].content.includes('OBSERVED: a tall stone gate'), true);
check('prompt includes provenance fields', capturedMessages[1].content.includes('INFERRED: he is afraid'), true);
check('system prompt forbids narration', capturedMessages[0].content.includes('You do NOT write narration'), true);

// --- 2. Windowing, merge and dedupe ----------------------------------------
console.log('\n# Windowing and merge');

const manyPanels: EditorPanel[] = Array.from({ length: 10 }, (_, index) => panel(index));
let windowCalls = 0;

const windowChat: LLMChatFn = async (messages) => {
  windowCalls += 1;
  const content = messages[1].content;
  if (content.includes('#0–#4')) {
    return JSON.stringify({
      events: [
        {
          panel_range: [0, 3],
          event: 'Kai enters the dungeon',
          claims: [{ claim: 'Kai enters', evidence_type: 'observed', panel_refs: [0] }],
          confidence: 0.8
        },
        { panel_range: [3, 4], event: 'A sealed door appears', claims: [], confidence: 0.7 }
      ]
    });
  }
  if (content.includes('#4–#8')) {
    return JSON.stringify({
      events: [
        {
          panel_range: [3, 5],
          event: 'Kai enters the dungeon',
          claims: [{ claim: 'The gate closes behind him', evidence_type: 'inferred', panel_refs: [4] }],
          confidence: 0.85
        },
        { panel_range: [5, 7], event: 'Kai touches the sealed door', claims: [], confidence: 0.75 }
      ]
    });
  }
  return JSON.stringify({ events: [] });
};

const windowed = await reconstructStory(windowChat, {
  panels: manyPanels,
  seriesTitle: 'Test Series',
  chapterTitle: 'Chapter 2',
  windowPanels: 5,
  windowOverlap: 1
});

check('all windows were read', windowCalls, 3);
check('overlapping duplicate event merged', windowed?.events.filter((event) => event.event === 'Kai enters the dungeon').length, 1);
const mergedEvent = windowed?.events.find((event) => event.event === 'Kai enters the dungeon');
check('merged event widens its range', mergedEvent?.panelRange, [0, 5]);
check('merged event unions claims', mergedEvent?.claims.length, 2);
check('merged event takes the higher confidence', mergedEvent?.confidence, 0.85);
check('distinct events survive', windowed?.events.length, 3);
check('events are ordered by first panel', windowed?.events.map((event) => event.panelRange[0]), [0, 3, 5]);

// --- 3. Non-fatal failures --------------------------------------------------
console.log('\n# Non-fatal failures');

const throwingChat: LLMChatFn = async () => {
  throw new Error('provider down');
};
const garbageChat: LLMChatFn = async () => 'not json at all';
const emptyChat: LLMChatFn = async () => JSON.stringify({ events: [] });

check('throwing provider returns null', await reconstructStory(throwingChat, { panels: singlePanels }), null);
check('unparseable answer returns null', await reconstructStory(garbageChat, { panels: singlePanels }), null);
check('empty timeline returns null', await reconstructStory(emptyChat, { panels: singlePanels }), null);
check('no panels returns null', await reconstructStory(emptyChat, { panels: [] }), null);

// --- 4. Rendered block ------------------------------------------------------
console.log('\n# Rendered block');

const block = renderReconstructionBlock(single);
check('block names the stage', block.includes('STORY RECONSTRUCTION'), true);
check('block shows an event', block.includes('EVENT 1'), true);
check('block shows provenance', block.includes('observed:') && block.includes('inferred:'), true);
check('block warns that inferred is not fact', block.includes('"inferred" claims are labelled hypotheses'), true);
check('block warns not to narrate early', block.includes('Do not narrate an event before its panel range'), true);
check('empty reconstruction renders nothing', renderReconstructionBlock(undefined), '');

const huge: StoryReconstruction = {
  events: Array.from({ length: 120 }, (_, index) => ({
    eventId: index + 1,
    panelRange: [index, index] as [number, number],
    event: 'A long event description that keeps going to force the block past its cap. '.repeat(2),
    characters: [],
    claims: []
  })),
  openQuestions: []
};
const capped = renderReconstructionBlock(huge, 500);
check('block is capped', capped.length <= 620, true);
check('cap is visible', capped.includes('truncated'), true);

// --- 5. Summary -------------------------------------------------------------
console.log('');
if (failures > 0) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All reconstruction checks passed.');
