/**
 * Script critic harness.
 *
 * Proves the optional Phase 3 critic contract:
 *   1. findings are normalized to real scenes and exact sentences,
 *   2. an unknown panel or an invented sentence is dropped,
 *   3. severity and issue fall back safely,
 *   4. overlapping windows do not duplicate a finding,
 *   5. a clean script returns an empty finding list,
 *   6. provider failure is non-fatal (null),
 *   7. warnings are severity-ordered, summarized and capped,
 *   8. the prompt carries the timeline and the script.
 *
 * Run with: npx tsx verify_script_critic.ts  (or npm run verify:critic)
 */
import {
  critiqueScript,
  renderCritiqueWarnings,
  isScriptCriticEnabled
} from './src/server/scriptCritic.js';
import type { StoryReconstruction } from './src/server/storyReconstruction.js';
import type { LLMChatFn } from './src/server/aiCharacterLearner.js';

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` -> got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`}`);
};

const reconstruction: StoryReconstruction = {
  events: [
    {
      eventId: 1,
      panelRange: [0, 2],
      event: 'Kai enters the dungeon and defeats the guardian',
      characters: ['Kai'],
      claims: [
        { claim: 'Kai defeats the guardian', evidenceType: 'observed', panelRefs: [0, 1, 2] },
        { claim: 'the relic is a royal heirloom', evidenceType: 'inferred', panelRefs: [2] }
      ]
    }
  ],
  openQuestions: []
};

const scenes = [
  { panelIndex: 0, narration: 'Kai enters the dungeon.' },
  { panelIndex: 1, narration: 'Kai defeats the guardian.' },
  { panelIndex: 2, narration: 'The relic glows.' }
];

// --- 1. Normalization --------------------------------------------------------
console.log('\n# Normalization');

let capturedMessages: Array<{ role: string; content: string }> = [];
const messyChat: LLMChatFn = async (messages) => {
  capturedMessages = messages;
  return JSON.stringify({
    findings: [
      {
        panel_index: 1,
        sentence: 'Kai defeats the guardian.',
        issue: 'out of order',
        severity: 'high',
        detail: 'the guardian appears later in the timeline'
      },
      { panel_index: 99, sentence: 'Kai enters the dungeon.', issue: 'bad panel' },
      { panel_index: 1, sentence: 'A sentence that is not in the script.', issue: 'invented' },
      { panel_index: 2, sentence: 'The relic glows.', severity: 'critical' },
      { panel_index: 0, sentence: 'Kai enters the dungeon.', severity: 'low' }
    ],
    summary: 'a few problems'
  });
};

const critique = await critiqueScript(messyChat, { scenes, reconstruction, seriesTitle: 'Test', chapterTitle: 'Ch 1' });
check('returns a critique', Boolean(critique), true);
check('drops the unknown panel and the invented sentence', critique?.findings.length, 3);
check('findings are ordered by panel', critique?.findings.map((f) => f.panelIndex), [0, 1, 2]);
check('high severity kept', critique?.findings[1].severity, 'high');
check('unknown severity falls back to medium', critique?.findings[2].severity, 'medium');
check('missing issue gets a default', critique?.findings[0].issue, 'unsupported claim');
check('detail kept', critique?.findings[1].detail, 'the guardian appears later in the timeline');
check('summary kept', critique?.summary, 'a few problems');
check('prompt carries the timeline', capturedMessages[1].content.includes('EVENT 1'), true);
check('prompt carries the script', capturedMessages[1].content.includes('PANEL #1: Kai defeats the guardian.'), true);
check('system prompt forbids rewriting', capturedMessages[0].content.includes('do NOT rewrite the script'), true);

// --- 2. Windowing and dedupe ------------------------------------------------
console.log('\n# Windowing and dedupe');

const manyScenes = Array.from({ length: 6 }, (_, index) => ({
  panelIndex: index,
  narration: `Scene number ${index} happens.`
}));
let windowCalls = 0;
const windowChat: LLMChatFn = async (messages) => {
  windowCalls += 1;
  const content = messages[1].content;
  // Panel 3 sits in both overlapping windows; the same finding is returned twice.
  const findings = content.includes('PANEL #3:')
    ? [{ panel_index: 3, sentence: 'Scene number 3 happens.', issue: 'repeat', severity: 'low' }]
    : [];
  return JSON.stringify({ findings, summary: 'window' });
};
const windowed = await critiqueScript(windowChat, { scenes: manyScenes, windowScenes: 4, windowOverlap: 1 });
check('both windows read', windowCalls, 2);
check('overlapping finding is deduped', windowed?.findings.length, 1);
check('deduped finding points at panel 3', windowed?.findings[0].panelIndex, 3);

// --- 3. Clean script and non-fatal failures ---------------------------------
console.log('\n# Clean script and failures');

const cleanChat: LLMChatFn = async () => JSON.stringify({ findings: [], summary: 'no problems found' });
const clean = await critiqueScript(cleanChat, { scenes, reconstruction });
check('clean script returns no findings', clean?.findings.length, 0);
check('clean summary kept', clean?.summary, 'no problems found');

check('throwing provider returns null', await critiqueScript(async () => { throw new Error('down'); }, { scenes }), null);
check('unparseable answer returns null', await critiqueScript(async () => 'not json', { scenes }), null);
check('empty script returns null', await critiqueScript(cleanChat, { scenes: [] }), null);

// --- 4. Warnings -------------------------------------------------------------
console.log('\n# Warnings');

const warnings = renderCritiqueWarnings(critique);
check('summary counts severity', warnings[0].includes('3 finding(s)'), true);
check('summary counts high', warnings[0].includes('1 high'), true);
check('high severity listed first', warnings[1].startsWith('Panel 2 [high]'), true);
check('warning names the issue', warnings[1].includes('out of order'), true);
check('warning quotes the sentence', warnings[1].includes('Kai defeats the guardian.'), true);

const capped = renderCritiqueWarnings(critique, 1);
check('examples are capped', capped.length, 3);
check('cap reports the remainder', capped[2].includes('2 more finding(s)'), true);
check('null critique has no warnings', renderCritiqueWarnings(null), []);
check('clean critique has no warnings', renderCritiqueWarnings(clean), []);

// --- 5. Opt-in flag ----------------------------------------------------------
console.log('\n# Opt-in flag');

check('flag is off by default', isScriptCriticEnabled({}), false);
check('flag accepts 1', isScriptCriticEnabled({ ENABLE_SCRIPT_CRITIC: '1' }), true);
check('flag accepts true', isScriptCriticEnabled({ ENABLE_SCRIPT_CRITIC: 'true' }), true);
check('flag accepts yes', isScriptCriticEnabled({ ENABLE_SCRIPT_CRITIC: 'YES' }), true);
check('flag rejects 0', isScriptCriticEnabled({ ENABLE_SCRIPT_CRITIC: '0' }), false);
check('flag rejects a stray value', isScriptCriticEnabled({ ENABLE_SCRIPT_CRITIC: 'maybe' }), false);

// --- 6. Summary --------------------------------------------------------------
console.log('');
if (failures > 0) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All script-critic checks passed.');
