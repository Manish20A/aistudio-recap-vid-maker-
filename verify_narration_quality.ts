/**
 * Narration quality review / rewrite / silent-fill tests.
 *
 * Run: npx tsx verify_narration_quality.ts
 */
import assert from 'node:assert/strict';
import {
  reviewNarrationQuality,
  improveNarrationQuality,
  fillSilentNarration,
  hasRawDialogueCopy,
  type QualityScene
} from './src/server/narrationQuality.js';
import { isBrokenNarration } from './src/server/scriptDoctor.js';

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}`);
    throw err;
  }
}

function issuesOf(scenes: QualityScene[], kind?: string) {
  const review = reviewNarrationQuality(scenes);
  return kind ? review.issues.filter((issue) => issue.kind === kind) : review.issues;
}

const cleanScenes: QualityScene[] = [
  {
    panelIndex: 0,
    narration: 'Decades ago, the world underwent a mysterious transformation that plunged humanity into a new era.'
  },
  {
    panelIndex: 1,
    narration: 'Fang Zhou wakes to find a system window hovering before him, offering a choice that will change his life.'
  },
  {
    panelIndex: 2,
    narration: 'He accepts the offer, but the power that floods through him is far greater than anyone expected.'
  },
  {
    panelIndex: 3,
    narration: 'Across the hall, Lu Renjia watches the awakening meter climb and realizes his own rank is no longer safe.'
  }
];

async function run() {
  console.log('Narration quality review');

  await check('clean professional narration scores high with no issues', () => {
    const review = reviewNarrationQuality(cleanScenes);
    assert.ok(review.score >= 95, `score ${review.score}`);
    assert.equal(review.issues.length, 0, JSON.stringify(review.issues));
    assert.equal(review.coverage.voiced, 4);
    assert.equal(review.coverage.silent, 0);
  });

  await check('coverage is reported separately from quality', () => {
    const review = reviewNarrationQuality([
      ...cleanScenes,
      { panelIndex: 4, narration: '' },
      { panelIndex: 5, narration: '   ' }
    ]);
    assert.equal(review.coverage.total, 6);
    assert.equal(review.coverage.voiced, 4);
    assert.equal(review.coverage.silent, 2);
    assert.equal(review.score, 100);
  });

  await check('flags near-duplicate repetition as high severity', () => {
    const issues = issuesOf([
      { panelIndex: 0, narration: 'Fang Zhou catches the blade with his bare hand.' },
      { panelIndex: 1, narration: 'Fang Zhou catches the blade with a bare hand.' }
    ], 'repetition');
    assert.ok(issues.some((issue) => issue.panelIndex === 1 && issue.severity === 'high'));
  });

  await check('flags hard artwork description', () => {
    const issues = issuesOf([
      { panelIndex: 0, narration: 'Close-up of a young man\'s face against a dark background.' }
    ], 'image_description');
    assert.ok(issues.some((issue) => issue.severity === 'high'));
  });

  await check('flags pose/expression captions as medium image description', () => {
    const issues = issuesOf([
      { panelIndex: 0, narration: 'The students look at Fang Zhou in shock.' }
    ], 'image_description');
    assert.ok(issues.some((issue) => issue.severity === 'medium'));
  });

  await check('flags copied dialogue and shouted lettering', () => {
    const issues = issuesOf([
      { panelIndex: 0, narration: 'Fang Zhou, what do you think you\'re doing!' },
      { panelIndex: 1, narration: 'STOP RIGHT THERE, YOU BRAT!' }
    ], 'dialogue_copy');
    assert.ok(issues.some((issue) => issue.panelIndex === 0));
    assert.ok(issues.some((issue) => issue.panelIndex === 1));
    assert.equal(hasRawDialogueCopy('Fang Zhou, what do you think you\'re doing!'), true);
    assert.equal(
      hasRawDialogueCopy('Seeing Fang Zhou over the fallen student, the teacher demands an explanation.'),
      false
    );
    // A reporting verb does not launder unquoted first/second-person dialogue.
    assert.equal(
      hasRawDialogueCopy('The headband wearer warns that his license is gone unless you kneel.'),
      true
    );
    assert.equal(hasRawDialogueCopy('She snaps that I have no right to be here.'), true);
  });

  await check('flags broken sentences and fragments', () => {
    const broken = issuesOf([{ panelIndex: 0, narration: 'Holding a staff.' }], 'broken_sentence');
    assert.ok(broken.length > 0);
    const short = issuesOf([{ panelIndex: 1, narration: 'He runs.' }], 'short_fragment');
    assert.ok(short.length > 0);
  });

  await check('accepts a participial reaction sentence with a main clause', () => {
    assert.equal(
      isBrokenNarration('Seeing the unbelievable display of power, the students could hardly believe what they were witnessing.'),
      false
    );
    assert.equal(isBrokenNarration('Holding a staff.'), true);
    assert.equal(isBrokenNarration('Raising a sword overhead, he charges.'), false);
  });

  await check('flags repeated robotic phrases and filler', () => {
    const robotic = issuesOf([
      { panelIndex: 0, narration: 'The door bursts open and guards rush into the hall.' },
      { panelIndex: 1, narration: 'Suddenly, the lights go out and the alarm starts ringing.' },
      { panelIndex: 2, narration: 'Suddenly, the floor shakes beneath the students.' }
    ], 'robotic_phrase');
    assert.ok(robotic.some((issue) => issue.panelIndex === 2));
    assert.ok(!robotic.some((issue) => issue.panelIndex === 1));
    const filler = issuesOf([
      { panelIndex: 3, narration: 'Basically, Fang Zhou is the strongest student in the academy.' }
    ], 'filler');
    assert.ok(filler.length > 0);
  });

  await check('flags repeated sentence openings', () => {
    const issues = issuesOf([
      { panelIndex: 0, narration: 'Fang Zhou steps forward to accept the challenge.' },
      { panelIndex: 1, narration: 'Fang Zhou raises his hand before anyone else can move.' },
      { panelIndex: 2, narration: 'Fang Zhou takes the test and finishes it in seconds.' }
    ], 'repeated_opening');
    assert.ok(issues.some((issue) => issue.panelIndex === 1 || issue.panelIndex === 2));
  });

  await check('printed setup and printed page lines are exempt from prose checks', () => {
    const review = reviewNarrationQuality([
      { panelIndex: 0, narration: 'Decades ago the world suddenly underwent a strange transformation.', printed: true },
      { panelIndex: 1, narration: 'MALICIOUS GHOSTS INVADED THE WORLD!', printed: true }
    ]);
    assert.equal(review.issues.length, 0, JSON.stringify(review.issues));
  });

  await check('named action lines with a magic effect word are not treated as staging', () => {
    const issues = issuesOf([
      { panelIndex: 0, narration: 'Fang Zhou catches the glowing blade with one hand.' }
    ], 'image_description');
    assert.equal(issues.length, 0, JSON.stringify(issues));
  });

  console.log('Narration quality rewrite');

  const rewriteScenes: QualityScene[] = [
    {
      panelIndex: 0,
      narration: 'Fang Zhou steps into the training hall as the other students fall silent.',
      visualDescription: 'Fang Zhou enters the training hall',
      characters: ['Fang Zhou']
    },
    {
      panelIndex: 1,
      narration: 'The students look at Fang Zhou in shock.',
      visualDescription: 'Students stare at Fang Zhou after he catches the blade',
      action: 'catches the blade',
      ocrText: '',
      characters: ['Fang Zhou', 'students']
    },
    {
      panelIndex: 2,
      narration: 'The instructor calls the match and the students return to their seats.',
      visualDescription: 'instructor calls the match',
      characters: ['instructor']
    }
  ];
  const goodRewrite =
    'Seeing Fang Zhou catch the blade bare-handed, the students can hardly believe what they witness.';

  await check('applies a validated rewrite to the flagged line only', async () => {
    let calls = 0;
    const chat = async () => {
      calls++;
      return JSON.stringify({
        rewrites: [
          {
            panel: 1,
            original: 'The students look at Fang Zhou in shock.',
            rewritten: goodRewrite
          }
        ]
      });
    };
    const result = await improveNarrationQuality({
      scenes: rewriteScenes,
      chat,
      castNames: ['Fang Zhou'],
      chapterContext: 'Fang Zhou awakens during a combat trial.'
    });
    assert.equal(calls, 1);
    assert.equal(result.requested, 1);
    assert.equal(result.rewritten, 1);
    assert.equal(result.rejected, 0);
    assert.equal(result.scenes[1].narration, goodRewrite);
    assert.equal(result.scenes[0].narration, rewriteScenes[0].narration);
    assert.equal(result.scenes[2].narration, rewriteScenes[2].narration);
    assert.ok(result.reviewAfter.score >= result.reviewBefore.score);
  });

  await check('rejects rewrites that invent a name', async () => {
    const result = await improveNarrationQuality({
      scenes: rewriteScenes,
      chat: async () => JSON.stringify({
        rewrites: [{
          panel: 1,
          original: 'The students look at Fang Zhou in shock.',
          rewritten: 'The students can hardly believe Fang Zhou as Marcus watches from the doorway.'
        }]
      }),
      castNames: ['Fang Zhou']
    });
    assert.equal(result.rewritten, 0);
    assert.equal(result.rejected, 1);
    assert.equal(result.scenes[1].narration, rewriteScenes[1].narration);
  });

  await check('rejects rewrites that invent a number', async () => {
    const result = await improveNarrationQuality({
      scenes: rewriteScenes,
      chat: async () => JSON.stringify({
        rewrites: [{
          panel: 1,
          original: 'The students look at Fang Zhou in shock.',
          rewritten: 'The students can hardly believe Fang Zhou after three seconds of silence.'
        }]
      }),
      castNames: ['Fang Zhou']
    });
    assert.equal(result.rewritten, 0);
    assert.equal(result.rejected, 1);
  });

  await check('rejects a rewrite that is still an image description', async () => {
    const result = await improveNarrationQuality({
      scenes: rewriteScenes,
      chat: async () => JSON.stringify({
        rewrites: [{
          panel: 1,
          original: 'The students look at Fang Zhou in shock.',
          rewritten: 'The students keep looking at Fang Zhou in shock.'
        }]
      }),
      castNames: ['Fang Zhou']
    });
    assert.equal(result.rewritten, 0);
    assert.equal(result.rejected, 1);
  });

  await check('rejects copied dialogue and broken lines', async () => {
    for (const bad of ['"Fang Zhou, what do you think you\'re doing!"', 'Holding a staff.']) {
      const result = await improveNarrationQuality({
        scenes: rewriteScenes,
        chat: async () => JSON.stringify({
          rewrites: [{ panel: 1, original: 'The students look at Fang Zhou in shock.', rewritten: bad }]
        }),
        castNames: ['Fang Zhou']
      });
      assert.equal(result.rewritten, 0, bad);
    }
  });

  await check('rejects a proposal whose original does not match', async () => {
    const result = await improveNarrationQuality({
      scenes: rewriteScenes,
      chat: async () => JSON.stringify({
        rewrites: [{ panel: 1, original: 'A different sentence.', rewritten: goodRewrite }]
      }),
      castNames: ['Fang Zhou']
    });
    assert.equal(result.rewritten, 0);
    assert.equal(result.rejected, 1);
  });

  await check('malformed JSON or provider failure leaves the script unchanged', async () => {
    const malformed = await improveNarrationQuality({
      scenes: rewriteScenes,
      chat: async () => 'not json at all',
      castNames: ['Fang Zhou']
    });
    assert.equal(malformed.rewritten, 0);
    assert.equal(malformed.scenes[1].narration, rewriteScenes[1].narration);
    const failed = await improveNarrationQuality({
      scenes: rewriteScenes,
      chat: async () => { throw new Error('provider down'); },
      castNames: ['Fang Zhou']
    });
    assert.equal(failed.rewritten, 0);
    assert.equal(failed.scenes[1].narration, rewriteScenes[1].narration);
  });

  await check('never rewrites the chapter printed setup line', async () => {
    let called = 0;
    const result = await improveNarrationQuality({
      scenes: [
        { panelIndex: 0, narration: 'Decades ago the world suddenly underwent a strange transformation.', printed: true },
        { panelIndex: 1, narration: 'The students look at Fang Zhou in shock.', visualDescription: 'students stare at Fang Zhou' }
      ],
      chat: async () => { called++; return '{}'; },
      castNames: ['Fang Zhou']
    });
    assert.equal(result.requested, 1);
  });

  console.log('Silent-panel fill');

  const fillScenes: QualityScene[] = [
    { panelIndex: 3, narration: 'Lu Renjia launches another attack.' },
    {
      panelIndex: 4,
      narration: '',
      visualDescription: 'Fang Zhou catches Lu Renjia\'s blade bare-handed; Lu Renjia\'s eyes widen',
      action: 'catches the blade',
      characters: ['Fang Zhou', 'Lu Renjia']
    },
    {
      panelIndex: 5,
      narration: '',
      visualDescription: 'Fang Zhou catches the blade and throws Lu Renjia across the arena',
      action: 'throws Lu Renjia',
      characters: ['Fang Zhou']
    },
    {
      panelIndex: 6,
      narration: '',
      visualDescription: 'Students watch from the crowd',
      action: 'watch',
      characters: ['students']
    },
    {
      panelIndex: 7,
      narration: '',
      printed: true,
      visualDescription: 'Printed page caption',
      characters: ['Fang Zhou']
    },
    { panelIndex: 8, narration: 'The crowd erupts.' }
  ];

  await check('fills silent frames with grounded lines and rejects bad ones', async () => {
    const chat = async (messages: Array<{ role: string; content: string }>) => {
      const prompt = messages[messages.length - 1].content;
      const lines: Array<{ panel: number; text: string }> = [];
      if (prompt.includes('PANEL 4')) {
        lines.push({
          panel: 4,
          text: 'Fang Zhou catches the blade bare-handed, and Lu Renjia realizes he has walked into a trap.'
        });
      }
      if (prompt.includes('PANEL 5')) {
        lines.push({ panel: 5, text: 'Fang Zhou catches the blade, and Marcus realizes he has walked into a trap.' });
      }
      if (prompt.includes('PANEL 6')) {
        lines.push({ panel: 6, text: 'STOP RIGHT THERE!' });
        lines.push({ panel: 6, text: 'The crowd erupts into wild celebration across the entire academy.' });
      }
      return JSON.stringify({ lines });
    };
    const result = await fillSilentNarration({
      scenes: fillScenes,
      chat,
      castNames: ['Fang Zhou', 'Lu Renjia'],
      chapterContext: 'A combat trial at the academy.',
      maxLines: 10,
      batchSize: 4
    });
    assert.equal(result.requested, 3, 'printed panel and empty-evidence frames are not requested');
    assert.deepEqual(result.filledPanels, [4]);
    assert.match(result.scenes[1].narration, /bare-handed/);
    assert.equal(result.scenes[2].narration, '');
    assert.equal(result.scenes[3].narration, '');
    assert.equal(result.scenes[4].narration, '', 'printed panels are never filled');
    assert.equal(result.rejected, 3);
  });

  await check('an empty text is a deliberate hold, not a rejected line', async () => {
    const result = await fillSilentNarration({
      scenes: [fillScenes[1]],
      chat: async () => JSON.stringify({ lines: [{ panel: 4, text: '' }] }),
      castNames: ['Fang Zhou', 'Lu Renjia'],
      maxLines: 5
    });
    assert.equal(result.filled, 0);
    assert.equal(result.rejected, 0);
    assert.equal(result.scenes[0].narration, '');
  });

  await check('respects maxLines and keeps neighbours updated within a batch', async () => {
    let promptSeen = '';
    const result = await fillSilentNarration({
      scenes: fillScenes,
      chat: async (messages) => {
        promptSeen = messages[messages.length - 1].content;
        return JSON.stringify({ lines: [] });
      },
      castNames: ['Fang Zhou', 'Lu Renjia'],
      maxLines: 1,
      batchSize: 4
    });
    assert.equal(result.requested, 1);
    assert.match(promptSeen, /PANEL 4/);
    assert.doesNotMatch(promptSeen, /PANEL 5/);
    assert.equal(result.filled, 0);
  });

  await check('provider failure in fill is non-fatal', async () => {
    const result = await fillSilentNarration({
      scenes: fillScenes,
      chat: async () => { throw new Error('offline'); },
      castNames: ['Fang Zhou', 'Lu Renjia'],
      maxLines: 5
    });
    assert.equal(result.filled, 0);
    assert.equal(result.scenes[1].narration, '');
  });

  console.log('Placeholder, vague, grammar and identity checks');

  await check('flags placeholders, vague wording and grammar errors', () => {
    const review = reviewNarrationQuality([
      { panelIndex: 0, narration: 'She tells the figure they are done.' },
      { panelIndex: 1, narration: 'The resolution is fragile, and she knows it.' },
      { panelIndex: 2, narration: 'Hwayeong endures classmates cruel whispers behind her back.' }
    ]);
    assert.ok(review.issues.some((issue) => issue.kind === 'character_placeholder' && issue.panelIndex === 0));
    assert.ok(review.issues.some((issue) => issue.kind === 'vague_wording' && issue.panelIndex === 1));
    assert.ok(review.issues.some((issue) => issue.kind === 'grammar' && issue.panelIndex === 2));
  });

  await check('flags a possible name swap when the panel evidence never mentions the supporting name', () => {
    const review = reviewNarrationQuality([
      {
        panelIndex: 0,
        narration: 'Hwayeong sits alone on the concrete steps facing the ocean.',
        visualDescription: 'A woman sits on concrete steps facing the sea.'
      },
      {
        panelIndex: 1,
        narration: 'Sojeong pulls her knees to her chest as the night wind blows.',
        visualDescription: 'A woman sits on concrete steps under the night sky.'
      },
      {
        panelIndex: 2,
        narration: 'She wipes her eyes and looks out at the dark water.',
        visualDescription: 'A woman looks toward the water.'
      }
    ], { protagonistName: 'Yoo Hwayeong', castNames: ['Yoo Hwayeong', 'Sojeong', 'Park Taejun'] });
    assert.ok(review.issues.some((issue) => issue.kind === 'name_consistency' && issue.panelIndex === 1));
  });

  await check('does not flag a supporting name when the panel evidence mentions them', () => {
    const review = reviewNarrationQuality([
      { panelIndex: 0, narration: 'Hwayeong sits on the concrete steps facing the ocean.' },
      {
        panelIndex: 1,
        narration: 'Sojeong pulls her knees to her chest under the night sky.',
        visualDescription: 'Sojeong sits on the concrete steps.',
        ocrText: 'Sojeong...'
      },
      { panelIndex: 2, narration: 'She wipes her eyes and watches the dark water.' }
    ], { protagonistName: 'Yoo Hwayeong', castNames: ['Yoo Hwayeong', 'Sojeong', 'Park Taejun'] });
    assert.equal(review.issues.filter((issue) => issue.kind === 'name_consistency').length, 0);
  });

  await check('extends raw dialogue detection to laughter, interjections and unquoted I/you', () => {
    for (const bad of [
      'hahahaha',
      'Ah! Wait a minute!',
      "I can't believe you did this!",
      'Why would you do that?',
      'Get out of my sight!',
      "Don't you dare!",
      'Wait a minute.',
      'See, congeratlla tions.',
      'Yol mlst battle.',
      'The preffered path.'
    ]) {
      assert.equal(hasRawDialogueCopy(bad), true, bad);
    }
    for (const good of [
      'He tells her that she has to leave.',
      'No one moves.',
      'The crowd erupts into wild applause.'
    ]) {
      assert.equal(hasRawDialogueCopy(good), false, good);
    }
  });

  await check('rejects rewrites with placeholders, vague wording, grammar errors or duplicate previous lines', async () => {
    const duplicateScenes: QualityScene[] = [
      {
        panelIndex: 0,
        narration: 'Fang Zhou catches the blade with his bare hand.',
        visualDescription: 'Fang Zhou catches the blade bare-handed',
        characters: ['Fang Zhou']
      },
      ...rewriteScenes.slice(1)
    ];
    const cases: Array<[string, string]> = [
      ['The figure tells the students that Fang Zhou caught the blade bare-handed.', 'placeholder'],
      ['The confrontation lands as the students realize Fang Zhou caught the blade bare-handed.', 'vague_wording'],
      ['Fang Zhou catches the blade while the classmates cruel laughter echoes across the hall.', 'grammar'],
      ['Fang Zhou catches the blade with his bare hand.', 'duplicate']
    ];
    for (const [rewritten, reason] of cases) {
      const result = await improveNarrationQuality({
        scenes: duplicateScenes,
        chat: async () => JSON.stringify({
          rewrites: [{ panel: 1, original: 'The students look at Fang Zhou in shock.', rewritten }]
        }),
        castNames: ['Fang Zhou']
      });
      assert.equal(result.rewritten, 0, rewritten);
      assert.ok((result.rejectionReasons[reason] || 0) >= 1, `${reason}: ${JSON.stringify(result.rejectionReasons)}`);
    }
  });

  await check('a rewrite is compared only with previous scenes, not the next line', async () => {
    const result = await improveNarrationQuality({
      scenes: rewriteScenes,
      chat: async () => JSON.stringify({
        rewrites: [{
          panel: 1,
          original: 'The students look at Fang Zhou in shock.',
          rewritten: 'The instructor calls the match and the students return to their seats.'
        }]
      }),
      castNames: ['Fang Zhou']
    });
    assert.equal(result.rewritten, 1, JSON.stringify(result.rejectionReasons));
    assert.equal(
      result.scenes[1].narration,
      'The instructor calls the match and the students return to their seats.'
    );
  });

  await check('silent fill rejects placeholder, vague and ungrammatical candidates', async () => {
    const scene: QualityScene = {
      panelIndex: 4,
      narration: '',
      visualDescription: "Fang Zhou catches Lu Renjia's blade bare-handed; Lu Renjia's eyes widen",
      action: 'catches the blade',
      characters: ['Fang Zhou', 'Lu Renjia']
    };
    const result = await fillSilentNarration({
      scenes: [scene],
      chat: async () => JSON.stringify({
        lines: [
          { panel: 4, text: 'The figure catches the blade while Lu Renjia watches in shock.' },
          { panel: 4, text: 'The confrontation lands as Fang Zhou catches the blade bare-handed.' },
          { panel: 4, text: 'Fang Zhou catches the blade while the classmates cruel laughter echoes across the hall.' }
        ]
      }),
      castNames: ['Fang Zhou', 'Lu Renjia'],
      maxLines: 5
    });
    assert.equal(result.filled, 0);
    assert.ok((result.rejectionReasons.placeholder || 0) >= 1, JSON.stringify(result.rejectionReasons));
    assert.ok((result.rejectionReasons.vague_wording || 0) >= 1, JSON.stringify(result.rejectionReasons));
    assert.ok((result.rejectionReasons.grammar || 0) >= 1, JSON.stringify(result.rejectionReasons));
  });

  console.log(`\nAll ${passed} narration quality checks passed.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
