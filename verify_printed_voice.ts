/**
 * Printed-text voicing tests.
 *
 * The printed-text pass voices silent panels from the page-level OCR. These
 * checks pin the cleaner that makes a manhwa's capital-lettered bubble safe to
 * say aloud, and the de-duplication that stops the page text from repeating a
 * line the writer already covered.
 *
 * Run: npx tsx verify_printed_voice.ts
 */
import assert from 'node:assert/strict';
import {
  cleanPrintedNarration,
  hasGarbledOcrToken,
  repeatsNarration
} from './src/utils/printedVoice.js';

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

const CAPTION = 'DECADES AGo THE WORLD SUDDENLY UNDERWENT STRANGE TRANSFORMATION';
const CAPTION_LINE = 'Decades ago the world suddenly underwent a strange transformation.';

console.log('setup caption');

check('the chapter caption becomes a sentence', () => {
  assert.equal(cleanPrintedNarration(CAPTION), CAPTION_LINE);
});

check('the dropped article is restored', () => {
  assert.match(cleanPrintedNarration(CAPTION), /underwent a strange/);
});

check('decorative brackets are not voiced', () => {
  const line = cleanPrintedNarration(
    'WITHOUT A DOUBT—— 【MYTHICAL ERA】 IS THE ERA OF THE AWAKENED CLASS-HOLDERS'
  );
  assert.equal(line.includes('【'), false);
  assert.equal(line.toLowerCase().includes('mythical era'), true);
});

console.log('spoken lines');

check('an ALL-CAPS bubble is sentence-cased', () => {
  assert.equal(
    cleanPrintedNarration('AWAKENING succeSsful; CLASS NECROMANCER'),
    'Awakening successful, class Necromancer.'
  );
});

check('a cast name is restored from the roster', () => {
  assert.equal(
    cleanPrintedNarration("FANG ZhoU, WHAT Do You THINK You'Re DoinG!", {
      castNames: ['Fang Zhou']
    }),
    "Fang Zhou, what do you think you're doing!"
  );
});

check('a semicolon is read as a comma', () => {
  assert.equal(
    cleanPrintedNarration('UNDEAD CREATURES Are Extremely DANGEROUS; RISKS AND REWARDS COEXIST'),
    'Undead creatures are extremely dangerous, risks and rewards coexist.'
  );
});

check('a line-break "I" is repaired', () => {
  assert.equal(
    cleanPrintedNarration('SUCh AN INTEnSe REACTIONi'),
    'Such an intense reaction.'
  );
});

check('a missing final S is repaired', () => {
  assert.equal(
    cleanPrintedNarration('YOU GUYS ARE JUST JEALOUS OF HS GOOd LOOKSL', {
      castNames: []
    }),
    'You guys are just jealous of his good looks.'
  );
});

check('laughter is a sound effect, not narration', () => {
  const line = cleanPrintedNarration(
    'MAKinG SUCh A Big FUSS, ONLY TO END Up AWAkENiNG AS A NECROMANCER COMBAT CLASSES HAHAHAI'
  );
  assert.equal(/ha\s*ha/i.test(line), false);
  assert.equal(line.startsWith('Making such a big fuss'), true);
});

console.log('rejections');

check('a site tag is dropped', () => {
  assert.equal(cleanPrintedNarration('QIMANHWA.COM'), '');
});

check('a line ending in a site tag keeps its prose', () => {
  assert.equal(
    cleanPrintedNarration('AN INNATE ARMAMENT? QIMANHWACOM'),
    'An innate armament?'
  );
});

check('a one-word shout is dropped', () => {
  assert.equal(cleanPrintedNarration('DIE!'), '');
});

check('a two-word noise is dropped', () => {
  assert.equal(cleanPrintedNarration('WAAAH?I'), '');
});

check('a numeric stat window is dropped', () => {
  assert.equal(
    cleanPrintedNarration('[AVATAR] SKELETON [ATTRIBUTES] STRENGTH 1, CONSTITUTION 1'),
    ''
  );
});

check('a dangling clause is dropped', () => {
  assert.equal(cleanPrintedNarration('THE WORLD SUDDENLY UNDERWENT'), '');
});

check('an OCR slip line is dropped', () => {
  const line = cleanPrintedNarration('CORRECT. BPIEFLY POSSESS IT AND EXPERIENCE THE WORLD');
  assert.equal(line, '');
});

console.log('garbled OCR tokens');

check('a token with no vowel is a failed read', () => {
  assert.equal(hasGarbledOcrToken('YOL MLST BATTLE'), true);
  assert.equal(cleanPrintedNarration('YOL MLST BATTLE'), '');
});

check('a consonant before a doubled L is a failed read', () => {
  assert.equal(hasGarbledOcrToken('See, congeratlla tions'), true);
  assert.equal(cleanPrintedNarration('SEE, CONGERATLLA TIONS'), '');
});

check('a known misspelling is a failed read', () => {
  assert.equal(hasGarbledOcrToken('the preffered path'), true);
  assert.equal(cleanPrintedNarration('THE PREFFERED PATH'), '');
});

check('OCR-corrupted name fragments are failed reads', () => {
  for (const line of [
    'YOL MLST BATTLE',
    'Yol looks down at the bodies.',
    'YoL asks if they are like him.',
    "I'll tell Yol why I'm so llcky.",
    'I\'LL TELL YOL WHY I\'M SO LLCKY ,'
  ]) {
    assert.equal(hasGarbledOcrToken(line), true, line);
  }
  assert.equal(cleanPrintedNarration("I'LL TELL YOL WHY I'M SO LLCKY ,"), '');
  assert.equal(cleanPrintedNarration('YOL LOOKS DOWN AT THE BODIES'), '');
});

check('real words are not mistaken for garbled OCR', () => {
  for (const line of [
    'His strength and instinct catch everyone off guard.',
    'The suburbs of Lloyd city.',
    'She will really worry about the boss.'
  ]) {
    assert.equal(hasGarbledOcrToken(line), false, line);
  }
  assert.equal(
    cleanPrintedNarration('HIS STRENGTH AND INSTINCT CATCH EVERYONE OFF GUARD'),
    'His strength and instinct catch everyone off guard.'
  );
});

check('a laugh removed after a comma does not leave ", !"', () => {
  assert.equal(cleanPrintedNarration('HE CALLED IT A JOKE, !'), 'He called it a joke!');
});

console.log('repairs and de-duplication');

check('a repeated OCR sentence is removed', () => {
  assert.equal(
    cleanPrintedNarration('CORRECT. BEFORE SUMMONING THIS COPRECT. BEFORE SUMMONING THIS AVATAR FOR YOU'),
    'Correct. Before summoning this avatar for you.'
  );
});

check('a cut-off one-word tail is removed', () => {
  assert.equal(
    cleanPrintedNarration('THEY SAY THE UNDEAD WORLD IS A PLACE OF CERTAIN DEATH. CONNECTION'),
    'They say the Undead World is a place of certain death.'
  );
});

check('a question keeps its mark', () => {
  const line = cleanPrintedNarration('IS ThiS My CLASS?');
  assert.equal(line, 'Is this my class?');
});

check('a same-meaning line is recognised as already told', () => {
  assert.equal(
    repeatsNarration(CAPTION_LINE, [
      'Decades ago, the world suddenly underwent a strange transformation.'
    ]),
    true
  );
});

check('a different line is not treated as a repeat', () => {
  assert.equal(
    repeatsNarration('Awakening successful, class Necromancer.', [
      'Zhou starts the worst day of his life.'
    ]),
    false
  );
});

console.log(`\n${passed} checks passed.`);
