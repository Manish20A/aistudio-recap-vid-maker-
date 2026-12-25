/**
 * Pacing audit harness.
 *
 * Proves the Phase 4 runtime/rhythm contract:
 *   1. projected runtime is compared with the requested target,
 *   2. short and long scripts are labelled and warn,
 *   3. a small drift stays on-target,
 *   4. speech seconds are derived from words at the requested pace,
 *   5. sentence length is counted and long lines warn,
 *   6. consecutive same openings are measured and warn,
 *   7. a repeated opening warns even without a consecutive run,
 *   8. warnings are capped,
 *   9. empty input and an invalid pace are safe,
 *  10. clock formatting is stable.
 *
 * Run with: npx tsx verify_pacing.ts  (or npm run verify:pacing)
 */
import { auditPacing, formatClock } from './src/server/pacingAudit.js';

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` -> got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`}`);
};

const WPS = 160 / 60;

// --- 1. On-target ------------------------------------------------------------
console.log('\n# Runtime');

const onTarget = auditPacing({
  scenes: [
    { narration: 'Kai enters the dungeon.', estimatedSeconds: 270 },
    { narration: 'The dragon awakens.', estimatedSeconds: 270 }
  ],
  wordsPerSecond: WPS,
  targetSeconds: 540
});
check('matching runtime is on-target', onTarget.status, 'on-target');
check('matching runtime has no drift', onTarget.driftSeconds, 0);
check('matching runtime has no warnings', onTarget.warnings, []);
check('projected runtime is the scene sum', onTarget.projectedSeconds, 540);
check('target is echoed', onTarget.targetSeconds, 540);

const long = auditPacing({
  scenes: [{ narration: 'Kai enters the dungeon.', estimatedSeconds: 600 }],
  wordsPerSecond: WPS,
  targetSeconds: 540
});
check('overlong runtime is labelled long', long.status, 'long');
check('overlong drift is positive', long.driftSeconds, 60);
check('overlong drift percent', long.driftPercent, 11);
check('overlong warning names the overrun', long.warnings[0].includes('1:00 over'), true);

const short = auditPacing({
  scenes: [{ narration: 'Kai enters the dungeon.', estimatedSeconds: 480 }],
  wordsPerSecond: WPS,
  targetSeconds: 540
});
check('short runtime is labelled short', short.status, 'short');
check('short drift is negative', short.driftSeconds, -60);
check('short warning names the underrun', short.warnings[0].includes('1:00 under'), true);

const tolerant = auditPacing({
  scenes: [{ narration: 'Kai enters the dungeon.', estimatedSeconds: 560 }],
  wordsPerSecond: WPS,
  targetSeconds: 540
});
check('a small drift stays on-target', tolerant.status, 'on-target');
check('a small drift produces no warning', tolerant.warnings.length, 0);

const speech = auditPacing({
  scenes: Array.from({ length: 40 }, () => ({
    narration: 'Kai enters the dungeon.',
    estimatedSeconds: 1
  })),
  wordsPerSecond: WPS,
  targetSeconds: 60
});
check('speech seconds use the requested pace', speech.speechSeconds, 60);
check('a scene estimate never beats its speech time', speech.projectedSeconds, 60);

const fallback = auditPacing({
  scenes: [{ narration: Array(160).fill('word').join(' ') + '.' }],
  wordsPerSecond: WPS,
  targetSeconds: 60
});
check('a missing scene estimate falls back to speech', fallback.projectedSeconds, 60);

// --- 2. Sentence length ------------------------------------------------------
console.log('\n# Sentence length');

const longSentence = auditPacing({
  scenes: [{ narration: 'Kai ' + Array(21).fill('word').join(' ') + '.', estimatedSeconds: 10 }],
  wordsPerSecond: WPS,
  targetSeconds: 10
});
check('a sentence over twenty words is counted', longSentence.longSentences, 1);
check('a long sentence warns', longSentence.warnings.some((w) => w.includes('past 20 words')), true);
check('a long sentence is still measured for words', longSentence.averageWords > 20, true);

const shortSentence = auditPacing({
  scenes: [{ narration: 'He runs.', estimatedSeconds: 5 }],
  wordsPerSecond: WPS,
  targetSeconds: 5
});
check('a sentence under five words is counted', shortSentence.shortSentences, 1);
check('a short sentence does not warn by itself', shortSentence.warnings.length, 0);

// --- 3. Sentence openings ----------------------------------------------------
console.log('\n# Sentence openings');

const run = auditPacing({
  scenes: [
    { narration: 'He runs.', estimatedSeconds: 5 },
    { narration: 'He jumps.', estimatedSeconds: 5 },
    { narration: 'He falls.', estimatedSeconds: 5 },
    { narration: 'She waits.', estimatedSeconds: 5 }
  ],
  wordsPerSecond: WPS,
  targetSeconds: 20
});
check('the longest same-opening run is measured', run.longestOpeningRun, 3);
check('the run keeps its opening word', run.longestOpeningRunWord, 'he');
check('three in a row warns', run.warnings.some((w) => w.includes('consecutive sentences open with "he"')), true);
check('openings are counted once they repeat', run.repeatedOpenings, [
  { word: 'he', count: 3 }
]);

const spread = auditPacing({
  scenes: [{
    narration: 'He runs. She jumps. He falls. She waits. He stops. She turns. He leaves. She smiles. He nods. She waves.',
    estimatedSeconds: 20
  }],
  wordsPerSecond: WPS,
  targetSeconds: 20
});
check('no consecutive run in alternating openings', spread.longestOpeningRun, 1);
check('a repeated opening still warns', spread.warnings.some((w) => w.includes('opens 5 of 10 sentences')), true);

const rare = auditPacing({
  scenes: [{
    narration: 'He runs. She jumps. The dog barks. A bell rings.',
    estimatedSeconds: 10
  }],
  wordsPerSecond: WPS,
  targetSeconds: 10
});
check('two openings are not treated as monotony', rare.warnings.some((w) => w.includes('opens')), false);

// --- 4. Caps and edges -------------------------------------------------------
console.log('\n# Caps and edges');

const capped = auditPacing({
  scenes: [{
    narration: Array(30).fill('He ' + Array(22).fill('word').join(' ')).join('. ') + '.',
    estimatedSeconds: 900
  }],
  wordsPerSecond: WPS,
  targetSeconds: 60,
  maxWarnings: 1
});
check('warnings are capped', capped.warnings.length, 1);
check('the first warning wins', capped.warnings[0].includes('over the'), true);

const empty = auditPacing({
  scenes: [],
  wordsPerSecond: WPS,
  targetSeconds: 540
});
check('an empty script has no sentences', empty.sentences, 0);
check('an empty script has no words', empty.words, 0);
check('an empty script has no average', empty.averageWords, 0);
check('an empty script has no variety warnings', empty.warnings.some((w) => w.includes('opens')), false);

const badPace = auditPacing({
  scenes: [{ narration: 'Kai enters the dungeon.', estimatedSeconds: 6 }],
  wordsPerSecond: 0,
  targetSeconds: 6
});
check('an invalid pace falls back safely', badPace.projectedSeconds, 6);

check('clock formats zero', formatClock(0), '0:00');
check('clock formats minutes', formatClock(540), '9:00');
check('clock pads seconds', formatClock(65), '1:05');

// --- 5. Summary --------------------------------------------------------------
console.log('');
if (failures > 0) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All pacing checks passed.');
