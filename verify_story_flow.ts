/**
 * Treatment-first narration harness.
 *
 * These tests prove the three things the old caption writer could not do:
 *   1. read the chapter as a story (treatment + scenes + causal chain),
 *   2. plan narration that covers every panel without describing each frame,
 *   3. split a story paragraph across panels without losing or truncating it.
 *
 * Run with: npx tsx verify_story_flow.ts  (or npm run verify:story)
 */
import {
  analyzeChapterTreatment,
  buildPanelNarration,
  canonicalizeScenes,
  completeSentencePrefix,
  dedupePlannedSegments,
  distributeParagraph,
  enforceConcreteOpening,
  enforceFaithfulOpening,
  openingExpositionLine,
  fallbackParagraph,
  groundSegmentStory,
  isNarrationRepeat,
  isGarbledOcr,
  looksLikePanelDescription,
  mergeDuplicateBeats,
  neutralizeMisattributedSpeaker,
  planNarration,
  reconcileSceneDialogue,
  replaceLeadLabel,
  scrubParagraph,
  splitForPanels,
  splitSentences,
  uniqueSummary,
  writeSegments,
  type ChapterTreatment,
  type NarrationSegment
} from './src/server/storyTreatment.js';
import { editChapter, type EditorPanel } from './src/server/storyEditor.js';
import { condenseSummary } from './src/server/storyMemory.js';
import { resolveSeriesIdentity } from './src/server/geminiService.js';
import type { LLMChatFn } from './src/server/aiCharacterLearner.js';

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` -> got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`}`);
};

// --- Narration gate: frame captions must never ship as story narration ---
console.log('\n# Narration gate');
check(
  'gate rejects a close-up description',
  looksLikePanelDescription(
    'A close-up of a brick building under a blue sky as a printed line declares the school a microcosm of society.'
  ),
  true
);
check(
  'gate rejects a caption dump',
  looksLikePanelDescription(
    'A red can strikes Kal as a man in a dark suit claims his hand slipped, while another man looks down, and a clenched fist dominates the foreground, as three figures walk away.'
  ),
  true
);
check(
  'gate accepts story narration',
  looksLikePanelDescription(
    "The bully leader cuts off Kal's hope with a high kick that sends him into the lockers. Kal does not beg, because begging would confirm the threat is real."
  ),
  false
);
check(
  'gate rejects a short close-up line',
  looksLikePanelDescription('A close-up catches him sweating, distressed, as formally dressed men advance.'),
  true
);
check(
  'gate rejects a foreground line',
  looksLikePanelDescription('A clenched fist lingers in the foreground as the group walks away.'),
  true
);
check(
  'gate rejects on-screen text',
  looksLikePanelDescription('Text reads the moment a red can arcs through the air and strikes him.'),
  true
);
check(
  'gate rejects a graphic card',
  looksLikePanelDescription('A graphic card slams onto the screen: A VICIOUS DOG.'),
  true
);
check(
  'gate allows the phrase family background',
  looksLikePanelDescription('He carries the weight of his family background into the hallway.'),
  false
);
check(
  'gate allows a phone screen in the story',
  looksLikePanelDescription('His phone screen lights up with the photo the bully plans to post.'),
  false
);
check(
  'gate rejects a screen that speaks',
  looksLikePanelDescription('The screen declares that Kal has won the tournament.'),
  true
);
check(
  'gate rejects spotlight staging',
  looksLikePanelDescription(
    'A spotlight reveals a protector and a shadowed youth. The protector stands beside a younger figure, both bathed in light.'
  ),
  true
);
check(
  'gate allows an in-world camera fact',
  looksLikePanelDescription('The Guardian drags Kal into an alley with no security cameras.'),
  false
);
check(
  'gate rejects camera direction',
  looksLikePanelDescription('The camera pans across the alley as Kal runs.'),
  true
);
check(
  'gate rejects tableau staging',
  looksLikePanelDescription('A third suit perches on a locker, the scene a tableau of absolute power.'),
  true
);
check(
  'garbled OCR is hidden from the story',
  isGarbledOcr('I TRIED BEFORE WHEN S STAR WAS HEARD IS THE OF THE GROUP.'),
  true
);
check(
  'clean OCR survives',
  isGarbledOcr("IF ANYONE BULLIES YOU, HIT THEM BACK HARD! I'LL TAKE CARE OF ALL THE CONSEQUENCES!"),
  false
);
// Short failed reads carry no usable line, and voicing them reads as broken
// narration ("S up in panic."). They are hidden like any other garbled OCR.
check('garbled OCR: a lone leading letter is a failed read', isGarbledOcr('S up in panic.'), true);
check('garbled OCR: a merged caps token is a failed read', isGarbledOcr('YESI.'), true);
check('garbled OCR: a stray brace is a failed read', isGarbledOcr('CEREMONY BeGINS{.'), true);
check('garbled OCR keeps a real one-word shout', isGarbledOcr('DAMN!'), false);
// Token-level slips inside otherwise readable lines are still failed reads;
// they used to survive because the sentence had enough real words.
check('garbled OCR: a merged word in a clean line is a failed read', isGarbledOcr('SEE, CONGERATLLA TIONS.'), true);
check('garbled OCR: a vowel-less token is a failed read', isGarbledOcr('YOL MLST BATTLE.'), true);
check('garbled OCR: a known misspelling is a failed read', isGarbledOcr('THE PREFFERED PATH.'), true);
check('garbled OCR keeps real words that look unusual', isGarbledOcr('HIS STRENGTH AND INSTINCT CATCH THE SUBURBS OF LLOYD.'), false);
// The vision pass turns a frame into a bare shot description. These are not
// beats and must never reach the narration gate.
check(
  'gate rejects a bare participial fragment',
  looksLikePanelDescription('Raising a sword overhead.'),
  true
);
check(
  'gate rejects a scene-caption fragment',
  looksLikePanelDescription('Looking up in shock at a giant clawed arm covered in eyes.'),
  true
);
check(
  'gate rejects a name-plus-participle caption',
  looksLikePanelDescription('Fang Zhou walking forward past a crowd.'),
  true
);
check(
  'gate rejects a "Then ..." stage direction',
  looksLikePanelDescription('Then flee through rubble and smoke.'),
  true
);
check(
  'gate keeps a complete sentence that opens on an -ing word',
  looksLikePanelDescription('Looking back, he realised the hallway had gone quiet.'),
  false
);
// Exact failures from a real chapter: ambient "As ..." subordinate clauses,
// bare prepositional phrases and a dangling "while a ..." tail.
check(
  'gate rejects an ambient As-clause',
  looksLikePanelDescription('As energy sparks around him.'),
  true
);
check(
  'gate rejects a bare prepositional fragment',
  looksLikePanelDescription('On its surface.'),
  true
);
check(
  'gate rejects a dangling while-tail',
  looksLikePanelDescription(
    'A colossal entity covered in glowing red eyes descends over the city skyscrapers while a young dark-haired man.'
  ),
  true
);
check(
  'gate rejects a wide establishing shot',
  looksLikePanelDescription(
    'Horned and skeletal monsters loom over fleeing civilians in the ruined streets as a young man in a green track jacket runs.'
  ),
  true
);
check(
  'gate rejects a setting-inventory shot with a crowd',
  looksLikePanelDescription(
    'A square stone platform glows with concentric yellow runic circles as the student crowd gathers on the athletic field.'
  ),
  true
);
check(
  'gate keeps a clean visual action sentence',
  looksLikePanelDescription('A soldier drags a wounded prisoner through the mud.'),
  false
);
check(
  'gate keeps a real As-clause with a main clause',
  looksLikePanelDescription('As the sun set, the crowd fell silent.'),
  false
);
// OCR of an all-caps caption with sprinkled lowercase letters is not dialogue.
check(
  'garbled OCR: mixed-case caps caption is a failed read',
  isGarbledOcr('SUCh AN iNtenSe REACTIONI.'),
  true
);
check(
  'garbled OCR: a clean all-caps shout survives',
  isGarbledOcr('NO WAY HE REALLY DID THAT!'),
  false
);
check(
  'scrub drops a staging clause but keeps the action',
  /tableau|perched on/.test(
    scrubParagraph('The entourage watches while the Young Master stands over him, a third suit perched on a locker, the scene a tableau of power.')
  ),
  false
);
check(
  'scrub keeps the action before a staging clause',
  /stands over him/.test(
    scrubParagraph('The entourage watches while the Young Master stands over him, a third suit perched on a locker, the scene a tableau of power.')
  ),
  true
);
// Comic-art motion lines are a drawing, not an event. Cut the clause, keep the
// fall that the lines were decorating.
const motionLineScrubbed = scrubParagraph(
  'His backpack slams the turf with a heavy thud, the impact lines radiating outward like a punctuation mark, the brown fabric absorbing the force.'
);
check('scrub drops comic motion-line staging', /impact lines|motion lines/i.test(motionLineScrubbed), false);
check('scrub keeps the fall around the motion lines', /backpack slams the turf/i.test(motionLineScrubbed), true);
// "The narrative snaps to..." is an edit announcement, not a beat.
const metaSnap = scrubParagraph(
  'The Red Jacket Figure freezes. The narrative snaps to the heir leaning against a corridor wall, a smirk curling his lips.'
);
check('scrub drops a meta "narrative snaps to" transition', /narrative snaps/i.test(metaSnap), false);
check('scrub keeps the beat before the meta transition', /Red Jacket Figure freezes/i.test(metaSnap), true);
// "(the lead)" is a planning tag. A writer can turn it into "the battered
// lead"; that must resolve to the cast's protagonist, not reach the audience.
const leadLabelCast = [{ name: 'Kal', role: 'protagonist' }];
check(
  'planning label "the battered lead" becomes the protagonist name',
  replaceLeadLabel('The battered lead lifts his head.', leadLabelCast),
  'Kal lifts his head.'
);
check(
  'scrub drops an invented payback promise',
  /make them pay/.test(
    scrubParagraph('He refuses to let the campus become a hunting ground. Tonight he will make them pay.')
  ),
  false
);
check(
  'summary dedupe removes repeated windows',
  uniqueSummary([
    'Kal is bullied at school. The bullies target him daily.',
    'Kal is bullied at school. The bullies target him daily.'
  ]),
  'Kal is bullied at school. The bullies target him daily.'
);
const longArc = Array.from({ length: 40 }, (_, index) => `Event ${index} changes the state of the story.`).join(' ');
const condensedArc = condenseSummary(longArc, 240);
check('condensed memory keeps the opening', condensedArc.startsWith('Event 0'), true);
check('condensed memory keeps the ending', condensedArc.includes('Event 39'), true);
check('condensed memory respects the budget', condensedArc.length <= 240, true);

const sameSeries = resolveSeriesIdentity({
  providedKey: 'bad-business',
  seriesTitle: 'Bad Business'
});
check('slug key survives a different display title', sameSeries.seriesKey, 'bad-business');
check('same series carries its memory', sameSeries.carryMemory, true);
const newSeries = resolveSeriesIdentity({
  providedKey: 'new-manhwa',
  seriesTitle: 'New Manhwa'
});
check('new slug uses its own key', newSeries.seriesKey, 'new-manhwa');
check('a provided key is authoritative', newSeries.carryMemory, true);
const genericKey = resolveSeriesIdentity({ seriesTitle: 'Manga Recap' });
check('generic title is not an identity', genericKey.seriesKey, 'series');
check('generic title resets memory', genericKey.carryMemory, false);
const chapterKey = resolveSeriesIdentity({
  providedKey: 'chapter 12',
  seriesTitle: 'Bad Business'
});
check('chapter-only key is not an identity', chapterKey.carryMemory, false);
check(
  'scrub removes quoted printed OCR',
  scrubParagraph("Kal falls, the printed 'UGH-' escaping him.").includes('UGH'),
  false
);
check(
  'scrub removes shouted OCR',
  scrubParagraph('He hears FINALLY GOT A REACTION OUT OF YOU- and stops.').includes('FINALLY'),
  false
);
check(
  'scrub drops a caption sentence',
  scrubParagraph('Caption frames school as a microcosm. Kal walks away.').includes('Caption'),
  false
);
check(
  'scrub rewrites a graphic into its meaning',
  /graphic/i.test(scrubParagraph('A warning graphic declares his brother is a vicious dog.')),
  false
);
const titleScrubbed = scrubParagraph(
  'The title slams onto the screen: My Brother Is a Vicious Dog. Before the words fade, the Young Master kicks him into the lockers.'
);
check('scrub drops the title-card sentence', /title|screen|words fade/i.test(titleScrubbed), false);
check('scrub keeps the action after the title card', /kicks him into the lockers/i.test(titleScrubbed), true);
const settingScrubbed = scrubParagraph(
  'Kal concedes he always avoids the bully. The setting is an empty alley with no one nearby. The enforcer promises to beat him half to death.'
);
check('scrub drops a stage-note setting', /the setting/i.test(settingScrubbed), false);
check('scrub keeps the threat after the setting', /half to death/i.test(settingScrubbed), true);
const cutScrubbed = scrubParagraph(
  'Kal ducks into the alley. The scene cuts to the motorcycle idling at the curb, its rider watching.'
);
check('scrub drops the cut announcement', /scene cuts? to/i.test(cutScrubbed), false);
check('scrub keeps the beat after the cut', /motorcycle idling/i.test(cutScrubbed), true);
const casedScrubbed = scrubParagraph(
  'The man watches with feigned concern. a promise to meet at the usual spot during PE. i should keep moving.'
);
check(
  'scrub capitalises a lowercase sentence start',
  /(?:^|\.\s+)A promise to meet/.test(casedScrubbed),
  true
);
check(
  'scrub capitalises the pronoun I',
  casedScrubbed.includes('I should keep moving'),
  true
);
const leadLabelScrubbed = scrubParagraph(
  'The victim of abuse (the lead) stands in the hallway while the tormentor laughs.'
);
check('scrub drops the planning label "(the lead)"', /\(the lead\)/i.test(leadLabelScrubbed), false);
check('scrub keeps the narration around the label', /tormentor laughs/i.test(leadLabelScrubbed), true);
const danglingDash = scrubParagraph(
  'He keeps moving, jaw tight, telling himself they never dare go too far on campus grounds as long as he —'
);
check('scrub drops a dangling subordinator tail', /as long as he/i.test(danglingDash), false);
check('scrub leaves a complete sentence after the tail', /campus grounds\.$/.test(danglingDash), true);
const danglingWhile = scrubParagraph('A cold thought declares he can be rid of this scum, while.');
check('scrub drops a bare trailing conjunction', /,\s*while\.?$/.test(danglingWhile), false);
const embeddedCut = scrubParagraph(
  "The words hang as the scene cuts: the Sadistic Heir's identical features, same hair, same tie."
);
check('scrub drops an embedded cut announcement', /scene cuts/i.test(embeddedCut), false);
check('scrub keeps the beat after the embedded cut', /identical features/i.test(embeddedCut), true);
const completeSubordinate = scrubParagraph('He waits as she leaves.');
check(
  'scrub keeps a complete subordinate clause',
  /as she leaves/.test(completeSubordinate),
  true
);
// "Then to the gate..." is a stage-direction fragment with no subject. It must
// become a real location sentence, not be narrated as a cut.
const thenToFragment = scrubParagraph(
  'The guardian gives his advice. Then to the university gate at sunset where a driver announces that the master will dine at home tonight.'
);
check('scrub drops the "Then to" stage direction', /\bThen to\b/i.test(thenToFragment), false);
check('scrub keeps the gate beat', /university gate/i.test(thenToFragment), true);
check('scrub gives the gate fragment a subject-bearing opening', /\bAt the university gate\b/.test(thenToFragment), true);
// An empty dash placeholder is not a pause the audience can hear.
const emptyDash = scrubParagraph('Kal comes to rest in an alley. The cry — — echoes unanswered.');
check('scrub collapses an empty dash placeholder', /—\s*—/.test(emptyDash), false);
check('scrub keeps the line after the empty dash', /echoes unanswered/i.test(emptyDash), true);
check(
  'repeat detects a paraphrased beat',
  isNarrationRepeat(
    'The Young Master raises a hand, smirking, and says his hand slipped, asking if Kal is okay.',
    'The Young Master turns, feigning concern, and repeats that his hand slipped and hit Kal, asking if he is okay before walking away.'
  ),
  true
);
check(
  'repeat ignores a sentence that shares only a name',
  isNarrationRepeat(
    'Kal walks the hallway, refusing every circle.',
    'Kal feels the sting, the public humiliation, and the trap closing around him.'
  ),
  false
);
check('repeat ignores short lines', isNarrationRepeat('Kal runs.', 'Kal falls.'), false);

const panels: EditorPanel[] = [
  { index: 0, visual: 'a school hallway, lockers on both sides', ocr: '', characters: [] },
  { index: 1, visual: 'a tall student shoves a smaller boy into a locker', ocr: 'Move.', characters: [] },
  { index: 2, visual: 'the smaller boy hits the metal and drops his bag', ocr: '', characters: [] },
  { index: 3, visual: 'the smaller boy stands up, fist clenched', ocr: 'That all you got?', characters: [] },
  { index: 4, visual: 'he throws a punch, the tall student staggers', ocr: '', characters: [] },
  { index: 5, visual: 'the hallway goes silent, students watch', ocr: '', characters: [] }
];

const treatmentJson = JSON.stringify({
  cast: [
    { name: 'Jay', role: 'protagonist', epithet: '', appearance: 'small, dark hair, school uniform', aliases: [] },
    { name: '', role: 'antagonist', epithet: 'the bully', appearance: 'tall, broad shoulders', aliases: [] }
  ],
  sceneContract: { goal: 'survive the hallway', obstacle: 'the bully', stake: 'his pride' },
  summary: 'Jay is cornered in the hallway by a bully who has done this before. The shove is meant to make him small, and for a second it works. Then Jay gets up, and the punch he throws changes who is afraid. The hallway goes quiet because everyone has just seen the bully lose.',
  premise: 'A boy stops being a victim in one punch.',
  protagonist: 'Jay',
  setting: 'a school hallway',
  causalChain: [
    'The bully shoves Jay, so Jay hits the locker.',
    'Jay gets up instead of staying down, so the bully has to answer for the shove.',
    'Jay lands the punch, so the hallway turns silent.'
  ],
  stateChanges: [
    'Jay was the target, now he is the threat.',
    'The bully was in control, now he is exposed.'
  ],
  openQuestions: ['What does the bully do next?'],
  scenes: [
    {
      panels: [0, 1, 2],
      location: 'school hallway',
      pov: 'Jay',
      goal: 'get through the hallway',
      obstacle: 'the bully',
      turn: 'the shove puts Jay on the floor',
      outcome: 'Jay is down and the bully is in control',
      emotion: 'humiliation',
      questionOpened: 'Will Jay stay down?',
      questionClosed: '',
      dialogue: [{ speaker: 'the bully', addressee: 'Jay', line: 'Move.', intent: 'threat', subtext: 'He wants an excuse.' }]
    },
    {
      panels: [3, 4, 5],
      location: 'school hallway',
      pov: 'Jay',
      goal: 'answer the shove',
      obstacle: 'fear and the watching crowd',
      turn: 'Jay throws the first real punch',
      outcome: 'the bully staggers and the hallway goes silent',
      emotion: 'defiance',
      questionOpened: 'What does the bully do next?',
      questionClosed: 'Will Jay stay down?',
      dialogue: [{ speaker: 'Jay', addressee: 'the bully', line: 'That all you got?', intent: 'taunt', subtext: 'He is done being afraid.' }]
    }
  ],
  promise: 'A boy stops being a victim in one punch.',
  location: 'a school hallway',
  openThreads: ['What does the bully do next?']
});

const planJson = JSON.stringify({
  segments: [
    {
      panels: [0, 1, 2],
      job: 'hook',
      summary: 'The bully shoves Jay into a locker and leaves him on the floor.',
      requiredFacts: ['the shove', 'Jay hits the locker', 'the bully is in control'],
      emotion: 'humiliation',
      opens: 'Will Jay stay down?',
      closes: '',
      targetWords: 54
    },
    {
      panels: [3, 4, 5],
      job: 'payoff',
      summary: 'Jay gets up, throws a punch, and the hallway goes silent.',
      requiredFacts: ['Jay stands up', 'the punch lands', 'the crowd goes quiet'],
      emotion: 'defiance',
      opens: 'What does the bully do next?',
      closes: 'Will Jay stay down?',
      targetWords: 54
    }
  ]
});

const paragraphsJson = JSON.stringify({
  paragraphs: [
    { id: 1, text: 'The bully shoves Jay into the locker because he wants an audience. Jay hits the metal and drops, and for a second the hallway belongs to the bigger boy. Then Jay looks up, and the bully makes the mistake of smiling.' },
    { id: 2, text: 'Jay gets up with his fist already closed. The punch lands before the smile leaves the bully\'s face, and the sound of it empties the hallway. Nobody moves. Jay is not the one who has to be afraid anymore.' }
  ]
});

const mockChat: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  if (system.includes('TREATMENT RULES')) return treatmentJson;
  if (system.includes('planning the narration')) return planJson;
  if (system.includes('narrator of a YouTube manhwa recap')) return paragraphsJson;
  if (system.includes('BEAT RULES')) {
    return JSON.stringify({
      cast: [{ name: 'Jay', role: 'protagonist', epithet: '', appearance: 'small, dark hair', aliases: [] }],
      sceneContract: { goal: 'survive the hallway', obstacle: 'the bully', stake: 'his pride' },
      beats: [
        { panels: [0, 1, 2], event: 'the bully shoves Jay into a locker' },
        { panels: [3, 4, 5], event: 'Jay punches the bully and the hallway goes silent' }
      ],
      promise: 'A boy stops being a victim in one punch.',
      location: 'a school hallway',
      openThreads: []
    });
  }
  if (system.includes('continuity director')) return JSON.stringify({ beats: [] });
  if (system.includes('writing the narration')) {
    return JSON.stringify({ lines: ['The bully shoves Jay into a locker.', 'Jay punches back and the hallway goes silent.'] });
  }
  return '{}';
};

console.log('\n# Treatment analysis');
const analysis = await analyzeChapterTreatment(mockChat, {
  panels,
  roster: [],
  chapterTitle: 'Chapter 1',
  seriesTitle: 'Bad Business',
  synopsis: 'A boy is cornered at school.',
  chapterPayoff: 'Jay stops being a victim.'
});
check('treatment is returned', !!analysis, true);
check('treatment has two scenes', analysis?.treatment.scenes.length, 2);
check('treatment keeps the causal chain', analysis?.treatment.causalChain.length, 3);
check('treatment keeps the cast', analysis?.cast.length, 2);
check('treatment keeps the scene contract', analysis?.sceneContract?.goal, 'survive the hallway');
check('treatment keeps the open thread', analysis?.openThreads[0], 'What does the bully do next?');

const treatment: ChapterTreatment = analysis!.treatment;

// --- Deterministic fallback: no transcript, no run-on facts ---
console.log('\n# Fallback paragraph');
const fallbackSegment: NarrationSegment = {
  id: 90,
  job: 'turn',
  panels: [0, 1],
  summary: 'The bully shoves Jay into the lockers.',
  requiredFacts: [
    'Jay wants to stay uninvolved',
    'the bully says: "My hand slipped and hit you. Are you okay?"'
  ],
  targetWords: 60
};
const fallbackText = fallbackParagraph(fallbackSegment, treatment);
check('fallback drops the dialogue fact', /says:/i.test(fallbackText), false);
check('fallback drops the printed line', fallbackText.includes('hand slipped'), false);
check('fallback punctuates every sentence', splitSentences(fallbackText).every((sentence) => /[.!?]$/.test(sentence)), true);
check('fallback has no filler bridge', /keeps moving from there/i.test(fallbackText), false);
check('fallback keeps the beat', fallbackText.includes('shoves Jay into the lockers'), true);

const stagingSegment: NarrationSegment = {
  id: 91,
  job: 'context',
  panels: [0],
  summary: 'The narration establishes the school as a microcosm and introduces Jay.',
  requiredFacts: [
    'Caption frames school as a microcosm of society',
    "A warning graphic declares Jay's brother is a vicious dog",
    'Jay wants to be left alone'
  ],
  targetWords: 60
};
const stagingText = fallbackParagraph(stagingSegment, treatment);
check('fallback drops meta narration', /the narration/i.test(stagingText), false);
check('fallback drops caption and graphic staging', /caption|graphic/i.test(stagingText), false);
check('fallback keeps the clean fact', stagingText.includes('left alone'), true);

// "No security cameras" is a plot fact, not a camera direction. Losing it cut a
// threat beat down to one clause, so the fallback shipped 12 words.
const cameraSegment: NarrationSegment = {
  id: 92,
  job: 'escalation',
  panels: [0],
  summary: 'A guardian drags Jay into a secluded alley with no security cameras and threatens to beat him half to death.',
  requiredFacts: ['The Guardian drags Jay to a secluded alley with no security cameras.'],
  targetWords: 64
};
const cameraText = fallbackParagraph(cameraSegment, treatment);
check('fallback keeps an in-world camera fact', /no security cameras/i.test(cameraText), true);
check('fallback does not collapse the camera beat', cameraText.split(/\s+/).filter(Boolean).length >= 20, true);

console.log('\n# Narration plan coverage');
const planned = await planNarration(mockChat, {
  panels,
  treatment,
  cast: [],
  chapterTitle: 'Chapter 1'
});
check('plan returns both segments', planned.length, 2);
check('plan covers the first panel', planned[0].panels[0], 0);
check('plan covers the last panel', planned[planned.length - 1].panels.slice(-1)[0], 5);
check('plan marks the opening as a hook', planned[0].job, 'hook');
check('plan marks the ending as a cliffhanger or payoff', ['payoff', 'cliffhanger'].includes(planned[planned.length - 1].job), true);

const dirtyPlanner: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  if (system.includes('planning the narration')) {
    return JSON.stringify({
      segments: [{
        panels: [0, 1, 2],
        job: 'hook',
        summary: 'The narration establishes the school as a microcosm.',
        requiredFacts: ['Caption frames school as a microcosm', 'Jay walks into the hallway'],
        targetWords: 60
      }]
    });
  }
  return '{}';
};
const dirtyPlan = await planNarration(dirtyPlanner, { panels, treatment, cast: [] });
check('planner summary drops meta narration', /the narration/i.test(dirtyPlan[0].summary), false);
check('planner facts drop caption staging', dirtyPlan[0].requiredFacts.some((fact) => /caption/i.test(fact)), false);
check('planner keeps the clean fact', dirtyPlan[0].requiredFacts.some((fact) => /Jay walks/i.test(fact)), true);

const stagingPlanner: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  if (system.includes('planning the narration')) {
    return JSON.stringify({
      segments: [{
        panels: [0, 1, 2],
        job: 'hook',
        summary: 'Jay walks into the hallway.',
        requiredFacts: [
          'Two figures stand in a spotlight, suggesting a secret alliance.',
          'Jay walks into the hallway'
        ],
        targetWords: 60
      }]
    });
  }
  return '{}';
};
const stagingPlan = await planNarration(stagingPlanner, { panels, treatment, cast: [] });
check('planner drops a staging fact', stagingPlan[0].requiredFacts.some((fact) => /spotlight/i.test(fact)), false);
check('planner keeps the story fact beside it', stagingPlan[0].requiredFacts.some((fact) => /Jay walks/i.test(fact)), true);

// A model can put a later panel's quoted threat into an earlier summary, then
// repeat the same beat in the next segment. Plan-time dedupe must strip the
// quote and keep the later segment focused on its own new content.
const duplicatePlanner: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  if (system.includes('planning the narration')) {
    return JSON.stringify({
      segments: [
        {
          panels: [0, 1, 2],
          job: 'escalation',
          summary: 'The bully forces a cigarette into Jay\'s mouth and boasts: "My dad is on the board."',
          requiredFacts: [
            'The bully forces a cigarette into Jay\'s mouth',
            'The bully boasts his dad is on the board'
          ],
          targetWords: 60
        },
        {
          panels: [3, 4, 5],
          job: 'escalation',
          summary: 'The bully forces a cigarette into Jay\'s mouth and threatens to kill him.',
          requiredFacts: [
            'The bully forces a cigarette into Jay\'s mouth',
            'The bully threatens to kill him'
          ],
          targetWords: 60
        }
      ]
    });
  }
  return '{}';
};
const dedupedPlan = await planNarration(duplicatePlanner, { panels, treatment, cast: [] });
check('planner summary has no pasted quote', /["“]/.test(dedupedPlan[0].summary), false);
check('duplicate beats merge into one plan segment', dedupedPlan.length, 1);
check('merged plan keeps the new threat fact', dedupedPlan[0].requiredFacts.some((fact) => /threatens to kill/i.test(fact)), true);
check(
  'merged plan keeps only one cigarette fact',
  dedupedPlan[0].requiredFacts.filter((fact) => /cigarette/i.test(fact)).length,
  1
);
check('merged plan covers both original spans', dedupedPlan[0].panels, [0, 1, 2, 3, 4, 5]);

const manualDedupe = dedupePlannedSegments([
  {
    id: 1,
    job: 'escalation',
    panels: [0, 1],
    summary: 'The bully shoves Jay into the lockers.',
    requiredFacts: ['The bully shoves Jay into the lockers'],
    targetWords: 45
  },
  {
    id: 2,
    job: 'escalation',
    panels: [2, 3],
    summary: 'The bully shoves Jay into the lockers again.',
    requiredFacts: ['The bully shoves Jay into the lockers', 'Jay drops his bag'],
    targetWords: 45
  }
]);
check('planned segments keep their panel spans after dedupe', manualDedupe.map((segment) => segment.panels), [[0, 1], [2, 3]]);
check('planned dedupe drops the repeated fact', manualDedupe[1].requiredFacts.length, 1);
check('planned dedupe keeps the new fact', /bag/i.test(manualDedupe[1].requiredFacts[0]), true);

// One beat forced across a panel boundary gets the same summary twice. The
// merge must keep every panel but give the writer one paragraph, not two.
const duplicateBeats = mergeDuplicateBeats([
  {
    id: 1,
    job: 'escalation',
    panels: [0, 1, 2, 3],
    summary: 'The bully forces a cigarette into Jay\'s mouth and threatens to kill him.',
    requiredFacts: ['The bully forces a cigarette into Jay\'s mouth', 'The bully threatens to kill him'],
    targetWords: 64
  },
  {
    id: 2,
    job: 'escalation',
    panels: [4, 5, 6, 7],
    summary: 'The bully forces a cigarette into Jay\'s mouth and threatens to kill him.',
    requiredFacts: ['The bully forces a cigarette into Jay\'s mouth', 'Jay coughs blood'],
    targetWords: 64
  }
]);
check('duplicate beats merge into one paragraph', duplicateBeats.length, 1);
check('merged beat keeps every panel', duplicateBeats[0].panels, [0, 1, 2, 3, 4, 5, 6, 7]);
check('merged beat keeps every unique fact', duplicateBeats[0].requiredFacts.length, 3);
check('merged beat grows its word budget', duplicateBeats[0].targetWords >= 90, true);
check(
  'distinct adjacent beats stay separate',
  mergeDuplicateBeats([
    {
      id: 1,
      job: 'context',
      panels: [0, 1],
      summary: 'Jay walks into the hallway.',
      requiredFacts: ['Jay walks into the hallway'],
      targetWords: 45
    },
    {
      id: 2,
      job: 'escalation',
      panels: [2, 3],
      summary: 'A red can strikes him in the face.',
      requiredFacts: ['A red can strikes him in the face'],
      targetWords: 45
    }
  ]).length,
  2
);

// The planner can phrase the two summaries differently while repeating the same
// long event as a fact. The shared long fact is the stronger signal.
const factDuplicateBeats = mergeDuplicateBeats([
  {
    id: 1,
    job: 'escalation',
    panels: [0, 1, 2],
    summary: 'The bully kicks Jay and grabs his hair.',
    requiredFacts: [
      'The bully reveals his father sits on the school board and threatens to kill Jay if he does not greet him next time'
    ],
    targetWords: 64
  },
  {
    id: 2,
    job: 'escalation',
    panels: [3, 4, 5],
    summary: 'The bully forces a cigarette into Jay\'s mouth.',
    requiredFacts: [
      'The bully reveals his father sits on the school board and threatens to kill Jay if he does not greet him next time',
      'The bully forces a cigarette into Jay\'s mouth'
    ],
    targetWords: 64
  }
]);
check('a long repeated fact merges the beat', factDuplicateBeats.length, 1);
check('fact merge keeps every panel', factDuplicateBeats[0].panels, [0, 1, 2, 3, 4, 5]);

// A plan can return a 16-panel beat. It is merged once, then split for the
// writer with its facts divided across the chunks. Giving both chunks the same
// facts is what made the writer narrate the beat twice.
const manyPanels: EditorPanel[] = Array.from({ length: 24 }, (_, index) => ({
  index: index + 1,
  visual: `panel ${index + 1}`,
  ocr: '',
  characters: []
}));
const oversizedPlanner: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  if (system.includes('planning the narration')) {
    return JSON.stringify({
      segments: [
        {
          panels: Array.from({ length: 16 }, (_, index) => index + 1),
          job: 'escalation',
          summary: 'The bully drags Jay through the corridor and beats him against the lockers.',
          requiredFacts: [
            'The bully kicks Jay into the lockers.',
            'The bully grabs Jay by the hair.',
            'The bully burns Jay with a cigarette.',
            'The bully boasts that his father runs the school board.'
          ],
          targetWords: 150
        },
        {
          panels: Array.from({ length: 8 }, (_, index) => index + 17),
          job: 'payoff',
          summary: 'Jay escapes onto the roof.',
          requiredFacts: ['Jay climbs the fire escape to the roof.'],
          targetWords: 100
        }
      ]
    });
  }
  return '{}';
};
const oversizedTreatment: ChapterTreatment = {
  ...treatment,
  scenes: [{
    panels: manyPanels.map((panel) => panel.index),
    turn: 'The bully drags Jay through the corridor and beats him against the lockers.',
    outcome: 'Jay escapes onto the roof.',
    dialogue: []
  }]
};
const oversizedPlan = await planNarration(oversizedPlanner, {
  panels: manyPanels,
  treatment: oversizedTreatment,
  cast: []
});
check('an oversized plan is split for the writer', oversizedPlan.every((segment) => segment.panels.length <= 8), true);
check(
  'splitting keeps every panel once',
  oversizedPlan.flatMap((segment) => segment.panels).sort((a, b) => a - b),
  Array.from({ length: 24 }, (_, index) => index + 1)
);
const splitFacts = oversizedPlan.flatMap((segment) => segment.requiredFacts);
const planFacts = [
  'The bully kicks Jay into the lockers.',
  'The bully grabs Jay by the hair.',
  'The bully burns Jay with a cigarette.',
  'The bully boasts that his father runs the school board.'
];
check('split chunks keep every plan fact once', planFacts.every((fact) => splitFacts.filter((value) => value === fact).length === 1), true);

// Two treatment windows can both claim a panel. A short flashback inserted in a
// long assault is the specific beat; the broad scene must not swallow it.
const flashbackTreatment: ChapterTreatment = {
  ...treatment,
  scenes: [
    {
      panels: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16],
      turn: 'The bully beats Jay against the lockers.',
      outcome: 'Jay is left on the floor.',
      dialogue: []
    },
    {
      panels: [8, 9],
      turn: 'A man in glasses tells Jay to hit back and promises to handle the consequences.',
      outcome: 'Jay sees a way out he never took.',
      dialogue: []
    }
  ]
};
const flashbackPlanner: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  if (system.includes('planning the narration')) {
    return JSON.stringify({
      segments: [{
        panels: Array.from({ length: 16 }, (_, index) => index + 1),
        job: 'hook',
        summary: 'The bully beats Jay.',
        requiredFacts: ['The bully beats Jay.'],
        targetWords: 150
      }]
    });
  }
  return '{}';
};
const flashbackPlan = await planNarration(flashbackPlanner, {
  panels: manyPanels,
  treatment: flashbackTreatment,
  cast: []
});
const flashbackChunk = flashbackPlan.find((segment) =>
  segment.panels.includes(8) || segment.panels.includes(9)
);
check(
  'a flashback scene is split from the surrounding assault',
  flashbackChunk?.panels.every((panel) => panel === 8 || panel === 9),
  true
);
check(
  'the flashback chunk carries its own fact',
  flashbackChunk?.requiredFacts.some((fact) => /hit back|consequences/i.test(fact)),
  true
);

// A stitched plan can end a scene on a single aftermath panel. That tail must
// not become its own 45-word segment that recaps the fight it already told.
const stitchedTreatment: ChapterTreatment = {
  ...treatment,
  scenes: [
    {
      panels: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      turn: 'The bully kicks Jay to the ground.',
      outcome: 'Jay is down.',
      dialogue: []
    },
    {
      panels: [8, 9, 10, 11, 12, 13],
      turn: 'The Guardian steps out of the shadows.',
      outcome: 'Jay faces a worse threat.',
      dialogue: []
    },
    {
      panels: [14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24],
      turn: 'A figure in a red jacket arrives.',
      outcome: 'The Guardian is driven back.',
      dialogue: []
    }
  ]
};
const stitchedPlanner: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  if (system.includes('planning the narration')) {
    return JSON.stringify({
      segments: [
        {
          panels: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
          job: 'escalation',
          summary: 'The bully kicks Jay to the ground.',
          requiredFacts: ['The bully kicks Jay to the ground.'],
          targetWords: 150
        },
        {
          panels: [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24],
          job: 'payoff',
          summary: 'The Guardian steps out, then a red-jacketed figure arrives.',
          requiredFacts: ['The Guardian steps out of the shadows.'],
          targetWords: 150
        }
      ]
    });
  }
  return '{}';
};
const stitchedPlan = await planNarration(stitchedPlanner, {
  panels: manyPanels,
  treatment: stitchedTreatment,
  cast: []
});
check('a stitched plan leaves no one-panel segment', stitchedPlan.every((segment) => segment.panels.length >= 3), true);
check(
  'the aftermath panel joins the scene before it',
  stitchedPlan.some((segment) => segment.panels.includes(10) && segment.panels.includes(9)),
  true
);

// Two plan windows on the same scene can both inherit the scene's facts. The
// final pass must not hand the same fact to two paragraphs.
const sameSceneTreatment: ChapterTreatment = {
  ...treatment,
  scenes: [{
    panels: [1, 2, 3, 4, 5, 6, 7, 8],
    turn: 'The bully kicks Jay into the lockers.',
    outcome: 'Jay is left on the floor.',
    dialogue: []
  }]
};
const sameScenePlanner: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  if (system.includes('planning the narration')) {
    return JSON.stringify({
      segments: [
        {
          panels: [1, 2, 3, 4],
          job: 'escalation',
          summary: 'The bully attacks Jay in the hallway.',
          requiredFacts: [],
          targetWords: 60
        },
        {
          panels: [5, 6, 7, 8],
          job: 'payoff',
          summary: 'Jay ends up on the floor.',
          requiredFacts: [],
          targetWords: 60
        }
      ]
    });
  }
  return '{}';
};
const sameScenePlan = await planNarration(sameScenePlanner, {
  panels: manyPanels,
  treatment: sameSceneTreatment,
  cast: []
});
const firstFacts = new Set(sameScenePlan[0]?.requiredFacts || []);
const sharedFacts = (sameScenePlan[1]?.requiredFacts || []).filter((fact) => firstFacts.has(fact));
check('the same scene fact is not given to two paragraphs', sharedFacts.length, 0);

const fallbackPlan = await planNarration(
  (async () => { throw new Error('provider down'); }) as unknown as LLMChatFn,
  { panels, treatment, cast: [] }
);
const covered = fallbackPlan.flatMap((segment) => segment.panels).sort((a, b) => a - b);
check('a failed planner still covers every panel once', covered, [0, 1, 2, 3, 4, 5]);
check('a failed planner still gives every segment facts', fallbackPlan.every((segment) => segment.requiredFacts.length > 0), true);

const gapPlan = await planNarration(
  (async () => JSON.stringify({
    segments: [
      { panels: [0, 1], job: 'hook', summary: 'The shove starts it.', requiredFacts: ['the shove'] },
      { panels: [4, 5], job: 'payoff', summary: 'The punch lands.', requiredFacts: ['the punch'] }
    ]
  })) as unknown as LLMChatFn,
  { panels, treatment, cast: [] }
);
const gapCovered = gapPlan.flatMap((segment) => segment.panels).sort((a, b) => a - b);
check('a partial plan is gap-filled, not accepted with holes', gapCovered, [0, 1, 2, 3, 4, 5]);
check('a partial plan has no duplicate panel', new Set(gapCovered).size, gapCovered.length);

// --- Scene canonicalization, dialogue reconciliation and grounding ---
console.log('\n# Scene grounding');
const splitPanels: EditorPanel[] = [
  { index: 1, visual: 'a school hallway with lockers', ocr: '', characters: [] },
  { index: 2, visual: 'a man in a suit stands over a boy', ocr: '', characters: [] },
  // Real panels between the two fragments: the split is a story gap, not a
  // missing page number.
  ...Array.from({ length: 7 }, (_, offset) => ({
    index: offset + 3,
    visual: 'a corridor passes in silence',
    ocr: '',
    characters: [] as string[]
  })),
  { index: 10, visual: 'the boy runs down a street', ocr: '', characters: [] },
  { index: 11, visual: 'the boy stops in a narrow alley', ocr: '', characters: [] },
  { index: 12, visual: 'the boy shouts at the sky', ocr: 'THIS TIME I AM RUNNING AWAY FROM YOU', characters: ['Jay'] }
];
const splitScenes = canonicalizeScenes(
  [
    {
      panels: [1, 2, 10, 11, 12],
      turn: 'Jay declares he is running away from his father and looks for a place to stay.',
      outcome: 'Jay is on his own now.',
      dialogue: [{ speaker: 'Jay', line: 'This time I am running away from you' }]
    }
  ],
  splitPanels
);
check('a split scene becomes two fragments', splitScenes.length, 2);
const earlyFragment = splitScenes.find((scene) => scene.panels.includes(2));
const lateFragment = splitScenes.find((scene) => scene.panels.includes(12));
check(
  'the fragment without the line loses the borrowed turn',
  earlyFragment?.turn,
  undefined
);
check('the fragment with the line keeps the turn', Boolean(lateFragment?.turn), true);
check('the printed line stays with the panel that carries it', lateFragment?.dialogue.length, 1);

const groundedEarly = groundSegmentStory(
  {
    id: 1,
    job: 'context',
    panels: [1, 2],
    summary: 'Jay declares he is running away from his father.',
    requiredFacts: ['Jay declares he is running away from his father.'],
    targetWords: 60
  },
  { ...treatment, scenes: splitScenes },
  splitPanels
);
check(
  'a borrowed summary is grounded off the wrong panels',
  /running away/i.test(groundedEarly.summary),
  false
);

const speakerPanels: EditorPanel[] = [
  { index: 1, visual: 'a tall student in a uniform', ocr: '', characters: ['Young Master'] },
  { index: 2, visual: 'a boy in glasses looks up', ocr: 'YOUR FAMILY COMPANY WORKS WITH MINE', characters: ['Kal'] }
];
const reconciled = reconcileSceneDialogue(
  {
    panels: [1, 2],
    turn: 'Young Master says their families are connected.',
    outcome: 'Kal stays silent.',
    dialogue: [{ speaker: 'Young Master', line: 'Your family company works with mine' }]
  },
  [
    { name: 'Young Master', role: 'antagonist', appearance: 'tall, sharp suit' },
    { name: 'Kal', role: 'protagonist', appearance: 'glasses, school uniform' }
  ],
  new Map(speakerPanels.map((panel) => [panel.index, panel])),
  'Kal'
);
check('a line is credited to the panel that carries it', reconciled.dialogue[0].speaker, 'Kal');
check('the scene turn follows the corrected speaker', /^Kal\b/.test(reconciled.turn || ''), true);

// A speaker can be labelled by the cast's epithet instead of a printed name.
// That label must still resolve, or the panel tiebreaker never runs.
const epithetPanels: EditorPanel[] = [
  {
    index: 1,
    visual: 'a disheveled student in a school uniform with glasses shouts',
    ocr: 'WHY HAS DAD BEEN SO COLD SINCE I LEFT',
    characters: ['Kal']
  }
];
const epithetReconciled = reconcileSceneDialogue(
  {
    panels: [1],
    turn: 'The Young Master rages at his father.',
    outcome: 'The Young Master vents in the alley.',
    dialogue: [{ speaker: 'the Young Master', line: 'Why has dad been so cold since I left' }]
  },
  [
    { name: 'Kal', role: 'protagonist', appearance: 'school uniform, glasses' },
    { name: '', role: 'antagonist', epithet: 'the Young Master', appearance: 'dark suit, earrings' }
  ],
  new Map(epithetPanels.map((panel) => [panel.index, panel])),
  'Kal'
);
check(
  'an epithet speaker is reconciled to the visible character',
  epithetReconciled.dialogue[0].speaker,
  'Kal'
);
check(
  'the scene turn follows an epithet correction',
  /^Kal\b/.test(epithetReconciled.turn || ''),
  true
);

const scenicOpening = enforceConcreteOpening(
  'HT University spreads like a city within a city, its brick halls humming with cliques.',
  { ...treatment, protagonist: 'Jay' },
  [{ name: 'Jay', role: 'protagonist' }]
);
check(
  'a scenic opening starts with the lead and an action',
  scenicOpening.startsWith('Jay arrives at HT University.'),
  true
);
check(
  'the scenic line is demoted, not lost',
  scenicOpening.includes('It spreads like a city within a city'),
  true
);

// A chapter can open on a printed setup page (black screen, white text). The
// writer's insistence on naming the lead must not put a character on a page
// that has nobody on it.
const legendPanels: EditorPanel[] = [
  {
    index: 0,
    visual: 'black screen with white text',
    ocr: 'DECADES AGO THE WORLD SUDDENLY UNDERWENT A STRANGE TRANSFORMATION',
    characters: []
  },
  {
    index: 1,
    visual: 'a boy wakes in a small room',
    ocr: '',
    characters: ['Jay']
  }
];
const legendSegment: NarrationSegment = {
  id: 1,
  job: 'hook',
  panels: [0, 1],
  summary: 'Jay wakes after the world changed.',
  requiredFacts: ['Jay wakes'],
  targetWords: 40
};
check(
  'the opening setup is read from the printed panel',
  openingExpositionLine(legendSegment, legendPanels),
  'Decades ago the world suddenly underwent a strange transformation.'
);

const inventedOpening = enforceFaithfulOpening(
  'Zhou starts the worst day of his life.',
  legendSegment,
  { ...treatment, protagonist: 'Zhou' },
  [{ name: 'Zhou', role: 'protagonist' }],
  legendPanels
);
check(
  'an invented lead over a printed setup is replaced by the page',
  inventedOpening.startsWith('Decades ago the world suddenly underwent a strange transformation.'),
  true
);
check('the invented lead is gone from the opening', /^Zhou\b/.test(inventedOpening), false);

const faithfulOpening = enforceFaithfulOpening(
  'Decades ago the world suddenly underwent a strange transformation. Jay wakes into it.',
  legendSegment,
  { ...treatment, protagonist: 'Jay' },
  [{ name: 'Jay', role: 'protagonist' }],
  legendPanels
);
check(
  'a faithful exposition opening is left alone',
  faithfulOpening.startsWith('Decades ago the world suddenly underwent a strange transformation.'),
  true
);
check(
  'the faithful opening keeps its following sentence',
  faithfulOpening.includes('Jay wakes into it'),
  true
);

// A world-exposition caption does not start with a time-skip opener. It is a
// printed setup all the same, and the opening must voice it instead of
// inventing a lead over a page that has nobody on it.
const worldCaptionPanels: EditorPanel[] = [
  {
    index: 0,
    visual: 'a white caption box over a ruined city',
    ocr: 'MALICIOUS GHOSTS INVADED THE WORLD, AND HUMANITY ENTERED THE 【MYTHICAL ERA】',
    characters: []
  }
];
check(
  'a world-exposition caption is read as printed setup',
  openingExpositionLine(
    { id: 1, job: 'hook', panels: [0], summary: 'The world changed.', requiredFacts: [], targetWords: 30 },
    worldCaptionPanels
  ),
  'Malicious ghosts invaded the world, and humanity entered the mythical era.'
);
check(
  'a world caption replaces an invented lead opening',
  enforceFaithfulOpening(
    'Zhou wakes into a world of monsters.',
    { id: 1, job: 'hook', panels: [0], summary: 'The world changed.', requiredFacts: [], targetWords: 30 },
    { ...treatment, protagonist: 'Zhou' },
    [{ name: 'Zhou', role: 'protagonist' }],
    worldCaptionPanels
  ).startsWith('Malicious ghosts invaded the world'),
  true
);

const transcriptPlanner: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  if (system.includes('planning the narration')) {
    return JSON.stringify({
      segments: [{
        panels: [0, 1, 2],
        job: 'hook',
        summary: 'The man offers Jay a way out.',
        requiredFacts: ['The man offers Jay a way out.', 'The man says: hit back hard'],
        targetWords: 60
      }]
    });
  }
  return '{}';
};
const transcriptPlan = await planNarration(transcriptPlanner, { panels, treatment, cast: [] });
check(
  'a transcript fact is dropped when an event fact exists',
  transcriptPlan[0].requiredFacts.some((fact) => /says:/i.test(fact)),
  false
);
check(
  'the event fact survives beside it',
  transcriptPlan[0].requiredFacts.some((fact) => /offers Jay a way out/i.test(fact)),
  true
);

// A segment whose only fact is a transcript must not keep it. The writer gets
// the printed line from PANEL EVIDENCE and the beat from SUMMARY, so feeding
// "Unknown says: Too slow-" back as a required fact only invites a paste.
const dialogueOnlyPlanner: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  if (system.includes('planning the narration')) {
    return JSON.stringify({
      segments: [{
        panels: [0, 1, 2],
        job: 'turn',
        summary: 'A voice cuts the air with a warning.',
        requiredFacts: ['Unknown says: Too slow-'],
        targetWords: 60
      }]
    });
  }
  return '{}';
};
const dialogueOnlyPlan = await planNarration(dialogueOnlyPlanner, { panels, treatment, cast: [] });
check(
  'a dialogue-only transcript fact is dropped',
  dialogueOnlyPlan[0].requiredFacts.some((fact) => /says:/i.test(fact)),
  false
);

const uncoveredTreatment: ChapterTreatment = { ...treatment, scenes: [treatment.scenes[0]] };
const uncoveredPlanner: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  if (system.includes('planning the narration')) {
    return JSON.stringify({
      segments: [
        { panels: [0, 1, 2], job: 'hook', summary: 'The shove puts Jay on the floor.', requiredFacts: ['the shove'], targetWords: 60 },
        { panels: [3, 4, 5], job: 'payoff', summary: 'Jay declares he is running away.', requiredFacts: ['Jay declares he is running away.'], targetWords: 60 }
      ]
    });
  }
  return '{}';
};
const uncoveredPlan = await planNarration(uncoveredPlanner, {
  panels,
  treatment: uncoveredTreatment,
  cast: []
});
const uncoveredSegment = uncoveredPlan.find((segment) => segment.panels.includes(3));
check(
  'an uncovered group does not inherit a borrowed summary',
  /running away/i.test(uncoveredSegment?.summary || ''),
  false
);
check(
  'an uncovered group gets an action from its own frames',
  /stands up|throws a punch|hallway/i.test(uncoveredSegment?.summary || ''),
  true
);

console.log('\n# Paragraph distribution');
check('splitSentences keeps three sentences', splitSentences('One. Two! Three?').length, 3);
const long = 'Jay gets up with his fist already closed because the shove was meant to make him small and the hallway is watching every move he makes now.';
const units = splitForPanels(long, 20);
check('a long sentence is split into panel-sized units', units.length > 1, true);
check('no panel unit exceeds the word ceiling', units.every((unit) => unit.split(/\s+/).filter(Boolean).length <= 20), true);
check('splitting keeps the story words', units.join(' ').includes('hallway'), true);

const distributed = distributeParagraph('One. Two! Three?', [0, 1, 2]);
check('three sentences land on three panels', distributed.map((entry) => entry.text), ['One.', 'Two!', 'Three?']);

// Per-sentence refs: the writer anchors each sentence to the panel that carries
// its evidence. Distribution keeps those refs, capped at the panel the sentence
// is actually voiced on.
const anchored = distributeParagraph('One. Two! Three?', [0, 1, 2], [
  { text: 'One.', panelRefs: [0] },
  { text: 'Two!', panelRefs: [1] },
  { text: 'Three?', panelRefs: [2] }
]);
check(
  'distribution carries per-sentence refs',
  anchored.map((entry) => entry.sentenceRefs?.[0]?.panelRefs),
  [[0], [1], [2]]
);
const capped = distributeParagraph('One. Two! Three?', [0, 1, 2], [
  { text: 'One.', panelRefs: [0] },
  { text: 'Two!', panelRefs: [2] },
  { text: 'Three?', panelRefs: [2] }
]);
check(
  'a sentence ref never points past the panel it is voiced on',
  capped[1].sentenceRefs?.[0]?.panelRefs,
  [1]
);
check(
  'legacy distribution has no sentence refs',
  distributed.every((entry) => entry.sentenceRefs === undefined),
  true
);

const packed = distributeParagraph(
  'One two three. Four five six. Seven eight nine. Ten eleven twelve. Thirteen fourteen fifteen. Sixteen seventeen eighteen. Nineteen twenty twenty-one. Twenty-two twenty-three twenty-four.',
  [0, 1]
);
check('more units than panels still covers both panels', packed.length, 2);
check('packed panels never exceed the word ceiling', packed.every((entry) => entry.text.split(/\s+/).filter(Boolean).length <= 20), true);

// A clause with no internal punctuation used to be sliced every 20 words, so a
// panel could end on "into a" and the cleaner punctuated the fragment. The
// safe chunker breaks at a phrase boundary and never ends on a function word.
const unpunctuated = 'Jay keeps walking down the corridor while the bully shouts behind him and the whole school turns to watch the confrontation begin because nobody has ever stood up to him before now';
const safeUnits = splitForPanels(unpunctuated, 20);
check(
  'safe split never ends on a dangling function word',
  safeUnits.every((unit) => !/\b(?:a|an|the|and|or|of|with|from|into|onto|over|under|as|while|because|that|which|who|when|than|so|yet)$/i.test(unit)),
  true
);
check('safe split keeps the final word', safeUnits.join(' ').includes('now'), true);
check('safe split keeps every unit inside the ceiling', safeUnits.every((unit) => unit.split(/\s+/).filter(Boolean).length <= 20), true);

// More units than panels must not slice a unit across the panel break.
const crowded = 'One two three four five. Six seven eight nine ten. Eleven twelve thirteen fourteen fifteen. Sixteen seventeen eighteen nineteen twenty. Twenty-one twenty-two twenty-three twenty-four twenty-five.';
const crowdedUnits = splitForPanels(crowded, 20);
const crowdedPanels = distributeParagraph(crowded, [0, 1]);
check('every unit stays whole on one panel', crowdedUnits.every((unit) => crowdedPanels.some((entry) => entry.text.includes(unit))), true);
check('distribution keeps every story word', crowdedPanels.map((entry) => entry.text).join(' ').split(/\s+/).filter(Boolean).length, crowdedUnits.join(' ').split(/\s+/).filter(Boolean).length);

console.log('\n# Segment writing');
const segments: NarrationSegment[] = [
  {
    id: 1,
    job: 'hook',
    panels: [0, 1, 2],
    summary: 'The bully shoves Jay into a locker.',
    requiredFacts: ['the shove', 'Jay hits the locker'],
    targetWords: 54
  },
  {
    id: 2,
    job: 'payoff',
    panels: [3, 4, 5],
    summary: 'Jay punches back.',
    requiredFacts: ['Jay stands up', 'the punch lands'],
    targetWords: 54
  }
];
const written = await writeSegments(mockChat, { segments, panels, treatment, cast: [], chapterTitle: 'Chapter 1' });
check('writer fills both segments', written.length, 2);
check('writer keeps the first paragraph', written[0].text?.includes('audience'), true);
check('writer falls back when a paragraph is missing', (written[1].text || '').length > 0, true);

// The writer can return per-sentence panel anchors. They must survive parsing,
// cleanup and panel distribution; a legacy `text`-only paragraph still works.
const refChat: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  if (!system.includes('narrator of a YouTube manhwa recap')) return '{}';
  return JSON.stringify({
    paragraphs: [{
      id: 1,
      sentences: [
        { text: 'The bully shoves Jay into the locker.', panels: [0] },
        { text: 'Jay hits the metal and the hallway goes quiet.', panels: [1] },
        { text: 'Jay pushes off the door with his fists closed.', panels: [2] }
      ]
    }]
  });
};
const refSegments: NarrationSegment[] = [{
  id: 1,
  job: 'hook',
  panels: [0, 1, 2],
  summary: 'The bully shoves Jay into the locker and Jay gets back up.',
  requiredFacts: ['the shove', 'Jay hits the locker', 'Jay gets up'],
  targetWords: 35
}];
const refWritten = await writeSegments(refChat, {
  segments: refSegments,
  panels,
  treatment,
  cast: [],
  chapterTitle: 'Chapter 1'
});
check('writer keeps per-sentence panel refs', refWritten[0].sentenceRefs?.length, 3);
check(
  'writer sentence refs match the written sentences',
  refWritten[0].sentenceRefs?.map((entry) => entry.panelRefs[0]),
  [0, 1, 2]
);
const refPanels = buildPanelNarration(refWritten);
check(
  'panel narration carries per-sentence refs',
  refPanels.map((entry) => entry.sentenceRefs?.[0]?.panelRefs[0]),
  [0, 1, 2]
);

// Free models hit the token ceiling mid-array. The recovery parser must keep
// every complete sentence object, not just the first one.
const truncatedRefChat: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  if (!system.includes('narrator of a YouTube manhwa recap')) return '{}';
  return '{"paragraphs":[{"id":1,"sentences":[' +
    '{"text":"The bully shoves Jay into the locker.","panels":[0]},' +
    '{"text":"Jay hits the metal and the hallway goes quiet.","panels":[1]},' +
    '{"text":"Jay pushes off the door with his fists closed.","panels":[2';
};
const truncatedRefWritten = await writeSegments(truncatedRefChat, {
  segments: refSegments,
  panels,
  treatment,
  cast: [],
  chapterTitle: 'Chapter 1'
});
check(
  'a truncated sentence array keeps every complete sentence',
  truncatedRefWritten[0].sentenceRefs?.length,
  3
);
check(
  'a truncated sentence array keeps the panel refs',
  truncatedRefWritten[0].sentenceRefs?.map((entry) => entry.panelRefs[0]),
  [0, 1, 2]
);

// The first paragraph is the only place the viewer gets oriented, so the
// opening call must explicitly ask for it.
let openingPrompt = '';
const captureOpening: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  const user = messages.find((message) => message.role === 'user')?.content || '';
  if (!system.includes('narrator of a YouTube manhwa recap')) return '{}';
  openingPrompt = user;
  return JSON.stringify({
    paragraphs: [{
      id: segments[0].id,
      text: 'Jay has been the school\'s punching bag for years, and today the hallway finally pushes back.'
    }]
  });
};
await writeSegments(captureOpening, { segments: [segments[0]], panels, treatment, cast: [], chapterTitle: 'Chapter 1' });
check('opening writer prompt asks for orientation', openingPrompt.includes('OPENING CONTEXT'), true);

// A provider can answer a 100-word beat in 25 words. The writer asks once for
// a full-length version and keeps it when the expansion is longer.
const shortThenLong: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  const user = messages.find((message) => message.role === 'user')?.content || '';
  if (!system.includes('narrator of a YouTube manhwa recap')) return '{}';
  if (user.includes('EXPAND')) {
    return JSON.stringify({
      paragraphs: [{
        id: 1,
        text: 'The bully shoves Jay into the locker hard enough to rattle the metal, and the hallway goes quiet around them. Jay does not crumple. He pushes off the door, fists already closed, and the bully sees the change too late. The first punch lands square, and the sound of it carries down the corridor. Jay stands over him, breathing hard, and the boy who took the shove is not the boy who walks away.'
      }]
    });
  }
  return JSON.stringify({
    paragraphs: [{
      id: 1,
      text: 'The bully shoves Jay into the locker and the hallway goes quiet. Jay does not crumple; he pushes off the door and throws the first punch.'
    }]
  });
};
const expandSegments: NarrationSegment[] = [{
  id: 1,
  job: 'escalation',
  panels: [0, 1, 2, 3, 4, 5],
  summary: 'The bully shoves Jay into the locker, and Jay punches back.',
  requiredFacts: ['the shove', 'Jay hits the locker', 'Jay punches back'],
  targetWords: 100
}];
const expandedWrite = await writeSegments(shortThenLong, {
  segments: expandSegments,
  panels,
  treatment,
  cast: []
});
check(
  'a short paragraph is expanded toward its target',
  (expandedWrite[0].text || '').split(/\s+/).filter(Boolean).length >= 60,
  true
);
check('the expansion keeps the new action', /punch lands/i.test(expandedWrite[0].text || ''), true);

// The deterministic fallback can also be too short for a long beat. It gets the
// same one-shot expansion, so a provider failure no longer ships a 12-word
// segment in the middle of the chapter.
const fallbackThenExpand: LLMChatFn = async (messages) => {
  const user = messages.find((message) => message.role === 'user')?.content || '';
  if (user.includes('EXPAND')) {
    return JSON.stringify({
      paragraphs: [{
        id: 1,
        text: 'Jay stays on the cold floor while the bully circles him, and the hallway keeps its distance. Nobody steps in, because the boy on the ground is the lesson. Jay lifts his head anyway, takes the insult without looking away, and promises himself that the next time he will be the one standing. The bully mistakes that silence for surrender, and the corridor empties around them.'
      }]
    });
  }
  return '{}';
};
const fallbackSegments: NarrationSegment[] = [{
  id: 1,
  job: 'escalation',
  panels: [0, 1, 2, 3, 4],
  summary: 'Jay stays down.',
  requiredFacts: ['Jay stays down'],
  targetWords: 64
}];
const fallbackExpanded = await writeSegments(fallbackThenExpand, {
  segments: fallbackSegments,
  panels,
  treatment,
  cast: []
});
check(
  'a short deterministic fallback is also expanded',
  (fallbackExpanded[0].text || '').split(/\s+/).filter(Boolean).length >= 60,
  true
);

// A panel label can point at the wrong suit-and-glasses man. When the printed
// line is encouragement, the antagonist does not get to own it.
const guardianSegment: NarrationSegment = {
  id: 1,
  job: 'twist',
  panels: [46],
  summary: 'A man in a suit and glasses tells Kal to hit back.',
  requiredFacts: [],
  targetWords: 100
};
const guardianCast = [
  {
    name: '',
    role: 'antagonist' as const,
    epithet: 'the Stern Guardian',
    appearance: 'man in suit, glasses, lit cigarette',
    aliases: ['the Stern Guardian']
  }
];
const guardianPanels: EditorPanel[] = [{
  index: 46,
  visual: 'a man in a suit and glasses stands over a disheveled student',
  ocr: "IF ANYONE BULLIES YOU, HIT THEM BACK HARD! I'LL TAKE CARE OF ALL THE CONSEQUENCES!",
  characters: ['Kal', 'Stern Guardian']
}];
const reattributed = neutralizeMisattributedSpeaker(
  'The Stern Guardian looms over Kal, ordering him to strike back and vowing to absorb any repercussions.',
  guardianSegment,
  guardianCast,
  guardianPanels
);
check('an encouraging line is not given to the antagonist', /Stern Guardian/.test(reattributed), false);
check('the encouragement names the visible speaker', /man in a suit and glasses/.test(reattributed), true);
const stillThreat = neutralizeMisattributedSpeaker(
  'The Stern Guardian warns that there will be consequences if Kal does not greet him.',
  guardianSegment,
  guardianCast,
  guardianPanels
);
check('a real threat keeps its speaker', /Stern Guardian/.test(stillThreat), true);

// A printed vocative is not an introduction. The writer must not name a
// character who is not in the cast.
const anranChat: LLMChatFn = async () => JSON.stringify({
  paragraphs: [{
    id: 1,
    text: 'A stranger named Anran pulls up beside Jay on a red motorcycle and offers him a ride home, but Jay looks past him at the rooftop guardrail and decides to jump rather than trust the offer.'
  }]
});
const anranSegment: NarrationSegment = {
  id: 1,
  job: 'escalation',
  panels: [0, 1, 2, 3, 4],
  summary: 'A rider offers Jay a ride.',
  requiredFacts: ['A rider offers Jay a ride.'],
  targetWords: 80
};
const anranWritten = await writeSegments(anranChat, {
  segments: [anranSegment],
  panels,
  treatment,
  cast: [{
    name: 'Jay',
    role: 'protagonist',
    aliases: [],
    visualIdentifiers: ['small, dark hair'],
    appearance: 'small, dark hair',
    epithet: 'the red-tied student'
  }]
});
check('an uncast vocative is not turned into a name', /Anran/.test(anranWritten[0].text || ''), false);

const quoteSegments: NarrationSegment[] = [
  {
    id: 1,
    job: 'escalation',
    panels: [0, 1],
    summary: 'The bully orders Jay down.',
    requiredFacts: ['the bully orders Jay down'],
    targetWords: 40
  },
  {
    id: 2,
    job: 'escalation',
    panels: [2, 3],
    summary: 'The bully repeats the order and Jay stays still.',
    requiredFacts: ['the bully repeats the order', 'Jay stays still'],
    targetWords: 40
  }
];
const quoteChat: LLMChatFn = async () => JSON.stringify({
  paragraphs: [
    { id: 1, text: '"Get down on your knees," the bully says, and Jay drops to the floor without a word, his hands shaking.' },
    { id: 2, text: '"Get down on your knees," the bully repeats as the cigarette burns into Jay\'s lip, and the hallway stays so quiet that nobody dares to move.' }
  ]
});
const quoted = await writeSegments(quoteChat, {
  segments: quoteSegments,
  panels,
  treatment,
  cast: [],
  chapterTitle: 'Chapter 1'
});
check('writer keeps the first quoted line', /get down on your knees/i.test(quoted[0].text || ''), true);
check('writer drops a repeated quoted line', /get down on your knees/i.test(quoted[1].text || ''), false);
check('writer keeps action from the same sentence as the repeat', /cigarette burns into Jay/i.test(quoted[1].text || ''), true);

const panelNarration = buildPanelNarration(written);
check('panel narration covers every panel', panelNarration.map((entry) => entry.panel), [0, 1, 2, 3, 4, 5]);
check('panel narration has voiced panels', panelNarration.some((entry) => entry.text.length > 0), true);

console.log('\n# End-to-end editor');
const edited = await editChapter(mockChat, {
  panels,
  roster: [],
  chapterTitle: 'Chapter 1',
  seriesTitle: 'Bad Business',
  chapterPayoff: 'Jay stops being a victim.',
  seriesContext: 'This is chapter one. No prior memory.'
});
check('editor returns the treatment', !!edited?.treatment, true);
check('editor returns the segments', edited?.segments?.length, 2);
check('editor returns per-panel narration', edited?.panelNarration?.length, 6);
check('editor does not use the bridge', JSON.stringify(edited?.panelNarration || []).includes('started with this'), false);
check('editor beats are story segments', edited?.beats.length, 2);
check('editor opening has a hook-sized sentence', (edited?.panelNarration?.[0]?.text || '').split(/\s+/).filter(Boolean).length <= 22, true);

// Overlapping treatment windows can return the lead twice. Demoting an
// unprinted name to "" can then make the two entries collide after normalize.
const duplicateCastChat: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  if (system.includes('TREATMENT RULES')) {
    const parsed = JSON.parse(treatmentJson);
    parsed.cast = [
      {
        name: 'Jay',
        role: 'protagonist',
        epithet: 'the red-tied student',
        appearance: 'small, dark hair, school uniform',
        aliases: ['the red-tied student']
      },
      {
        name: '',
        role: 'protagonist',
        epithet: 'the red-tied student',
        appearance: 'small, dark hair, school uniform',
        aliases: []
      },
      ...parsed.cast.slice(1)
    ];
    return JSON.stringify(parsed);
  }
  return mockChat(messages);
};
const dedupedCast = await editChapter(duplicateCastChat, {
  panels,
  roster: [],
  chapterTitle: 'Chapter 1',
  seriesTitle: 'Bad Business',
  chapterPayoff: 'Jay stops being a victim.',
  seriesContext: 'This is chapter one. No prior memory.'
});
check('cast keeps exactly one lead', dedupedCast?.cast.filter((entry) => entry.role === 'protagonist').length, 1);
check(
  'duplicate cast entries merge',
  dedupedCast?.cast.filter(
    (entry) => /red-tied/i.test(entry.epithet || '') || (entry.aliases || []).some((alias) => /red-tied/i.test(alias))
  ).length,
  1
);

// "Young Master" is a form of address, not the lead's name. The treatment names
// the protagonist Kal, so the cast lead must be Kal and the address must survive
// only as an epithet/alias.
const honorificCastChat: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  if (system.includes('TREATMENT RULES')) {
    const parsed = JSON.parse(treatmentJson);
    // A descriptive protagonist ("Kal, a targeted student.") still yields Kal.
    parsed.protagonist = 'Kal, a targeted student.';
    parsed.cast = [
      {
        name: 'Young Master',
        role: 'protagonist',
        epithet: 'Young Master',
        appearance: 'wealthy heir, spiky blonde hair',
        aliases: ['Young Master']
      },
      ...parsed.cast.slice(1)
    ];
    return JSON.stringify(parsed);
  }
  return mockChat(messages);
};
const honorificEdited = await editChapter(honorificCastChat, {
  panels,
  roster: [],
  chapterTitle: 'Chapter 1',
  seriesTitle: 'Bad Business',
  chapterPayoff: 'Kal stops being a victim.',
  seriesContext: 'This is chapter one. No prior memory.'
});
const honorificLead = honorificEdited?.cast.find((entry) => entry.role === 'protagonist');
check('a form of address is not the lead name', honorificLead?.name, 'Kal');
check(
  'the form of address survives as an epithet or alias',
  /young master/i.test(honorificLead?.epithet || '') ||
    (honorificLead?.aliases || []).some((alias) => /young master/i.test(alias)),
  true
);

console.log('\n# Fallback editor');
const fallbackChat: LLMChatFn = async (messages) => {
  const system = messages.find((message) => message.role === 'system')?.content || '';
  if (system.includes('TREATMENT RULES')) throw new Error('treatment provider down');
  if (system.includes('BEAT RULES')) {
    return JSON.stringify({
      cast: [{ name: 'Jay', role: 'protagonist', epithet: '', appearance: 'small', aliases: [] }],
      sceneContract: { goal: 'survive', obstacle: 'the bully', stake: 'pride' },
      beats: [
        { panels: [0, 1], event: 'the bully corners Jay in the hallway' },
        { panels: [2, 3], event: 'Jay gets up off the floor' },
        { panels: [4, 5], event: 'Jay punches back and the hallway goes silent' }
      ],
      promise: 'A boy fights back.',
      location: 'a school hallway',
      openThreads: []
    });
  }
  if (system.includes('continuity director')) return JSON.stringify({ beats: [] });
  if (system.includes('writing the narration')) {
    return JSON.stringify({
      lines: [
        'The bully corners Jay in the hallway.',
        'Jay gets up off the floor.',
        'Jay punches back and the hallway goes silent.'
      ]
    });
  }
  return '{}';
};
const fallbackEdited = await editChapter(fallbackChat, {
  panels,
  roster: [],
  chapterTitle: 'Chapter 1'
});
check('fallback editor still writes beats', fallbackEdited?.beats.length, 3);
check('fallback editor has no treatment', !!fallbackEdited?.treatment, false);
check('fallback editor has narration', (fallbackEdited?.beats[0]?.text || '').length > 0, true);

const treatmentOnly = await editChapter(
  fallbackChat,
  { panels, roster: [], chapterTitle: 'Chapter 1' },
  { legacyFallback: false }
);
check('treatment-only returns null instead of the beat planner', treatmentOnly, null);

const legacyOnly = await editChapter(
  fallbackChat,
  { panels, roster: [], chapterTitle: 'Chapter 1' },
  { treatmentFirst: false }
);
check('legacy-only skips the treatment pass', !!legacyOnly?.treatment, false);
check('legacy-only still writes beats', legacyOnly?.beats.length, 3);

check(
  'truncated prose keeps only complete sentences',
  completeSentencePrefix('He reads the file. He fixes Fang Zhou with an intense'),
  'He reads the file.'
);
check(
  'a mid-word cutoff with no closed sentence is dropped',
  completeSentencePrefix('The figure scowls and dismisses t'),
  ''
);
check(
  'complete prose is kept whole',
  completeSentencePrefix('The figure scowls. He dismisses them.'),
  'The figure scowls. He dismisses them.'
);

console.log(`\n${failures === 0 ? 'ALL STORY-FLOW CHECKS PASSED' : `${failures} STORY-FLOW CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
