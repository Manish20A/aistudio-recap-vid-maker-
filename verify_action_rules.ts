/**
 * Action accuracy harness.
 *
 * The recap must not call a cocked fist a salute. These fixtures are the cases
 * that broke the old one-caption-per-panel writer: a wind-up that only becomes a
 * punch when the next panel shows the impact, and an open palm at the temple
 * that really is a salute.
 *
 * Run with: npx tsx verify_action_rules.ts  (or npm run verify:action)
 */
import { readFileSync } from 'node:fs';
import {
  actionRoot,
  evaluateActionEvidence,
  inferActionFromTrio,
  isAmbiguousAction,
  normalizeActionRead,
  resolveActionReads,
  type ActionRoot
} from './src/server/actionReader.js';
import type { ActionRead } from './src/types/recap.js';
import { directChapter } from './src/server/continuityDirector.js';
import { editChapter } from './src/server/storyEditor.js';

interface TrioCase {
  name: string;
  prev?: { visual?: string; actionRead?: ActionRead };
  curr: { visual?: string; actionRead?: ActionRead };
  next?: { visual?: string; actionRead?: ActionRead };
  expect: { action: string; root: ActionRoot; overridden: boolean };
}

interface EvidenceCase {
  name: string;
  narration: string;
  actionRead?: ActionRead;
  visual?: string;
  expect: boolean;
}

interface NormalizeCase {
  name: string;
  raw: unknown;
  expect: Record<string, unknown> | null;
}

interface AmbiguousCase {
  name: string;
  actionRead?: ActionRead;
  visual?: string;
  expect: boolean;
}

interface Fixtures {
  trios: TrioCase[];
  evidence: EvidenceCase[];
  normalize: NormalizeCase[];
  ambiguous: AmbiguousCase[];
}

