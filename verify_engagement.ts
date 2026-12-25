/**
 * Engagement / story-arc audit tests.
 *
 * The audit is report-only: it must catch a flat arc, dangling curiosity gaps,
 * long silent stretches, choppy captions, quote stuffing and reset transitions
 * without editing the script.
 *
 * Run: npx tsx verify_engagement.ts
 */
import assert from 'node:assert/strict';
import { auditEngagement, type EngagementSegmentInput } from './src/server/engagementAudit.js';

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

const longScenes = [
  'Mira returns to the ruined hall and finds the master crumpled beneath the broken seal.',
  'She kneels beside him and notices the wound was made by a blade from the inner court.',
  'The guard captain lies about the hour of the attack, and his hands shake while he speaks.',
  'Mira follows the blood trail through the archive and finds the hidden door forced open.',
  'Inside, the stolen register lists every student the master had secretly been protecting.',
  'A second name is written beside hers, and Mira realizes she was never the only target.',
  'The traitor steps out of the dark and admits he opened the seal to save his own family.',
  'Mira raises the broken blade and promises that the court will answer for every name.'
];

const cleanSegments: EngagementSegmentInput[] = [
  { id: 1, job: 'hook', opens: 'Who killed the master?' },
  { id: 2, job: 'escalation' },
  { id: 3, job: 'twist', opens: 'Why did the seal break?', closes: 'Who killed the master?' },
  { id: 4, job: 'payoff', closes: 'Why did the seal break?' },
  { id: 5, job: 'cliffhanger' }
];

console.log('clean arc');
check('a rising arc with linked questions is engaging', () => {
  const report = auditEngagement({
    segments: cleanSegments,
    scenes: longScenes.map((narration) => ({ narration }))
  });
  assert.equal(report.status, 'engaging');
  assert.deepEqual(report.warnings, []);
  assert.deepEqual(report.jobSequence, ['hook', 'escalation', 'twist', 'payoff', 'cliffhanger']);
  assert.equal(report.openQuestions, 2);
  assert.equal(report.closedQuestions, 2);
  assert.equal(report.danglingQuestions, 0);
  assert.equal(report.silentScenes, 0);
  assert.equal(report.sentences, 8);
});

console.log('arc problems');
check('a flat plan reports every arc problem', () => {
  const report = auditEngagement({
    segments: [
      { id: 1, job: 'context', opens: 'Who took the blade?' },
      { id: 2, job: 'context' },
      { id: 3, job: 'context', opens: 'What waits below?' }
    ],
    scenes: [{ narration: 'Mira walks into the hall and stops.' }]
  });
  assert.equal(report.status, 'needs-attention');
  assert.equal(report.danglingQuestions, 2);
  assert.equal(report.warnings.length, 4);
  assert.match(report.warnings[0], /first planned segment is "context"/);
  assert.match(report.warnings[1], /last planned segment is "context"/);
  assert.match(report.warnings[2], /no escalation, twist or payoff/);
  assert.match(report.warnings[3], /2 curiosity gap\(s\).*1, 3/);
});

console.log('finished-script momentum');
check('silent stretches and choppy captions are reported', () => {
  const report = auditEngagement({
    scenes: [
      { narration: 'He runs. The gate opens.' },
      { narration: '' },
      { narration: 'She falls. Smoke rises.' },
      { narration: '' },
      { narration: 'They wait. No one speaks.' },
      { narration: '' },
      { narration: 'The bell rings. He turns.' },
      { narration: '' },
      { narration: 'She draws. The blade breaks.' },
      { narration: '' }
    ]
  });
  assert.equal(report.silentScenes, 5);
  assert.equal(report.silentPercent, 50);
  assert.equal(report.sentences, 10);
  assert.equal(report.shortSentences, 10);
  assert.equal(report.shortSentencePercent, 100);
  assert.equal(report.warnings.length, 2);
  assert.match(report.warnings[0], /5 of 10 scenes \(50%\) are silent/);
  assert.match(report.warnings[1], /10 of 10 sentences \(100%\)/);
});

console.log('dialogue and transitions');
check('quote stuffing and reset openers are reported', () => {
  const report = auditEngagement({
    segments: [
      {
        id: 1,
        job: 'hook',
        text: 'Meanwhile, Mira says, "I will not go back," and the guard answers, "Then you will stay here forever."'
      },
      {
        id: 2,
        job: 'escalation',
        text: 'Elsewhere, the captain shouts, "Hold the line, hold the line, hold the line!"'
      },
      { id: 3, job: 'cliffhanger', text: 'The gate closes behind her.' }
    ],
    scenes: [{ narration: 'Mira walks into the hall and stops.' }]
  });
  assert.equal(report.heavyQuoteSegments, 1);
  assert.equal(report.resetOpeners, 2);
  assert.equal(report.warnings.length, 2);
  assert.match(report.warnings[0], /quote more than one line or a quote over 10 words/);
  assert.match(report.warnings[1], /2 paragraphs open with a reset transition/);
});

console.log('warning budget');
check('maxWarnings caps the report but not the status', () => {
  const report = auditEngagement({
    scenes: [
      { narration: 'He runs. The gate opens.' },
      { narration: '' },
      { narration: 'She falls. Smoke rises.' },
      { narration: '' },
      { narration: 'They wait. No one speaks.' },
      { narration: '' },
      { narration: 'The bell rings. He turns.' },
      { narration: '' },
      { narration: 'She draws. The blade breaks.' },
      { narration: '' }
    ],
    maxWarnings: 1
  });
  assert.equal(report.warnings.length, 1);
  assert.equal(report.status, 'needs-attention');
});

console.log(`\n${passed} engagement checks passed.`);
