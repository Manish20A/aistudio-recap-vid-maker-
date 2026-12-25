/**
 * Grounding harness.
 *
 * Proves the Phase 3 contract:
 *   1. a sentence that narrates a later event is flagged as temporal leakage,
 *   2. a labelled inference asserted without a hedge is flagged,
 *   3. a hedged inference is left alone,
 *   4. a supported sentence passes,
 *   5. a number absent from the evidence is flagged,
 *   6. a number present in the evidence is allowed,
 *   7. `repairTemporal` removes only the leaking sentence,
 *   8. earlyTolerance widens what counts as current,
 *   9. empty narration produces no verdict,
 *  10. panelRefs widen the temporal frontier but not past the beat,
 *  11. number evidence is scoped when panelRefs are supplied,
 *  12. per-sentence refs tighten the window below the beat, are capped at the
 *      panel the sentence is voiced on, and fall back to the scene refs when the
 *      sentence was rewritten or has no ref.
 *
 * Run with: npx tsx verify_script_grounding.ts  (or npm run verify:grounding)
 */
import {
  verifyScript,
  verificationWarnings,
  type ScriptVerificationResult
} from './src/server/scriptVerification.js';
import type { StoryReconstruction } from './src/server/storyReconstruction.js';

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
    },
    {
      eventId: 3,
      panelRange: [30, 32],
      event: 'The king executes the traitor in the great hall',
      characters: ['King'],
      claims: []
    }
  ],
  openQuestions: []
};

const problemsOf = (result: ScriptVerificationResult) => result.report.sentences.map((s) => s.problems);

// --- 1. Temporal leakage -----------------------------------------------------
console.log('\n# Temporal leakage');

const leak = verifyScript({
  scenes: [
    {
      panelIndex: 2,
      narration: 'The dragon awakens and burns the village to ash.'
    }
  ],
  reconstruction
});

check('leak is flagged temporal', leak.report.temporalLeaks, 1);
check('leak problems', problemsOf(leak)[0], ['temporal_leakage']);
check('leak status is early', leak.report.sentences[0].temporalStatus, 'early');
check('leak points at event 2', leak.report.sentences[0].matchedEventId, 2);
check('leak cites later panels', leak.report.sentences[0].evidencePanels, [10, 11, 12]);
check('leak is not repaired by default', leak.report.repaired, 0);
check('default result is unchanged', leak.changed, false);

// --- 2. Repair ---------------------------------------------------------------
console.log('\n# Repair');

const repaired = verifyScript(
  {
    scenes: [
      {
        panelIndex: 2,
        narration: 'Kai enters the dungeon. The dragon awakens and burns the village to ash.'
      }
    ],
    reconstruction
  },
  { repairTemporal: true }
);

check('valid sentence survives repair', repaired.scenes[0].narration, 'Kai enters the dungeon.');
check('one sentence repaired', repaired.report.repaired, 1);
check('repair marks the result changed', repaired.changed, true);
check('both sentences were judged', repaired.report.sentences.length, 2);

// --- 3. Inference as fact ----------------------------------------------------
console.log('\n# Inference as fact');

const infer = verifyScript({
  scenes: [
    {
      panelIndex: 1,
      narration: 'Kai is the lost prince of the northern kingdom.'
    }
  ],
  reconstruction
});
check('inference is flagged', infer.report.inferenceAsFact, 1);
check('inference problems', problemsOf(infer)[0], ['inference_as_fact']);
check('inference points at event 1', infer.report.sentences[0].matchedEventId, 1);

const hedged = verifyScript({
  scenes: [
    {
      panelIndex: 1,
      narration: 'Kai seems to be the lost prince of the northern kingdom.'
    }
  ],
  reconstruction
});
check('hedged inference is not flagged', hedged.report.flagged, 0);
check('hedged sentence is supported', hedged.report.sentences[0].status, 'supported');

// --- 4. Supported sentences --------------------------------------------------
console.log('\n# Supported sentences');

const supported = verifyScript({
  scenes: [
    {
      panelIndex: 0,
      narration: 'Kai enters the dungeon.'
    }
  ],
  reconstruction
});
check('supported sentence passes', supported.report.flagged, 0);
check('supported status is valid', supported.report.sentences[0].temporalStatus, 'valid');
check('supported matched event 1', supported.report.sentences[0].matchedEventId, 1);
check('empty narration yields no verdict', verifyScript({
  scenes: [{ panelIndex: 0, narration: '   ' }],
  reconstruction
}).report.sentences.length, 0);

// --- 5. Unsupported numbers --------------------------------------------------
console.log('\n# Numbers');

const badNumber = verifyScript({
  scenes: [
    {
      panelIndex: 0,
      narration: 'Kai enters the dungeon with 47 guards.'
    }
  ],
  reconstruction
});
check('invented number is flagged', badNumber.report.unsupportedNumbers, 1);
check('invented number problems', problemsOf(badNumber)[0], ['unsupported_number']);

