/**
 * Five-chapter benchmark harness.
 *
 * Proves the Phase 4 scoring contract:
 *   1. each of the eight dimensions scores the behaviour it names,
 *   2. a clean action/romance/fantasy/comedy/dialogue-drama chapter scores A,
 *   3. a broken chapter with leaks, drift, duplicates and missing beats scores F,
 *   4. an empty script does not earn free points,
 *   5. the report exposes a detail string for every dimension.
 *
 * Run with: npx tsx verify_script_benchmark.ts  (or npm run verify:benchmark)
 */
import {
  aggregateBenchmarks,
  scoreScript,
  type BenchmarkDimension,
  type ScriptBenchmarkParams
} from './src/server/scriptBenchmark.js';
import type { PacingReport } from './src/server/pacingAudit.js';
import type { ScriptVerificationReport } from './src/server/scriptVerification.js';
import type { StoryReconstruction } from './src/server/storyReconstruction.js';
import type { StoryBeatPlan } from './src/server/storyBeats.js';
import type { CharacterReferenceReport } from './src/types/recap.js';

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` -> got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`}`);
};

function verification(overrides: Partial<ScriptVerificationReport> = {}): ScriptVerificationReport {
  return {
    sentences: [],
    flagged: 0,
    temporalLeaks: 0,
    inferenceAsFact: 0,
    unsupportedNumbers: 0,
    repaired: 0,
    total: 0,
    kept: 0,
    supported: 0,
    groundingScore: 100,
    ...overrides
  };
}

function characterReport(flags: number): CharacterReferenceReport {
  return {
    characters: [],
    flags: Array.from({ length: flags }, (_, index) => ({
      scene: index,
      kind: 'ungrounded' as const,
      detail: `flag ${index}`
    })),
    generatedAt: 0
  };
}

const DIMENSIONS: BenchmarkDimension[] = [
  'visual', 'chronological', 'character', 'dialogue',
  'context', 'naturalness', 'repetition', 'coverage'
];

// --- 1. Clean five-genre fixtures -------------------------------------------
console.log('\n# Five genres');

function chapter(genre: string, cast: string[], lines: string[]): ScriptBenchmarkParams {
  const scenes = lines.map((narration, index) => ({
    panelIndex: index,
    narration,
    // The fixture panel shows what the line describes. The real pipeline
    // provides vision evidence; the mock only needs enough to be checkable.
    visualDescription: narration,
    ocrText: index === 1 ? `${cast[0]}: I have to tell you something before the bell.` : '',
    characters: [cast[index % cast.length]]
  }));
  const reconstruction: StoryReconstruction = {
    events: [
      {
        eventId: 1,
        panelRange: [0, 1],
        event: `${cast[0]} opens the chapter`,
        characters: [cast[0]],
        claims: []
      },
      {
        eventId: 2,
        panelRange: [2, 3],
        event: `${cast[1] ?? cast[0]} answers`,
        characters: [cast[1] ?? cast[0]],
        claims: []
      }
    ],
    openQuestions: []
  };
  const storyBeats: StoryBeatPlan = {
    beats: [{
      beatId: 1,
      panels: [0, 1, 2, 3],
      purpose: 'payoff',
      event: `${cast[0]} carries the chapter`,
      importance: 9,
      mustInclude: true
    }],
    mustIncludePanels: [0, 1, 2, 3],
    spine: `${cast[0]} carries the chapter`
  };
  return {
    genre,
    scenes,
    reconstruction,
    storyBeats,
    verification: verification(),
    coverage: { panels: 4, budgetTarget: 4, scriptWarnings: [] }
  };
}

const fixtures: ScriptBenchmarkParams[] = [
  chapter('action', ['Kai', 'Guardian'], [
    'Kai drives his blade into the guardian\'s stone shoulder.',
    'The guardian answers with a hammer of dust.',
    'Kai rolls clear as the floor splits.',
    'Steel rings once before the corridor goes quiet.'
  ]),
  chapter('romance', ['Mina', 'Jae'], [
    'Mina presses the note into Jae\'s hand before the bell rings.',
    'Jae reads it twice and says nothing.',
    'A teacher calls Mina back to her desk.',
    'The folded paper stays warm in his pocket.'
  ]),
  chapter('fantasy', ['Elara', 'Dragon'], [
    'Elara lifts the staff as the runes ignite.',
    'The dragon answers with a wall of flame.',
    'Elara seals the gate before the spell breaks.',
    'Ash falls over the silent courtyard.'
  ]),
  chapter('comedy', ['Dae', 'Teacher'], [
    'Dae\'s feet shoot out from under him.',
    'The tray of noodles lands on the teacher.',
    'Dae tries to explain and slips again.',
    'The whole class pretends not to laugh.'
  ]),
  chapter('dialogue drama', ['Sora', 'Ken'], [
    'Sora tells Ken the truth she has hidden all year.',
    'Ken listens without interrupting once.',
    'Sora asks him to stay anyway.',
    'The rain covers the silence between them.'
  ])
];

for (const fixture of fixtures) {
  const report = scoreScript(fixture);
  check(`${fixture.genre} narrates four scenes`, report.narratedScenes, 4);
  check(`${fixture.genre} scores an A`, report.grade, 'A');
  check(`${fixture.genre} reaches 100`, report.overall, 100);
  check(`${fixture.genre} has all dimensions`, Object.keys(report.scores).sort(), [...DIMENSIONS].sort());
  check(`${fixture.genre} explains every score`, DIMENSIONS.every((dimension) => report.scores[dimension].detail.length > 0), true);
}

// --- 2. Broken chapter -------------------------------------------------------
console.log('\n# Broken chapter');

const brokenReconstruction: StoryReconstruction = {
  events: [0, 1, 2, 3].map((index) => ({
    eventId: index + 1,
    panelRange: [index * 2, index * 2 + 1] as [number, number],
    event: `event ${index}`,
    characters: ['Kai'],
    claims: []
  })),
  openQuestions: []
};

const brokenBeats: StoryBeatPlan = {
  beats: [
    { beatId: 1, panels: [0], purpose: 'setup', event: 'a', importance: 9, mustInclude: true },
    { beatId: 2, panels: [2], purpose: 'payoff', event: 'b', importance: 9, mustInclude: true },
    { beatId: 3, panels: [4], purpose: 'payoff', event: 'c', importance: 9, mustInclude: true }
  ],
  mustIncludePanels: [0, 2, 4]
};

const brokenPacing: PacingReport = {
  scenes: 2,
  words: 20,
  sentences: 10,
  averageWords: 2,
  shortSentences: 0,
  longSentences: 4,
  speechSeconds: 7.5,
  projectedSeconds: 20,
  targetSeconds: 20,
  driftSeconds: 0,
  driftPercent: 0,
  status: 'on-target',
  repeatedOpenings: [{ word: 'tax', count: 5 }],
  longestOpeningRun: 5,
  longestOpeningRunWord: 'tax',
  warnings: []
};

const broken = scoreScript({
  genre: 'broken',
  scenes: [
    {
      panelIndex: 0,
      narration: 'Tax collectors argue about weather patterns in the capital.',
      visualDescription: 'Kai enters the dungeon',
      characters: ['Kai'],
      ocrText: ''
    },
    {
      panelIndex: 0,
      narration: 'Tax collectors argue about weather patterns in the capital.',
      visualDescription: 'Kai enters the dungeon',
      characters: ['Kai'],
      ocrText: ''
    }
  ],
  reconstruction: brokenReconstruction,
  storyBeats: brokenBeats,
  verification: verification({ temporalLeaks: 2 }),
  characterReferenceReport: characterReport(8),
  pacing: brokenPacing,
  coverage: {
    panels: 8,
    budgetTarget: 10,
    scriptWarnings: [
      'Capped a repeated stock phrase ("suddenly") so the chapter does not sound machine-written.',
      'Capped a repeated stock phrase ("at that moment") so the chapter does not sound machine-written.',
      'Scene 2 repeated scene 1; the frame is kept, the duplicate line is dropped.'
    ]
  }
});

check('broken chapter narrates two scenes', broken.narratedScenes, 2);
check('broken chapter scores F', broken.grade, 'F');
check('broken chapter is below 50', broken.overall < 50, true);
check('broken visual score is zero', broken.scores.visual.score, 0);
check('broken chronology loses the leak and order points', broken.scores.chronological.score, 50);
check('broken character score loses five per flag', broken.scores.character.score, 60);
check('broken dialogue has nothing to penalise', broken.scores.dialogue.score, 100);
check('broken context averages events and beats', broken.scores.context.score, 29);
check('broken naturalness loses length and run points', broken.scores.naturalness.score, 73);
check('broken repetition loses duplicate and phrase points', broken.scores.repetition.score, 60);
check('broken coverage misses the target', broken.scores.coverage.score, 20);

// --- 3. Five-chapter aggregate ----------------------------------------------
console.log('\n# Aggregate');

const cleanAggregate = aggregateBenchmarks(fixtures.map((fixture) => scoreScript(fixture)));
check('five chapters are counted', cleanAggregate.chapters, 5);
check('five clean chapters average 100', cleanAggregate.overall, 100);
check('five clean chapters grade A', cleanAggregate.grade, 'A');
check('all five genres are reported', cleanAggregate.byGenre.map((genre) => genre.genre).sort(), [
  'action', 'comedy', 'dialogue drama', 'fantasy', 'romance'
]);
check('a clean aggregate has no weak dimension below 100', Object.values(cleanAggregate.scores).every((score) => score === 100), true);

const mixedAggregate = aggregateBenchmarks([scoreScript(fixtures[0]), broken]);
check('mixed aggregate counts both chapters', mixedAggregate.chapters, 2);
check('mixed aggregate averages the overall', mixedAggregate.overall, Math.round((100 + broken.overall) / 2));
check('mixed aggregate names the weakest dimension', mixedAggregate.weakest, 'visual');
check('mixed aggregate names the strongest dimension', mixedAggregate.strongest, 'dialogue');
check('mixed aggregate groups by genre', mixedAggregate.byGenre.length, 2);

const emptyAggregate = aggregateBenchmarks([]);
check('an empty aggregate is safe', emptyAggregate.chapters, 0);
check('an empty aggregate grades F', emptyAggregate.grade, 'F');
check('an empty aggregate has no weakest dimension', emptyAggregate.weakest, null);

// --- 4. Individual dimensions ------------------------------------------------
console.log('\n# Individual dimensions');

const scene = {
  panelIndex: 0,
  narration: 'Kai enters the dungeon.',
  visualDescription: 'Kai walks into a dark corridor',
  characters: ['Kai']
};

const grounded = scoreScript({ scenes: [scene] });
check('a grounded line gets full visual credit', grounded.scores.visual.score, 100);

const ungrounded = scoreScript({
  scenes: [{
    panelIndex: 0,
    narration: 'Tax collectors argue about weather patterns.',
    visualDescription: 'Kai walks into a dark corridor',
    characters: ['Kai']
  }]
});
check('an ungrounded line gets no visual credit', ungrounded.scores.visual.score, 0);

const leaky = scoreScript({
  scenes: [scene],
  verification: verification({ temporalLeaks: 1 })
});
check('one temporal leak costs twenty points', leaky.scores.chronological.score, 80);

const outOfOrder = scoreScript({
  scenes: [
    { panelIndex: 1, narration: 'Kai enters the dungeon.' },
    { panelIndex: 0, narration: 'The guardian awakens.' }
  ]
});
check('one order break costs ten points', outOfOrder.scores.chronological.score, 90);

const flagged = scoreScript({
  scenes: [scene],
  characterReferenceReport: characterReport(2)
});
check('two character flags cost ten points', flagged.scores.character.score, 90);

const silentDialogue = scoreScript({
  scenes: [
    { panelIndex: 0, narration: 'Kai enters the dungeon.' },
    { panelIndex: 1, narration: '', ocrText: 'Kai: Wait for me at the gate.' }
  ]
});
check('a silent dialogue panel is scored', silentDialogue.scores.dialogue.score, 0);
check('the dialogue detail names the gap', silentDialogue.scores.dialogue.detail, '0/1 dialogue panel(s) voiced');

const halfContext = scoreScript({
  scenes: [scene],
  reconstruction: {
    events: [
      { eventId: 1, panelRange: [0, 1], event: 'a', characters: ['Kai'], claims: [] },
      { eventId: 2, panelRange: [2, 3], event: 'b', characters: ['Kai'], claims: [] }
    ],
    openQuestions: []
  }
});
check('half the events covered is half the context score', halfContext.scores.context.score, 50);

const optionalEvent = scoreScript({
  scenes: [scene],
  reconstruction: {
    events: [
      { eventId: 1, panelRange: [0, 1], event: 'a', characters: ['Kai'], claims: [] },
      {
        eventId: 2,
        panelRange: [2, 3],
        event: 'b',
        characters: ['Kai'],
        claims: [],
        confirmed: false
      }
    ],
    openQuestions: []
  }
});
check('an unconfirmed event is optional', optionalEvent.scores.context.score, 100);

const longLine = scoreScript({
  scenes: [{ panelIndex: 0, narration: 'Kai ' + Array(21).fill('word').join(' ') + '.' }]
});
check('a long sentence costs three points', longLine.scores.naturalness.score, 97);

const repeatedOpening = scoreScript({
  scenes: [{
    panelIndex: 0,
    narration: 'He runs. He jumps. He falls. She waits.'
  }]
});
check('a three-line opening run costs five points', repeatedOpening.scores.naturalness.score, 95);

const duplicate = scoreScript({
  scenes: [
    { panelIndex: 0, narration: 'Kai enters the dungeon and draws his blade.' },
    { panelIndex: 1, narration: 'Kai enters the dungeon and draws his blade.' }
  ]
});
check('a duplicate line costs twenty points', duplicate.scores.repetition.score, 80);

const capped = scoreScript({
  scenes: [scene],
  scriptWarnings: ['Capped a repeated stock phrase ("suddenly") so the chapter does not sound machine-written.']
});
check('a capped stock phrase costs five points', capped.scores.repetition.score, 95);

const shortCoverage = scoreScript({
  scenes: [
    { panelIndex: 0, narration: 'Kai enters the dungeon.' },
    { panelIndex: 1, narration: 'The guardian awakens.' }
  ],
  coverage: { budgetTarget: 5 }
});
check('coverage tracks the budget target', shortCoverage.scores.coverage.score, 40);

// --- 5. Empty script ---------------------------------------------------------
console.log('\n# Empty script');

const empty = scoreScript({ scenes: [] });
check('an empty script scores zero', empty.overall, 0);
check('an empty script grades F', empty.grade, 'F');
check('an empty script has no narrated scenes', empty.narratedScenes, 0);
check('an empty script gives no dimension free points', DIMENSIONS.every((dimension) => empty.scores[dimension].score === 0), true);

// --- 6. Summary --------------------------------------------------------------
console.log('');
if (failures > 0) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All benchmark checks passed.');
