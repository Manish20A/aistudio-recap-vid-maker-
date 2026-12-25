import {
  auditNarrationNames,
  buildToneDirective,
  classifyBeat,
  findRepeatedUnknownNames,
  isDeadCard,
  isJunkCloseup,
  isRoleLabel,
  isSignageText,
  isSfxOnlyText,
  isSpokenDialogue,
  isTitleCardText,
  editorialRank,
  hasHookTail,
  stripHookTail,
  capLineLength,
  planStoryBudget,
  scorePanelValue
} from './src/server/scriptRules.js';
import { sanitizeRecapNarration } from './src/utils/scanlationCleaner.js';
import { isCardLikeScene, isNonLatinTitleText } from './src/utils/scanlationCleaner.js';
import {
  buildFallbackHook,
  buildNameRevealMap,
  canonicalizeSideSubject,
  capChapterStockPhrases,
  detectAnalysisVoice,
  enforceNamePolicy,
  isBrokenNarration,
  isDescriptiveLine,
  isGenericReportLine,
  isGroundedInPanel,
  isInstructionLine,
  isMetaSynopsisText,
  isSceneryCaption,
  lintScriptLines,
  normalizeNarrationCase,
  repairArticlePronoun,
  repairBrokenSubject,
  repairCaptionMisread,
  repairCriticTail,
  repairDanglingTail,
  repairDuplicateArticles,
  repairFaceCaption,
  repairNarrationText,
  repairObjectPronoun,
  repairParentheticalAlias,
  repairPronounArticle,
  repairPronounModifiers,
  isNarrationFragment,
  isShoutedTranscript,
  isStagingLine,
  isThemeOnlyLine,
  scrubCaptionWords,
  stripBridgeEverywhere,
  stripLeadingBridge,
  stripLeadingNoise,
  validateHook
} from './src/server/scriptDoctor.js';
import { seedPronunciations, toSpokenText } from './src/utils/pronunciation.js';
import { auditCharacterReferences } from './src/server/characterReference.js';
import { buildCharacterHandles, mergeCastRoster } from './src/server/castIdentity.js';
import { applyNameCadence, buildCharacterRegistry, castKeysMatch, sanitizeCharacterRegistry } from './src/server/characterNames.js';
import { cleanCastAlias, cleanPersonName, isValidPersonName } from './src/server/nameValidity.js';
import { buildGroundedPanelNarration, beatEventToNarration, cleanPanelNarration, isCleanRecapLine, isCleanRecapLineForGate, isQuotedPrintedLine, isThinGerundSentence, parseBatchedResponse, pickRecapHook, rescueNarrationWithBeats, splitNarrationSentences, tightenVisionLine } from './src/server/geminiService.js';
import type { StoryBeatPlan } from './src/server/storyBeats.js';
import type { ReconstructedEvent } from './src/server/storyReconstruction.js';

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` -> got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`}`);
};

// --- dead cards ------------------------------------------------------------
const deadStrings = [
  'Support our website to keep reading',
  'EN-THUNDERSCANS',
  'En-Thunderscans presents',
  'Translator: Kyo | Proofreader: Min | Typesetter: Ara',
  'To be continued',
  'Thanks for reading!',
  'Join our Discord for early access',
  'reader that does not support this site',
  'This chapter was stolen from our site',
  'Content warning: viewer discretion advised'
];
for (const s of deadStrings) check(`dead: ${s.slice(0, 40)}`, isDeadCard(s), true);

// Title cards are dropped by isTitleCardText (and folded forward), not isDeadCard.
check('title card is not story', isDeadCard('Chapter 1: My Brother Is a Mad Dog') || isTitleCardText('Chapter 1: My Brother Is a Mad Dog'), true);
check('bare chapter number is a title card', isTitleCardText('Chapter 14'), true);

const liveStrings = [
  'He slams the door so hard the frame cracks',
  'The older brother steps between them and takes the punch',
  'You are dead, kid',
  'The classroom goes silent'
];
for (const s of liveStrings) check(`live: ${s.slice(0, 40)}`, isDeadCard(s), false);
check('staff room is not a credits page (broad off)', isDeadCard('the staff room is empty', { broad: false }), false);

// --- title cards -----------------------------------------------------------
check('title card chapter 1', isTitleCardText('Chapter 1: My Brother Is a Mad Dog'), true);
check('title card not a sentence', isTitleCardText('He opens the door and walks in.'), false);

// --- junk closeups ---------------------------------------------------------
check('junk: bare arm clenched fist', isJunkCloseup({
  visualDescription: 'Extreme close-up of a bare forearm, fist clenched tight',
  ocrText: ''
}), true);
check('keep: fist + face', isJunkCloseup({
  visualDescription: 'Close-up of his hand clenching as his face twists in rage'
}), false);
check('keep: hand holding phone', isJunkCloseup({
  visualDescription: 'Close-up of a hand holding a phone with a message on screen'
}), false);
check('keep: arm + dialogue', isJunkCloseup({
  visualDescription: 'Close-up of a bare arm',
  ocrText: 'Let go of me'
}), false);
check('keep: arm with cast', isJunkCloseup({
  visualDescription: 'Close-up of a bare arm, fist clenched',
  characters: ['Kang Min']
}), false);

// --- story budget ----------------------------------------------------------
check('score: punch with actor', scorePanelValue({
  narration: 'Kang Min slams his fist into the locker',
  visualDescription: 'a boy punches a metal locker'
}), 3);
check('score: scenery', scorePanelValue({
  visualDescription: 'An empty school hallway at dusk, windows reflecting orange light'
}), 1);
check('score: emotional dialogue', scorePanelValue({
  ocrText: 'Please, stop. He is my brother.'
}), 3);
check('score: blank evidence', scorePanelValue({}), 0);

const items = [
  ...Array.from({ length: 20 }, (_, i) => ({ item: `hard-${i}`, score: 3 })),
  ...Array.from({ length: 80 }, (_, i) => ({ item: `soft-${i}`, score: 1 }))
];
const plan = planStoryBudget(items, { totalSliced: 100, targetRatio: 0.45 });
check('budget target', plan.targetCount, 45);
check('budget kept', plan.kept.length, 45);
check('budget dropped', plan.dropped.length, 55);
check('budget keeps every hard beat', plan.kept.filter((k) => k.startsWith('hard')).length, 20);

// --- scoring must not be fooled by captions or role labels -----------------
check('score: campus establishing shot is texture', scorePanelValue({
  narration: 'Close-up of a brick building with a blue sign reading HT UNIVERSITY',
  visualDescription: 'Close-up of a brick building with a blue sign reading HT UNIVERSITY',
  characters: ['Protagonist']
}), 1);
check('score: placeholder label is not an actor', scorePanelValue({
  visualDescription: 'Wide shot of a campus with a green lawn and students near parked cars',
  characters: ['Protagonist (Glasses Boy)']
}), 1);
check('score: real name lifts the panel', scorePanelValue({
  narration: 'Kal stares at the sign',
  characters: []
}, { knownNames: ['Kal', 'Stern Guardian'] }), 2);
check('score: named punch is plot', scorePanelValue({
  narration: 'Kal slams the door shut',
  visualDescription: 'he slams the door'
}, { knownNames: ['Kal'] }), 3);
check('score: unnamed punch still beats scenery', scorePanelValue({
  visualDescription: 'A boy punches another boy in the hallway',
  characters: ['Bystander (Dark Hair)']
}), 2);
check('score: causal setup is plot', scorePanelValue({
  visualDescription: 'The bully throws a can at his head',
  characters: ['Bully']
}), 3);
check('score: hurled object setup is plot', scorePanelValue({
  visualDescription: 'The bully hurls a soda can',
  characters: ['Bully']
}), 3);
check('score: visible effect is plot', scorePanelValue({
  visualDescription: 'He sits in class covered in brown soda',
  characters: ['Taehyun']
}), 3);
check('score: liquid effect is plot', scorePanelValue({
  visualDescription: 'He is covered in brown liquid',
  characters: ['Taehyun']
}), 3);

// --- speech-bubble frames yield to drawn artwork ---------------------------
check('bubble-only: plot-looking bubble text is capped to texture', scorePanelValue({
  narration: 'Kal reveals the truth',
  visualDescription: 'a giant speech balloon on a black background',
  ocrText: 'I know what you did.',
  characters: ['Kal'],
  bubbleOnly: true
}, { knownNames: ['Kal'] }), 1);
check('bubble-only: the same evidence without the flag stays plot', scorePanelValue({
  narration: 'Kal reveals the truth',
  visualDescription: 'a giant speech balloon on a black background',
  ocrText: 'I know what you did.',
  characters: ['Kal'],
  bubbleOnly: false
}, { knownNames: ['Kal'] }), 3);
check('editorial rank: bubble-only loses to a silent artwork frame', editorialRank({
  visualDescription: 'A student stands in the hallway',
  ocrText: 'I know what you did.',
  bubbleOnly: true
}) < editorialRank({
  visualDescription: 'A student stands in the hallway',
  ocrText: ''
}), true);

// --- budget tiers + order ---------------------------------------------------
const tiered = [
  { item: 'a-texture', score: 1 },
  { item: 'b-plot', score: 3 },
  { item: 'c-char', score: 2 },
  { item: 'd-char', score: 2 },
  { item: 'e-plot', score: 3 }
];
const tierPlan = planStoryBudget(tiered, { totalSliced: 5, targetRatio: 0.6 });
check('budget: keeps plot over character beats', tierPlan.kept, ['b-plot', 'd-char', 'e-plot']);
check('budget: trims character beats before texture is even considered', tierPlan.dropped.map((d) => d.item).sort(), ['a-texture', 'c-char']);
check('budget: preserves panel order', planStoryBudget([
  { item: 'first', score: 2 },
  { item: 'second', score: 3 },
  { item: 'third', score: 2 }
], { totalSliced: 3, targetRatio: 0.9 }).kept, ['first', 'second', 'third']);
check('budget: every plot beat survives an impossible target', planStoryBudget([
  { item: 'p1', score: 3 },
  { item: 'p2', score: 3 },
  { item: 'p3', score: 3 }
], { totalSliced: 10, targetRatio: 0.25 }).kept, ['p1', 'p2', 'p3']);

// --- the budget must cover the whole chapter, not the first half -------------
const spread = Array.from({ length: 9 }, (_, i) => ({ item: `m${i}`, score: 2 }));
const spreadPlan = planStoryBudget(spread, { totalSliced: 9, targetRatio: 0.34 });
check('budget: keeps 3 of 9', spreadPlan.kept.length, 3);
check('budget: covers start, middle and end', spreadPlan.kept, ['m0', 'm3', 'm8']);
check('budget: never keeps the head and drops the tail', spreadPlan.kept.includes('m8'), true);

// --- the name audit must not mutilate a sentence ---------------------------
// Every one of these lines appeared in a real run: "Our boy face contorts",
// "our boy our boy", "the chauffeur calls out our boy?".
check('audit: keeps the possessive on a substituted name',
  auditNarrationNames("Zeke's fist lands", ['Anran'], 'our boy', ['Zeke']).narration,
  "Our boy's fist lands");
check('audit: two-word title is replaced once, not twice',
  auditNarrationNames('Aiden Cole raises a hand', ['Anran'], 'our boy', ['Aiden', 'Cole']).narration,
  'Our boy raises a hand');
check('audit: quoted address is dialogue, not a name',
  auditNarrationNames('The chauffeur calls out "Young Master?" as Anran bolts', ['Anran'], 'our boy', ['Young', 'Master']).narration,
  'The chauffeur calls out "Young Master?" as Anran bolts');
check('audit: a real cast name survives untouched',
  auditNarrationNames("Anran's glasses crack", ['Anran'], 'our boy', []).narration,
  "Anran's glasses crack");
check('audit: a two-word cast name survives untouched',
  auditNarrationNames("Young Man stands over him", ['Anran', 'Young Man'], 'our boy', []).narration,
  "Young Man stands over him");
check('audit: slang glued to antagonist name is stripped, keeping real name',
  auditNarrationNames('Anran approaches Young our boy?', ['Anran', 'Young Man'], 'our boy', []).narration,
  'Anran approaches Young?');
check('audit: an invented two-word name is replaced once',
  auditNarrationNames('Aiden Cole raises a hand', ['Anran'], 'our boy', ['Aiden', 'Cole']).narration,
  'Our boy raises a hand');
check('audit: a setting term is not an invented person',
  auditNarrationNames('Zhou observes his Skeleton Avatar in the Undead World.', ['Fang Zhou'], 'Fang Zhou', ['Undead World']).narration,
  'Zhou observes his Skeleton Avatar in the Undead World.');
check('audit: a world caption is left exactly as printed',
  auditNarrationNames(
    'MALICIOUS GHOSTS INVADED THE WORLD, AND HUMANITY ENTERED THE MYTHICAL ERA.',
    ['Fang Zhou'],
    'Fang Zhou',
    ['Mythical', 'Era']
  ).narration,
  'MALICIOUS GHOSTS INVADED THE WORLD, AND HUMANITY ENTERED THE MYTHICAL ERA.');
check('audit: a role word is not an invented person',
  auditNarrationNames('The Ceremony Overseer clears his throat.', ['Fang Zhou'], 'Fang Zhou', ['Ceremony', 'Overseer']).narration,
  'The Ceremony Overseer clears his throat.');
check('audit: a class name is not an invented person',
  auditNarrationNames('Fang Zhou awakens as a Necromancer.', ['Fang Zhou'], 'Fang Zhou', ['Necromancer']).narration,
  'Fang Zhou awakens as a Necromancer.');
check('audit: a rank label is not an invented person',
  auditNarrationNames('His class is an Apprentice-Low Tier.', ['Fang Zhou'], 'Fang Zhou', ['Apprentice-Low', 'Tier']).narration,
  'His class is an Apprentice-Low Tier.');
check('audit: a skill name is not an invented person',
  auditNarrationNames(
    'Its status reads Apprentice Low Tier with Bone Armament and Soul Power.',
    ['Fang Zhou'],
    'Fang Zhou',
    ['Bone Armament', 'Soul Power']
  ).narration,
  'Its status reads Apprentice Low Tier with Bone Armament and Soul Power.');

// A consequence beat wins its local window over a static pose.
const windowed = [
  { item: 'pose-a', score: 2 },
  { item: 'fall', score: 2 },
  { item: 'pose-b', score: 2 },
  { item: 'pose-c', score: 2 }
];
const ranked = planStoryBudget(windowed, {
  totalSliced: 8,
  targetRatio: 0.25,
  rank: (item) => (item === 'fall' ? 9 : 0)
});
check('budget: the chapter payoff is kept', ranked.kept.includes('pose-c'), true);
check('budget: the strongest beat in a window wins', ranked.kept.includes('fall'), true);
check('editorial rank: consequence beats rank above poses', editorialRank({
  visualDescription: 'Kal lies motionless on the ground, blood on his face',
  ocrText: ''
}) > editorialRank({
  visualDescription: 'A student stands in the hallway',
  ocrText: ''
}), true);

// A plot-heavy chapter still keeps a few reaction shots for the narrator to breathe.
const dense = [
  ...Array.from({ length: 10 }, (_, i) => ({ item: `plot-${i}`, score: 3 })),
  ...Array.from({ length: 10 }, (_, i) => ({ item: `beat-${i}`, score: 2 }))
];
const densePlan = planStoryBudget(dense, { totalSliced: 20, targetRatio: 0.4 });
check('budget: plot-heavy chapter keeps a texture reserve', densePlan.kept.filter((k) => k.startsWith('beat')).length, 2);
check('budget: plot beats are never traded for texture', densePlan.kept.filter((k) => k.startsWith('plot')).length, 10);

// --- name audit ------------------------------------------------------------
const cast = ['Kang Min', 'Kang Tae'];
check('audit: hallucinated full name', auditNarrationNames('Lee Jin-Woo slams the door', cast, 'our boy').narration, 'Our boy slams the door');
check('audit: real cast name untouched', auditNarrationNames('Kang Min slams the door', cast, 'our boy').narration, 'Kang Min slams the door');
check('audit: place name untouched', auditNarrationNames('They meet at Seoul High after class', cast, 'our boy').narration, 'They meet at Seoul High after class');
const repeated = findRepeatedUnknownNames([
  'Arthur steps in',
  'Arthur takes the hit',
  'Kang Min watches'
], cast);
check('audit: repeated unknown found', repeated, ['Arthur']);
check('audit: repeated unknown replaced', auditNarrationNames('Arthur steps in', cast, 'our boy', repeated).narration, 'Our boy steps in');
check(
  'audit: a failed replacement never makes the lead fight himself',
  auditNarrationNames('Fang Zhou and Bai Xiaochan stand in the school yard.', ['Fang Zhou'], 'Fang Zhou', ['Bai Xiaochan']).narration,
  'Fang Zhou and another student stand in the school yard.'
);
check(
  'audit: a duplicate subject outside school reads as another figure',
  auditNarrationNames('Fang Zhou and Bai Xiaochan clash on the rooftop.', ['Fang Zhou'], 'Fang Zhou', ['Bai Xiaochan']).narration,
  'Fang Zhou and another figure clash on the rooftop.'
);
check(
  'audit: an all-caps lead name is voiced in sentence case',
  auditNarrationNames('Arthur steps in', cast, 'FANG ZHOU', ['Arthur']).narration,
  'Fang Zhou steps in'
);
check(
  'audit: appearance labels are not repeated unknown names',
  findRepeatedUnknownNames(['Blonde Man waits', 'Blonde Man runs', 'Fang Zhou watches'], ['Fang Zhou']),
  []
);
check(
  'audit: a plural role noun is not a fabricated person',
  auditNarrationNames("Students discuss Fang Zhou's upcoming awakening.", ['Fang Zhou'], 'Fang Zhou', ['Students'])
    .narration,
  "Students discuss Fang Zhou's upcoming awakening."
);
check(
  'audit: a plural role noun survives a repeated-unknown sweep',
  findRepeatedUnknownNames(
    ['Students gather at the gate.', 'Students cheer for the class.', 'Fang Zhou steps forward.'],
    ['Fang Zhou']
  ),
  []
);

// --- cold-open hook is narration-level and belongs to scene one only ---------
check('hook: detects the bridge', hasHookTail('Kal bleeds out, but it started with this.'), true);
check('hook: ignores ordinary text', hasHookTail('Kal bleeds out on the rooftop'), false);
check('hook: strips the bridge', stripHookTail('Kal bleeds out, but it started with this.'), 'Kal bleeds out.');
check('hook: strips without trailing comma', stripHookTail('Kal bleeds out but it started with this'), 'Kal bleeds out.');
check('hook: strips a dash bridge', stripHookTail('Kal bleeds out — but it all started with this.'), 'Kal bleeds out.');

// --- the word cap is enforced, not requested --------------------------------
const longLine = 'Kal crawls across the rooftop tiles with bloodied hands while the Young Master watches him struggle, and the smile on his face says he has been waiting for this moment all along.';
const capped = capLineLength(longLine);
check('cap: trims the explanatory clause', capped, 'Kal crawls across the rooftop tiles with bloodied hands while the Young Master watches him struggle.');
check('cap: result is inside the budget', capped.split(' ').length <= 22, true);
check('cap: leaves a short line alone', capLineLength('Kal smiles, and it costs him.'), 'Kal smiles, and it costs him.');
check('cap: a wall of text is cut at the limit', capLineLength(Array.from({ length: 30 }, () => 'word').join(' ')).split(' ').length, 22);
check('cap: the cut line ends like a sentence', capLineLength(Array.from({ length: 30 }, () => 'word').join(' ')).endsWith('.'), true);

// --- the legacy cleaner must not rewrite narration it was never given ------
// A chapter about brothers once got the "adopted outsider / sister's betrayal"
// speech because one line said "outsider" and a quote-matching template fired.
check('sanitize: keeps a line that merely says "outsider"',
  sanitizeRecapNarration('Kal is the outsider of HT University, and every hallway knows it.', 0, 10, { title: 'My Brother Is a Mad Dog' }),
  'Kal is the outsider of HT University, and every hallway knows it.');
check('sanitize: no stock betrayal rant without dialogue',
  /sister he trusted|adopted outsider/i.test(sanitizeRecapNarration('Kal is just a pawn to them, an outsider in his own school.', 0, 10, {})),
  false);
check('sanitize: still strips camera talk',
  sanitizeRecapNarration('The panel shows Kal running down the hall.', 0, 10, {}),
  'Kal running down the hall.');

// OCR and linter artifacts must never reach the voice track.
check('sanitize: repairs a non-breaking hyphen',
  sanitizeRecapNarration('Kal\u2011El walks away.', 0, 10, {}),
  'Kal-El walks away.');
check('sanitize: repairs a doubled period before a bang',
  sanitizeRecapNarration('He starts to run..!!', 0, 10, {}),
  'He starts to run!');
check('sanitize: repairs an ellipsis bang',
  sanitizeRecapNarration('Wait for me\u2026!', 0, 10, {}),
  'Wait for me!');
check('sanitize: a one-word bubble is not narration',
  sanitizeRecapNarration('Yes!', 0, 10, {}),
  '');
check('sanitize: rejoins a split decimal',
  sanitizeRecapNarration('The score is 3. 5 now.', 0, 10, {}),
  'The score is 3.5 now.');
check('sanitize: drops a dangling article',
  sanitizeRecapNarration('The punch turns the lobby into a.', 0, 10, {}),
  'The punch turns the lobby.');
check('sanitize: drops a decorative moon flourish',
  sanitizeRecapNarration('Demia flushes, stammers Oh, y-yes, and the moon even throws in glitter for effect.', 0, 10, {}),
  'Demia flushes, stammers Oh, y-yes.');
check('sanitize: splits a stripped-quote lead-in',
  sanitizeRecapNarration('But he cuts her off with a flat He leans closer.', 0, 10, {}),
  'But he cuts her off. He leans closer.');

// An all-caps speech bubble pasted as narration is a transcript, not a beat.
check('transcript: all-caps bubble is rejected', isShoutedTranscript('A HUSBAND... AN EXCUSE.'), true);
check('transcript: normal narration is usable', isShoutedTranscript('Evan presses her into the hallway wall.'), false);

// --- staging descriptions (Sword Saint project) -----------------------------
// These exact lines reached the voice track. None of them is a beat.
check('staging: dead frame', isStagingLine('Static scene.'), true);
check('staging: light-streak caption', isStagingLine('Horizontal glowing golden streak with light particles against a dark background.'), true);
check('staging: radiant burst', isStagingLine('A woman with long hair draws a bow and arrow, surrounded by a radiant blue and gold light burst.'), true);
check('staging: scenery inventory', isStagingLine('Two white birds fly across a blue sky with clouds above a castle with spires.'), true);
check('staging: interior establishing shot', isStagingLine('Interior room with wooden floor and arched doorway; a hooded figure enters through the door.'), true);
check('staging: speech-bubble note', isStagingLine('A large speech bubble dominates the panel with no visible character or setting details.'), true);
check('staging: frozen pose with object', isStagingLine('The girl holding beer mug.'), true);
check('staging: particulate inventory', isStagingLine('The man kicking and holding beer mug.'), true);
check('staging: direction-only pose', isStagingLine('The girl looking down.'), true);
check('staging: mood prose', isStagingLine('And the air thickens with something older than their fear.'), true);
check('staging: mood prose with scenery', isStagingLine('And white birds fly above a castle as the moment curdles into ominous foreboding.'), true);
check('staging: real threat is not staging', isStagingLine('Evan presses her into the hallway wall and tells her she owes him.'), false);
check('staging: targeted pose is not staging', isStagingLine('The man holds the sword to the guard.'), false);

// --- grounded fallback (exact Sword Saint project panels) -------------------
const trim26 = (value: string, max: number) => {
  const words = value.trim().split(/\s+/).filter(Boolean);
  return words.length <= max ? value.trim() : `${words.slice(0, max).join(' ')}.`;
};
const legendPanel = buildGroundedPanelNarration(
  {
    ocrText: 'THERE WAS ONCE A SWORD SAINT WHO COULD CUT DOWN AN ARMY WITH ONE SWING.',
    visualDescription: 'Ornate golden gateway framing a dark portal containing text.',
    narration: 'David Euro opens the golden gateway and the Sword Saint emerges.'
  },
  trim26
);
check('grounded: legend box outranks the vision guess', /^There was once a sword saint/.test(legendPanel), true);
check('grounded: legend box drops the invented name', /David Euro/.test(legendPanel), false);

// A chapter can open on a time-skip / world-setup card. That is the page's own
// narrator and must be voiced before any character is introduced.
const timeSkipLegend = buildGroundedPanelNarration(
  {
    ocrText: 'DECADES AGO THE WORLD SUDDENLY UNDERWENT A STRANGE TRANSFORMATION',
    visualDescription: 'A black screen with white text.'
  },
  trim26
);
check(
  'grounded: a time-skip exposition page is voiced, not skipped',
  /^Decades ago the world suddenly underwent a strange transformation/.test(timeSkipLegend),
  true
);

const worldCaptionLegend = buildGroundedPanelNarration(
  {
    ocrText: 'MALICIOUS GHOSTS INVADED THE WORLD, AND HUMANITY ENTERED THE 【MYTHICAL ERA】',
    visualDescription: 'A white caption box over a ruined city.'
  },
  trim26
);
check(
  'grounded: a world-exposition caption is voiced',
  /^Malicious ghosts invaded the world, and humanity entered the mythical era/.test(
    worldCaptionLegend
  ),
  true
);

// A black legend card must not be removed by the endpoint / card guard just
// because its visual description says "black screen with white text".
check(
  'card guard: a printed setup card is not a title card',
  isCardLikeScene({
    ocrText: 'DECADES AGO THE WORLD SUDDENLY UNDERWENT A STRANGE TRANSFORMATION',
    visualDescription: 'a black screen with white text'
  }),
  false
);
check(
  'card guard: a real chapter title is still a card',
  isCardLikeScene({
    ocrText: 'Chapter 1',
    visualDescription: 'title card on a black background'
  }),
  true
);

// Non-Latin cover title (the Korean cover "할녀의 정의" printed over a romance
// illustration). It is a card only at the opening position or with an explicit
// cover signal, so untranslated lettering inside a real story panel survives.
const koreanCoverText = '할녀의 정의';
const koreanCoverScene = {
  ocrText: koreanCoverText,
  visualDescription: 'A man in a military uniform embraces a blonde woman in an elegant red gown amidst pink roses and falling petals.'
};
check('non-Latin title helper recognises a short cover line', isNonLatinTitleText(koreanCoverText), true);
check('non-Latin title helper rejects Latin text', isNonLatinTitleText('Chapter 1 - What It Takes to Be a Villainess'), false);
check(
  'card guard: Korean cover title at the opening is a card',
  isCardLikeScene(koreanCoverScene, { position: 'opening' }),
  true
);
check(
  'card guard: the same non-Latin title in an interior panel is story',
  isCardLikeScene(koreanCoverScene, { position: 'interior' }),
  false
);
check(
  'card guard: non-Latin title with an explicit cover signal is a card',
  isCardLikeScene({ ...koreanCoverScene, flagReason: 'cover page' }, { position: 'interior' }),
  true
);
check('title-card helper stays English-only for non-Latin cover OCR', isTitleCardText(koreanCoverText), false);

const chapterTitleWithSite = 'Chapter 1 - What It Takes to Be a Villainess | Read Manhwa Online at roliascan.com';
check(
  'card guard: OCR matching the chapter title (prefix/site suffix stripped) is a card',
  isCardLikeScene(
    { ocrText: 'What It Takes to Be a Villainess', visualDescription: 'A blonde woman in an elegant red gown.' },
    { position: 'interior', chapterTitle: chapterTitleWithSite, seriesTitle: 'Manga Recap' }
  ),
  true
);
check(
  'card guard: chapter title with site suffix OCR is a card at the opening',
  isCardLikeScene(
    { ocrText: chapterTitleWithSite, visualDescription: 'Cover illustration.' },
    { position: 'opening', chapterTitle: chapterTitleWithSite }
  ),
  true
);
check(
  'card guard: chapter-title context never deletes normal story text',
  isCardLikeScene(
    { ocrText: 'She grabs his collar and demands an apology.', visualDescription: 'A blonde woman glares at a man.' },
    { position: 'interior', chapterTitle: chapterTitleWithSite, seriesTitle: 'Manga Recap' }
  ),
  false
);
check(
  'card guard: printed setup opening is still voiced, not a card',
  isCardLikeScene(
    {
      ocrText: 'DECADES AGO THE WORLD SUDDENLY UNDERWENT A STRANGE TRANSFORMATION',
      visualDescription: 'a black screen with white text'
    },
    { position: 'opening' }
  ),
  false
);

const stagingPanel = buildGroundedPanelNarration(
  {
    ocrText: '',
    visualDescription: 'Horizontal glowing golden streak with light particles against a dark background.',
    narration: 'Horizontal glowing golden streak with light particles against a dark background.'
  },
  trim26
);
check('grounded: staging-only panel stays silent', stagingPanel, '');

const staticPanel = buildGroundedPanelNarration(
  {
    ocrText: 'THERE WAS AN ARCHER WHO COULD SHOOT DOWN METEORS.',
    visualDescription: 'A golden, ornate gate with spires stands against a dark, stormy sky.',
    narration: 'Static scene.'
  },
  trim26
);
check('grounded: dead caption yields to legend text', /archer/.test(staticPanel), true);

const posePanel = buildGroundedPanelNarration(
  {
    ocrText: '',
    visualDescription: 'The man kicking and holding beer mug.',
    narration: 'The man kicking and holding beer mug.',
    characters: ['The man']
  },
  trim26
);
check('grounded: pose inventory stays silent', posePanel, '');

const actionPanel = buildGroundedPanelNarration(
  {
    ocrText: '',
    visualDescription: 'A tattooed man drives his blade through the guard.',
    actionRead: { action: 'stabs the guard through the chest' },
    characters: ['Taehyun']
  },
  trim26
);
check('grounded: resolved action with a subject speaks', /Taehyun stabs the guard/.test(actionPanel), true);

// Stage-1 is evidence-only now. A provider failure must still not leave a
// concrete panel silent when the read names an actor and an action, while pure
// scenery stays silent because there is nobody to put in the sentence.
const lastResortAction = buildGroundedPanelNarration(
  {
    ocrText: '',
    visualDescription: 'A soldier drags a wounded prisoner through the mud.',
    characters: ['the soldier']
  },
  trim26
);
check(
  'grounded: last-resort visual action with an actor speaks',
  /soldier drags a wounded prisoner/.test(lastResortAction),
  true
);

// The same fallback must not voice a wide establishing caption. These are the
// exact shapes that reached the timeline as "narration" in the real chapter.
const establishingPanel = buildGroundedPanelNarration(
  {
    ocrText: '',
    visualDescription:
      'A square stone platform glows with concentric yellow runic circles as the student crowd gathers on the athletic field.',
    characters: ['Fang Zhou']
  },
  trim26
);
check('grounded: a wide establishing caption stays silent', establishingPanel, '');

const establishingScene = buildGroundedPanelNarration(
  {
    ocrText: '',
    visualDescription:
      'Horned and skeletal monsters loom over fleeing civilians in the ruined streets as a young man in a green track jacket runs.',
    characters: ['Fang Zhou']
  },
  trim26
);
check('grounded: a monster establishing shot stays silent', establishingScene, '');

// A writer that half-reads a caption must not assert the name it inferred.
const inferredName = repairCaptionMisread(
  'And a name beginning with Lu is called before Fang Zhou walks forward in his long grey coat.',
  'FANG ZHOU, STEP FORWARD!'
);
check('caption repair drops an inferred name', /beginning with Lu/.test(inferredName), false);
check('caption repair keeps the sentence', /name is called/.test(inferredName), true);

// "living space on Fang Zhou" contradicts the page's "for humanity".
const misreadSpace = repairCaptionMisread(
  'Humans fight back against leopard and wolf-like monsters, carving out living space on Fang Zhou.',
  'CARVING OUT A LIVING SPACE FOR HUMANITY.'
);
check('caption repair restores "for humanity"', /living space for humanity/.test(misreadSpace), true);
check('caption repair removes the false object', /on Fang Zhou/.test(misreadSpace), false);

// A model that hesitates mid-sentence leaves a dash where the object belongs.
check(
  'repair: an article-dash artifact is removed',
  /entered the mythical era/.test(
    repairNarrationText('Malicious ghosts invaded the world, and humanity entered the—— mythical era.')
  ),
  true
);
check(
  'repair: a real em dash survives',
  /stopped—then ran/.test(repairNarrationText('He stopped—then ran.')),
  true
);
check(
  'repair: a pronoun glued to a plural subject is dropped',
  repairBrokenSubject('He students walking past.'),
  'students walking past.'
);

// A bare gerund is staging, not a beat. "walking forward" must hold the frame;
// "running from the monsters" names a target and is a real event.
const thinWalk = buildGroundedPanelNarration(
  { ocrText: '', visualDescription: '', characters: ['Fang Zhou'], actionRead: { action: 'walking forward' } },
  trim26
);
check('grounded: a thin gerund action stays silent', thinWalk, '');
const realRun = buildGroundedPanelNarration(
  { ocrText: '', visualDescription: '', characters: ['Fang Zhou'], actionRead: { action: 'running from the monsters' } },
  trim26
);
check('grounded: a gerund with a target still speaks', /running from the monsters/.test(realRun), true);

// The legacy beat writer's staging lines. A name plus "is" plus a bare gerund is
// a frame description, not narration, even when it is grammatically a sentence.
for (const staging of [
  'Fang Zhou is walking forward.',
  'Fang Zhou is reaching upward.',
  'Fang Zhou is speaking while holding papers.',
  'Lu Renjia is shouting with laughter.',
  'Lu Renjia is speaking angrily with clenched fists and furrowed brows.'
]) {
  check(`thin gerund: ${staging}`, isThinGerundSentence(staging), true);
}
check(
  'thin gerund: a real event survives',
  isThinGerundSentence('He is running from the monsters.'),
  false
);
check(
  'thin gerund: a premise beat survives',
  isThinGerundSentence('Zhou starts the worst day of his life.'),
  false
);

const lastResortScenery = buildGroundedPanelNarration(
  {
    ocrText: '',
    visualDescription: 'A golden gate stands against a stormy sky.'
  },
  trim26
);
check('grounded: pure scenery stays silent', lastResortScenery, '');

const thinLastResort = buildGroundedPanelNarration(
  {
    ocrText: '',
    visualDescription: 'A soldier waits by the gate.',
    actionRead: { action: 'standing' },
    characters: ['the soldier']
  },
  trim26
);
check('grounded: a thin action does not become narration', thinLastResort, '');

const cutoffLegend = buildGroundedPanelNarration(
  {
    ocrText: 'IN THE WARS OF OLD, HEROES LIKE THAT',
    visualDescription: 'A golden, ornate archway with a dark void inside.',
    narration: 'Two boys kneel before a standing figure whose back is stitched shut.'
  },
  trim26
);
check('grounded: cut-off legend is not voiced', /In the wars of old/.test(cutoffLegend), false);

const stubDialogue = buildGroundedPanelNarration(
  {
    ocrText: 'BATTLE FOR',
    visualDescription: 'Three armored figures stand in a golden chamber.',
    narration: '',
    actionRead: { action: 'standing and kneeling' },
    characters: ['the King', 'the guard']
  },
  trim26
);
check('grounded: two-word stub is not quoted', stubDialogue, '');

const kanaDialogue = buildGroundedPanelNarration(
  {
    ocrText: 'おは は は',
    visualDescription: 'A woman in a brown apron stands behind a bar.',
    narration: '',
    characters: ['the girl']
  },
  trim26
);
check('grounded: kana OCR is not quoted', kanaDialogue, '');

const gerundAction = buildGroundedPanelNarration(
  {
    ocrText: '',
    visualDescription: 'Interior room with wooden floor and arched doorway.',
    actionRead: { action: 'entering through door' },
    characters: ['the hooded figure']
  },
  trim26
);
check('grounded: gerund action becomes a sentence', gerundAction, 'The hooded figure is entering through the door.');

const pronounPanel = buildGroundedPanelNarration(
  {
    ocrText: 'KILL HIM.',
    visualDescription: 'Close-up of a man shouting.',
    narration: '',
    actionRead: { action: 'shoves the prisoner to the floor' },
    characters: ['he']
  },
  trim26
);
check('grounded: pronoun-only cast is not a speaker', /says|asks/.test(pronounPanel), false);
check('staging: descriptive line inherits the gate', isDescriptiveLine('Static scene.'), true);

// --- script doctor ---------------------------------------------------------

// Description illusion: pose/expression only, nothing changes.
check('doctor: describes a pose', isDescriptiveLine('He stands in the doorway and stares at the floor.'), true);
check('doctor: describes artwork', isDescriptiveLine('A wide shot of the ruined city under a blood-red sky.'), true);
check('doctor: keeps a consequence', isDescriptiveLine('He loses the fight and wakes up in a cell.'), false);
check('doctor: keeps a causal setup', isDescriptiveLine('The bully throws a can at him.'), false);
check('doctor: keeps the visible effect', isDescriptiveLine('He is covered in soda and shaking.'), false);
check('doctor: flags an expression read', isDescriptiveLine('His wide eyes betray his fear of exposure.'), true);
check('doctor: flags a meta caption', isDescriptiveLine('A bold character appears, emphasizing the thematic focus on brotherhood.'), true);
check('doctor: flags an internal-state caption', isDescriptiveLine("Anran's internal state is revealed as he smiles alone."), true);
check('doctor: flags a pose metaphor', isDescriptiveLine('He stands out as the odd one out.'), true);
check('doctor: keeps a reveal beat', isDescriptiveLine('The boss reveals his company connection.'), false);
check('doctor: keeps a decision', isDescriptiveLine('The King decides the boy dies tonight.'), false);
check('doctor: keeps a short line', isDescriptiveLine('He runs.'), false);

// Name reveal index: only the page counts.
const reveal = buildNameRevealMap([
  { id: 0, ocr: 'Get up, loser.' },
  { id: 2, ocr: 'Taehyun, wait!' },
  { id: 5, ocr: 'I am Taehyun.' }
], ['Taehyun', 'Asmodeus', 'The King']);
check('doctor: reveal found at first mention', reveal.get('Taehyun'), 2);
check('doctor: never-revealed name is null', reveal.get('Asmodeus'), null);
check('doctor: title is not indexed', reveal.has('The King'), false);
const hyphenReveal = buildNameRevealMap([{ id: 1, ocr: 'Ji-hoon, wait!' }], ['Ji-hoon']);
check('doctor: hyphenated name is indexed', hyphenReveal.get('Ji-hoon'), 1);

// Name policy: a printed name is used from the first panel. There is no
// "spoiler" suppression that hides the lead behind "the classmate".
const policyLines = [
  { id: 0, narration: 'Taehyun walks into the classroom.', characters: ['Taehyun'] },
  { id: 2, narration: 'The teacher finally says his name: Taehyun.', characters: ['Taehyun'] },
  { id: 3, narration: 'Taehyun picks up the chair.', characters: ['Taehyun'] }
];
const policy = enforceNamePolicy(policyLines, {
  revealIndex: reveal,
  protagonistNames: ['Taehyun'],
  protagonistHandles: ['our boy', 'bro'],
  castNames: ['Taehyun']
});
check('doctor: printed name is kept from the first panel', /Taehyun/.test(policy.lines[0].narration), true);
check('doctor: reveal panel may say the name', policy.lines[1].narration.includes('Taehyun'), true);
check('doctor: post-reveal name is kept for emphasis', /Taehyun/.test(policy.lines[2].narration), true);
check('doctor: no false pre-reveal warning', policy.warnings.length, 0);

// A name printed a hundred panels later must not open the chapter. This is the
// "David Euro opens the golden gateway" failure from the Sword Saint project.
const farReveal = buildNameRevealMap(
  [
    { id: 0, ocr: 'THERE WAS ONCE A SWORD SAINT.' },
    { id: 102, ocr: 'MY NAME IS DAVID EURO!' }
  ],
  ['David Euro']
);
const farPolicy = enforceNamePolicy(
  [{ id: 0, narration: 'David Euro opens the golden gateway and the Sword Saint emerges.' }],
  {
    revealIndex: farReveal,
    protagonistNames: ['Sword Saint'],
    protagonistHandles: ['he'],
    castNames: ['David Euro'],
    characterHandles: new Map([['David Euro', 'the figure']])
  }
);
check('doctor: far-future name is replaced with its handle', /David Euro/.test(farPolicy.lines[0].narration), false);
check('doctor: far-future name warns', farPolicy.warnings.length > 0, true);

// Two side characters with printed names keep them; neither becomes the lead.
const sideHandles = new Map([['Ryu', 'the bully'], ['Jin', 'the brother']]);
const sidePolicy = enforceNamePolicy(
  [
    { id: 0, narration: 'Ryu shoves him. Jin watches.', characters: ['Ryu', 'Jin'] },
    { id: 1, narration: 'Ryu laughs while Jin says nothing.', characters: ['Ryu', 'Jin'] }
  ],
  {
    revealIndex: new Map([['Ryu', null], ['Jin', null]]),
    protagonistNames: ['Taehyun'],
    protagonistHandles: ['our boy'],
    castNames: ['Taehyun', 'Ryu', 'Jin'],
    characterHandles: sideHandles
  }
);
check('doctor: first side keeps its printed name', sidePolicy.lines[0].narration.startsWith('Ryu shoves'), true);
check('doctor: second side keeps its printed name', /Jin/.test(sidePolicy.lines[0].narration), true);

// A side character never becomes "our boy" just because a name was invented.
check('doctor: side name is not rewritten to the lead handle', /our boy/.test(sidePolicy.lines[1].narration), false);

// Honorific address: the model shortens "Young Master" to "Young". Restore the
// full form, and never touch the ordinary phrase "young man".
const honorificPolicy = enforceNamePolicy(
  [
    { id: 0, narration: 'Young walks into the club, and everyone bows.', characters: ['Anran'] },
    { id: 1, narration: 'A young man watches from the door.', characters: ['Anran'] }
  ],
  {
    revealIndex: new Map([['Anran', null]]),
    protagonistNames: ['Anran', 'Young Master'],
    protagonistHandles: ['Anran', 'Young Master', 'he'],
    castNames: ['Anran', 'Young Master']
  }
);
check('doctor: shortened honorific is restored', /^Young Master walks/.test(honorificPolicy.lines[0].narration), true);
check('doctor: honorific is not replaced by the lead name', /Anran/.test(honorificPolicy.lines[0].narration), false);
check('doctor: "young man" is left alone', /A young man watches/.test(honorificPolicy.lines[1].narration), true);
const lowercaseYoung = enforceNamePolicy(
  [{ id: 0, narration: 'He is still young, but the club already fears him.', characters: ['Anran'] }],
  {
    revealIndex: new Map([['Anran', null]]),
    protagonistNames: ['Anran', 'Young Master'],
    protagonistHandles: ['Anran', 'Young Master', 'he'],
    castNames: ['Anran', 'Young Master']
  }
);
check('doctor: lowercase "young" is not an honorific', /still young,/.test(lowercaseYoung.lines[0].narration), true);

// A missing apostrophe hides the possessive from the reveal gate and from TTS.
const possessivePolicy = enforceNamePolicy(
  [{ id: 0, narration: "Anrans hand tightens on the rail.", characters: ['Anran'] }],
  {
    revealIndex: new Map([['Anran', 5]]),
    protagonistNames: ['Anran'],
    protagonistHandles: ['Anran', 'he'],
    castNames: ['Anran']
  }
);
check('doctor: printed possessive is kept', possessivePolicy.lines[0].narration.startsWith("Anran's hand"), true);
const revealedPossessive = enforceNamePolicy(
  [{ id: 5, narration: "Anrans hand tightens on the rail.", characters: ['Anran'] }],
  {
    revealIndex: new Map([['Anran', 0]]),
    protagonistNames: ['Anran'],
    protagonistHandles: ['Anran', 'he'],
    castNames: ['Anran']
  }
);
check('doctor: possessive apostrophe repaired after reveal', /Anran's hand/.test(revealedPossessive.lines[0].narration), true);

// A pronoun in the object slot must be "him", not "he".
const objectPronoun = enforceNamePolicy(
  [
    { id: 0, narration: 'The King strikes Anran while counting blows.', characters: ['Anran'] },
    { id: 1, narration: 'The King chases Anran through the hallway.', characters: ['Anran'] },
    { id: 2, narration: 'Anran walks into the room alone.', characters: ['Anran'] }
  ],
  {
    revealIndex: new Map([['Anran', 9]]),
    protagonistNames: ['Anran'],
    protagonistHandles: ['Anran', 'he'],
    castNames: ['Anran']
  }
);
check('doctor: named object is not replaced', /strikes Anran/.test(objectPronoun.lines[0].narration), true);
const tauntPronoun = enforceNamePolicy(
  [{ id: 0, narration: 'The bullies taunt Anran, reminding him of their next PE encounter.', characters: ['Anran'] }],
  {
    revealIndex: new Map([['Anran', 9]]),
    protagonistNames: ['Anran'],
    protagonistHandles: ['Anran', 'he'],
    castNames: ['Anran']
  }
);
check('doctor: "taunt" keeps the printed name', /taunt Anran/.test(tauntPronoun.lines[0].narration), true);
check('doctor: "chases" keeps the printed name', /chases Anran/.test(objectPronoun.lines[1].narration), true);
check('doctor: sentence subject keeps the printed name', objectPronoun.lines[2].narration.startsWith('Anran walks'), true);

// Caption vocabulary is scrubbed without deleting the fact.
check('doctor: reveal verb becomes confirms', scrubCaptionWords('The scar reveals his past.'), 'The scar confirms his past.');
check('doctor: expression becomes face', scrubCaptionWords('His expression hardens.'), 'His face hardens.');
check('doctor: scrub is idempotent', scrubCaptionWords('He walks away.'), 'He walks away.');

// Analysis voice: the line reviews the scene instead of telling it.
check('doctor: "this moment shows" is scrubbed', scrubCaptionWords('This moment shows the fear in his eyes.'), 'the fear in his eyes.');
check('doctor: "serves as" is scrubbed', scrubCaptionWords('The blade serves as a warning.'), 'The blade is a warning.');
check('doctor: "represents the" is scrubbed', scrubCaptionWords('The ring represents the family.'), 'The ring is the family.');
check('doctor: leftover analysis voice is detected', detectAnalysisVoice('This scene shows the true cost of loyalty.'), true);
check('doctor: clean narration has no analysis voice', detectAnalysisVoice('He burns the letter and walks away.'), false);
check(
  'doctor: scrubbed line no longer reads as a review',
  detectAnalysisVoice(scrubCaptionWords('This panel shows a power dynamic.')),
  false
);

// Grounding: a blind panel is only a failure when the audit demands evidence.
check('grounding: blind panel passes in the writer', isGroundedInPanel('The warehouse is empty.', {}), true);
check(
  'grounding: blind panel fails in the audit',
  isGroundedInPanel('The warehouse is empty.', {}, { requireEvidence: true }),
  false
);
check(
  'grounding: a described panel passes the audit',
  isGroundedInPanel('A can slams into his head.', { visual: 'a can slams into a boy' }, { requireEvidence: true }),
  true
);
check(
  'grounding: an ungrounded line fails even with evidence',
  isGroundedInPanel('The warehouse is empty.', { visual: 'a can slams into a boy' }, { requireEvidence: true }),
  false
);

// A chapter summary is not a cold-open hook.
check('hook: rejects a meta summary', validateHook('The chapter premise: school is a microcosm of society. But it started with this.', ['Anran']).ok, false);
check('hook: rejects a vague condition', validateHook('The protagonist is left in distress. But it started with this.', ['Anran']).ok, false);
check(
  'hook: fallback names the event, not the placeholder',
  buildFallbackHook(['The protagonist is left in distress.', 'He gets hit in the face by a thrown can.'], 'he').startsWith('He gets hit'),
  true
);
check(
  'tighten: strips a critic tail',
  tightenVisionLine('He walks through the hallway as two men approach him, creating tension that hints at a confrontation.'),
  'He walks through the hallway as two men approach him.'
);
check(
  'tighten: reads the face back as action',
  tightenVisionLine('His face confirms his fear and shock as he confronts the situation.'),
  'He confronts the situation.'
);
check('hook: fallback skips the meta line', buildFallbackHook(['The chapter premise: school is a microcosm of society.', 'Anran is beaten in the locker room.'], 'he').startsWith('Anran is beaten'), true);

// A building is not a premise. The opening establishing shot must never become
// the cold open, and the fallback must reach past it to the first real beat.
check('hook: scenery caption is recognised', isSceneryCaption('Close-up of a brick building with a blue sign reading HT university.'), true);
check('hook: a person is not scenery', isSceneryCaption('Anran is beaten in the locker room.'), false);
check('hook: rejects a scenery hook', validateHook('Close-up of a brick building with a blue sign. But it started with this.', ['Anran']).ok, false);
check(
  'hook: fallback skips the scenery shot',
  buildFallbackHook([
    'Close-up of a brick building with a blue sign reading HT university.',
    'Anran is beaten in the locker room.'
  ], 'he').startsWith('Anran is beaten'),
  true
);
check(
  'hook: fallback rejects the theme line',
  buildFallbackHook([
    "The class president's internal need for belonging intensifies during adolescence.",
    'Anran is beaten in the locker room.'
  ], 'he').startsWith('Anran is beaten'),
  true
);

// The bridge belongs at the end of the cold open only.
check('bridge: leading bridge is stripped', stripLeadingBridge('But it started with this. Anran walks in.'), 'Anran walks in.');
check('bridge: trailing bridge is kept', stripLeadingBridge('Anran walks in. But it started with this.'), 'Anran walks in. But it started with this.');

// A context block joined with " | " can leak its separator into the line.
check('noise: leading pipe is stripped', stripLeadingNoise('| Zhilong turns away as men close in.'), 'Zhilong turns away as men close in.');
check('noise: a real dash stays inside the line', stripLeadingNoise('Zhilong runs — and stops.'), 'Zhilong runs — and stops.');

// "The short guy in the brown suit" is one noun phrase; a pronoun cannot head
// its modifier. Both the name policy and the subject collapse must keep it.
check(
  'doctor: pronoun does not replace the head of a noun phrase',
  enforceNamePolicy(
    [{ id: 0, narration: 'The short guy in the brown suit orders the car.', characters: ['the short guy'] }],
    {
      revealIndex: new Map([['the short guy', null]]),
      protagonistNames: ['the short guy'],
      protagonistHandles: ['he'],
      castNames: ['the short guy']
    }
  ).lines[0].narration,
  'The short guy in the brown suit orders the car.'
);
check('doctor: repairs "He in the brown suit"', repairPronounModifiers('He in the brown suit orders the car.'), 'The man in the brown suit orders the car.');
check('doctor: repairs a mid-sentence pronoun', repairPronounModifiers('Zhilong stares as she with a scar steps forward.'), 'Zhilong stares as the woman with a scar steps forward.');
const collapse = lintScriptLines(
  [
    { id: 0, narration: 'The short guy in the brown suit orders the car.', characters: [] },
    { id: 1, narration: 'The short guy in the brown suit picks up a rock.', characters: [] }
  ],
  {
    revealIndex: new Map(),
    protagonistNames: ['Zhilong'],
    protagonistHandles: ['Zhilong', 'he'],
    castNames: ['Zhilong', 'Jin'],
    characterHandles: new Map([['Jin', 'the short guy']])
  }
);
check('doctor: subject collapse keeps the noun modifier', /^The man in the brown suit picks up a rock\.$/.test(collapse.lines[1].narration), true);

// The bridge is a cold-open device. A re-script can scatter it through the
// chapter, so every non-hook scene drops it entirely.
check('bridge: non-hook scene drops a trailing bridge', stripBridgeEverywhere('He walks away. But it started with this.'), 'He walks away.');
check('bridge: non-hook scene drops a leading bridge', stripBridgeEverywhere('But it started with this. He walks away.'), 'He walks away.');
const bridgeScenes = lintScriptLines(
  [
    { id: 0, narration: 'Zhilong turns away as men close in. But it started with this.', characters: [] },
    { id: 1, narration: 'He walks away. But it started with this.', characters: [] }
  ],
  {
    revealIndex: new Map(),
    protagonistNames: ['Zhilong'],
    protagonistHandles: ['Zhilong', 'he'],
    castNames: ['Zhilong']
  }
);
check('bridge: hook loses the bridge too', /But it started with this/i.test(bridgeScenes.lines[0].narration), false);
check('bridge: later scene loses the bridge', /But it started with this/i.test(bridgeScenes.lines[1].narration), false);

// Truncated provider output.
check('doctor: drops a dangling infinitive', repairDanglingTail('He rejects this, preferring to.'), 'He rejects this.');
check('doctor: drops a stacked function-word tail', repairDanglingTail('He confirms the burden of being perceived as an.'), 'He confirms the burden of being perceived.');
check('doctor: repairs a doubled article', repairDuplicateArticles('The the dark-haired guy taunts him.'), 'The dark-haired guy taunts him.');
check('doctor: repairs a pronoun before a handle', repairPronounArticle('He the boss, realizes his chance.'), 'The boss, realizes his chance.');
check('doctor: drops a face caption', repairFaceCaption('His face confirms panic as he faces an unseen threat.'), 'he faces an unseen threat.');
check('doctor: repairs a broken subject pair', repairBrokenSubject('He and furious, he stares down his attacker.'), 'Furious, he stares down his attacker.');
check('doctor: repairs a verbless subject', repairBrokenSubject('He and defiant in the hallway.'), 'He stands defiant in the hallway.');
check('doctor: moves a leading descriptor', repairBrokenSubject('He bruised and bloodied in his school uniform, stares down his opponent.'), 'Bruised and bloodied in his school uniform, he stares down his opponent.');
check('doctor: "daring he" takes the object', repairObjectPronoun('Conard salutes, daring he to aim for his head.'), 'Conard salutes, daring him to aim for his head.');
check('doctor: "claiming him" takes the subject', repairObjectPronoun('The man smirks, claiming him only fights back.'), 'The man smirks, claiming he only fights back.');
check('doctor: drops a critic tail', repairCriticTail('He is ordered to kneel, establishing a power imbalance.'), 'He is ordered to kneel.');
check('doctor: removes the protagonist placeholder', repairNarrationText('The protagonist is left in distress.'), 'he is left in distress.');
check('doctor: restores a missing "from"', repairNarrationText('He faces a threat he cannot run.'), 'He faces a threat he cannot run from.');

// A handle replaced by a pronoun after its article was written.
check('doctor: drops an article before a pronoun', repairArticlePronoun('The he takes a punch to the face.'), 'He takes a punch to the face.');
check('doctor: drops an article before a possessive', repairNarrationText('The his hand rests on a broken stone.'), 'His hand rests on a broken stone.');
check('doctor: a pronoun does not take an object case', repairObjectPronoun('He forces he to his knees.'), 'He forces him to his knees.');
check('doctor: a threat takes the object case', repairObjectPronoun('The bully threatens he with death.'), 'The bully threatens him with death.');
check('doctor: drops a dangling new clause', repairDanglingTail('He delivers a chilling threat. So he...'), 'He delivers a chilling threat.');
check('doctor: drops a trailing participle', repairDanglingTail('The blow snaps his head back violently, leaving.'), 'The blow snaps his head back violently.');
check('doctor: moves a descriptor before the verb', repairBrokenSubject('He bruised and crying, is threatened again.'), 'Bruised and crying, he is threatened again.');
check('doctor: a fragment is not a beat', isNarrationFragment('Then.'), true);
check('doctor: a full line is not a fragment', isNarrationFragment('He walks away.'), false);
check('doctor: a theme-only line is not a beat', isThemeOnlyLine("The student's intense need for validation during adolescence."), true);
check('doctor: a themed event is still a beat', isThemeOnlyLine('He walks through the hallway, rejecting their need for validation.'), false);
check('hook: rejects a theme line', validateHook("The student's intense need for validation during adolescence. But it started with this.", ['Zhilong']).ok, false);
check('hook: rejects the generic threat line', validateHook('He faces a threat he cannot run from. But it started with this.', ['Zhilong']).ok, false);
check(
  'hook: fallback never uses the generic threat line',
  /faces a threat/i.test(buildFallbackHook(['', 'Then.'], 'Zhilong')),
  false
);
check(
  'hook: fallback prefers a concrete beat over a vague one',
  buildFallbackHook(['He faces a threat he cannot run from.', 'A can slams into his head.'], 'Zhilong'),
  'A can slams into his head.'
);
check(
  'hook: fallback skips the theme line',
  buildFallbackHook([
    "The student's intense need for validation during adolescence.",
    'Zhilong turns away as suited men close in.'
  ], 'Zhilong').startsWith('Zhilong turns away'),
  true
);

// Caption vocabulary beyond reveal/expression.
check('doctor: internal need is de-captioned', scrubCaptionWords('His internal need for belonging grows.'), 'His need for belonging grows.');
check('doctor: shown through is de-captioned', scrubCaptionWords('His fear is shown through his face.'), 'His fear is visible in his face.');
check('doctor: security cameras become witnesses', scrubCaptionWords('He acts despite the lack of security cameras.'), 'He acts despite the lack of witnesses.');

// A cast entry without a role noun still gets a stable handle from appearance.
const appearanceHandles = buildCharacterHandles([
  { name: 'Dae', role: 'classmate', aliases: [], visualIdentifiers: ['red hair', 'school uniform'] },
  { name: 'Min', role: 'henchman', aliases: [], visualIdentifiers: ['tall', 'scar on cheek'] }
]);
check('cast: role noun wins for the classmate', appearanceHandles.get('Dae'), 'the classmate');
check('cast: appearance is the fallback handle', appearanceHandles.get('Min'), 'the scarred guy');

// A single-token printed name is a name; an invented one is never created.
const jayRegistry = buildCharacterRegistry({
  cast: [{ name: 'Jay', role: 'protagonist', aliases: ['Jay'] }],
  panels: []
});
check('cast: single-token printed name is kept', jayRegistry[0]?.name, 'Jay');
check('cast: printed name is not a studio stand-in', jayRegistry[0]?.assigned, false);

const unknownLead = buildCharacterRegistry({
  cast: [{ name: '', role: 'protagonist', aliases: ['the battered boy'] }],
  panels: []
});
check('cast: unnamed lead gets no invented name', unknownLead[0]?.name, '');
check('cast: unnamed lead keeps a visible handle', /^the /.test(unknownLead[0]?.epithet || ''), true);
check('cast: unnamed lead is never a fabricated person', /^[A-Z][a-z]+ [A-Z]/.test(unknownLead[0]?.name || ''), false);

const commonWordLead = buildCharacterRegistry({
  cast: [{ name: 'Night', role: 'protagonist', aliases: ['Night'] }],
  panels: []
});
check('cast: a sentence word is not a name', commonWordLead[0]?.name, '');
check('cast: a word-only lead falls back to the neutral handle', commonWordLead[0]?.epithet, 'the lead');

// A printed name is spoken once, at first appearance. No words-since timer.
const cadence = applyNameCadence(
  [
    { narration: 'He walks into the gym.', characters: ['Jay'], panelIndex: 0 },
    { narration: 'He drops the bag and waits.', characters: ['Jay'], panelIndex: 1 }
  ],
  [{
    id: 'char_protagonist_0',
    name: 'Jay',
    shortName: 'Jay',
    role: 'protagonist',
    assigned: false,
    firstScene: 0,
    aliases: ['Jay']
  }]
);
check('doctor: name lands at first appearance', cadence[0].startsWith('Jay walks'), true);
check('doctor: no timed re-name after the first scene', cadence[1].startsWith('He '), true);

const upperCadence = applyNameCadence(
  [{ narration: 'He steps onto the platform.', characters: ['XIAOCHAN'], panelIndex: 0 }],
  [{
    id: 'char_side_2',
    name: 'XIAOCHAN',
    shortName: 'XIAOCHAN',
    role: 'side',
    assigned: false,
    firstScene: 0,
    aliases: ['XIAOCHAN']
  }]
);
check('doctor: a card name in capitals is spoken in sentence case', upperCadence[0], 'Xiaochan steps onto the platform.');

// Epithets are never subjects.
const epithetResult = enforceNamePolicy(
  [{ id: 0, narration: 'The Unawakened lifts the beam.', characters: ['Taehyun'] }],
  {
    revealIndex: new Map(),
    protagonistNames: ['Taehyun'],
    protagonistHandles: ['our boy'],
    castNames: ['Taehyun', 'The Unawakened']
  }
);
check('doctor: epithet replaced by handle', /The Unawakened/.test(epithetResult.lines[0].narration), false);

// Case normalisation so TTS reads names as words.
check('doctor: ALL-CAPS name normalised', normalizeNarrationCase('TAEHYUN RUNS.'), 'Taehyun runs.');
check('doctor: mid-sentence title lowercased', normalizeNarrationCase('He bows to The King.'), 'He bows to the King.');

// Hook: premise, not mood, twelve words max.
check('hook: accepts a change', validateHook('Taehyun loses everything in a single night. But it started with this.', ['Taehyun']).ok, true);
check('hook: rejects a mood', validateHook('The world is ending in darkness. But it started with this.', []).ok, false);
check('hook: rejects a long premise', validateHook('He walks into the school and then everything goes wrong for everyone today. But it started with this.', []).ok, false);
check('hook: fallback has no bridge', /But it started with this/i.test(buildFallbackHook(['He loses the fight and dies.'], 'our boy')), false);
// A bridge-only line has no premise. The fallback must never echo it, and it
// must never invent a stock opening line that fits every chapter.
const bridgeOnlyHook = buildFallbackHook(['But it started with this.'], 'Anran');
check('hook: bridge-only source yields no stock premise', bridgeOnlyHook, '');
check('hook: empty source yields no stock premise', buildFallbackHook([], 'Anran'), '');
check(
  'hook: fallback never uses the worst-day cliché',
  /worst day of (?:his|her|their) life/i.test(buildFallbackHook(['', 'Then.'], 'Zhilong')),
  false
);
check(
  'hook: fallback splits pipe-joined context into one clean sentence',
  buildFallbackHook(['REALLY BECOME A Strong HUNTER | standing among fallen bodies |'], 'Yol'),
  'Really become a strong hunter.'
);
check(
  'hook: fallback never narrates the pipe separator',
  /\|/.test(buildFallbackHook(['He falls to the ground | Darkness takes him.'], 'he')),
  false
);

// Batched rewrite parser: fences, truncation, object entries, bare arrays.
check(
  'rewrite: plain json',
  parseBatchedResponse('{"narrations":["He runs.","She stops."]}', 2).narrations,
  ['He runs.', 'She stops.']
);
check(
  'rewrite: fenced json',
  parseBatchedResponse('```json\n{"narrations":["He runs."]}\n```', 1).narrations,
  ['He runs.']
);
check(
  'rewrite: truncated array keeps closed strings',
  parseBatchedResponse('{"narrations":["He runs.","She stops.","The door', 3).narrations,
  ['He runs.', 'She stops.', '']
);
check(
  'rewrite: object entries and scene prefixes',
  parseBatchedResponse('{"narrations":[{"narration":"Scene 2: He runs."},{"text":"She stops."}]}', 2).narrations,
  ['He runs.', 'She stops.']
);
check(
  'rewrite: pads a short answer',
  parseBatchedResponse('{"narrations":["He runs."]}', 3).narrations,
  ['He runs.', '', '']
);
check(
  'rewrite: unusable response is blank, not a crash',
  parseBatchedResponse('the model refused', 2).narrations,
  ['', '']
);
check('rewrite: caption tail is condensed', tightenVisionLine('Anran endures the beating, revealing his fear in a shocked expression.'), 'Anran endures the beating.');
check('rewrite: a two-word remainder is refused', tightenVisionLine("Anran's struggle is highlighted by his vulnerable expression."), "Anran's struggle is highlighted by his vulnerable expression.");
check('rewrite: meaningful line is untouched', tightenVisionLine('He grabs the collar and lifts the bully off his feet.'), 'He grabs the collar and lifts the bully off his feet.');

// Full lint runs name policy + case + subject persistence.
const linted = lintScriptLines(
  [
    { id: 0, narration: 'our boy stands in the rain. our boy does not move.', characters: [] },
    { id: 1, narration: 'our boy swings the bat.', characters: [] }
  ],
  {
    revealIndex: new Map(),
    protagonistNames: [],
    protagonistHandles: ['our boy'],
    castNames: []
  }
);
check('doctor: repeated subject collapses to he', linted.lines[1].narration.startsWith('He '), true);

// A role handle repeated across continuous scenes also collapses to "He".
const bossLint = lintScriptLines(
  [
    { id: 0, narration: 'The boss confronts him.', characters: [] },
    { id: 1, narration: 'The boss questions him.', characters: [] }
  ],
  {
    revealIndex: new Map(),
    protagonistNames: [],
    protagonistHandles: ['our boy'],
    castNames: []
  }
);
check('doctor: repeated role handle collapses', bossLint.lines[1].narration, 'He questions him.');

// A stray article left behind by a name swap must not reach the voice track.
const articleLint = lintScriptLines(
  [{ id: 0, narration: 'The Protagonist grimaces at the hit.', characters: [] }],
  {
    revealIndex: new Map([['Protagonist', null]]),
    protagonistNames: ['Protagonist'],
    protagonistHandles: ['our boy'],
    castNames: ['Protagonist']
  }
);
check('doctor: article before a handle is cleaned', /^He /.test(articleLint.lines[0].narration), true);

// A panel with one side character must use one label for that man.
check('doctor: drifting side label is canonicalised',
  canonicalizeSideSubject('Bro gets shoved toward our boy.', 'the bully'),
  'The bully gets shoved toward our boy.');
check('doctor: suited man becomes the same handle',
  canonicalizeSideSubject('The suited man apologizes after the hit.', 'the bully'),
  'The bully apologizes after the hit.');
check('doctor: matching handle is left alone',
  canonicalizeSideSubject('The bully laughs.', 'the bully'),
  'The bully laughs.');
check('doctor: mid-sentence descriptor is untouched',
  canonicalizeSideSubject('Our boy hits the suited man.', 'the bully'),
  'Our boy hits the suited man.');

const canonLint = lintScriptLines(
  [{ id: 0, narration: 'Bro gets shoved toward our boy.', characters: ['Anran', 'The Bully Leader'] }],
  {
    revealIndex: new Map(),
    protagonistNames: ['Anran'],
    protagonistHandles: ['our boy'],
    castNames: ['Anran', 'The Bully Leader'],
    characterHandles: new Map([['The Bully Leader', 'the bully']])
  }
);
check('doctor: lint canonicalises against panel cast', canonLint.lines[0].narration, 'The bully gets shoved toward him.');

// --- pronunciation / TTS spoken form --------------------------------------

const seeded = seedPronunciations(['Taehyun', 'Kal', 'Hana']);
check('tts: Korean name respelled', seeded.Taehyun, 'Tay-hyun');
check('tts: short name untouched', seeded.Kal, undefined);
check('tts: short name untouched (2)', seeded.Hana, undefined);
check('tts: display name is voiced as respelling', toSpokenText('Taehyun blocks the punch.', seeded), 'Tay-hyun blocks the punch.');
check('tts: caps name normalised', toSpokenText('TAEHYUN BLOCKS THE PUNCH.', { Taehyun: 'Tay-hyun' }), 'Tay-hyun blocks the punch.');
check('tts: interjection sentence dropped', toSpokenText('Hahaha! He blocks the punch.'), 'He blocks the punch.');
check('tts: standalone interjection dropped', toSpokenText('What?! He blocks the punch...'), 'He blocks the punch.');
check('tts: punctuation collapsed', toSpokenText('He stops. She gasps!!'), 'He stops. She gasps!');

// --- free junk guards: SFX, signage, status labels ---------------------------
check('sfx: WH-WHAT is not dialogue', isSfxOnlyText('WH-WHAT?!'), true);
check('sfx: HAHAHA is not dialogue', isSfxOnlyText('HAHAHA!!'), true);
check('sfx: SHING is not dialogue', isSfxOnlyText('SHING'), true);
check('sfx: NOD is not dialogue', isSfxOnlyText('NOD'), true);
check('sfx: a real question is dialogue', isSfxOnlyText('Why are you doing this?'), false);
check('sign: slash location card is signage', isSignageText('WAL-MART / JIANGNAN CITY'), true);
check('sign: shopfront is signage', isSignageText('OPEN 24 HOURS'), true);
check('sign: a question is not signage', isSignageText('Why are you late?'), false);
check('sign: a plea is not signage', isSignageText('Please help me'), false);
check('dialogue: SFX is not spoken', isSpokenDialogue('SHING'), false);
check('dialogue: signage is not spoken', isSpokenDialogue('WAL-MART / JIANGNAN CITY'), false);
check('dialogue: a real line is spoken', isSpokenDialogue('I will kill you'), true);
check('score: SFX panel is texture, not dialogue',
  scorePanelValue({ ocrText: 'HAHAHA!!', visualDescription: 'a dark room' }) <
  scorePanelValue({ ocrText: 'Why are you doing this?', visualDescription: 'a dark room' }), true);
check('label: the unawakened is a status', isRoleLabel('The Unawakened'), true);
check('label: the smirking guy is a status', isRoleLabel('the smirking guy'), true);
check('label: a real name is not a status', isRoleLabel('Taehyun'), false);

// Slang handles from the old prompt must never reach the voice track.
check('slang: our boy becomes he', auditNarrationNames('Our boy walks in.', [], 'he').narration, 'He walks in.');
check('slang: object position becomes him', auditNarrationNames('The bully shoves our boy.', [], 'he').narration, 'The bully shoves him.');
check('slang: possessive becomes his', auditNarrationNames("Our boy's grip tightens.", [], 'he').narration, 'His grip tightens.');
check('slang: quoted dialogue is left alone', auditNarrationNames('"Bro, wait," he says.', [], 'he').narration, '"Bro, wait," he says.');

// --- chapter stock-phrase cap ----------------------------------------------
const stockCapped = capChapterStockPhrases([
  'Little did he know, the gate was already open.',
  'Suddenly, the gate slammed shut.',
  'Suddenly, the lights died.',
  'He was, to his surprise, still alive.',
  'The blade fell, to his surprise, and stopped.',
  'He ran. Suddenly.'
]);
check('stock: first use of a phrase survives', stockCapped[0], 'Little did he know, the gate was already open.');
check('stock: first use of another phrase survives', stockCapped[1], 'Suddenly, the gate slammed shut.');
check('stock: second use of the same phrase is cut', stockCapped[2], 'The lights died.');
check('stock: parenthetical use survives once', stockCapped[3], 'He was, to his surprise, still alive.');
check('stock: parenthetical second use keeps the sentence', stockCapped[4], 'The blade fell and stopped.');
check('stock: a line that was only filler stays silent', stockCapped[5], 'He ran.');
const cappedWarn: string[] = [];
capChapterStockPhrases(['He paused. Suddenly.', 'Then, suddenly, he ran.'], (i, label) => cappedWarn.push(`${i}:${label}`));
check('stock: trimming is reported once', cappedWarn.join(','), '1:suddenly');

// --- misc -------------------------------------------------------------------
check('tone: dark from genre', buildToneDirective('auto', 'Dark revenge drama').includes('Gallows texture'), true);
check('tone: forced serious', buildToneDirective('serious', 'Comedy').includes('Almost no jokes'), true);
check('tone: no slang tag instruction', buildToneDirective('edgy').includes('NEVER append a slang tag'), true);
check('beat: reveal', classifyBeat({ ocrText: 'The truth is he is your brother' }), 'reveal');
check('beat: action', classifyBeat({ visualDescription: 'he punches the wall' }), 'action');
check('beat: reaction', classifyBeat({ visualDescription: 'a quiet classroom' }), 'reaction');

// --- broken narration: a clause is not a caption ----------------------------
check('broken: gerund caption', isBrokenNarration('Holding a staff.'), true);
check('broken: participle opener', isBrokenNarration('Flying monster horde.'), true);
check('broken: preposition fragment', isBrokenNarration('Of a martyr with excellent physical fitness.'), true);
check('broken: as-clause', isBrokenNarration('As Zhou extends his hand and green power pours out.'), true);
check('broken: conjunction plus bare verb', isBrokenNarration('And wonder what class he will awaken.'), true);
check('broken: conjunction plus a bare action verb', isBrokenNarration('And drives a spiked staff into his face.'), true);
check('broken: name plus participle', isBrokenNarration('Lu Renjia lying on the ground with a bruised face.'), true);
check('broken: no finite verb', isBrokenNarration('A long staff ready to strike.'), true);
check('broken: two-word line', isBrokenNarration('Emerging from darkness.'), true);
check('broken: unquoted dialogue', isBrokenNarration('He cuts in with you guys are just jealous of his good looks.'), true);
check('broken: a complete beat is kept', isBrokenNarration('Zhou discovers the object has changed his ability.'), false);
check('broken: ordinary past tense is kept', isBrokenNarration('Decades ago the world suddenly underwent a strange transformation.'), false);
check('broken: a lone trailing lowercase letter is a cut-off word', isBrokenNarration('The figure scowls and dismisses t.'), true);
check('broken: a capitalised letter code is kept', isBrokenNarration('The students follow him to class A.'), false);
check('broken: a complete line ending in a pronoun is kept', isBrokenNarration('The figure scowls and dismisses them.'), false);
check('broken: a name plus finite verb is kept', isBrokenNarration("A bearded man reads Fang Zhou's file and finds him listed as an orphan."), false);
check('broken: a noun phrase with a trailing participle is a caption', isBrokenNarration('A legendary crown handing Zhou a lifeline no one else offers.'), true);
check('broken: a conjunction joined to a bare noun phrase is a caption', isBrokenNarration('And red spiky shoulder pads, looking exactly like a bad decision made visible.'), true);
check('broken: a transcribed scream is not narration', isBrokenNarration('Fang Zhou raises his hands with fingers spread, the figure falls backward screaming aaaah?.'), true);
check('broken: a conjunction plus a real clause is kept', isBrokenNarration('But Fang Zhou refuses to kneel.'), false);
check('broken: a conjunction plus a pronoun clause is kept', isBrokenNarration('So this guy is my avatar in the undead world.'), false);
check('broken: a noun phrase with a state participle is a caption', isBrokenNarration('A fate directly tied to their future.'), true);
check('broken: an adverb followed by a bare verb has no subject', isBrokenNarration('Then decides the numbers do not matter.'), true);
check('broken: an adverb followed by a noun is kept', isBrokenNarration('Then darkness falls over the courtyard.'), false);
check('broken: an adverb plus a dangling participle is a fragment', isBrokenNarration('Clearly amused that the dark thing answers his call without argument.'), true);
check('broken: an adverb plus a full clause is kept', isBrokenNarration('Clearly the system answered him at once.'), false);
check('broken: a trailing place phrase is a fragment', isBrokenNarration('And humanity has entered the Mythical Era. Down in a ruined city.'), true);
check('broken: a trailing place phrase with a clause is kept', isBrokenNarration('He enters the hall. Inside the room, the lights flicker.'), false);
check('broken: a possessive noun plus a participle is a caption', isBrokenNarration('Their hearts set on.'), true);
check('broken: a bare plural subject plus an adjective is a fragment', isBrokenNarration('Eyes shut tight.'), true);
check('broken: a possessive noun plus a state participle is a caption', isBrokenNarration('Its sharp teeth bared as the dark ranks wait for a sign.'), true);
check('broken: a noun plus a participle is a caption', isBrokenNarration('Power rolling off him like a storm trapped in a school uniform.'), true);
check('broken: a dropped word after a preposition is caught', isBrokenNarration('The blow hurls him backward with a shriek of and his head snaps back.'), true);
check('broken: an adverb plus a gaze verb has no subject', isBrokenNarration('Then stares with a furrowed brow and narrowed eye.'), true);
check('broken: an adverb plus a verb and a particle has no subject', isBrokenNarration('Then holds up a glowing yellow rectangle and calls it different.'), true);
check('broken: an adverb plus a verb and a participle has no subject', isBrokenNarration('Then crouches clutching his head as a figure watches.'), true);
check('broken: an adverb plus a plural subject is kept', isBrokenNarration('Then guards rush in.'), false);
check('broken: an adverb plus a numeral subject is kept', isBrokenNarration('Then three students stand together.'), false);
check('broken: a With-absolute with no main clause is a fragment', isBrokenNarration('With red cracked patterns dark armor, and a red cape.'), true);
check('broken: a With-absolute with a main clause is kept', isBrokenNarration('With a roar, he charges.'), false);
check('broken: And plus be has no subject', isBrokenNarration('And be summoned in reality.'), true);
check('broken: a subject plus a participle list is a caption', isBrokenNarration('Fang Zhou screaming, fleeing, being thrown back.'), true);
check('broken: a participle list with a real clause is kept', isBrokenNarration('He is screaming, fleeing, and being thrown back.'), false);
check('broken: a state adjective before a while clause is a caption', isBrokenNarration('His dark coat and turtleneck visible while he focuses on a skeletal figure.'), true);
check('broken: a state adjective with a place phrase is a caption', isBrokenNarration('The green energy lines still visible around his body as he closes the distance.'), true);
check('broken: a verb with an object complement is kept', isBrokenNarration('He keeps his eyes open as the crowd watches.'), false);
check('broken: a state adjective plus an and-participle is a caption', isBrokenNarration("The blonde man's white shirt torn and blood splattering from his head as green energy lines swirl around a clenched."), true);
check('broken: a bare verb opener has no subject', isBrokenNarration('Stands firm while the blond figure crashes into the grass, his arrogance shattered.'), true);
check('broken: a subject with the same verb is kept', isBrokenNarration('The blond figure stands firm while the crowd watches.'), false);
check('broken: a relative clause ending on a transitive verb is truncated', isBrokenNarration('The skeleton sends him flying in a massive impact that leaves.'), true);
check('broken: a relative clause with an intransitive verb is kept', isBrokenNarration('He explains the rule that matters.'), false);
check('repair: a bracketed alias is dropped', repairParentheticalAlias('The blond figure (the blonde student) is knocked out in a single punch.'), 'The blond figure is knocked out in a single punch.');
check('analysis: an exposition sentence is analysis voice', detectAnalysisVoice('An exposition introduces the invasion of malicious ghosts and the arrival of the Mythical Era.'), true);
check('analysis: ordinary narration is not analysis voice', detectAnalysisVoice('She explains the rules of the undead world.'), false);
check('broken: And plus an auxiliary has no subject', isBrokenNarration('And is thrown back.'), true);
check('broken: a subject with still and a participle has no verb', isBrokenNarration('Fang Zhou still standing upright, arms at sides.'), true);
check('broken: a subject with still and an auxiliary is kept', isBrokenNarration('Fang Zhou is still standing upright.'), false);
check('broken: a body part with a bare participle is an absolute', isBrokenNarration('Skeletal Avatar head turned to the side.'), true);
check('broken: a subject with its own verb is kept', isBrokenNarration('Fang Zhou turned away from the crowd.'), false);
check('broken: a truncated as clause ending on a creature noun is caught', isBrokenNarration('Zhou raises his arm amid swirling dark green energy as a horde of skeletal warriors.'), true);
check('broken: a complete as clause is kept', isBrokenNarration('Zhou raises his arm as a horde of skeletons charges.'), false);
check('analysis: an unfolding-situation caption is analysis voice', detectAnalysisVoice('Onlookers react to the unfolding situation at the school.'), true);
check('analysis: a fate framing is analysis voice', detectAnalysisVoice('And his future destiny waits on the glowing platform.'), true);
check('analysis: a transition sentence is analysis voice', detectAnalysisVoice('The solemn transition leaves the necromancer exposed.'), true);
check('analysis: an ordinary transition verb is narration', detectAnalysisVoice('Zhou transitions into a sprint.'), false);
check('instruction: a quest card is not narration', isInstructionLine('Fight against malicious ghosts and monsters on blue star, carving out a living space for humanity.'), true);
check('instruction: the same word as a noun subject is narration', isInstructionLine('Fight breaks out across the courtyard.'), false);
check('instruction: a subject-led line is narration', isInstructionLine('Fang Zhou fights against the horde.'), false);
check('broken: a possessive plus participle with a place tail is a caption', isBrokenNarration('Its green hand crackling with power.'), true);
check('broken: a possessive plus participle with a real clause is a caption too', isBrokenNarration('His red eyes blazing as he charges.'), true);
check('broken: the same clause with an auxiliary is kept', isBrokenNarration('His red eyes are blazing as he charges.'), false);
check('broken: an adjective hung on an infinitive is a fragment', isBrokenNarration('Ready to prove that looks do not excuse power.'), true);
check('broken: an adverbial adjective with a subject is kept', isBrokenNarration('Eager to prove himself, Fang Zhou steps forward.'), false);
check('broken: a capitalised pronoun mid-sentence is a splice', isBrokenNarration('Green energy swirls around Fang Zhou as the system declares He grips a black spiky object.'), true);
check('broken: a normal sentence with "his" is kept', isBrokenNarration('Fang Zhou tells him the truth about his class.'), false);
check('broken: a possessive participle hung on "as" is a caption', isBrokenNarration('His eyes turning red as the power locks.'), true);
check('broken: the same clause with an auxiliary is kept', isBrokenNarration('His eyes are turning red as the power locks.'), false);
check('broken: a naming phrase in place of a predicate is a caption', isBrokenNarration('The skeleton avatar his strongest summon as it looms behind him.'), true);
check('broken: a possessive object after a subject is kept', isBrokenNarration('Fang Zhou raises his strongest summon.'), false);
check('broken: a two-upgrade status row is a card', isBrokenNarration('And the words advance in rank increase strength!'), true);
check('broken: one progression phrase in a sentence is kept', isBrokenNarration('His stats increase as the level rises.'), false);
check('broken: a relative clause stranded on a particle is caught', isBrokenNarration('Zhou does not blink because he already knows what he woke up.'), true);
check('analysis: a "genius or a mistake" verdict is analysis voice', detectAnalysisVoice('That bought him an army which is either genius or a grave mistake.'), true);
check('analysis: an ordinary judgement is narration', detectAnalysisVoice('He answers to no one, which makes him dangerous.'), false);
check('repair: a doubled determiner after injured is fixed', repairNarrationText('The figure crowd gathers around the injured the figure.'), 'The figure crowd gathers around the injured figure.');
check('sentences: a two-sentence line splits cleanly', splitNarrationSentences('He runs forward. Glowing eyes, leaning forward.'), ['He runs forward.', 'Glowing eyes, leaning forward.']);
check('staging: a school setting inventory is a caption', isStagingLine('Three men in a school setting, with one man being held by two others.'), true);
check('staging: an environment inventory is a caption', isStagingLine('Shadowy environment shows green glowing elements and a character in profile facing left as a warning states undead creatures are.'), true);
check('staging: an action line with a person is kept', isStagingLine('Fang Zhou clenches his fist while confronting another figure.'), false);
check('broken: a conjunction plus a short noun phrase is a fragment', isBrokenNarration('And a tattered cape.'), true);
check('broken: a partitive subject plus a participle is a fragment', isBrokenNarration('One of them cutting off mid-sentence with a startled sound.'), true);
check('broken: a scenery noun phrase with a while clause is a caption', isBrokenNarration('Rocky landscape while a skeletal figure faces a monster in the dark.'), true);
check('broken: a while clause after a real clause is kept', isBrokenNarration('The sky burns while the demon laughs.'), false);
check('broken: a truncated while clause ending on a name is caught', isBrokenNarration('students hope to awaken their desired classes while Fang Zhou.'), true);
check('broken: a name missing its possessive before energy is caught', isBrokenNarration('Fang Zhou magical energy swirls around his chest.'), true);
check('broken: a possessive name before energy is kept', isBrokenNarration("Fang Zhou's magical energy swirls around his chest."), false);
check('broken: a colour subject with an energy verb is kept', isBrokenNarration('Green energy swirls around his chest.'), false);
check('broken: an ordinary possessive clause is kept', isBrokenNarration('His eyes glow pink-red behind the grey collar.'), false);
check('broken: power as a subject with a verb is kept', isBrokenNarration('Power surges through the courtyard.'), false);
check('broken: an adverb plus a base verb has no subject', isBrokenNarration('Really become a strong hunter.'), true);
check('broken: an adverb plus a noun subject is kept', isBrokenNarration('Really the whole hall goes quiet.'), false);
check('broken: a verbless while clause with an appositive is dangling', isBrokenNarration('Defeated monsters burn on the dungeon floor in magenta fire while the last creature, a pale monster with blade-like arms.'), true);
check('broken: a while clause with a base-form verb is kept', isBrokenNarration('The hunters hold the line while the guards drag her away.'), false);
check('broken: a plain while clause with an s-verb is kept', isBrokenNarration('The monster reels backward while the hunters surround it.'), false);
check('broken: a bare verb opener with amid has no subject', isBrokenNarration('Stands amid blue energy.'), true);
check('broken: a bare verb opener with a possessive has no subject', isBrokenNarration('Extends his hand toward the light, and calls out that he wants the weapon.'), true);
check('broken: a subject plus extends is kept', isBrokenNarration('Yol extends his hand toward the light.'), false);
check('audit: a rank part is not an invented person',
  auditNarrationNames('The system ranks it Apprentice-Low Tier.', ['Fang Zhou'], 'Fang Zhou', ['Low']).narration,
  'The system ranks it Apprentice-Low Tier.');
check('audit: skeletal is setting vocabulary, not a name',
  auditNarrationNames('A skeletal figure guards the gate.', ['Fang Zhou'], 'Fang Zhou', ['Skeletal']).narration,
  'A skeletal figure guards the gate.');

// --- beat fallback narration ------------------------------------------------
check('beatline: lead becomes the name', beatEventToNarration('the lead discovers the object has changed his ability', 'Zhou'), 'Zhou discovers the object has changed his ability.');
check('beatline: protagonist becomes the name', beatEventToNarration('the protagonist is ambushed on the way home', 'Zhou'), 'Zhou is ambushed on the way home.');
check('beatline: unknown lead becomes he', beatEventToNarration('the hero awakens a worthless class', ''), 'He awakens a worthless class.');
check('beatline: no placeholder is left behind', beatEventToNarration('the hero awakens a worthless class', 'Zhou').includes('hero'), false);
check('beatline: terminal punctuation is added', beatEventToNarration('the lead wins the duel', 'Zhou'), 'Zhou wins the duel.');
check('beatline: plural present verb is not mistaken for a fragment', beatEventToNarration('the protagonist and his rival clash in the courtyard', 'Zhou'), 'Zhou and his rival clash in the courtyard.');
check('beatline: a caption-shaped event is rejected', beatEventToNarration('the lead', 'Zhou'), '');
check('beatline: a transcribed scream is dropped', beatEventToNarration('the lead falls backward screaming aaaah?', 'Zhou'), 'Zhou falls backward screaming.');
check('beatline: an em-dash costume inventory is rejected', beatEventToNarration('the avatar confirms itself — a cracked skull with blue flame eyes', 'Zhou'), '');
check('beatline: a frame-description event is rejected', beatEventToNarration('the lead stands in a green-lit space with energy around his chest and a circular device at his waist', 'Zhou'), '');
check('beatline: an aggregate subject can still be a development', beatEventToNarration('the lead hears the crowd laugh', 'Zhou'), 'Zhou hears the crowd laugh.');
check('beatline: an all-caps speech bubble is not narration', beatEventToNarration('EIGHTEEN YEARS FOR THIS SYSTEM, HOW COULD I WASTE SUCH A GREAT OPPORTUNITY TO GET STRONGER', 'Zhou'), '');

// --- beat rescue: a failed write becomes beats, not captions -----------------
const rescueBeats: StoryBeatPlan = {
  beats: [
    { beatId: 1, panels: [0, 1], purpose: 'setup', event: 'the lead wakes in a strange new world', importance: 5, mustInclude: false },
    { beatId: 2, panels: [2, 3], purpose: 'escalation', event: 'the lead discovers the object has changed his ability', importance: 8, mustInclude: true },
    { beatId: 3, panels: [6, 7], purpose: 'revelation', event: 'the lead sees the truth', importance: 6, mustInclude: false }
  ],
  mustIncludePanels: [2, 3]
};
const rescuedScenes = [
  { panelIndex: 0, narration: 'Person looking upward at a large monster.' },
  { panelIndex: 1, narration: 'Fighting monsters with weapons.' },
  { panelIndex: 2, narration: 'None.' },
  { panelIndex: 3, narration: 'Skeleton Avatar appearing.' },
  { panelIndex: 4, narration: 'The system acknowledges his request.' },
  { panelIndex: 5, narration: '' },
  { panelIndex: 6, narration: 'Decades ago the world suddenly underwent a strange transformation.' },
  { panelIndex: 7, narration: 'Sweeping motion across the frame.' }
];
const rescuedSilent = new Set<number>();
const rescueStats = rescueNarrationWithBeats({
  scenes: rescuedScenes,
  groundedByPanel: new Map([[5, 'Decades ago the world suddenly underwent a strange transformation.']]),
  silentPanels: rescuedSilent,
  storyBeats: rescueBeats,
  lead: 'Zhou'
});
check('rescue: caption beat is replaced by the verified event', rescuedScenes[0].narration, 'Zhou wakes in a strange new world.');
check('rescue: the rest of the beat is held silent', rescuedScenes[1].narration, '');
check('rescue: junk caption is replaced by the verified event', rescuedScenes[2].narration, 'Zhou discovers the object has changed his ability.');
check('rescue: a caption inside the beat is cleared', rescuedScenes[3].narration, '');
check('rescue: a clean line outside the beats is untouched', rescuedScenes[4].narration, 'The system acknowledges his request.');
check('rescue: the printed setup is restored on a silent panel', rescuedScenes[5].narration, 'Decades ago the world suddenly underwent a strange transformation.');
check('rescue: a printed setup inside a beat is kept', rescuedScenes[6].narration, 'Decades ago the world suddenly underwent a strange transformation.');
check('rescue: the beat around a setup card still narrates its own panel', rescuedScenes[7].narration, 'Zhou sees the truth.');
check('rescue: silent panels are recorded', Array.from(rescuedSilent).sort((a, b) => a - b), [1, 3]);
check('rescue: setup restores are counted', rescueStats.setupRestored, 1);
check('rescue: beats are counted', rescueStats.beatLines, 3);
check('rescue: the plan is the fallback source', rescueStats.unitSource, 'beats');
check('rescue: planned units are counted', rescueStats.units, 3);
check('rescue: replaced captions are counted', rescueStats.beatCleared, 2);

// The OCR on the scene itself is a valid setup source: Stage-1 does not always
// carry the legend into its grounded line, and the card must still be voiced.
const ocrSetupScenes = [
  {
    panelIndex: 0,
    narration: 'A caption box floats over a ruined city.',
    ocrText: 'MALICIOUS GHOSTS INVADED THE WORLD, AND HUMANITY ENTERED THE— [MYTHICAL ERA]'
  },
  { panelIndex: 1, narration: 'Zhou walks into the hall.' }
];
const ocrSetupSilent = new Set<number>();
const ocrSetupStats = rescueNarrationWithBeats({
  scenes: ocrSetupScenes,
  groundedByPanel: new Map(),
  silentPanels: ocrSetupSilent,
  lead: 'Zhou'
});
check(
  'rescue: the page OCR restores the setup over a caption',
  ocrSetupScenes[0].narration,
  'Malicious ghosts invaded the world, and humanity entered the mythical era.'
);
check('rescue: an OCR setup restore is counted', ocrSetupStats.setupRestored, 1);
check('rescue: a setup panel is reported as narrated', ocrSetupStats.narratedPanels, [0]);
check('rescue: a clean beat is not overwritten by the setup sweep', ocrSetupScenes[1].narration, 'Zhou walks into the hall.');

// The script path keeps OCR on `found.ocrText`, not on the candidate itself, so
// the caller passes a prepared map. It must be used even when no OCR is attached.
const mappedSetupScenes = [{ panelIndex: 3, narration: 'A caption box floats over a ruin.' }];
const mappedSetupStats = rescueNarrationWithBeats({
  scenes: mappedSetupScenes,
  groundedByPanel: new Map(),
  setupByPanel: new Map([[3, 'Malicious ghosts invaded the world, and humanity entered the mythical era.']]),
  silentPanels: new Set<number>(),
  lead: 'Zhou'
});
check(
  'rescue: a prepared setup map restores the card',
  mappedSetupScenes[0].narration,
  'Malicious ghosts invaded the world, and humanity entered the mythical era.'
);
check('rescue: a mapped setup restore is counted', mappedSetupStats.setupRestored, 1);

// A setup card inside an event's span is its own narrated moment; the event line
// must not erase it and it must not swallow the event line.
const spanSetupScenes = [
  { panelIndex: 0, narration: 'The sky burns.' },
  { panelIndex: 1, narration: 'A caption box floats over the ruin.' },
  { panelIndex: 2, narration: 'Monsters fill the street.' }
];
const spanSetupStats = rescueNarrationWithBeats({
  scenes: spanSetupScenes,
  groundedByPanel: new Map(),
  setupByPanel: new Map([[1, 'Malicious ghosts invaded the world, and humanity entered the mythical era.']]),
  silentPanels: new Set<number>(),
  events: [
    {
      eventId: 1,
      panelRange: [0, 2],
      event: 'the lead awakens in a ruined world',
      characters: [],
      claims: [{ claim: 'monsters invade', evidenceType: 'observed', panelRefs: [0] }],
      confidence: 0.9,
      confirmed: true
    }
  ],
  lead: 'Zhou'
});
check(
  'rescue: the setup card keeps its own line inside an event span',
  spanSetupScenes[1].narration,
  'Malicious ghosts invaded the world, and humanity entered the mythical era.'
);
check(
  'rescue: the event still lands around the setup card',
  spanSetupScenes[0].narration,
  'Zhou awakens in a ruined world.'
);
check('rescue: the span setup is counted', spanSetupStats.setupRestored, 1);

// A coarse timeline must not turn the chapter into a slideshow: a spare clean
// line, far enough from every narrated panel, fills the gap.
const gapScenes = [
  { panelIndex: 0, narration: 'The sky burns.' },
  { panelIndex: 1, narration: 'Ash falls.' },
  { panelIndex: 2, narration: 'A horn sounds.' },
  { panelIndex: 3, narration: 'Dust rises.' },
  { panelIndex: 4, narration: 'Zhou finds a strange mark on his palm.' }
];
const gapStats = rescueNarrationWithBeats({
  scenes: gapScenes,
  groundedByPanel: new Map(),
  silentPanels: new Set<number>(),
  events: [
    {
      eventId: 1,
      panelRange: [0, 1],
      event: 'the lead wakes in a ruined world',
      characters: [],
      claims: [{ claim: 'wakes', evidenceType: 'observed', panelRefs: [0] }],
      confidence: 0.9,
      confirmed: true
    },
    {
      eventId: 2,
      panelRange: [2, 4],
      event: 'the lead hears the horn',
      characters: [],
      claims: [{ claim: 'hears the horn', evidenceType: 'observed', panelRefs: [2] }],
      confidence: 0.9,
      confirmed: true
    }
  ],
  lead: 'Zhou'
});
check('rescue: a far clean line fills a gap in a coarse timeline', gapScenes[4].narration, 'Zhou finds a strange mark on his palm.');
check('rescue: gap filling does not touch a panel beside an event line', gapScenes[3].narration, '');
check('rescue: the event lines still land first', gapScenes[0].narration, 'Zhou wakes in a ruined world.');
check('rescue: only events are counted as beats', gapStats.beatLines, 2);

// A failed write leaves the Stage-1 vision line on every panel. A line that was
// never rewritten is a caption, not narration, and is held silent.
const sweepScenes = [
  { panelIndex: 0, narration: 'Fang Zhou is releasing energy.' },
  { panelIndex: 1, narration: 'Zhou realizes the crowd is laughing at him.' },
  { panelIndex: 2, narration: 'The crowd points and whispers.' },
  { panelIndex: 3, narration: '' },
  { panelIndex: 4, narration: '' }
];
const sweepSilent = new Set<number>();
rescueNarrationWithBeats({
  scenes: sweepScenes,
  groundedByPanel: new Map([
    [0, 'Fang Zhou is releasing energy.'],
    [1, 'person standing with energy around his hand']
  ]),
  silentPanels: sweepSilent,
  events: [
    {
      eventId: 1,
      panelRange: [2, 3],
      event: 'the lead hears the crowd laugh',
      characters: [],
      claims: [{ claim: 'crowd laughs', evidenceType: 'observed', panelRefs: [2] }],
      confidence: 0.9,
      confirmed: true
    }
  ],
  lead: 'Zhou'
});
check('rescue: an unrewritten Stage-1 caption is held silent', sweepScenes[0].narration, '');
check('rescue: a rewritten line survives the grounded sweep', sweepScenes[1].narration, 'Zhou realizes the crowd is laughing at him.');
check('rescue: the event panel gets the event line', sweepScenes[2].narration, 'Zhou hears the crowd laugh.');

const cleanScenes = [
  { panelIndex: 0, narration: 'The system acknowledges his request.' },
  { panelIndex: 1, narration: 'Zhou leans against the lockers and waits.' }
];
const cleanSilent = new Set<number>();
const cleanStats = rescueNarrationWithBeats({
  scenes: cleanScenes,
  groundedByPanel: new Map(),
  silentPanels: cleanSilent,
  storyBeats: rescueBeats,
  lead: 'Zhou'
});
check('rescue: a clean write is left alone', cleanScenes.map((scene) => scene.narration), [
  'The system acknowledges his request.',
  'Zhou leans against the lockers and waits.'
]);
check('rescue: a clean write narrates no beats', cleanStats.beatLines, 0);
check('rescue: a clean write holds nothing silent', Array.from(cleanSilent), []);
check('rescue: clean-line gate accepts a beat', isCleanRecapLine('Zhou discovers the object has changed his ability.'), true);
check('rescue: clean-line gate rejects a caption', isCleanRecapLine('Person looking upward at a large monster.'), false);
check('rescue: clean-line gate accepts a printed setup in caps', isCleanRecapLine('MALICIOUS GHOSTS INVADED THE WORLD, AND HUMANITY ENTERED THE MYTHICAL ERA.'), true);

// --- event rescue: the verified timeline is finer than the beat plan ---------
const rescueEvents: ReconstructedEvent[] = [
  {
    eventId: 1,
    panelRange: [0, 1],
    event: 'the lead wakes in a strange new world',
    characters: [],
    claims: [{ claim: 'the lead wakes up', evidenceType: 'observed', panelRefs: [0] }],
    confidence: 0.9,
    confirmed: true
  },
  {
    eventId: 2,
    panelRange: [2, 3],
    event: 'the lead discovers the object has changed his ability',
    characters: [],
    claims: [{ claim: 'the object changed', evidenceType: 'stated', panelRefs: [2] }],
    confidence: 0.8,
    confirmed: true
  },
  {
    eventId: 3,
    panelRange: [4, 5],
    event: 'the lead accepts the trial',
    characters: [],
    claims: [{ claim: 'the lead accepts', evidenceType: 'inferred', panelRefs: [4] }],
    confidence: 0.3,
    confirmed: false
  }
];
const eventScenes = [
  { panelIndex: 0, narration: 'Person looking upward at a large monster.' },
  { panelIndex: 1, narration: 'Fighting monsters with weapons.' },
  { panelIndex: 2, narration: 'None.' },
  { panelIndex: 3, narration: 'Skeleton Avatar appearing.' },
  { panelIndex: 4, narration: 'The lead accepts the trial.' },
  { panelIndex: 5, narration: '' }
];
const eventSilent = new Set<number>();
const eventStats = rescueNarrationWithBeats({
  scenes: eventScenes,
  groundedByPanel: new Map(),
  silentPanels: eventSilent,
  storyBeats: rescueBeats,
  events: rescueEvents,
  lead: 'Zhou'
});
check('event rescue: a confirmed event becomes one line', eventScenes[0].narration, 'Zhou wakes in a strange new world.');
check('event rescue: the rest of its span is held silent', eventScenes[1].narration, '');
check('event rescue: the next event replaces a caption', eventScenes[2].narration, 'Zhou discovers the object has changed his ability.');
check('event rescue: a caption inside the event span is cleared', eventScenes[3].narration, '');
check('event rescue: an unconfirmed event is not narrated', eventScenes[4].narration, 'The lead accepts the trial.');
check('event rescue: an unconfirmed event does not clear its span', eventScenes[5].narration, '');
check('event rescue: only confirmed events are narrated', eventStats.beatLines, 2);
check('event rescue: the beat plan is not used when events exist', eventSilent.has(1) && eventSilent.has(3), true);
check('event rescue: the timeline is the source', eventStats.unitSource, 'events');
check('event rescue: confirmed units are counted', eventStats.units, 2);
check('event rescue: narrated panels are reported', eventStats.narratedPanels.sort((a, b) => a - b), [0, 2]);

// The verified timeline is rarely dense enough to cover a whole chapter, so the
// plan's beats fill the stretches no confirmed event covers — and only those.
const supplementScenes = Array.from({ length: 10 }, (_, panelIndex) => ({ panelIndex, narration: '' }));
const supplementSilent = new Set<number>();
const supplementStats = rescueNarrationWithBeats({
  scenes: supplementScenes,
  groundedByPanel: new Map(),
  silentPanels: supplementSilent,
  events: [
    {
      eventId: 1,
      panelRange: [0, 1],
      event: 'the lead wakes in a ruined world',
      characters: [],
      claims: [{ claim: 'wakes', evidenceType: 'observed', panelRefs: [0] }],
      confidence: 0.9,
      confirmed: true
    }
  ],
  storyBeats: {
    beats: [
      { beatId: 1, panels: [0, 1, 2], purpose: 'setup', event: 'the lead wakes in a ruined world', importance: 5, mustInclude: false },
      { beatId: 2, panels: [5, 6, 7], purpose: 'revelation', event: 'the lead sees the tower fall', importance: 7, mustInclude: false }
    ],
    mustIncludePanels: []
  },
  lead: 'Zhou'
});
check('event rescue: an uncovered beat adds a line', supplementScenes[5].narration, 'Zhou sees the tower fall.');
check('event rescue: an event-covered beat is never repeated', supplementScenes[1].narration, '');
check('event rescue: the event still lands first', supplementScenes[0].narration, 'Zhou wakes in a ruined world.');
check('event rescue: a supplemental beat keeps the event source', supplementStats.unitSource, 'events');
check('event rescue: only the uncovered beat is added', supplementStats.units, 2);

// The writer's own rewritten beats inside an event span keep the timeline
// narrated; a verbatim Stage-1 echo is still a caption and a line next to the
// anchor retells the same moment, so neither is kept.
const keptScenes = [
  { panelIndex: 0, narration: '' },
  { panelIndex: 1, narration: '' },
  { panelIndex: 2, narration: 'Zhou pockets the cracked medallion.' },
  { panelIndex: 3, narration: 'Fang Zhou is releasing energy.' },
  { panelIndex: 4, narration: '' },
  { panelIndex: 5, narration: '' },
  { panelIndex: 6, narration: '' },
  { panelIndex: 7, narration: '' }
];
const keptSilent = new Set<number>();
const keptStats = rescueNarrationWithBeats({
  scenes: keptScenes,
  groundedByPanel: new Map([[3, 'Fang Zhou is releasing energy.']]),
  silentPanels: keptSilent,
  events: [
    {
      eventId: 1,
      panelRange: [0, 3],
      event: 'the lead finds the cracked medallion',
      characters: [],
      claims: [{ claim: 'finds the medallion', evidenceType: 'observed', panelRefs: [2] }],
      confidence: 0.9,
      confirmed: true
    }
  ],
  lead: 'Zhou'
});
check('rescue: the event still lands on the span anchor', keptScenes[0].narration, 'Zhou finds the cracked medallion.');
check('rescue: a rewritten clean beat inside the span is kept', keptScenes[2].narration, 'Zhou pockets the cracked medallion.');
check('rescue: a verbatim Stage-1 echo inside the span is dropped', keptScenes[3].narration, '');
check('rescue: kept clean writer lines are counted', keptStats.keptLines, 1);
check('rescue: a kept beat is reported as narrated', keptStats.narratedPanels.sort((a, b) => a - b), [0, 2]);

// --- identity hygiene: registry sanitizer, token-boundary matching, safe merges
check('names: token-boundary match keeps Hana in Hana Park', castKeysMatch('Hana', 'Hana Park'), true);
check('names: token-boundary match rejects art inside party', castKeysMatch('art', 'party'), false);

const dirtyRegistry = [
  {
    id: 'char_protagonist_0', name: 'Yoo Hwayeong', shortName: 'Hwayeong', role: 'protagonist' as const,
    assigned: false, firstScene: 0, aliases: ['Yoo Hwayeong', 'Sojeong', 'Hwayeong', 'the figure']
  },
  {
    id: 'char_antagonist_2', name: '', shortName: '', role: 'antagonist' as const,
    assigned: false, firstScene: 0, aliases: ['Park Taejun'], epithet: 'the figure'
  },
  {
    id: 'char_antagonist_1', name: 'Park Taejun', shortName: 'Taejun', role: 'antagonist' as const,
    assigned: false, firstScene: 0, aliases: ['Han Sojeong'], epithet: 'the figure'
  },
  {
    id: 'char_side_3', name: '', shortName: '', role: 'side' as const,
    assigned: false, firstScene: 0, aliases: ['the gossiping classmate'], epithet: 'the gossiping classmate'
  },
  {
    id: 'char_side_4', name: 'Sojeong', shortName: 'Sojeong', role: 'side' as const,
    assigned: false, firstScene: 0, aliases: ['Sojeong'], epithet: 'the figure'
  },
  {
    id: 'char_side_5', name: 'Hwayeong', shortName: 'Hwayeong', role: 'side' as const,
    assigned: false, firstScene: 0, aliases: ['Hwayeong'], epithet: 'the figure'
  }
];
const cleanRegistry = sanitizeCharacterRegistry(dirtyRegistry);
check('registry: folds the antagonist copy into one named character',
  cleanRegistry.filter((entry) => entry.role === 'antagonist').map((entry) => entry.name),
  ['Park Taejun']);
check('registry: cross-person aliases are stripped from the lead',
  cleanRegistry.find((entry) => entry.role === 'protagonist')?.aliases,
  ['Yoo Hwayeong', 'Hwayeong']);
check('registry: rival keeps no other person name as alias',
  cleanRegistry.filter((entry) => entry.role === 'antagonist').flatMap((entry) => entry.aliases),
  ['Park Taejun', 'Taejun']);
check('registry: protagonist short-name copy is absorbed',
  cleanRegistry.filter((entry) => entry.name === 'Hwayeong').length,
  0);
check('registry: generic epithet is replaced with a neutral role noun',
  cleanRegistry.find((entry) => entry.name === 'Park Taejun')?.epithet,
  'the rival');
check('registry: side character keeps its own name',
  cleanRegistry.find((entry) => entry.name === 'Sojeong')?.epithet,
  'the bystander');
check('registry: unnamed named-by-handle character survives',
  cleanRegistry.some((entry) => entry.name === '' && entry.aliases.includes('the gossiping classmate')),
  true);
check('registry: no placeholder alias leaks through',
  cleanRegistry.flatMap((entry) => entry.aliases).includes('the figure'),
  false);

const mergeSrc = mergeCastRoster([
  { name: 'Yoo Hwayeong', role: 'protagonist', aliases: ['the figure'] },
  { name: 'Park Taejun', role: 'antagonist', aliases: ['the figure', 'Yoo Hwayeong'] },
  { name: 'Sojeong', role: 'side', aliases: ['the figure', 'Hwayeong'] },
  { name: 'Hwayeong', role: 'protagonist', aliases: ['Hwayeong'] }
]);
check('cast: different real names never merge on a shared alias',
  mergeSrc.cast.map((entry) => entry.name).sort(),
  ['Sojeong', 'Park Taejun', 'Yoo Hwayeong'].sort());
check('cast: full and short form of one person fold together',
  mergeSrc.cast.length,
  3);
check('cast: merging keeps the fuller printed name',
  mergeSrc.cast.find((entry) => entry.name === 'Yoo Hwayeong')?.aliases.includes('Hwayeong'),
  true);
check('cast: another person name is never absorbed as an alias',
  mergeSrc.cast.find((entry) => entry.name === 'Park Taejun')?.aliases || [],
  []);
check('cast: side entry does not pick up the lead name as alias',
  (mergeSrc.cast.find((entry) => entry.name === 'Sojeong')?.aliases || []).includes('Yoo Hwayeong'),
  false);

const mergedFull = mergeCastRoster([
  { name: 'Yoo Hwayeong', role: 'protagonist' },
  { name: 'Hwayeong', role: 'protagonist' }
]);
check('cast: same person full and short name fold into one entry',
  mergedFull.cast.length,
  1);

const auditReport = auditCharacterReferences([
  { narration: 'She tells the figure they are done.', scene: 0, characters: ['Sojeong'] },
  { narration: 'Sojeong waits near the harbor wall.', scene: 1, characters: ['Yoo Hwayeong'] },
  { narration: 'Hwayeong sits on the concrete steps facing the ocean.', scene: 2, characters: ['Hwayeong'] },
  { narration: 'Hwayeong sits on the concrete steps facing the ocean.', scene: 3, characters: ['Hwayeong'] },
  { narration: 'Taejun calls her name across the water.', scene: 4, characters: ['Park Taejun'], ocrText: 'Park Taejun calls out' }
], cleanRegistry);
check('audit: placeholder reference is flagged',
  auditReport.flags.some((flag) => flag.scene === 0 && flag.kind === 'character-placeholder'), true);
check('audit: naming a character not in the panel is flagged',
  auditReport.flags.some((flag) => flag.scene === 1 && flag.kind === 'name-mismatch'), true);
check('audit: a matching name in the panel is not flagged as mismatch',
  auditReport.flags.some((flag) => flag.scene === 2 && flag.kind === 'name-mismatch'), false);
check('audit: a repeat within five scenes is flagged',
  auditReport.flags.some((flag) => flag.scene === 3 && flag.kind === 'duplicate-line'), true);
check('audit: present supporting character is not a mismatch',
  auditReport.flags.some((flag) => flag.scene === 4 && flag.kind === 'name-mismatch'), false);

// --- shared name validity: OCR fragments and role phrases are not names ------
console.log('\n# Name validity');
check('names: Healer Zaini is repaired to the printed name', cleanPersonName('Healer Zaini'), 'Zaini');
check('names: Zaini stays a valid name', cleanPersonName('Zaini'), 'Zaini');
check('names: Young Master is not a name', cleanPersonName('Young Master'), '');
check('names: Sword Saint is a title-only label, not a birth name', isValidPersonName('Sword Saint'), false);
check('names: Young Master is still usable as an epithet/alias', cleanCastAlias('Young Master'), 'Young Master');
check('names: OCR fragment YoL is not a name', cleanPersonName('YoL'), '');
check('names: OCR fragment Yol is not a name', isValidPersonName('Yol'), false);
check('names: Strong Hunter is a role phrase, not a name', cleanPersonName('Strong Hunter'), '');
check(
  'names: real names with ordinary words survive',
  ['Zaini', 'Hana Park', 'Chairman Go', 'Kim Jae-min', 'Jay', 'Mo', 'Fang Zhou'].map((name) => cleanPersonName(name)),
  ['Zaini', 'Hana Park', 'Chairman Go', 'Kim Jae-min', 'Jay', 'Mo', 'Fang Zhou']
);
check('names: Healer Zaini alias is stripped to the printed name', cleanCastAlias('Healer Zaini'), 'Zaini');
check('names: Strong Hunter alias is dropped', cleanCastAlias('Strong Hunter'), '');
check('names: YoL alias is dropped', cleanCastAlias('YoL'), '');
check('names: a descriptive epithet stays an alias', cleanCastAlias('the horned white-haired entity'), 'the horned white-haired entity');

const ocrRegistry = sanitizeCharacterRegistry([
  {
    id: 'char_protagonist_0', name: 'YoL', shortName: 'YoL', role: 'protagonist' as const,
    assigned: false, firstScene: 0, aliases: ['YoL']
  },
  {
    id: 'char_side_1', name: 'Zaini', shortName: 'Zaini', role: 'side' as const,
    assigned: false, firstScene: 0, aliases: ['Healer Zaini', 'Zaini'], epithet: 'the healer'
  },
  {
    id: 'char_antagonist_2', name: 'Strong Hunter', shortName: 'Strong Hunter', role: 'antagonist' as const,
    assigned: false, firstScene: 0, aliases: ['Strong Hunter']
  }
]);
check('registry: OCR fragment names are dropped', ocrRegistry.some((entry) => /yol|strong hunter/i.test(entry.name)), false);
check('registry: the real name survives', ocrRegistry.find((entry) => entry.name === 'Zaini')?.aliases, ['Zaini']);
check('registry: title+name alias does not leak', ocrRegistry.flatMap((entry) => entry.aliases).includes('Healer Zaini'), false);

const ocrMerged = mergeCastRoster([
  { name: 'YoL', role: 'protagonist', aliases: ['YoL'] },
  { name: 'Healer Zaini', role: 'side', aliases: ['Healer Zaini'] },
  { name: 'Strong Hunter', role: 'antagonist', aliases: ['Strong Hunter'] }
]);
check('cast merge: only the real printed name survives', ocrMerged.cast.map((entry) => entry.name).filter(Boolean), ['Zaini']);
check(
  'cast merge: OCR fragments never become aliases',
  ocrMerged.cast.flatMap((entry) => entry.aliases || []).some((alias) => /yol|strong|healer/i.test(alias)),
  false
);

// --- deterministic cleanup / grounded fallback regressions ------------------
console.log('\n# Deterministic cleanup');
check(
  'cleanup: multiple-panels inventory is staging, not narration',
  isStagingLine(
    'Multiple panels showing fallen individuals in uniform on a floor, with one figure holding a large weapon amidst bloodstains.'
  ),
  true
);
check(
  'cleanup: split-panels inventory is staging, not narration',
  isStagingLine('Split panels show the hunter standing over fallen bodies.'),
  true
);
const artCaptionPanel = buildGroundedPanelNarration(
  {
    ocrText: 'REALLY BECOME A STRONG HUNTER',
    visualDescription:
      'Multiple panels showing fallen individuals in uniform on a floor, with one figure holding a large weapon amidst bloodstains.',
    narration: '',
    actionRead: { action: 'holding weapon while standing among fallen bodies' },
    characters: []
  },
  trim26
);
check('cleanup: an art caption is not forced into narration', artCaptionPanel, '');

const noCastQuote = buildGroundedPanelNarration(
  {
    ocrText: "WELL, THERE'S NO CHANCE TO DO IT ALONE!",
    visualDescription: 'A crowd stands before a board.',
    characters: []
  },
  trim26
);
check(
  'grounded: printed dialogue with no cast is reported as A voice',
  noCastQuote,
  `A voice says, "Well, there's no chance to do it alone!"`
);

const noCastMultiQuote = buildGroundedPanelNarration(
  {
    ocrText: 'LAST ONE LEFT!\nKILL IT!',
    visualDescription: 'Monster cornered in the arena.',
    characters: []
  },
  trim26
);
check(
  'grounded: multi-sentence printed dialogue is kept whole',
  noCastMultiQuote,
  'A voice says, "Last one left! Kill it!"'
);
check(
  'cleanup: multi-sentence quoted printed line passes the gate',
  isCleanRecapLineForGate('A voice says, "Last one left! Kill it!"', true),
  true
);

const oddGerundPanel = buildGroundedPanelNarration(
  {
    ocrText: 'DUNGEON LEVEL: NORMAL CAPACITY: 10 PERSONS OTHERS: UNKNOWN',
    visualDescription: 'A glowing blue portal fills a stone chamber.',
    actionRead: { action: 'glowing portal emitting light' },
    characters: []
  },
  trim26
);
check('cleanup: an art gerund is not forced into "Someone is glowing portal"', oddGerundPanel, '');

const cleanedBadLine = cleanPanelNarration({
  narration: 'Extends his hand toward the light, and calls out that he wants the weapon.',
  printedVoice: false,
  found: {
    ocrText: '',
    visualDescription: 'The monster’s head explodes in blood and debris.',
    actionRead: { action: 'head bursting apart in an explosion of blood and debris' },
    characters: []
  },
  trim: trim26
});
check('cleanup: a broken line with no usable evidence is held silent', cleanedBadLine.narration, '');
check('cleanup: held-silent line reports its source', cleanedBadLine.source, 'silent');

const cleanedQuote = cleanPanelNarration({
  narration: 'The headband wearer shouts that they need to tie the monster first.',
  printedVoice: false,
  found: {
    ocrText: 'WE NEED TO TIE HIM FIRST!',
    visualDescription: 'A hunter points at the monster.',
    characters: []
  },
  trim: trim26
});
check(
  'cleanup: a bad line is rebuilt from printed dialogue',
  cleanedQuote.narration,
  'A voice says, "We need to tie him first!"'
);
check('cleanup: a quoted replacement is marked printed voice', cleanedQuote.printedVoice, true);
check(
  'cleanup: a quoted replacement passes the gate',
  isCleanRecapLineForGate(cleanedQuote.narration, cleanedQuote.printedVoice),
  true
);
check('cleanup: quoted report detection', isQuotedPrintedLine(cleanedQuote.narration), true);

const cleanedGeneric = cleanPanelNarration({
  narration: 'And the hunter comments on the weapon.',
  printedVoice: false,
  found: { ocrText: '', visualDescription: 'A hunter looks at a blade.', characters: [] },
  trim: trim26
});
check('cleanup: a generic report line is dropped without evidence', cleanedGeneric.narration, '');

const cleanedSilent = cleanPanelNarration({
  narration: '',
  printedVoice: false,
  found: {
    ocrText: 'WE NEED TO TIE HIM FIRST!',
    visualDescription: 'A hunter points at the monster.',
    characters: []
  },
  trim: trim26
});
check(
  'cleanup: a silent panel with printed evidence is voiced',
  cleanedSilent.narration,
  'A voice says, "We need to tie him first!"'
);
check('cleanup: filled printed panel is marked printed voice', cleanedSilent.printedVoice, true);

const cleanedKept = cleanPanelNarration({
  narration: 'Zhou shatters the stone gate.',
  printedVoice: false,
  found: { ocrText: '', visualDescription: 'Zhou punches the gate.', characters: ['Zhou'] },
  trim: trim26
});
check('cleanup: a clean line is kept unchanged', cleanedKept.narration, 'Zhou shatters the stone gate.');
check('cleanup: kept line reports kept source', cleanedKept.source, 'kept');

const cleanedRepeat = cleanPanelNarration({
  narration: 'Zhou shatters the stone gate.',
  printedVoice: false,
  recent: ['Zhou shatters the stone gate.'],
  found: { ocrText: '', visualDescription: 'Zhou punches the gate.', characters: ['Zhou'] },
  trim: trim26
});
check('cleanup: a repeated line is not voiced twice', cleanedRepeat.narration, '');

check(
  'cleanup: generic report helper catches comments on',
  isGenericReportLine('And the hunter comments on the weapon.'),
  true
);
check(
  'cleanup: generic report helper keeps a real statement',
  isGenericReportLine('The hunter says the blade is cursed.'),
  false
);

// --- hook selection ---------------------------------------------------------
console.log('\n# Hook selection');
check(
  'hook: first narrated scene leads when the opening frame is silent',
  pickRecapHook(
    [
      { narration: '' },
      { narration: 'Zhou draws a blade in the ruined courtyard.' },
      { narration: 'The guild hall falls silent.' }
    ],
    'A meta synopsis about the recap pipeline.'
  ),
  'Zhou draws a blade in the ruined courtyard.'
);
check(
  'hook: pipeline meta synopsis is never returned as the hook',
  pickRecapHook(
    [{ narration: '' }],
    'The chapter of Manga Recap is read panel by panel below; the synopsis pass did not return a usable description.'
  ),
  ''
);
check(
  'hook: clean synopsis is the fallback when no scene is narrated',
  pickRecapHook([{ narration: '' }], 'A failed hunter wakes with a system that lets him grow stronger.'),
  'A failed hunter wakes with a system that lets him grow stronger.'
);
check(
  'hook: meta synopsis detector rejects the baseline meta hook',
  isMetaSynopsisText(
    'The chapter of Manga Recap is read panel by panel below; the synopsis pass did not return a usable description.'
  ),
  true
);
check(
  'hook: meta synopsis detector keeps a real synopsis',
  isMetaSynopsisText('A failed hunter wakes with a system that lets him grow stronger.'),
  false
);

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);