const goodNumber = verifyScript({
  scenes: [
    {
      panelIndex: 0,
      narration: 'Kai enters the dungeon with 3 guards.',
      ocrText: '3 guards'
    }
  ],
  reconstruction
});
check('evidence-backed number is allowed', goodNumber.report.unsupportedNumbers, 0);

const boundaryNumber = verifyScript({
  scenes: [
    {
      panelIndex: 0,
      narration: 'Kai enters the dungeon with 3 guards.',
      ocrText: '34 guards'
    }
  ],
  reconstruction
});
check('partial digit match does not vouch for a different number', boundaryNumber.report.unsupportedNumbers, 1);

// A number that only appears in a later reconstruction event must not vouch for
// the same number in an earlier scene. panelRefs scope the evidence window.
const numberTimeline: StoryReconstruction = {
  events: [
    {
      eventId: 1,
      panelRange: [0, 1],
      event: 'Kai enters the dungeon',
      characters: ['Kai'],
      claims: []
    },
    {
      eventId: 2,
      panelRange: [10, 12],
      event: 'Kai finds 47 soldiers in the hall',
      characters: ['Kai'],
      claims: []
    }
  ],
  openQuestions: []
};

const futureNumber = verifyScript({
  scenes: [
    {
      panelIndex: 0,
      panelRefs: [0, 1],
      narration: 'Kai enters the dungeon with 47 guards.'
    }
  ],
  reconstruction: numberTimeline
});
check('a number only in a later event is flagged', futureNumber.report.unsupportedNumbers, 1);
check('scoped number keeps the scene refs', futureNumber.report.sentences[0].panelRefs, [0, 1]);

const unscopedNumber = verifyScript({
  scenes: [
    {
      panelIndex: 0,
      narration: 'Kai enters the dungeon with 47 guards.'
    }
  ],
  reconstruction: numberTimeline
});
check('without refs the legacy all-evidence window is unchanged', unscopedNumber.report.unsupportedNumbers, 0);

// --- 6. Scene panel refs -----------------------------------------------------
console.log('\n# Scene panel refs');

const frontierScene = {
  panelIndex: 6,
  panelRefs: [6, 7, 8, 9, 10],
  narration: 'The dragon awakens and burns the village to ash.'
};

const refFrontier = verifyScript({
  scenes: [frontierScene],
  reconstruction
});
check('refs keep a beat-internal sentence from leaking', refFrontier.report.temporalLeaks, 0);
check('refs are echoed on the verdict', refFrontier.report.sentences[0].panelRefs, [6, 7, 8, 9, 10]);
check('ref sentence still matches event 2', refFrontier.report.sentences[0].matchedEventId, 2);

const noRefFrontier = verifyScript({
  scenes: [{ panelIndex: 6, narration: frontierScene.narration }],
  reconstruction
});
check('without refs the same sentence still leaks', noRefFrontier.report.temporalLeaks, 1);

const afterBeat = verifyScript({
  scenes: [
    {
      panelIndex: 6,
      panelRefs: [6, 7, 8, 9, 10],
      narration: 'Kai enters the dungeon.'
    }
  ],
  reconstruction
});
check('a beat-internal sentence is supported', afterBeat.report.flagged, 0);

const beyondBeat = verifyScript({
  scenes: [
    {
      panelIndex: 6,
      panelRefs: [6, 7, 8, 9, 10],
      narration: 'The king executes the traitor in the great hall.'
    }
  ],
  reconstruction
});
check('refs do not hide a sentence from a later beat', beyondBeat.report.temporalLeaks, 1);
check('later-beat sentence points at event 3', beyondBeat.report.sentences[0].matchedEventId, 3);

// --- 6b. Per-sentence refs ---------------------------------------------------
console.log('\n# Per-sentence refs');

const sentenceScoped = verifyScript({
  scenes: [
    {
      panelIndex: 6,
      panelRefs: [6, 7, 8, 9, 10],
      sentenceRefs: [
        { text: 'Kai enters the dungeon.', panelRefs: [0] },
        { text: 'The dragon awakens and burns the village to ash.', panelRefs: [6] }
      ],
      narration: 'Kai enters the dungeon. The dragon awakens and burns the village to ash.'
    }
  ],
  reconstruction
});
check('a per-sentence ref tightens the window below the beat', sentenceScoped.report.temporalLeaks, 1);
check('the anchored sentence is not flagged', sentenceScoped.report.sentences[0].problems, []);
check('the unanchored-late sentence is flagged', sentenceScoped.report.sentences[1].problems, ['temporal_leakage']);
check(
  'the verdict records the per-sentence ref',
  sentenceScoped.report.sentences[1].sentencePanelRefs,
  [6]
);
check(
  'the scene refs remain on the verdict',
  sentenceScoped.report.sentences[1].panelRefs,
  [6, 7, 8, 9, 10]
);