const fixtures = JSON.parse(
  readFileSync(new URL('./eval/action-pairs.json', import.meta.url), 'utf8')
) as Fixtures;

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` -> got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`}`);
};

console.log('\n# Trio inference (prev -> current -> next)');
for (const testCase of fixtures.trios) {
  const panels = [
    { index: 0, visual: testCase.prev?.visual, actionRead: testCase.prev?.actionRead },
    { index: 1, visual: testCase.curr.visual, actionRead: testCase.curr.actionRead },
    { index: 2, visual: testCase.next?.visual, actionRead: testCase.next?.actionRead }
  ];
  const resolved = resolveActionReads(panels);
  const current = resolved.find((entry) => entry.index === 1);

  // The direct trio call is the unit under test; resolveActionReads is the
  // pipeline wrapper and must agree with it.
  const direct = inferActionFromTrio(panels[0], panels[1], panels[2]);

  check(
    `${testCase.name} — action`,
    current?.actionRead.action,
    testCase.expect.action
  );
  check(
    `${testCase.name} — root`,
    actionRoot(current?.actionRead.action),
    testCase.expect.root
  );
  check(
    `${testCase.name} — overridden`,
    current?.overridden,
    testCase.expect.overridden
  );
  check(
    `${testCase.name} — direct agreement`,
    direct?.action,
    current?.actionRead.action
  );
}

console.log('\n# Narration evidence');
for (const testCase of fixtures.evidence) {
  const result = evaluateActionEvidence(
    testCase.narration,
    testCase.actionRead,
    testCase.visual
  );
  check(`${testCase.name} — ok`, result.ok, testCase.expect);
}

console.log('\n# Normalisation');
for (const testCase of fixtures.normalize) {
  const normalized = normalizeActionRead(testCase.raw);
  if (testCase.expect === null) {
    check(`${testCase.name} — null`, normalized, undefined);
    continue;
  }
  const actual: Record<string, unknown> = {};
  for (const key of Object.keys(testCase.expect)) {
    actual[key] = (normalized as Record<string, unknown> | undefined)?.[key];
  }
  check(`${testCase.name} — fields`, actual, testCase.expect);
}

console.log('\n# Ambiguity gate');
for (const testCase of fixtures.ambiguous) {
  check(
    `${testCase.name} — ambiguous`,
    isAmbiguousAction(testCase.actionRead, testCase.visual),
    testCase.expect
  );
}

// A resolved read must carry a transition, so the writer can narrate a span
// instead of a single frame.
const withTransition = resolveActionReads([
  { index: 0, visual: 'the boy glares at the desk' },
  { index: 1, visual: 'he grips the edge of the desk, knuckles white' }
]);
check(
  'a resolved panel gets a transition',
  !!withTransition.find((entry) => entry.index === 1)?.actionRead.transition,
  true
);

console.log('\n# Continuity director');
const directorBeats = [
  { panels: [0, 1], event: 'the bully shoves him into a locker' },
  { panels: [2], event: 'he throws the first punch' }
];
const directorChat = async () => JSON.stringify({
  sceneContract: { goal: 'survive the hallway', obstacle: 'the bully', stake: 'his sister is waiting' },
  beats: [
    { beat: 1, action: 'shoves him', change: 'quiet hallway -> confrontation', transition: 'opens on the corridor' },
    { beat: 2, action: '', change: '', intent: '', transition: '' }
  ]
});
const directed = await directChapter(directorChat as any, {
  beats: directorBeats,
  cast: [],
  premise: 'a boy is cornered',
  location: 'school hallway'
});
check('director reads the scene contract', directed?.sceneContract?.goal, 'survive the hallway');
check('director keeps only beats with state', directed?.beats.length, 1);
check('director maps 1-based beat numbers', directed?.beats[0]?.index, 0);
check('director keeps the transition', directed?.beats[0]?.transition, 'opens on the corridor');

const failingDirector = async () => { throw new Error('provider down'); };
const failOpen = await directChapter(failingDirector as any, {
  beats: directorBeats,
  cast: []
});
check('director fails open to null', failOpen, null);

console.log('\n# Editor integration (plan -> direct -> write)');
const editorChat = async (messages: Array<{ role: string; content: string }>) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  // Force the treatment-first pass to fail so this test exercises the legacy
  // plan -> direct -> write path it was written for.
  if (system.includes('reconstruct the chapter as a story') || system.includes('compact story read')) {
    return '{}';
  }
  if (system.includes('produce a cast list')) {
    return JSON.stringify({
      cast: [{ name: '', role: 'protagonist', epithet: 'the boy', appearance: 'dark hair, school uniform' }],
      sceneContract: { goal: 'survive the hallway', obstacle: 'the bully', stake: 'his sister is waiting' },
      beats: [
        { panels: [0, 1], event: 'the bully shoves him into the locker' },
        { panels: [2], event: 'he throws the first punch' },
        { panels: [3], event: 'the hallway goes silent' }
      ],
      promise: 'a boy is cornered in a school hallway',
      location: 'school hallway',
      openThreads: []
    });
  }
  if (system.includes('continuity director')) {
    return JSON.stringify({
      beats: [
        { beat: 1, action: 'shoves him', change: 'quiet hallway -> confrontation', transition: 'opens on the corridor' },
        { beat: 2, action: 'throws a punch', change: 'cornered -> fighting back', transition: 'the shove gets an answer' },
        { beat: 3, action: '', change: 'noise -> silence', transition: 'the fight stops' }
      ]
    });
  }
  if (system.includes('writing the narration')) {
    return JSON.stringify({
      lines: [
        'The bully shoves him into the locker.',
        'He answers with a punch that snaps the bully back.',
        'The hallway goes silent around him.'
      ]
    });
  }
  return '{}';
};

const edited = await editChapter(editorChat as any, {
  panels: [0, 1, 2, 3].map((index) => ({
    index,
    visual: `panel ${index}`,
    ocr: '',
    characters: []
  })),
  roster: [],
  chapterTitle: 'Chapter 1',
  seriesTitle: 'Test Series'
});
check('editor integration returns every beat', edited?.beats.length, 3);
check('editor integration writes narration', edited?.beats[0]?.text, 'The bully shoves him into the locker.');
check('editor integration carries the scene contract', edited?.sceneContract?.goal, 'survive the hallway');
check('editor integration carries the director transition', edited?.beats[1]?.transition, 'the shove gets an answer');
check('editor integration keeps the director action', edited?.beats[1]?.action, 'throws a punch');

console.log(`\n${failures === 0 ? 'ALL ACTION CHECKS PASSED' : `${failures} ACTION CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
