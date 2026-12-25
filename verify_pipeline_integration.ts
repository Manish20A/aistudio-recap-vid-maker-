/**
 * End-to-end pipeline harness.
 *
 * Drives the new stages together with a mocked text provider, in the same order
 * the live pipeline uses them:
 *
 *   reconstructStory -> buildStoryBeats -> auditBeatCoverage -> verifyScript
 *   -> verificationWarnings -> auditPacing
 *
 * It proves the stages compose: a timeline produces beats, the beats protect
 * their panels and are audited against the final script, and the script is
 * grounded against that same timeline. It is deterministic and needs no API key.
 *
 * Run with: npx tsx verify_pipeline_integration.ts  (or npm run verify:pipeline)
 */
import { reconstructStory } from './src/server/storyReconstruction.js';
import { buildStoryBeats, auditBeatCoverage } from './src/server/storyBeats.js';
import { verifyScript, verificationWarnings } from './src/server/scriptVerification.js';
import { auditPacing } from './src/server/pacingAudit.js';
import type { EditorPanel } from './src/server/storyEditor.js';
import type { LLMChatFn } from './src/server/aiCharacterLearner.js';

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` -> got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`}`);
};

// --- Fixture panels ----------------------------------------------------------
const panels: EditorPanel[] = Array.from({ length: 8 }, (_, index) => ({
  index,
  visual: index <= 1 ? 'a stone corridor' : index <= 4 ? 'a glowing relic on a pedestal' : 'a stone guardian rising',
  ocr: '',
  characters: index <= 4 ? ['Kai'] : ['Kai', 'Guardian'],
  understanding: {
    observed: [index <= 1 ? 'Kai walks into a dark corridor' : index <= 4 ? 'Kai lifts a glowing relic' : 'a stone guardian lifts its arm'],
    stated: [],
    inferred: [],
    unknown: [],
    location: 'an ancient dungeon',
    storyFunction: index <= 1 ? 'setup' : index <= 4 ? 'revelation' : 'escalation',
    confidence: 0.8
  }
}));

const reconstructionResponse = JSON.stringify({
  events: [
    {
      panel_range: [0, 1],
      event: 'Kai enters the dungeon',
      cause: null,
      result: null,
      characters: ['Kai'],
      claims: [
        { claim: 'Kai enters the dungeon', evidence_type: 'observed', panel_refs: [0, 1] }
      ],
      confidence: 0.9
    },
    {
      panel_range: [2, 4],
      event: 'Kai finds a glowing relic',
      cause: null,
      result: 'Kai understands the relic is old and powerful',
      characters: ['Kai'],
      claims: [
        { claim: 'The relic is a royal heirloom', evidence_type: 'inferred', panel_refs: [2, 3, 4] }
      ],
      confidence: 0.6
    },
    {
      panel_range: [5, 7],
      event: 'The stone guardian awakens and attacks the intruders',
      cause: 'Kai lifts the relic',
      result: null,
      characters: ['Kai', 'Guardian'],
      claims: [
        { claim: 'the stone guardian attacks Kai', evidence_type: 'observed', panel_refs: [5, 6, 7] }
      ],
      confidence: 0.85
    }
  ],
  through_line: 'Kai enters the dungeon, finds a relic, and wakes its guardian.',
  open_questions: ['Why was the relic buried here?']
});

const beatsResponse = JSON.stringify({
  beats: [
    {
      event_ids: [1],
      panels: [0, 1],
      purpose: 'setup',
      event: 'Kai enters the dungeon',
      importance: 5,
      must_include: false
    },
    {
      event_ids: [2, 3],
      panels: [2, 3, 4, 5, 6, 7],
      purpose: 'revelation',
      event: 'Kai finds the relic and wakes its guardian',
      importance: 9,
      emotional_impact: 'high',
      must_include: true
    }
  ],
  spine: 'A relic turns a simple raid into a fight for survival.'
});

// The mock provider routes by system prompt, exactly like the live stages.
let reconstructionCalls = 0;
let beatCalls = 0;
let unexpectedCalls = 0;
const chat: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  if (system.includes('story reconstruction analyst')) {
    reconstructionCalls += 1;
    return reconstructionResponse;
  }
  if (system.includes('story beat editor')) {
    beatCalls += 1;
    return beatsResponse;
  }
  unexpectedCalls += 1;
  return '{}';
};

// --- 1. Reconstruction -------------------------------------------------------
console.log('\n# Reconstruction');

const reconstruction = await reconstructStory(chat, {
  panels,
  seriesTitle: 'Test Series',
  chapterTitle: 'Chapter 1'
});

check('reconstruction returns a timeline', Boolean(reconstruction), true);
check('three events reconstructed', reconstruction?.events.length, 3);
check('events are ordered', reconstruction?.events.map((e) => e.panelRange[0]), [0, 2, 5]);
check('through line kept', reconstruction?.throughLine, 'Kai enters the dungeon, finds a relic, and wakes its guardian.');
check('open question kept', reconstruction?.openQuestions, ['Why was the relic buried here?']);
check('inferred claim is tagged inferred', reconstruction?.events[1].claims[0].evidenceType, 'inferred');
check('reconstruction ran one window', reconstructionCalls, 1);

// --- 2. Beats ----------------------------------------------------------------
console.log('\n# Beats');

const beats = await buildStoryBeats(chat, {
  reconstruction: reconstruction!,
  panels,
  seriesTitle: 'Test Series',
  chapterTitle: 'Chapter 1'
});

check('beats are built', Boolean(beats), true);
check('two beats', beats?.beats.length, 2);
check('beat order follows panels', beats?.beats.map((b) => b.panels[0]), [0, 2]);
check('must-include beat marked', beats?.beats[1].mustInclude, true);
check('must-include panels are the beat anchors', beats?.mustIncludePanels, [2, 7]);
check('spine kept', beats?.spine, 'A relic turns a simple raid into a fight for survival.');
check('beat stage ran once', beatCalls, 1);

// --- 3. Coverage -------------------------------------------------------------
console.log('\n# Beat coverage');

const lostBeat = auditBeatCoverage(beats, [0, 1]);
check('a dropped must-include beat is reported', lostBeat.missingBeatIds, [2]);
check('its panels are reported', lostBeat.missingPanels, [2, 3, 4, 5, 6, 7]);

const savedBeat = auditBeatCoverage(beats, [0, 2]);
check('one surviving panel covers the beat', savedBeat.coveredBeats, 1);
check('no must-include beat missing', savedBeat.missingBeatIds, []);

// --- 4. Grounding ------------------------------------------------------------
console.log('\n# Grounding');

const scenes = [
  {
    panelIndex: 0,
    narration: 'Kai enters the dungeon. The stone guardian awakens and attacks the intruders.',
    visualDescription: 'Kai walks into a dark corridor'
  },
  {
    panelIndex: 2,
    narration: 'The relic is a royal heirloom.',
    visualDescription: 'Kai lifts a glowing relic'
  }
];

const verified = verifyScript(
  { scenes, reconstruction: reconstruction!, knownNames: ['Kai'] },
  { repairTemporal: true }
);

check('spoiler sentence was repaired', verified.report.repaired, 1);
check('the valid sentence survives', verified.scenes[0].narration, 'Kai enters the dungeon.');
check('inference to fact flagged', verified.report.inferenceAsFact, 1);
check('the inference sentence is kept', verified.scenes[1].narration, 'The relic is a royal heirloom.');
check('temporal leak counted', verified.report.temporalLeaks, 1);

// --- 5. Pacing ---------------------------------------------------------------
console.log('\n# Pacing');

const pacing = auditPacing({
  scenes: verified.scenes.map((scene) => ({ narration: scene.narration })),
  wordsPerSecond: 160 / 60,
  targetSeconds: 4.5
});
check('the final script is measured for runtime', pacing.status, 'on-target');
check('the final script sentence count is reported', pacing.sentences, 2);
check('a comfortable target adds no pacing warning', pacing.warnings, []);

const tight = auditPacing({
  scenes: verified.scenes.map((scene) => ({ narration: scene.narration })),
  wordsPerSecond: 160 / 60,
  targetSeconds: 3
});
check('a tight target is labelled long', tight.status, 'long');
check('a tight target warns', tight.warnings.some((w) => w.includes('over the')), true);

// --- 6. Operator warnings ----------------------------------------------------
console.log('\n# Operator warnings');

const warnings = verificationWarnings(verified);
check('surviving flags produce warnings', warnings.length > 0, true);
check('summary names the surviving problem', warnings[0].includes('states an inference as fact'), true);
check('repaired leak is not re-listed', warnings.some((w) => w.includes('narrates a later event')), false);
check('example quotes the sentence', warnings.some((w) => w.includes('royal heirloom')), true);

// --- 7. Compose non-fatal failures ------------------------------------------
console.log('\n# Provider isolation');

check('only the two story stages used the provider', unexpectedCalls, 0);

const noProvider = await buildStoryBeats(
  async () => { throw new Error('provider down'); },
  { reconstruction: reconstruction! }
);
check('a beat failure is isolated', noProvider, null);

// --- 8. Summary --------------------------------------------------------------
console.log('');
if (failures > 0) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All pipeline integration checks passed.');