const rewrittenRef = verifyScript({
  scenes: [
    {
      panelIndex: 6,
      panelRefs: [6, 7, 8, 9, 10],
      sentenceRefs: [{ text: 'A sentence the writer no longer ships.', panelRefs: [6] }],
      narration: 'The dragon awakens and burns the village to ash.'
    }
  ],
  reconstruction
});
check('a rewritten sentence falls back to the scene refs', rewrittenRef.report.temporalLeaks, 0);
check(
  'a fallback sentence records no per-sentence ref',
  rewrittenRef.report.sentences[0].sentencePanelRefs,
  undefined
);

const laterRef = verifyScript({
  scenes: [
    {
      panelIndex: 6,
      sentenceRefs: [{ text: 'The dragon awakens and burns the village to ash.', panelRefs: [12] }],
      narration: 'The dragon awakens and burns the village to ash.'
    }
  ],
  reconstruction
});
check('a ref later than the voiced panel is capped to it', laterRef.report.sentences[0].sentencePanelRefs, [6]);
check('the capped ref still flags the later event', laterRef.report.temporalLeaks, 1);

// --- 7. Tolerance ------------------------------------------------------------
console.log('\n# Early tolerance');

const tolerant = verifyScript(
  {
    scenes: [
      {
        panelIndex: 2,
        narration: 'The dragon awakens and burns the village to ash.'
      }
    ],
    reconstruction
  },
  { earlyTolerance: 100 }
);
check('wide tolerance removes the future classification', tolerant.report.temporalLeaks, 0);

// --- 8. No reconstruction ----------------------------------------------------
console.log('\n# No reconstruction');

const noTimeline = verifyScript({
  scenes: [{ panelIndex: 0, narration: 'Kai enters the dungeon.' }],
  reconstruction: undefined
});
check('no timeline leaves the sentence alone', noTimeline.report.flagged, 0);
check('no timeline still yields a verdict', noTimeline.report.sentences.length, 1);

// --- 9. Operator warnings ----------------------------------------------------
console.log('\n# Operator warnings');

const inferenceWarnings = verificationWarnings(infer);
check('surviving inference produces a summary', inferenceWarnings[0].startsWith('Grounding review:'), true);
check('summary names the problem', inferenceWarnings[0].includes('states an inference as fact'), true);
check('example names the panel', inferenceWarnings.some((w) => w.startsWith('Panel 2:')), true);
check('example quotes the sentence', inferenceWarnings.some((w) => w.includes('lost prince')), true);

const repairedWarnings = verificationWarnings(repaired);
check('a repaired sentence is not listed again', repairedWarnings.length, 0);

const leakWarnings = verificationWarnings(leak);
check('an unrepaired leak is listed', leakWarnings.some((w) => w.includes('narrates a later event')), true);

const manyFlagged = verifyScript({
  scenes: Array.from({ length: 9 }, (_, index) => ({
    panelIndex: index,
    narration: 'Kai is the lost prince of the northern kingdom.'
  })),
  reconstruction
});
const cappedWarnings = verificationWarnings(manyFlagged, 2);
check('warning examples are capped', cappedWarnings.length, 4);
check('cap reports the remainder', cappedWarnings[3].includes('more flagged sentence'), true);

// --- 10. Grounding score -----------------------------------------------------
console.log('\n# Grounding score');

check('a flagged sentence scores 0', leak.report.groundingScore, 0);
check('flagged sentence still counts as kept', leak.report.kept, 1);
check('flagged sentence is not supported', leak.report.supported, 0);
check('total counts every judged sentence', leak.report.total, 1);

check('a clean sentence scores 100', supported.report.groundingScore, 100);
check('clean sentence counts as supported', supported.report.supported, 1);

check('a repaired sentence does not count against the score', repaired.report.groundingScore, 100);
check('repaired sentence is not kept', repaired.report.kept, 1);
check('repaired sentence is still in the total', repaired.report.total, 2);
check('repaired sentence is not supported', repaired.report.supported, 1);

const mixed = verifyScript({
  scenes: [
    {
      panelIndex: 0,
      narration: 'Kai enters the dungeon. Kai enters the dungeon with 47 guards.'
    }
  ],
  reconstruction
});
check('mixed scene scores the supported share', mixed.report.groundingScore, 50);
check('mixed scene keeps both sentences', mixed.report.kept, 2);
check('mixed scene counts one supported', mixed.report.supported, 1);

const emptyScore = verifyScript({
  scenes: [{ panelIndex: 0, narration: '   ' }],
  reconstruction
});
check('an empty script scores 100', emptyScore.report.groundingScore, 100);
check('an empty script has no kept sentences', emptyScore.report.kept, 0);
check('an empty script has no total', emptyScore.report.total, 0);

// --- 11. Summary -------------------------------------------------------------
console.log('');
if (failures > 0) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All grounding checks passed.');
