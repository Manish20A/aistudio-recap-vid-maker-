/**
 * Real-chapter capture harness.
 *
 * Proves the saved-artifact → benchmark path without a provider call:
 *   1. panel evidence and narration are parsed from the saved shapes,
 *   2. the legacy beat narration fallback still works,
 *   3. editor beats become chronological events,
 *   4. segments become ranked beats with must-include panels,
 *   5. scene refs use the tightest containing beat,
 *   6. the coverage target follows the pipeline's runtime math,
 *   7. a full capture produces a scored report and deterministic checks,
 *   8. empty and legacy inputs are safe.
 *
 * Run with: npx tsx verify_real_benchmark_capture.ts  (or npm run verify:capture)
 */
import {
  budgetTargetFor,
  captureRealChapter,
  castFrom,
  importanceOf,
  mustIncludeOf,
  narrationMap,
  panelRefsFrom,
  panelsFrom,
  purposeOf,
  reconstructionFrom,
  beatPlanFrom,
  type CapturedChapter,
  type CapturedPanel
} from './src/server/realBenchmarkCapture.js';

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` -> got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`}`);
};

const panels: CapturedPanel[] = [
  { panelIndex: 0, visual: 'Kai walks into a dark dungeon corridor', ocr: '', characters: ['Kai'] },
  { panelIndex: 1, visual: 'The stone guardian raises a massive fist', ocr: 'Guardian: You should not be here.', characters: ['Kai', 'Guardian'] },
  { panelIndex: 2, visual: 'Kai rolls clear as the floor splits open', ocr: '', characters: ['Kai'] },
  { panelIndex: 3, visual: 'The guardian crumbles into dust', ocr: '', characters: ['Guardian'] }
];

const chapter: CapturedChapter = {
  cast: [
    { name: 'Kai', role: 'protagonist', aliases: ['the boy'] },
    { name: '', role: 'antagonist', aliases: ['the Guardian'], visualIdentifiers: ['stone giant'] }
  ],
  beats: [
    { panels: [0, 1], event: 'Kai enters the dungeon and the guardian attacks.' },
    { panels: [2, 3], event: 'Kai escapes as the guardian crumbles.' }
  ],
  segments: [
    { id: 1, job: 'hook', panels: [0, 1], summary: 'Kai enters and the guardian attacks.' },
    { id: 2, job: 'payoff', panels: [2, 3], summary: 'Kai escapes as the guardian crumbles.' }
  ],
  treatment: { summary: 'Kai survives the dungeon.' },
  panelNarration: [
    { panel: 0, text: 'Kai enters the dungeon.' },
    { panel: 1, text: 'The guardian raises its fist and warns him.' },
    { panel: 2, text: 'Kai rolls clear as the floor splits.' },
    { panel: 3, text: 'The guardian crumbles into dust.' }
  ]
};

// --- 1. Panel parsing --------------------------------------------------------
console.log('\n# Panels');

const parsed = panelsFrom({
  scenes: [
    { index: 2, visualDescription: 'Kai rolls clear', ocrText: 'Kai: Watch out.', characters: ['Kai'] },
    { panelIndex: 0, visual: 'Kai enters', ocr: 'Kai: Hello.', characters: ['Kai', 7] },
    { visual: 'no index' }
  ]
});
check('panels are sorted by index', parsed.map((panel) => panel.panelIndex), [0, 2, 2]);
check('visualDescription is accepted', parsed[1].visual, 'Kai rolls clear');
check('ocrText is accepted', parsed[1].ocr, 'Kai: Watch out.');
check('a missing index falls back to position', parsed[2].panelIndex, 2);
check('non-string characters are dropped', parsed[0].characters, ['Kai']);
check('a bare array is accepted', panelsFrom([{ panelIndex: 4, visual: 'x' }]).length, 1);
check('a missing scene list is empty', panelsFrom({}).length, 0);

// --- 2. Narration parsing ----------------------------------------------------
console.log('\n# Narration');

const narration = narrationMap(chapter);
check('panel narration is read', narration.size, 4);
check('panel narration keeps the text', narration.get(1), 'The guardian raises its fist and warns him.');
check('blank narration is ignored', narrationMap({ panelNarration: [{ panel: 0, text: '   ' }] }).size, 0);

const legacy = narrationMap({
  beats: [
    { panels: [0, 1], text: 'Kai faces the guardian.' },
    { panels: [2], text: 'Kai escapes.' }
  ]
});
check('legacy beats fill every covered panel', legacy.size, 3);
check('legacy beat text repeats on its panels', legacy.get(0), 'Kai faces the guardian.');
check('legacy beat text reaches the last panel', legacy.get(2), 'Kai escapes.');

// --- 3. Reconstruction and beats --------------------------------------------
console.log('\n# Reconstruction and beats');

const reconstruction = reconstructionFrom(chapter);
check('every beat becomes an event', reconstruction.events.length, 2);
check('events are chronological', reconstruction.events.map((event) => event.panelRange), [[0, 1], [2, 3]]);
check('the event text is kept', reconstruction.events[0].event, 'Kai enters the dungeon and the guardian attacks.');

const beatPlan = beatPlanFrom(chapter);
check('segments become beats', beatPlan?.beats.length, 2);
check('the hook keeps its purpose', beatPlan?.beats[0].purpose, 'hook');
check('the payoff keeps its purpose', beatPlan?.beats[1].purpose, 'payoff');
check('the hook is must-include', beatPlan?.beats[0].mustInclude, true);
check('the hook is weighted nine', beatPlan?.beats[0].importance, 9);
check('the must-include panels are the union', beatPlan?.mustIncludePanels, [0, 1, 2, 3]);
check('the treatment summary becomes the spine', beatPlan?.spine, 'Kai survives the dungeon.');
check('a chapter without segments has no beat plan', beatPlanFrom({ beats: chapter.beats }), undefined);

check('context maps to setup', purposeOf('context'), 'setup');
check('twist maps to revelation', purposeOf('twist'), 'revelation');
check('an unknown job maps to setup', purposeOf('mystery'), 'setup');
check('hook importance is nine', importanceOf('hook'), 9);
check('context importance is five', importanceOf('context'), 5);
check('escalation importance is seven', importanceOf('escalation'), 7);
check('unknown importance is six', importanceOf('mystery'), 6);
check('hook is must-include', mustIncludeOf('hook'), true);
check('escalation is not must-include', mustIncludeOf('escalation'), false);

check('a scene ref uses its beat', panelRefsFrom(beatPlan, 0), [0, 1]);
check('a second scene uses its own beat', panelRefsFrom(beatPlan, 3), [2, 3]);
check('a panel outside every beat has no ref', panelRefsFrom(beatPlan, 9), undefined);
check('the tightest containing beat wins', panelRefsFrom({
  beats: [
    { beatId: 1, panels: [0, 1, 2], purpose: 'setup', event: 'wide', importance: 5, mustInclude: false },
    { beatId: 2, panels: [1], purpose: 'reaction', event: 'tight', importance: 5, mustInclude: false }
  ],
  mustIncludePanels: []
}, 1), [1]);

// --- 4. Coverage target ------------------------------------------------------
console.log('\n# Coverage target');

check('four panels at nine minutes stays four', budgetTargetFor(4, 9), 4);
check('141 panels at nine minutes targets 104', budgetTargetFor(141, 9), 104);
check('a two-minute target uses the floor ratio', budgetTargetFor(141, 2), 49);
check('a short chapter never goes below three', budgetTargetFor(2, 9), 3);
check('the default target is nine minutes', budgetTargetFor(141), 104);

// --- 5. Full capture ---------------------------------------------------------
console.log('\n# Full capture');

const captured = captureRealChapter(chapter, panels, { genre: 'drama', targetMinutes: 9 });
check('four panels are narrated', captured.scenes.length, 4);
check('scenes stay in reading order', captured.scenes.map((scene) => scene.panelIndex), [0, 1, 2, 3]);
check('the report keeps the genre', captured.report.genre, 'drama');
check('the report has all eight dimensions', Object.keys(captured.report.scores).sort(), [
  'character', 'chronological', 'context', 'coverage', 'dialogue',
  'naturalness', 'repetition', 'visual'
].sort());
check('every dimension explains itself', Object.values(captured.report.scores).every((score) => score.detail.length > 0), true);
check('the verifier ran', (captured.checks.verification?.total ?? 0) > 0, true);
check('the character audit produced a count', typeof captured.checks.characterFlags, 'number');
check('both events are covered', captured.report.scores.context.score, 100);
check('four of four scenes hit the target', captured.report.scores.coverage.score, 100);
check('the capture exposes its params', captured.params.scenes.length, 4);

const empty = captureRealChapter({}, panels, { genre: 'drama' });
check('an empty chapter narrates nothing', empty.scenes.length, 0);
check('an empty chapter scores zero', empty.report.overall, 0);
check('an empty chapter grades F', empty.report.grade, 'F');
check('an empty chapter still gets a verifier report', empty.checks.verification?.total, 0);

const legacyCapture = captureRealChapter({
  beats: [
    { panels: [0, 1], text: 'Kai faces the guardian.' },
    { panels: [2, 3], text: 'Kai escapes.' }
  ]
}, panels, { genre: 'drama' });
check('a legacy chapter is scorable', legacyCapture.scenes.length, 4);
check('a legacy chapter has no beat plan', legacyCapture.params.storyBeats, undefined);

// --- 6. Summary --------------------------------------------------------------
console.log('');
if (failures > 0) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All real-capture checks passed.');
