/**
 * Story beat harness.
 *
 * Proves the Phase 2 contract:
 *   1. beats are normalized to real panels and ordered,
 *   2. event ids expand to the panels of those events,
 *   3. importance and must-include are preserved,
 *   4. overlapping windows merge instead of duplicating,
 *   5. a provider failure is non-fatal (returns null),
 *   6. the rendered block carries the ranking and the "not narration" rule.
 *
 * Run with: npx tsx verify_story_beats.ts  (or npm run verify:beats)
 */
import {
  buildStoryBeats,
  renderBeatBlock,
  auditBeatCoverage,
  type StoryBeatPlan
} from './src/server/storyBeats.js';
import type { StoryReconstruction } from './src/server/storyReconstruction.js';
import type { LLMChatFn } from './src/server/aiCharacterLearner.js';

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` -> got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`}`);
};

const event = (eventId: number, first: number, last: number, text: string) => ({
  eventId,
  panelRange: [first, last] as [number, number],
  event: text,
  characters: ['Kai'],
  claims: [] as Array<{ claim: string; evidenceType: 'observed' | 'stated' | 'inferred' | 'unknown'; panelRefs: number[] }>
});

const reconstruction: StoryReconstruction = {
  events: [
    event(1, 0, 3, 'Kai enters the dungeon'),
    event(2, 4, 7, 'Kai finds a strange object'),
    event(3, 8, 12, 'The object activates and changes his ability')
  ],
  openQuestions: []
};

// --- 1. Normalization, derive panels from event ids --------------------------
console.log('\n# Normalization');

let capturedMessages: Array<{ role: string; content: string }> = [];
const beatChat: LLMChatFn = async (messages) => {
  capturedMessages = messages;
  return JSON.stringify({
    beats: [
      {
        event_ids: [1],
        panels: [0, 1, 2, 3],
        purpose: 'setup',
        event: 'Kai enters the dungeon',
        importance: 5,
        must_include: false
      },
      {
        event_ids: [2, 3],
        purpose: 'revelation',
        event: 'The object activates and changes his ability',
        importance: 9,
        emotional_impact: 'high',
        must_include: true
      }
    ],
    spine: 'Kai enters a dungeon and leaves changed.'
  });
};

const plan = await buildStoryBeats(beatChat, {
  reconstruction,
  seriesTitle: 'Test Series',
  chapterTitle: 'Chapter 1'
});

check('returns a plan', Boolean(plan), true);
check('two beats', plan?.beats.length, 2);
check('beat ids are sequential', plan?.beats.map((beat) => beat.beatId), [1, 2]);
check('first beat keeps its panels', plan?.beats[0].panels, [0, 1, 2, 3]);
check('second beat derives panels from event ids', plan?.beats[1].panels, [4, 5, 6, 7, 8, 9, 10, 11, 12]);
check('purpose preserved', plan?.beats[1].purpose, 'revelation');
check('importance preserved', plan?.beats[1].importance, 9);
check('must include preserved', plan?.beats[1].mustInclude, true);
check('emotional impact preserved', plan?.beats[1].emotionalImpact, 'high');
check('must-include panels are the beat anchors', plan?.mustIncludePanels, [4, 12]);
check('spine preserved', plan?.spine, 'Kai enters a dungeon and leaves changed.');
check('prompt includes the event timeline', capturedMessages[1].content.includes('EVENT 1 [#0–#3] Kai enters the dungeon'), true);
check('system prompt forbids narration', capturedMessages[0].content.includes('You do NOT write narration'), true);

// --- 2. Invalid panels and defaults -----------------------------------------
console.log('\n# Invalid panels and defaults');

const messyChat: LLMChatFn = async () => JSON.stringify({
  beats: [
    { event: 'An event with no panel evidence', panels: [13, 99], importance: 10 },
    { event_ids: [1], event: 'Kai enters the dungeon', importance: 99, purpose: 'not-a-purpose' }
  ]
});
const messy = await buildStoryBeats(messyChat, { reconstruction });
check('beat with no valid panel is dropped', messy?.beats.length, 1);
check('importance is clamped to 10', messy?.beats[0].importance, 10);
check('unknown purpose falls back to escalation', messy?.beats[0].purpose, 'escalation');
check('high importance defaults to must include', messy?.beats[0].mustInclude, true);

// --- 3. Windowing and merge --------------------------------------------------
console.log('\n# Windowing and merge');

const longReconstruction: StoryReconstruction = {
  events: Array.from({ length: 6 }, (_, index) =>
    event(index + 1, index * 2, index * 2 + 1, `Event ${index + 1}`)
  ),
  openQuestions: []
};

let windowCalls = 0;
const windowChat: LLMChatFn = async (messages) => {
  windowCalls += 1;
  const content = messages[1].content;
  if (content.includes('events 1–4')) {
    return JSON.stringify({
      beats: [
        { event_ids: [1], event: 'Event one', importance: 6 },
        { event_ids: [2], event: 'Event two', importance: 7 }
      ]
    });
  }
  if (content.includes('events 4–6')) {
    return JSON.stringify({
      beats: [
        { event_ids: [2], event: 'Event two', importance: 7 },
        { event_ids: [4], event: 'Event four', importance: 9, must_include: true }
      ]
    });
  }
  return JSON.stringify({ beats: [] });
};

const windowed = await buildStoryBeats(windowChat, {
  reconstruction: longReconstruction,
  windowEvents: 4,
  windowOverlap: 1
});
check('all windows were read', windowCalls, 2);
check('overlapping duplicate beat merged', windowed?.beats.filter((beat) => beat.event === 'Event two').length, 1);
check('distinct beats survive', windowed?.beats.length, 3);
check('beats are ordered by first panel', windowed?.beats.map((beat) => beat.panels[0]), [0, 2, 6]);

// --- 4. Non-fatal failures ---------------------------------------------------
console.log('\n# Non-fatal failures');

const throwingChat: LLMChatFn = async () => {
  throw new Error('provider down');
};
const garbageChat: LLMChatFn = async () => 'not json';
const emptyChat: LLMChatFn = async () => JSON.stringify({ beats: [] });

check('throwing provider returns null', await buildStoryBeats(throwingChat, { reconstruction }), null);
check('unparseable answer returns null', await buildStoryBeats(garbageChat, { reconstruction }), null);
check('empty beat list returns null', await buildStoryBeats(emptyChat, { reconstruction }), null);
check(
  'empty reconstruction returns null',
  await buildStoryBeats(emptyChat, { reconstruction: { events: [], openQuestions: [] } }),
  null
);

// --- 5. Rendered block -------------------------------------------------------
console.log('\n# Rendered block');

const block = renderBeatBlock(plan);
check('block names the stage', block.includes('STORY BEATS'), true);
check('block shows the beat number', block.includes('BEAT 1'), true);
check('block shows importance', block.includes('importance: 9/10'), true);
check('block marks must include', block.includes('MUST INCLUDE'), true);
check('block is not narration', block.includes('not narration'), true);
check('empty plan renders nothing', renderBeatBlock(undefined), '');

const huge: StoryBeatPlan = {
  beats: Array.from({ length: 140 }, (_, index) => ({
    beatId: index + 1,
    panels: [index],
    purpose: 'escalation' as const,
    event: 'A long beat description that keeps going to force the block past its cap. '.repeat(2),
    importance: 5,
    mustInclude: false
  })),
  mustIncludePanels: []
};
const capped = renderBeatBlock(huge, 500);
check('block is capped', capped.length <= 620, true);
check('cap is visible', capped.includes('truncated'), true);

// --- 6. Beat coverage audit --------------------------------------------------
console.log('\n# Beat coverage audit');

const coveragePlan: StoryBeatPlan = {
  beats: [
    {
      beatId: 1,
      panels: [0, 1, 2],
      purpose: 'setup',
      event: 'Kai enters the dungeon',
      importance: 5,
      mustInclude: false
    },
    {
      beatId: 2,
      panels: [4, 5, 6],
      purpose: 'revelation',
      event: 'The object changes his ability',
      importance: 9,
      mustInclude: true
    },
    {
      beatId: 3,
      panels: [8, 9],
      purpose: 'cliffhanger',
      event: 'A new enemy appears',
      importance: 10,
      mustInclude: true
    }
  ],
  mustIncludePanels: [4, 5, 6, 8, 9]
};

const partialCoverage = auditBeatCoverage(coveragePlan, [0, 1, 5]);
check('counts only must-include beats', partialCoverage.mustIncludeBeats, 2);
check('counts covered must-include beats', partialCoverage.coveredBeats, 1);
check('reports the missing beat', partialCoverage.missingBeatIds, [3]);
check('reports the missing panels', partialCoverage.missingPanels, [8, 9]);

const fullCoverage = auditBeatCoverage(coveragePlan, [4, 8]);
check('any panel of a beat covers it', fullCoverage.coveredBeats, 2);
check('no missing beats when covered', fullCoverage.missingBeatIds, []);

const nullCoverage = auditBeatCoverage(undefined, [0, 1, 2]);
check('no plan means no coverage report', nullCoverage.mustIncludeBeats, 0);
check('no plan has no missing beats', nullCoverage.missingBeatIds, []);

const duplicatePanels = auditBeatCoverage(coveragePlan, [5, 5, 5]);
check('duplicate narrated panels are harmless', duplicatePanels.coveredBeats, 1);
check('a beat with no voiced panel is missing', duplicatePanels.missingBeatIds, [3]);

// --- 7. Uncertainty guard ---------------------------------------------------
console.log('\n# Uncertainty guard');

const provenanceReconstruction: StoryReconstruction = {
  events: [
    {
      eventId: 1,
      panelRange: [0, 1],
      event: 'Kai finds a relic',
      characters: ['Kai'],
      claims: [{ claim: 'the relic is a royal heirloom', evidenceType: 'inferred', panelRefs: [0, 1] }]
    },
    {
      eventId: 2,
      panelRange: [2, 3],
      event: 'Kai defeats the guardian',
      characters: ['Kai'],
      claims: [{ claim: 'Kai defeats the guardian', evidenceType: 'observed', panelRefs: [2, 3] }]
    },
    {
      eventId: 3,
      panelRange: [4, 5],
      event: 'A hidden voice speaks',
      characters: ['Voice'],
      claims: [{ claim: "the voice is Kai's father", evidenceType: 'unknown', panelRefs: [4, 5] }]
    }
  ],
  openQuestions: []
};

const provenanceChat: LLMChatFn = async () => JSON.stringify({
  beats: [
    { event_ids: [1], event: 'Kai finds a relic', importance: 10, must_include: true },
    { event_ids: [2], event: 'Kai defeats the guardian', importance: 9, must_include: true },
    { event_ids: [3], event: 'A hidden voice speaks', importance: 10, must_include: true }
  ]
});

const provisional = await buildStoryBeats(provenanceChat, { reconstruction: provenanceReconstruction });
check('inferred beat records its evidence', provisional?.beats[0].evidence, 'inferred');
check('inferred beat cannot be must-include', provisional?.beats[0].mustInclude, false);
check('inferred beat importance is capped', provisional?.beats[0].importance, 6);
check('observed beat records its evidence', provisional?.beats[1].evidence, 'observed');
check('observed beat keeps must-include', provisional?.beats[1].mustInclude, true);
check('observed beat keeps its importance', provisional?.beats[1].importance, 9);
check('unknown beat records its evidence', provisional?.beats[2].evidence, 'unknown');
check('unknown beat cannot be must-include', provisional?.beats[2].mustInclude, false);
check('unknown beat importance is capped harder', provisional?.beats[2].importance, 4);
check('only the observed beat is protected', provisional?.mustIncludePanels, [2, 3]);

const provisionalBlock = renderBeatBlock(provisional);
check('block shows the evidence type', provisionalBlock.includes('evidence: inferred'), true);
check('block warns inferred is not fact', provisionalBlock.includes('told only as a possibility'), true);

// --- 8. Summary --------------------------------------------------------------
console.log('');
if (failures > 0) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All story-beat checks passed.');
