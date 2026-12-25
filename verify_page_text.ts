/**
 * Phase B (B1-B7) verification: page text typing, crop assignment, orphan
 * survival, neighbour context, page-local request construction, the page-text
 * prompt block, verbatim-quote cap, and the non-blocking coverage gate.
 *
 * Run: npx tsx verify_page_text.ts
 */
import assert from 'node:assert/strict';
import { buildPageTextMap, classifyPageTextLine, summarizePageTextMaps } from './src/server/pageTextMap.js';
import {
  buildPageTextPayload,
  buildPageTextRequests,
  mergePageTextMaps,
  pageTextCoverageWarnings,
  pageTextMapsNeedRefresh,
  scenePageTextKey,
  setupTextFromOrphanLines
} from './src/utils/pageTextMapClient.js';
import { capVerbatimQuotes, printedTextBlock, WRITER_SYSTEM_PROMPT } from './src/server/storyTreatment.js';
import { analyzeChapterTreatment } from './src/server/storyTreatment.js';
import { editChapter } from './src/server/storyEditor.js';
import { isPrintedSetupLine, isPrintedSetupMarker, printedSetupText } from './src/utils/printedSetup.js';
import type { PageTextMap, RecapScene } from './src/types/recap.js';

let passed = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}`);
    throw err;
  }
}

console.log('classifyPageTextLine');
check('dialogue question', () => {
  assert.equal(classifyPageTextLine('VIOLET, WHAT ARE YOU DOING IN MY HOUSE?'), 'dialogue');
});
check('system message', () => {
  assert.equal(classifyPageTextLine('[SYSTEM] You have obtained a new skill.'), 'system');
});
check('promo/credits', () => {
  assert.equal(classifyPageTextLine('Read more at roliascan.org'), 'promo');
});
check('printed name', () => {
  assert.equal(classifyPageTextLine('LORD LOUIS'), 'name');
});
check('narration caption', () => {
  assert.equal(classifyPageTextLine('A HUNDRED YEARS LATER IN THE VILLAGE'), 'caption');
});
check('sound effect', () => {
  assert.equal(classifyPageTextLine('BAM'), 'sfx');
});
check('first-person monologue', () => {
  assert.equal(classifyPageTextLine('I never wanted to come back here'), 'monologue');
});
check('place label is a sign, not a person', () => {
  assert.equal(classifyPageTextLine('FLOSS VILLAGE'), 'sign');
});
check('a caption with a time cue is not a sign', () => {
  assert.equal(classifyPageTextLine('A HUNDRED YEARS LATER IN FLOSS VILLAGE'), 'caption');
});

console.log('buildPageTextMap');
const map = buildPageTextMap({
  sourcePageUrl: 'https://example.test/0002.jpg',
  pageWidth: 800,
  pageHeight: 12000,
  rows: [
    { y: 100, x: 20, h: 40, text: 'VIOLET, WHAT ARE YOU DOING HERE?', conf: 0.91 },
    { y: 520, x: 40, h: 36, text: 'A HUNDRED YEARS LATER IN FLOSS VILLAGE', conf: 0.86 },
    { y: 900, x: 60, h: 38, text: 'LORD LOUIS', conf: 0.78 }
  ],
  panels: [
    { panelIndex: 10, top: 80, bottom: 400 },
    { panelIndex: 11, top: 700, bottom: 1100 }
  ]
});
check('two lines assigned, gap line orphan', () => {
  assert.equal(map.stats.lines, 3);
  assert.equal(map.stats.assigned, 2);
  assert.equal(map.stats.orphans, 1);
});
check('panel text is line text in reading order', () => {
  assert.match(map.panelText['10'], /VIOLET/);
  assert.match(map.panelText['11'], /LORD LOUIS/);
});
check('orphan text survives', () => {
  assert.deepEqual(map.orphanText, ['A HUNDRED YEARS LATER IN FLOSS VILLAGE']);
});
check('orphan chars counted', () => {
  assert.ok(map.stats.orphanChars > 0);
  assert.ok(map.stats.orphanChars < map.stats.chars);
});
check('neighbour context includes adjacent crop and gap line', () => {
  assert.match(map.neighborText['10'], /LORD LOUIS/);
  assert.match(map.neighborText['11'], /A HUNDRED YEARS LATER/);
});
check('gap text carries only the orphan line next to the crop', () => {
  assert.match(map.gapText?.['10'] || '', /A HUNDRED YEARS LATER/);
  assert.match(map.gapText?.['11'] || '', /A HUNDRED YEARS LATER/);
  // The adjacent crop's dialogue is a different beat and must not reach the
  // writer as this crop's gap.
  assert.doesNotMatch(map.gapText?.['10'] || '', /LORD LOUIS/);
  assert.doesNotMatch(map.gapText?.['11'] || '', /VIOLET/);
});
check('line kind is typed', () => {
  const violet = map.lines.find(line => /VIOLET/.test(line.text));
  assert.equal(violet?.kind, 'dialogue');
  assert.equal(violet?.panelIndex, 10);
  assert.equal(violet?.assignment, 'panel');
});
check('a low-confidence junk row is not joined into the spoken caption', () => {
  const junkMap = buildPageTextMap({
    sourcePageUrl: 'https://example.test/0001.jpg',
    rows: [
      { y: 100, x: 10, h: 40, text: 'MALICIOUS GHOSTS INVADED THE WORLD', conf: 0.82 },
      { y: 150, x: 10, h: 30, text: 'manitv [ntcdcd T', conf: 0.31 },
      { y: 200, x: 10, h: 40, text: 'HUMANITY ENTERED THE MYTHICAL ERA', conf: 0.74 }
    ],
    panels: [{ panelIndex: 0, top: 60, bottom: 260 }]
  });
  assert.doesNotMatch(junkMap.panelText['0'], /manitv|ntcdcd/);
  assert.match(junkMap.panelText['0'], /MALICIOUS GHOSTS/);
  assert.match(junkMap.panelText['0'], /HUMANITY ENTERED/);
});
check('a top-of-page setup caption joins the first panel', () => {
  const setupMap = buildPageTextMap({
    sourcePageUrl: 'https://example.test/0001.webp',
    pageWidth: 800,
    pageHeight: 12953,
    rows: [
      { y: 23, x: 20, h: 30, text: 'MERGER ANNOUNCEMENT', conf: 0.9 },
      { y: 2398, x: 246, h: 30, text: '3: 1z', conf: 0.57 },
      { y: 3457, x: 211, h: 36, text: 'DECADES AGo', conf: 0.68 },
      { y: 3550, x: 140, h: 36, text: 'THE WORLD SUDDENLY UNDERWENT', conf: 0.89 },
      { y: 3596, x: 204, h: 36, text: 'STRANGE TRANSFORMATION', conf: 0.92 }
    ],
    panels: [
      { panelIndex: 1, top: 4287, bottom: 5247 },
      { panelIndex: 2, top: 5247, bottom: 7122 }
    ]
  });
  assert.equal(
    setupMap.panelText['1'],
    'DECADES AGo THE WORLD SUDDENLY UNDERWENT STRANGE TRANSFORMATION'
  );
  assert.equal(setupMap.orphanText.includes('DECADES AGo'), false);
  // A distant title/credit line is not glued onto the caption.
  assert.doesNotMatch(setupMap.panelText['1'], /MERGER|3: 1z/);
  assert.equal(setupMap.stats.orphans, 2);
});
check('a promo block above the first panel is not a setup caption', () => {
  const promoMap = buildPageTextMap({
    sourcePageUrl: 'https://example.test/0004.webp',
    rows: [
      { y: 20, x: 10, h: 30, text: 'JOIN OUR DISCORD', conf: 0.9 },
      { y: 60, x: 10, h: 30, text: 'READ MORE AT ROLIASCAN', conf: 0.9 }
    ],
    panels: [{ panelIndex: 3, top: 900, bottom: 1600 }]
  });
  assert.equal(promoMap.panelText['3'] ?? '', '');
  assert.equal(promoMap.orphanText.length, 2);
});
check('promo rows inside the first crop are not spoken', () => {
  const promoInsideMap = buildPageTextMap({
    sourcePageUrl: 'https://example.test/0001.webp',
    pageWidth: 800,
    pageHeight: 12953,
    rows: [
      { y: 100, x: 20, h: 30, text: 'NIGHT SCANS', conf: 0.9 },
      { y: 150, x: 20, h: 30, text: 'MERGER ANNOUNCEMENT', conf: 0.9 },
      { y: 3457, x: 211, h: 36, text: 'DECADES AGo', conf: 0.68 },
      { y: 3550, x: 140, h: 36, text: 'THE WORLD SUDDENLY UNDERWENT', conf: 0.89 },
      { y: 3596, x: 204, h: 36, text: 'STRANGE TRANSFORMATION', conf: 0.92 }
    ],
    panels: [
      { panelIndex: 0, top: 60, bottom: 200 },
      { panelIndex: 1, top: 4287, bottom: 5247 }
    ]
  });
  assert.equal(promoInsideMap.panelText['0'] ?? '', '');
  assert.equal(
    promoInsideMap.panelText['1'],
    'DECADES AGo THE WORLD SUDDENLY UNDERWENT STRANGE TRANSFORMATION'
  );
  assert.doesNotMatch(JSON.stringify(promoInsideMap.panelText), /NIGHT SCANS|MERGER|QIMANHWA/i);
});console.log('summary');
check('summary aggregates', () => {
  const s = summarizePageTextMaps([map]);
  assert.equal(s.pages, 1);
  assert.equal(s.lines, 3);
  assert.equal(s.orphans, 1);
  assert.equal(s.errors, 0);
});

console.log('buildPageTextRequests');
check('page-local ranges for a seam-stitched crop', () => {
  const scene = {
    id: 's1',
    imageUrl: 'data:image/jpeg;base64,xx',
    narration: '',
    duration: 4,
    cameraMotion: 'auto',
    transition: 'auto',
    sfx: 'none',
    panelIndex: 4,
    sourcePageUrl: 'page-a.jpg',
    sourcePageUrls: ['page-a.jpg', 'page-b.jpg'],
    sourcePageOffsets: [0, 5000],
    sliceTop: 4800,
    sliceBottom: 5600
  } as RecapScene;

  const requests = buildPageTextRequests([scene]);
  assert.equal(requests.length, 2);
  const pageA = requests.find(r => r.url === 'page-a.jpg')!;
  const pageB = requests.find(r => r.url === 'page-b.jpg')!;
  assert.equal(pageA.panels[0].top, 4800);
  assert.equal(pageA.panels[0].bottom, 5000);
  assert.equal(pageB.panels[0].top, 0);
  assert.equal(pageB.panels[0].bottom, 600);
});

check('scenes without page coordinates are skipped', () => {
  const requests = buildPageTextRequests([
    {
      id: 's2',
      imageUrl: 'data:image/jpeg;base64,xx',
      narration: '',
      duration: 4,
      cameraMotion: 'auto',
      transition: 'auto',
      sfx: 'none'
    } as RecapScene
  ]);
  assert.equal(requests.length, 0);
});

console.log('page text map lifecycle');
const freshPageMap = { sourcePageUrl: 'page-a.webp', generatedAt: 1000 } as PageTextMap;
check('maps read for another chapter are stale', () => {
  assert.equal(
    pageTextMapsNeedRefresh(
      [freshPageMap],
      [{ url: 'page-b.webp', panels: [] }],
      { now: 2000 }
    ),
    true
  );
});
check('maps for the current pages are reusable', () => {
  assert.equal(
    pageTextMapsNeedRefresh(
      [freshPageMap],
      [{ url: 'page-a.webp', panels: [] }],
      { now: 2000 }
    ),
    false
  );
});
check('a page without a map forces a re-read', () => {
  assert.equal(
    pageTextMapsNeedRefresh(
      [freshPageMap],
      [
        { url: 'page-a.webp', panels: [] },
        { url: 'page-b.webp', panels: [] }
      ],
      { now: 2000 }
    ),
    true
  );
});
check('an expired read is refreshed', () => {
  assert.equal(
    pageTextMapsNeedRefresh(
      [freshPageMap],
      [{ url: 'page-a.webp', panels: [] }],
      { now: 1000 + 25 * 60 * 60 * 1000 }
    ),
    true
  );
});
check("merge prunes another chapter's maps", () => {
  const oldMap = { sourcePageUrl: 'old.jpg', generatedAt: 1 } as PageTextMap;
  const merged = mergePageTextMaps([oldMap, freshPageMap], [freshPageMap], {
    keepUrls: ['page-a.webp']
  });
  assert.deepEqual(merged.map((m) => m.sourcePageUrl), ['page-a.webp']);
});

console.log('printedTextBlock');
check('shows crop text, the gap a crop cut off, and printed names', () => {
  const pageText = {
    panels: [
      { panelIndex: 3, text: 'VIOLET, WHAT', gap: 'ARE YOU DOING IN MY HOUSE? NOW?' }
    ],
    printedNames: ['LORD LOUIS', 'FLOSS VILLAGE'],
    stats: { lines: 4, orphans: 2, chars: 90, orphanChars: 40 }
  };
  const block = printedTextBlock(
    [{ index: 3, visual: 'a boy', ocr: 'VIOLET, WHAT', characters: [] }],
    pageText
  );
  assert.match(block, /PRINTED ON THE FULL PAGE/);
  assert.match(block, /#3: \(same wording as the crop OCR above\)/);
  assert.match(block, /CUT-OFF LINE IN THIS FRAME: ARE YOU DOING/);
  assert.match(block, /PRINTED NAMES \/ SIGNS: LORD LOUIS, FLOSS VILLAGE/);

  // A line the crop never carried is shown in full: that is the whole point.
  const fresh = printedTextBlock(
    [{ index: 3, visual: 'a boy', ocr: '', characters: [] }],
    pageText
  );
  assert.match(fresh, /#3: VIOLET, WHAT/);
});
check('omits panels with no page text', () => {
  const block = printedTextBlock(
    [{ index: 1, visual: 'a hall', ocr: '', characters: [] }],
    { panels: [], printedNames: [], stats: { lines: 0, orphans: 0, chars: 0, orphanChars: 0 } }
  );
  assert.equal(block, '');
});
check('a garbled page line is hidden from the writer', () => {
  const block = printedTextBlock(
    [{ index: 2, visual: 'a boy', ocr: '', characters: [] }],
    {
      panels: [{ panelIndex: 2, text: 'SEE, CONGERATLLA TIONS.' }],
      printedNames: [],
      stats: { lines: 1, orphans: 0, chars: 24, orphanChars: 0 }
    }
  );
  assert.equal(block, '');
});
check('a garbled gap does not hide the clean crop line', () => {
  const block = printedTextBlock(
    [{ index: 2, visual: 'a boy', ocr: 'VIOLET, WHAT', characters: [] }],
    {
      panels: [{ panelIndex: 2, text: 'VIOLET, WHAT', gap: 'YOL MLST BATTLE.' }],
      printedNames: [],
      stats: { lines: 2, orphans: 1, chars: 30, orphanChars: 15 }
    }
  );
  assert.match(block, /#2: \(same wording as the crop OCR above\)/);
  assert.doesNotMatch(block, /CUT-OFF LINE/);
});
check('a clean gap survives when the crop line is garbled', () => {
  const block = printedTextBlock(
    [{ index: 2, visual: 'a boy', ocr: '', characters: [] }],
    {
      panels: [{ panelIndex: 2, text: 'YOL MLST BATTLE.', gap: 'ARE YOU DOING IN MY HOUSE?' }],
      printedNames: [],
      stats: { lines: 2, orphans: 1, chars: 40, orphanChars: 22 }
    }
  );
  assert.doesNotMatch(block, /MLST/);
  assert.match(block, /CUT-OFF LINE IN THIS FRAME: ARE YOU DOING IN MY HOUSE\?/);
});
check('clean page text still reaches the writer', () => {
  const block = printedTextBlock(
    [{ index: 2, visual: 'a boy', ocr: '', characters: [] }],
    {
      panels: [{ panelIndex: 2, text: 'VIOLET, WHAT ARE YOU DOING HERE?' }],
      printedNames: [],
      stats: { lines: 1, orphans: 0, chars: 30, orphanChars: 0 }
    }
  );
  assert.match(block, /#2: VIOLET, WHAT ARE YOU DOING HERE\?/);
});

console.log('buildPageTextPayload');
const payloadMaps: PageTextMap[] = [
  {
    sourcePageUrl: 'https://example.test/0002.jpg',
    generatedAt: 0,
    lines: [
      { text: 'LORD LOUIS', y: 10, x: 0, kind: 'name', confidence: 0.9, panelIndex: 4, assignment: 'panel' },
      { text: 'FLOSS VILLAGE', y: 20, x: 0, kind: 'sign', confidence: 0.8, panelIndex: null, assignment: 'orphan' }
    ],
    panelText: { '4': 'VIOLET, WHAT ARE YOU DOING HERE?' },
    orphanText: ['FLOSS VILLAGE'],
    gapText: { '4': 'A HUNDRED YEARS EARLIER' },
    neighborText: { '4': 'A HUNDRED YEARS EARLIER NEXT CROP LINE' },
    stats: { lines: 2, assigned: 1, orphans: 1, chars: 40, orphanChars: 12, lowConfidence: 0 }
  }
];
check('remaps slicer panel index to the batch position', () => {
  const scenes = [
    { id: 'a', imageUrl: 'x', narration: '', duration: 4, cameraMotion: 'auto', transition: 'auto', sfx: 'none', panelIndex: 9, sourcePageUrl: 'https://example.test/0002.jpg' },
    { id: 'b', imageUrl: 'x', narration: '', duration: 4, cameraMotion: 'auto', transition: 'auto', sfx: 'none', panelIndex: 4, sourcePageUrl: 'https://example.test/0002.jpg' }
  ] as RecapScene[];
  const payload = buildPageTextPayload(scenes, payloadMaps);
  assert.equal(payload.panels.length, 1);
  assert.equal(payload.panels[0].panelIndex, 1);
  assert.match(payload.panels[0].text, /VIOLET/);
  assert.match(payload.panels[0].gap || '', /HUNDRED YEARS/);
  // The payload must read gapText, not the audit-only neighbour block.
  assert.doesNotMatch(payload.panels[0].gap || '', /NEXT CROP LINE/);
});
check('collects printed names once, in page order', () => {
  const payload = buildPageTextPayload([], payloadMaps);
  assert.deepEqual(payload.printedNames, ['LORD LOUIS', 'FLOSS VILLAGE']);
  assert.equal(payload.stats.orphans, 1);
});

console.log('sourceIndex key scheme');
const duplicatePanelScenes = [
  { id: 'a', imageUrl: 'x', narration: '', duration: 4, cameraMotion: 'auto', transition: 'auto', sfx: 'none', panelIndex: 0, sourceIndex: 4, sourcePageUrl: 'page-a.webp', sliceTop: 100, sliceBottom: 300 },
  { id: 'b', imageUrl: 'x', narration: '', duration: 4, cameraMotion: 'auto', transition: 'auto', sfx: 'none', panelIndex: 0, sourceIndex: 5, sourcePageUrl: 'page-a.webp', sliceTop: 400, sliceBottom: 600 }
] as RecapScene[];
check('requests use the unique sourceIndex and declare the scheme', () => {
  const requests = buildPageTextRequests(duplicatePanelScenes);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].keyScheme, 'sourceIndex');
  assert.deepEqual(
    requests[0].panels.map((p) => p.panelIndex).sort((a, b) => a - b),
    [4, 5]
  );
  // Legacy lookup still answers by the batch panelIndex.
  assert.equal(scenePageTextKey(duplicatePanelScenes[0], 'panelIndex'), 0);
  assert.equal(scenePageTextKey(duplicatePanelScenes[0], 'sourceIndex'), 4);
});
check('legacy maps are refreshed when the request uses sourceIndex keys', () => {
  const legacy = { sourcePageUrl: 'page-a.webp', generatedAt: 1000 } as PageTextMap;
  const fresh = { sourcePageUrl: 'page-a.webp', generatedAt: 1000, keyScheme: 'sourceIndex' } as PageTextMap;
  const requests = buildPageTextRequests(duplicatePanelScenes);
  assert.equal(pageTextMapsNeedRefresh([legacy], requests, { now: 2000 }), true);
  assert.equal(pageTextMapsNeedRefresh([fresh], requests, { now: 2000 }), false);
  // A legacy request is still answered by a legacy map.
  assert.equal(
    pageTextMapsNeedRefresh(
      [legacy],
      [{ url: 'page-a.webp', panels: [] }],
      { now: 2000 }
    ),
    false
  );
});
check('a sourceIndex-keyed map keeps duplicate panelIndex crops apart', () => {
  const rows = [
    { y: 150, x: 20, h: 30, text: 'I AM THE FIRST FRAME', conf: 0.9 },
    { y: 450, x: 20, h: 30, text: 'AND I AM THE SECOND', conf: 0.9 }
  ];
  const sourceMap = buildPageTextMap({
    sourcePageUrl: 'page-a.webp',
    pageWidth: 800,
    pageHeight: 1000,
    rows,
    panels: [
      { panelIndex: 4, top: 100, bottom: 300 },
      { panelIndex: 5, top: 400, bottom: 600 }
    ],
    keyScheme: 'sourceIndex'
  });
  assert.equal(sourceMap.keyScheme, 'sourceIndex');
  const payload = buildPageTextPayload(duplicatePanelScenes, [sourceMap]);
  assert.equal(payload.panels.length, 2);
  assert.match(payload.panels[0].text, /FIRST FRAME/);
  assert.match(payload.panels[1].text, /SECOND/);
  // A legacy map keys those same crops by panelIndex=0: both read the first.
  const legacyMap = buildPageTextMap({
    sourcePageUrl: 'page-a.webp',
    pageWidth: 800,
    pageHeight: 1000,
    rows,
    panels: [
      { panelIndex: 0, top: 100, bottom: 300 },
      { panelIndex: 0, top: 400, bottom: 600 }
    ]
  });
  assert.equal(legacyMap.keyScheme, 'panelIndex');
  assert.deepEqual(Object.keys(legacyMap.panelText), ['0']);
});

console.log('pageTextCoverageWarnings');
const orphanMap: PageTextMap = {
  sourcePageUrl: 'https://example.test/0003.jpg',
  generatedAt: 0,
  lines: [
    { text: 'VIOLET, WHAT ARE YOU DOING IN MY HOUSE?', y: 10, x: 0, kind: 'dialogue', confidence: 0.9, panelIndex: null, assignment: 'orphan' },
    { text: 'A HUNDRED YEARS LATER IN FLOSS VILLAGE', y: 30, x: 0, kind: 'caption', confidence: 0.9, panelIndex: null, assignment: 'orphan' },
    { text: 'LORD LOUIS REFUSES THE OFFER', y: 60, x: 0, kind: 'caption', confidence: 0.9, panelIndex: null, assignment: 'orphan' }
  ],
  panelText: {},
  orphanText: [],
  neighborText: {},
  stats: { lines: 3, assigned: 0, orphans: 3, chars: 90, orphanChars: 90, lowConfidence: 0 }
};
check('warns when printed lines never reach the narration', () => {
  const warnings = pageTextCoverageWarnings(
    [{ narration: 'The boy walks into the empty hall and says nothing at all.' }],
    [orphanMap]
  );
  assert.ok(warnings.length > 0);
  assert.match(warnings[0], /printed lines outside crops/);
});
check('stays silent when the narration reflects the lines', () => {
  const warnings = pageTextCoverageWarnings(
    [{ narration: 'Violet demands to know why he is in her house. A hundred years later, in Floss village, Lord Louis refuses the offer.' }],
    [orphanMap]
  );
  assert.deepEqual(warnings, []);
});

console.log('capVerbatimQuotes');
check('keeps one short quote and drops the second', () => {
  const out = capVerbatimQuotes('She says "get out" and then "never come back here again" before the door slams.');
  assert.equal((out.match(/["“]/g) || []).length, 2); // one quoted span = two marks
  assert.match(out, /"get out"/);
  assert.doesNotMatch(out, /never come back here again/);
});
check('rejects a long transcript quote', () => {
  const long = 'He reads the rule aloud: "no student may leave the grounds after the final bell without a written pass from the headmaster" and keeps walking.';
  const out = capVerbatimQuotes(long);
  assert.doesNotMatch(out, /no student may leave/);
  assert.match(out, /keeps walking/);
});
check('leaves a single short quote alone', () => {
  const out = capVerbatimQuotes('The sign reads "no entry" and he stops.');
  assert.match(out, /"no entry"/);
});

console.log('writer prompt rules');
check('allows at most one short verbatim line', () => {
  assert.match(WRITER_SYSTEM_PROMPT, /at most ONE short line per paragraph/);
  assert.match(WRITER_SYSTEM_PROMPT, /Paraphrase printed dialogue by default/);
});
check('forbids inventing a number or duration', () => {
  assert.match(WRITER_SYSTEM_PROMPT, /Never invent a number, date or duration/);
});

// End-to-end: the treatment pass must actually receive the page text block.
{
  const prompts: string[] = [];
  const fakeChat = async (messages: Array<{ role: string; content: string }>) => {
    const user = messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    prompts.push(user);
    return JSON.stringify({
      cast: [{ name: 'Violet', role: 'antagonist', epithet: 'the visitor', appearance: 'dark coat', aliases: [] }],
      sceneContract: { goal: 'get him out', obstacle: 'he will not leave', stake: 'the house' },
      summary: 'Violet arrives and demands that the boy leave her house.',
      premise: 'A visitor wants the house back.',
      protagonist: 'the boy',
      setting: 'Floss village',
      causalChain: ['Because he is inside, Violet confronts him.'],
      stateChanges: ['The house is no longer quiet.'],
      openQuestions: ['Why did he come back?'],
      scenes: [
        {
          panels: [0],
          location: 'Floss village',
          pov: 'the boy',
          goal: 'stay',
          obstacle: 'Violet',
          turn: 'she names him',
          outcome: 'he is exposed',
          emotion: 'dread',
          dialogue: [{ speaker: 'Violet', line: 'WHAT ARE YOU DOING IN MY HOUSE?', intent: 'threat' }]
        }
      ],
      promise: 'A visitor wants the house back.',
      location: 'Floss village',
      openThreads: []
    });
  };

  const analysis = await analyzeChapterTreatment(fakeChat as any, {
    panels: [{ index: 0, visual: 'a boy in a doorway', ocr: 'violet; WHAT', characters: [] }],
    roster: [],
    pageText: {
      panels: [{ panelIndex: 0, text: 'violet; WHAT', gap: 'ARE YOU DOING IN MY HOUSE? NOW?' }],
      printedNames: ['LORD LOUIS'],
      stats: { lines: 4, orphans: 2, chars: 80, orphanChars: 40 }
    }
  });

  check('treatment prompt receives the full-page printed text', () => {
    assert.ok(analysis);
    const joined = prompts.join('\n');
    assert.match(joined, /PRINTED ON THE FULL PAGE/);
    assert.match(joined, /CUT-OFF LINE IN THIS FRAME: ARE YOU DOING IN MY HOUSE/);
    assert.match(joined, /PRINTED NAMES \/ SIGNS: LORD LOUIS/);
  });
  check('treatment keeps the real cast produced from page text', () => {
    assert.equal(analysis?.cast[0]?.name, 'Violet');
  });

  // Planner and writer must see the same page text, not only the treatment.
  const stageChat = async (messages: Array<{ role: string; content: string }>) => {
    const system = messages.find((m) => m.role === 'system')?.content || '';
    const user = messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    if (system.includes('You are the story editor')) {
      prompts.push(user);
      return JSON.stringify({
        cast: [{ name: 'Violet', role: 'antagonist', epithet: 'the visitor', appearance: 'dark coat' }],
        summary: 'Violet confronts the boy in her house.',
        premise: 'A visitor wants the house back.',
        protagonist: 'the boy',
        setting: 'Floss village',
        scenes: [{ panels: [0], turn: 'she names him', outcome: 'he is exposed', dialogue: [] }]
      });
    }
    if (system.includes('You are planning the narration')) {
      prompts.push(user);
      return JSON.stringify({
        segments: [
          { panels: [0], job: 'hook', summary: 'Violet confronts the boy.', requiredFacts: ['Violet demands he leave'], targetWords: 60 }
        ]
      });
    }
    if (system.includes('You are the narrator')) {
      prompts.push(user);
      return JSON.stringify({
        paragraphs: [{ id: 1, text: 'Violet stands in the doorway and demands to know why the boy is in her house.' }]
      });
    }
    return null;
  };

  const editorResult = await editChapter(
    stageChat as any,
    {
      panels: [{ index: 0, visual: 'a boy in a doorway', ocr: 'violet; WHAT', characters: [] }],
      roster: [],
      pageText: {
        panels: [{ panelIndex: 0, text: 'violet; WHAT', gap: 'ARE YOU DOING IN MY HOUSE? NOW?' }],
        printedNames: ['LORD LOUIS'],
        stats: { lines: 4, orphans: 2, chars: 80, orphanChars: 40 }
      }
    },
    { legacyFallback: false }
  );

  check('planner and writer prompts also receive the page text', () => {
    assert.ok(editorResult);
    const planner = prompts.find((p) => p.includes('PANELS TO COVER'));
    const writer = prompts.find((p) => p.includes('PARAGRAPH(S), one per segment'));
    assert.ok(planner, 'planner prompt was not captured');
    assert.ok(writer, 'writer prompt was not captured');
    assert.match(planner!, /PRINTED ON THE FULL PAGE/);
    assert.match(writer!, /PRINTED ON THE FULL PAGE/);
    assert.match(writer!, /CUT-OFF LINE IN THIS FRAME/);
    // No forward leakage: the next crop's dialogue never reaches the writer as
    // this crop's gap, and the chapter payoff is no longer in the prompts.
    assert.doesNotMatch(writer!, /GAP NEAR IT/);
    assert.doesNotMatch(writer!, /CHAPTER PAYOFF/);
    assert.doesNotMatch(planner!, /CHAPTER PAYOFF/);
  });
}

console.log('printed setup detection');
check('a time-skip card is printed setup', () => {
  assert.equal(
    isPrintedSetupLine('DECADES AGO THE WORLD SUDDENLY UNDERWENT A STRANGE TRANSFORMATION'),
    true
  );
});
check('a bare time-skip marker is printed setup', () => {
  assert.equal(isPrintedSetupMarker('DECADES AGO'), true);
});
check('a world-exposition caption is printed setup', () => {
  assert.equal(
    isPrintedSetupLine(
      'MALICIOUS GHOSTS INVADED THE WORLD, AND HUMANITY ENTERED THE 【MYTHICAL ERA】'
    ),
    true
  );
});
check('a cut-off legend is not printed setup', () => {
  assert.equal(isPrintedSetupLine('IN THE WARS OF OLD, HEROES LIKE THAT'), false);
});
check('a transitive verb with no object is a cut-off box', () => {
  assert.equal(isPrintedSetupLine('THE WORLD SUDDENLY UNDERWENT'), false);
});
check('an ordinary mention of the world is not printed setup', () => {
  assert.equal(isPrintedSetupLine('He traveled the world looking for work.'), false);
});
check('a first-person line is never the page narrator', () => {
  assert.equal(isPrintedSetupLine('I will save the world from the monsters.'), false);
});
check('a promo merger banner is not a printed name or setup', () => {
  assert.equal(classifyPageTextLine('QIMANHWACOM'), 'promo');
  assert.equal(classifyPageTextLine('scams MERGER ANNOUNCEMENT'), 'promo');
  assert.equal(
    isPrintedSetupLine('MERGER ANNOUNCEMENT NIGHT SCANS AURORA SCANS JOINED FORCES TO CREATE SOMETHING EPIC'),
    false
  );
  assert.equal(
    printedSetupText('MERGER ANNOUNCEMENT NIGHT SCANS AURORA SCANS JOINED FORCES TO CREATE SOMETHING EPIC'),
    ''
  );
});
check('the caption tail is extracted from a promo-prefixed OCR blob', () => {
  const blob =
    'scams MERGER ANNOUNCEMENT BIC NEWS! NIGHT SCANS ,AURORA SCANS, QUANTUM SCANS, AND LEVIATHAN SCANS HAVE JOINED FORCES TO CREATE SOMETHING THIS EPIC MERGER UNLEASHES OUR COMBINED POWER TO BRING YOU : MASSIVE VARIETY OF INCREOIBLE SERIES Lightning-FaST RELEASES WMITH PREMIUM QUALITY BRACE YOURSELVES FOR EXPLOSIVE CHAPTER OROPS AND MIND-BLOWING NEW STORIES THAT WILL CAPTURE YOUR HEART; FUEL YOUR PASSION,AND LEAVE YOU ABSOLUTELY HOOKED-ALL EXCLUSIVELY FROM QI SCANS: YoUr INICREDIBLE SUPPORT I5 OUR DRIVING FORCE: WE\'RE BEYOND EXCITED TO EMBARK ON THIS GAME-CHANGING ADVENTURE WITH YOUL 3: 1z DECADES AGo THE WORLD SUDDENLY UNDERWENT STRANGE TRANSFORMATION';
  assert.equal(
    printedSetupText(blob),
    'Decades ago the world suddenly underwent a strange transformation.'
  );
  assert.equal(isPrintedSetupMarker(blob), true);
});
check('a leading OCR-debris run is stripped from a caption', () => {
  assert.equal(
    printedSetupText('3: 1z DECADES AGo THE WORLD SUDDENLY UNDERWENT STRANGE TRANSFORMATION'),
    'Decades ago the world suddenly underwent a strange transformation.'
  );
  // A plain leading number can belong to the caption and is kept.
  assert.equal(
    printedSetupText('3 YEARS AGO THE WORLD SUDDENLY UNDERWENT A STRANGE TRANSFORMATION'),
    '3 years ago the world suddenly underwent a strange transformation.'
  );
});
check('setup cleaning sentence-cases and punctuates', () => {
  assert.equal(
    printedSetupText('DECADES AGO THE WORLD SUDDENLY UNDERWENT A STRANGE TRANSFORMATION'),
    'Decades ago the world suddenly underwent a strange transformation.'
  );
});
check('setup cleaning removes a bracket-left dash artifact', () => {
  assert.equal(
    printedSetupText(
      'MALICIOUS GHOSTS INVADED THE WORLD, AND HUMANITY ENTERED THE— [MYTHICAL ERA]'
    ),
    'Malicious ghosts invaded the world, and humanity entered the mythical era.'
  );
});
check('setup cleaning removes a mid-card dash', () => {
  assert.equal(
    isPrintedSetupLine(
      'WITHOUT A DOUBT——【MYTHICAL ERA】 IS THE ERA OF THE AWAKENED CLASS-HOLDERS!'
    ),
    true
  );
  assert.equal(
    printedSetupText(
      'WITHOUT A DOUBT——【MYTHICAL ERA】 IS THE ERA OF THE AWAKENED CLASS-HOLDERS!'
    ),
    'Without a doubt mythical era is the era of the awakened class-holders!'
  );
});

console.log('stranded opening caption');
check('a leading promo strip does not steal the opening caption', () => {
  const mapWithPromoStrip = buildPageTextMap({
    sourcePageUrl: 'https://example.test/0001.webp',
    pageWidth: 800,
    pageHeight: 12953,
    rows: [
      { y: 100, x: 20, h: 30, text: 'JOIN OUR DISCORD', conf: 0.9 },
      { y: 150, x: 20, h: 30, text: 'READ MORE AT ROLIASCAN', conf: 0.9 },
      { y: 3457, x: 211, h: 84, text: 'DECADES AGo', conf: 0.68 },
      { y: 3550, x: 140, h: 52, text: 'THE WORLD SUDDENLY UNDERWENT', conf: 0.89 },
      { y: 3596, x: 204, h: 54, text: 'STRANGE TRANSFORMATION', conf: 0.92 }
    ],
    panels: [
      { panelIndex: 0, top: 0, bottom: 1359 },
      { panelIndex: 1, top: 4287, bottom: 5247 }
    ]
  });
  assert.equal(
    mapWithPromoStrip.panelText['1'],
    'DECADES AGo THE WORLD SUDDENLY UNDERWENT STRANGE TRANSFORMATION'
  );
  assert.equal(mapWithPromoStrip.orphanText.includes('DECADES AGo'), false);
});
check('a stranded caption is extracted from orphan lines', () => {
  const strandedMap = {
    sourcePageUrl: 'https://example.test/0001.webp',
    generatedAt: 1000,
    panelText: {},
    gapText: {},
    neighborText: {},
    orphanText: ['3: 1z', 'DECADES AGo', 'THE WORLD SUDDENLY UNDERWENT', 'STRANGE TRANSFORMATION'],
    lines: [
      { text: '3: 1z', y: 2398, x: 246, confidence: 0.57, kind: 'unknown', panelIndex: null, assignment: 'orphan' },
      { text: 'DECADES AGo', y: 3457, x: 211, confidence: 0.68, kind: 'unknown', panelIndex: null, assignment: 'orphan' },
      { text: 'THE WORLD SUDDENLY UNDERWENT', y: 3550, x: 140, confidence: 0.89, kind: 'caption', panelIndex: null, assignment: 'orphan' },
      { text: 'STRANGE TRANSFORMATION', y: 3596, x: 204, confidence: 0.92, kind: 'name', panelIndex: null, assignment: 'orphan' }
    ],
    stats: { lines: 4, assigned: 0, orphans: 4, chars: 80, orphanChars: 80 }
  } as unknown as PageTextMap;
  assert.equal(
    setupTextFromOrphanLines(strandedMap),
    'Decades ago the world suddenly underwent a strange transformation.'
  );
  assert.equal(
    pageTextMapsNeedRefresh(
      [strandedMap],
      [{ url: 'https://example.test/0001.webp', panels: [{ panelIndex: 1, top: 4287, bottom: 5247 }] }],
      { now: 2000 }
    ),
    true
  );
});
check('the stranded caption goes only to the first scene on its page', () => {
  const strandedMap = {
    sourcePageUrl: 'https://example.test/0001.webp',
    generatedAt: 1000,
    panelText: {},
    gapText: {},
    neighborText: {},
    orphanText: ['DECADES AGo', 'THE WORLD SUDDENLY UNDERWENT', 'STRANGE TRANSFORMATION'],
    lines: [
      { text: 'DECADES AGo', y: 3457, x: 211, confidence: 0.68, kind: 'unknown', panelIndex: null, assignment: 'orphan' },
      { text: 'THE WORLD SUDDENLY UNDERWENT', y: 3550, x: 140, confidence: 0.89, kind: 'caption', panelIndex: null, assignment: 'orphan' },
      { text: 'STRANGE TRANSFORMATION', y: 3596, x: 204, confidence: 0.92, kind: 'name', panelIndex: null, assignment: 'orphan' }
    ],
    stats: { lines: 3, assigned: 0, orphans: 3, chars: 60, orphanChars: 60 }
  } as unknown as PageTextMap;
  const scenes = [
    { id: 'a', imageUrl: 'x', narration: '', duration: 4, cameraMotion: 'auto', transition: 'auto', sfx: 'none', panelIndex: 1, sourcePageUrl: 'https://example.test/0001.webp' },
    { id: 'b', imageUrl: 'x', narration: '', duration: 4, cameraMotion: 'auto', transition: 'auto', sfx: 'none', panelIndex: 2, sourcePageUrl: 'https://example.test/0001.webp' }
  ] as RecapScene[];
  const payload = buildPageTextPayload(scenes, [strandedMap]);
  assert.equal(payload.panels.length, 1);
  assert.equal(payload.panels[0].panelIndex, 0);
  assert.equal(
    payload.panels[0].text,
    'Decades ago the world suddenly underwent a strange transformation.'
  );
});

console.log(`\n${passed} checks passed.`);
