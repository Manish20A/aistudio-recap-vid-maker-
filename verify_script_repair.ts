/**
 * Grounded-repair harness.
 *
 * Proves the in-place rewrite contract:
 *   1. a valid temporal rewrite is applied and the sentence is gone,
 *   2. the repaired scene re-verifies clean,
 *   3. a rewrite that still leaks is accepted by the module but caught again by
 *      the verifier (the caller re-verifies),
 *   4. an inference can be repaired by hedging it,
 *   5. an invented number can be replaced with a non-numeric amount,
 *   6. wrong panel / invented original / empty / unchanged / unrelated / a new
 *      number are all rejected,
 *   7. provider failure is non-fatal (null),
 *   8. nothing flagged means nothing to repair (null),
 *   9. windows split a long list of targets,
 *  10. the prompt carries the timeline, the sentence and the problem,
 *  11. the opt-in flag parses safely.
 *
 * Run with: npx tsx verify_script_repair.ts  (or npm run verify:repair)
 */
import {
  rewriteFlaggedSentences,
  isScriptRepairEnabled
} from './src/server/scriptRepair.js';
import { verifyScript } from './src/server/scriptVerification.js';
import type { StoryReconstruction } from './src/server/storyReconstruction.js';
import type { LLMChatFn } from './src/server/aiCharacterLearner.js';

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` -> got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`}`);
};

const reconstruction: StoryReconstruction = {
  events: [
    {
      eventId: 1,
      panelRange: [0, 2],
      event: 'Kai enters the dungeon',
      characters: ['Kai'],
      claims: [
        {
          claim: 'Kai is the lost prince of the northern kingdom',
          evidenceType: 'inferred',
          panelRefs: [0, 1, 2]
        }
      ]
    },
    {
      eventId: 2,
      panelRange: [10, 12],
      event: 'The dragon awakens and burns the village',
      characters: ['Dragon'],
      claims: []
    }
  ],
  openQuestions: []
};

const audit = (scenes: Array<{ panelIndex: number; narration: string; ocrText?: string }>) =>
  verifyScript(
    { scenes, reconstruction },
    { repairTemporal: false }
  );

const temporalScene = [
  {
    panelIndex: 2,
    narration: 'Kai enters the dungeon. The dragon awakens and burns the village to ash.'
  }
];

const temporalReport = audit(temporalScene).report;

// --- 1. Valid temporal rewrite ----------------------------------------------
console.log('\n# Valid temporal rewrite');

let captured: Array<{ role: string; content: string }> = [];
const temporalChat: LLMChatFn = async (messages) => {
  captured = messages;
  return JSON.stringify({
    rewrites: [
      {
        panel_index: 2,
        original: 'The dragon awakens and burns the village to ash.',
        rewritten: 'Kai presses on through the dark corridor.'
      }
    ]
  });
};

const temporalRepair = await rewriteFlaggedSentences(temporalChat, {
  scenes: temporalScene,
  report: temporalReport,
  reconstruction,
  seriesTitle: 'Test',
  chapterTitle: 'Ch 1'
});

check('returns a repair', Boolean(temporalRepair), true);
check('one sentence requested', temporalRepair?.requested, 1);
check('one sentence rewritten', temporalRepair?.suggestions.length, 1);
check('repair is changed', temporalRepair?.changed, true);
check('the leaked sentence is gone', temporalRepair?.scenes[0].narration.includes('dragon'), false);
check('the valid sentence survives', temporalRepair?.scenes[0].narration.includes('Kai enters the dungeon.'), true);
check('the rewrite is in place', temporalRepair?.scenes[0].narration.includes('Kai presses on through the dark corridor.'), true);

const afterRepair = verifyScript(
  { scenes: temporalRepair!.scenes, reconstruction },
  { repairTemporal: false }
);
check('the repaired scene re-verifies clean', afterRepair.report.flagged, 0);
check('the repaired scene scores 100', afterRepair.report.groundingScore, 100);

check('prompt carries the timeline', captured[1].content.includes('VERIFIED EVENT TIMELINE'), true);
check('prompt carries the sentence', captured[1].content.includes('"The dragon awakens and burns the village to ash."'), true);
check('prompt names the problem', captured[1].content.includes('narrates a later event'), true);
check('system prompt forbids invention', captured[0].content.includes('Never add an event'), true);

// --- 2. A rewrite that still leaks is caught by re-verification -------------
console.log('\n# Re-verification catches a bad repair');

const stillLeaksChat: LLMChatFn = async () => JSON.stringify({
  rewrites: [
    {
      panel_index: 2,
      original: 'The dragon awakens and burns the village to ash.',
      rewritten: 'The dragon awakens and burns the village.'
    }
  ]
});
const stillLeaks = await rewriteFlaggedSentences(stillLeaksChat, {
  scenes: temporalScene,
  report: temporalReport,
  reconstruction
});
check('the module accepts the rewrite', stillLeaks?.suggestions.length, 1);
const recheck = verifyScript({ scenes: stillLeaks!.scenes, reconstruction }, { repairTemporal: false });
check('re-verification still flags the leak', recheck.report.temporalLeaks, 1);

// --- 3. Inference and number repairs ----------------------------------------
console.log('\n# Inference and number repairs');

const inferenceScene = [
  { panelIndex: 1, narration: 'Kai is the lost prince of the northern kingdom.' }
];
const inferenceReport = audit(inferenceScene).report;
const hedged = await rewriteFlaggedSentences(
  async () => JSON.stringify({
    rewrites: [
      {
        panel_index: 1,
        original: 'Kai is the lost prince of the northern kingdom.',
        rewritten: 'Kai seems to be the lost prince of the northern kingdom.'
      }
    ]
  }),
  { scenes: inferenceScene, report: inferenceReport, reconstruction }
);
check('an inference can be hedged', hedged?.scenes[0].narration, 'Kai seems to be the lost prince of the northern kingdom.');
const hedgedCheck = verifyScript({ scenes: hedged!.scenes, reconstruction }, { repairTemporal: false });
check('the hedged inference is no longer flagged', hedgedCheck.report.flagged, 0);

const numberScene = [
  { panelIndex: 0, narration: 'Kai enters the dungeon with 47 guards.' }
];
const numberReport = audit(numberScene).report;
const numberRepair = await rewriteFlaggedSentences(
  async () => JSON.stringify({
    rewrites: [
      {
        panel_index: 0,
        original: 'Kai enters the dungeon with 47 guards.',
        rewritten: 'Kai enters the dungeon with several guards.'
      }
    ]
  }),
  { scenes: numberScene, report: numberReport, reconstruction }
);
check('an invented number can be replaced', numberRepair?.scenes[0].narration.includes('47'), false);
check('the replacement keeps the sentence', numberRepair?.scenes[0].narration, 'Kai enters the dungeon with several guards.');
const numberCheck = verifyScript({ scenes: numberRepair!.scenes, reconstruction }, { repairTemporal: false });
check('the repaired number is no longer flagged', numberCheck.report.unsupportedNumbers, 0);

// --- 4. Rejected rewrites ----------------------------------------------------
console.log('\n# Rejected rewrites');

const rejectChat = (rewrite: Record<string, unknown>): LLMChatFn =>
  async () => JSON.stringify({ rewrites: [rewrite] });
const invalid = (label: string, rewrite: Record<string, unknown>) =>
  rewriteFlaggedSentences(rejectChat(rewrite), {
    scenes: temporalScene,
    report: temporalReport,
    reconstruction
  });

const wrongPanel = await invalid('wrong panel is dropped', {
  panel_index: 99,
  original: 'The dragon awakens and burns the village to ash.',
  rewritten: 'Kai presses on.'
});
check('wrong panel is dropped', wrongPanel?.suggestions.length, 0);
check('a dropped proposal is counted', wrongPanel?.rejected, 1);

const inventedOriginal = await invalid('invented original is dropped', {
  panel_index: 2,
  original: 'A sentence that was never in the script.',
  rewritten: 'Kai presses on.'
});
check('invented original is dropped', inventedOriginal?.suggestions.length, 0);

const emptyRewrite = await invalid('empty rewrite is dropped', {
  panel_index: 2,
  original: 'The dragon awakens and burns the village to ash.',
  rewritten: '   '
});
check('empty rewrite is dropped', emptyRewrite?.suggestions.length, 0);

const unchanged = await invalid('unchanged rewrite is dropped', {
  panel_index: 2,
  original: 'The dragon awakens and burns the village to ash.',
  rewritten: 'The dragon awakens and burns the village to ash.'
});
check('unchanged rewrite is dropped', unchanged?.suggestions.length, 0);

const unrelated = await invalid('unrelated replacement is dropped', {
  panel_index: 2,
  original: 'The dragon awakens and burns the village to ash.',
  rewritten: 'A quiet morning passes.'
});
check('unrelated replacement is dropped', unrelated?.suggestions.length, 0);

const newNumber = await invalid('a new number is dropped', {
  panel_index: 2,
  original: 'The dragon awakens and burns the village to ash.',
  rewritten: 'The dragon awakens and burns 9 villages.'
});
check('a new number is dropped', newNumber?.suggestions.length, 0);

// --- 5. Non-fatal failure and nothing to do ---------------------------------
console.log('\n# Non-fatal failure and nothing to do');

check('throwing provider returns null', await rewriteFlaggedSentences(
  async () => { throw new Error('down'); },
  { scenes: temporalScene, report: temporalReport, reconstruction }
), null);

check('clean script returns null', await rewriteFlaggedSentences(
  async () => JSON.stringify({ rewrites: [] }),
  {
    scenes: [{ panelIndex: 0, narration: 'Kai enters the dungeon.' }],
    report: audit([{ panelIndex: 0, narration: 'Kai enters the dungeon.' }]).report,
    reconstruction
  }
), null);

check('unparseable answer returns null', await rewriteFlaggedSentences(
  async () => 'not json',
  { scenes: temporalScene, report: temporalReport, reconstruction }
), null);

// --- 6. Windowing ------------------------------------------------------------
console.log('\n# Windowing');

const manyScenes = [
  { panelIndex: 2, narration: 'The dragon awakens and burns the village to ash.' },
  { panelIndex: 3, narration: 'The dragon awakens and burns the village fields.' }
];
const manyReport = audit(manyScenes).report;
let windowCalls = 0;
const windowChat: LLMChatFn = async (messages) => {
  windowCalls += 1;
  const content = messages[1].content;
  if (content.includes('village fields')) {
    return JSON.stringify({
      rewrites: [
        {
          panel_index: 3,
          original: 'The dragon awakens and burns the village fields.',
          rewritten: 'The dragon stays beyond the ridge.'
        }
      ]
    });
  }
  return JSON.stringify({
    rewrites: [
      {
        panel_index: 2,
        original: 'The dragon awakens and burns the village to ash.',
        rewritten: 'The dragon stays beyond the ridge.'
      }
    ]
  });
};
const windowed = await rewriteFlaggedSentences(windowChat, {
  scenes: manyScenes,
  report: manyReport,
  reconstruction,
  windowTargets: 1
});
check('both windows were read', windowCalls, 2);
check('both rewrites were applied', windowed?.suggestions.length, 2);

// --- 7. Opt-in flag ----------------------------------------------------------
console.log('\n# Opt-in flag');

check('flag is off by default', isScriptRepairEnabled({}), false);
check('flag accepts 1', isScriptRepairEnabled({ ENABLE_SCRIPT_REWRITE: '1' }), true);
check('flag accepts true', isScriptRepairEnabled({ ENABLE_SCRIPT_REWRITE: 'true' }), true);
check('flag accepts yes', isScriptRepairEnabled({ ENABLE_SCRIPT_REWRITE: 'YES' }), true);
check('flag rejects 0', isScriptRepairEnabled({ ENABLE_SCRIPT_REWRITE: '0' }), false);
check('flag rejects a stray value', isScriptRepairEnabled({ ENABLE_SCRIPT_REWRITE: 'maybe' }), false);

// --- 8. Summary --------------------------------------------------------------
console.log('');
if (failures > 0) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All grounded-repair checks passed.');
