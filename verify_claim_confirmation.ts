/**
 * Unknown-claim confirmation harness.
 *
 * Proves the Phase 3 confirmation contract:
 *   1. an unknown claim the panels support is promoted to observed,
 *   2. an unknown claim stated in text/OCR is promoted to stated,
 *   3. an unknown claim the panels do not support is marked unconfirmed,
 *   4. an event whose claims are all unconfirmed is marked unconfirmed,
 *   5. a mixed event stays confirmed while its unresolved claim is labelled,
 *   6. inferred claims are left alone,
 *   7. no panel evidence means no verdict (not a false accusation),
 *   8. panel refs fall back to the event range,
 *   9. the input reconstruction is not mutated,
 *  10. the rendered block warns against narrating an unconfirmed claim,
 *  11. an unconfirmed beat cannot be must-include and has its weight capped,
 *  12. a confirmed beat keeps its weight and must-include flag.
 *
 * Run with: npx tsx verify_claim_confirmation.ts  (or npm run verify:confirmation)
 */
import {
  confirmUnknownClaims,
  renderReconstructionBlock
} from './src/server/storyReconstruction.js';
import type { StoryReconstruction } from './src/server/storyReconstruction.js';
import { buildStoryBeats, renderBeatBlock } from './src/server/storyBeats.js';
import type { EditorPanel } from './src/server/storyEditor.js';
import type { LLMChatFn } from './src/server/aiCharacterLearner.js';

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` -> got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`}`);
};

const claim = (text: string, type: StoryReconstruction['events'][number]['claims'][number]['evidenceType'], refs: number[] = []) => ({
  claim: text,
  evidenceType: type,
  panelRefs: refs
});

const event = (
  panelRange: [number, number],
  claims: StoryReconstruction['events'][number]['claims']
): StoryReconstruction['events'][number] => ({
  eventId: 1,
  panelRange,
  event: 'the event',
  characters: [],
  claims
});

const reconstruction = (...events: StoryReconstruction['events']): StoryReconstruction => ({
  events,
  openQuestions: []
});

const panel = (index: number, patch: Partial<EditorPanel> = {}): EditorPanel => ({
  index,
  visual: '',
  ocr: '',
  characters: [],
  ...patch
});

// --- 1. Confirm from observed evidence --------------------------------------
console.log('\n# Confirm from observed evidence');

const observed = confirmUnknownClaims(
  reconstruction(event([0, 1], [claim('Kai enters the dungeon', 'unknown', [0, 1])])),
  [panel(0, { visual: 'Kai enters a dark dungeon' })]
);
check('one unknown claim was checked', observed.report.checked, 1);
check('the claim is confirmed', observed.report.confirmed, 1);
check('nothing is left unconfirmed', observed.report.unconfirmed, 0);
check('the claim becomes observed', observed.reconstruction.events[0].claims[0].evidenceType, 'observed');
check('the claim is marked confirmed', observed.reconstruction.events[0].claims[0].confirmed, true);
check('the event is confirmed', observed.reconstruction.events[0].confirmed, true);
check('the block has no unconfirmed event', renderReconstructionBlock(observed.reconstruction).includes('UNCONFIRMED EVENT'), false);
check('the block has no unconfirmed claim', renderReconstructionBlock(observed.reconstruction).includes('UNCONFIRMED — do not narrate'), false);

// --- 2. Confirm from stated/OCR evidence ------------------------------------
console.log('\n# Confirm from stated evidence');

const stated = confirmUnknownClaims(
  reconstruction(event([0, 0], [claim('the king is dead', 'unknown', [0])])),
  [panel(0, { ocr: 'The king is dead.' })]
);
check('the claim is promoted to stated', stated.reconstruction.events[0].claims[0].evidenceType, 'stated');
check('the block renders it as stated', renderReconstructionBlock(stated.reconstruction).includes('stated: the king is dead'), true);

// --- 3. Leave an unsupported claim unconfirmed ------------------------------
console.log('\n# Unsupported unknown stays unconfirmed');

const unresolved = confirmUnknownClaims(
  reconstruction(event([0, 1], [claim('the prisoner is the prince', 'unknown', [0])])),
  [panel(0, { visual: 'a guard stands at the gate' })]
);
check('the claim was checked', unresolved.report.checked, 1);
check('the claim is not confirmed', unresolved.report.confirmed, 0);
check('the claim is counted unresolved', unresolved.report.unconfirmed, 1);
check('the claim stays unknown', unresolved.reconstruction.events[0].claims[0].evidenceType, 'unknown');
check('the claim is marked unconfirmed', unresolved.reconstruction.events[0].claims[0].confirmed, false);
check('the event is unconfirmed', unresolved.reconstruction.events[0].confirmed, false);

const unresolvedBlock = renderReconstructionBlock(unresolved.reconstruction);
check('the block marks the event', unresolvedBlock.includes('UNCONFIRMED EVENT'), true);
check('the block marks the claim', unresolvedBlock.includes('UNCONFIRMED — do not narrate as a fact'), true);
check('the block warns against narrating it', unresolvedBlock.includes('do not build a scene around it'), true);

// --- 4. Mixed event ---------------------------------------------------------
console.log('\n# Mixed event');

const mixed = confirmUnknownClaims(
  reconstruction(event([0, 1], [
    claim('Kai enters the dungeon', 'observed', [0]),
    claim('the prisoner is the prince', 'unknown', [0])
  ])),
  [panel(0, { visual: 'Kai enters a dungeon', ocr: '' })]
);
check('the event stays confirmed', mixed.reconstruction.events[0].confirmed, true);
check('the resolved claim stays observed', mixed.reconstruction.events[0].claims[0].evidenceType, 'observed');
check('the unresolved claim is marked', mixed.reconstruction.events[0].claims[1].confirmed, false);
check('the event line has no event warning', renderReconstructionBlock(mixed.reconstruction).includes('UNCONFIRMED EVENT'), false);
check('the unresolved claim is still labelled', renderReconstructionBlock(mixed.reconstruction).includes('UNCONFIRMED — do not narrate as a fact'), true);

// --- 5. Inferred claims are untouched --------------------------------------
console.log('\n# Inferred claims are untouched');

const inferred = confirmUnknownClaims(
  reconstruction(event([0, 0], [claim('the king is dead', 'inferred', [0])])),
  [panel(0, { ocr: 'The king is dead.' })]
);
check('an inferred claim is not checked', inferred.report.checked, 0);
check('an inferred claim keeps its type', inferred.reconstruction.events[0].claims[0].evidenceType, 'inferred');
check('no confirmation flag is added', inferred.reconstruction.events[0].claims[0].confirmed, undefined);

// --- 6. No evidence / range fallback / no mutation --------------------------
console.log('\n# No evidence, range fallback and immutability');

const noPanels = confirmUnknownClaims(
  reconstruction(event([0, 1], [claim('Kai enters the dungeon', 'unknown', [5])])),
  []
);
check('a claim with no panel is not checked', noPanels.report.checked, 0);
check('it is not falsely marked unconfirmed', noPanels.reconstruction.events[0].claims[0].confirmed, undefined);
check('its event is not falsely marked unconfirmed', noPanels.reconstruction.events[0].confirmed, undefined);

const rangeFallback = confirmUnknownClaims(
  reconstruction(event([0, 1], [claim('Kai enters the dungeon', 'unknown', [])])),
  [panel(1, { visual: 'Kai enters a dungeon' })]
);
check('empty refs fall back to the event range', rangeFallback.report.confirmed, 1);

const original = reconstruction(event([0, 0], [claim('the prisoner is the prince', 'unknown', [0])]));
confirmUnknownClaims(original, [panel(0, { visual: 'a guard stands at the gate' })]);
check('the input claim is not mutated', original.events[0].claims[0].evidenceType, 'unknown');
check('the input claim has no confirmation flag', original.events[0].claims[0].confirmed, undefined);

// --- 7. Confirmation is idempotent -----------------------------------------
console.log('\n# Idempotence');

const twice = confirmUnknownClaims(observed.reconstruction, [panel(0, { visual: 'Kai enters a dark dungeon' })]);
check('running again changes nothing', twice.report.checked, 0);
check('the promoted claim stays observed', twice.reconstruction.events[0].claims[0].evidenceType, 'observed');

// --- 8. Beats respect confirmation -----------------------------------------
console.log('\n# Beats');

let beatPrompt = '';
const beatChat: LLMChatFn = async (messages) => {
  beatPrompt = messages[1].content;
  return JSON.stringify({
    beats: [
      {
        event_ids: [1],
        panels: [0],
        purpose: 'revelation',
        event: 'the prisoner is the prince',
        importance: 9,
        must_include: true
      }
    ],
    spine: 'one beat'
  });
};

const unconfirmedBeat = await buildStoryBeats(beatChat, {
  reconstruction: unresolved.reconstruction,
  panels: [panel(0, { visual: 'a guard stands at the gate' })]
});
check('the beat is built', unconfirmedBeat?.beats.length, 1);
check('the beat prompt marks the unconfirmed event', beatPrompt.includes('[UNCONFIRMED'), true);
check('the beat prompt says to omit it', beatPrompt.includes('prefer to omit'), true);
check('the beat is unconfirmed', unconfirmedBeat?.beats[0].confirmed, false);
check('the beat cannot be must-include', unconfirmedBeat?.beats[0].mustInclude, false);
check('the beat weight is capped', unconfirmedBeat?.beats[0].importance, 2);
check('the beat block marks it', renderBeatBlock(unconfirmedBeat).includes('UNCONFIRMED'), true);
check('the beat block says to omit it', renderBeatBlock(unconfirmedBeat).includes('prefer to omit it'), true);

const confirmedBeat = await buildStoryBeats(beatChat, {
  reconstruction: observed.reconstruction,
  panels: [panel(0, { visual: 'Kai enters a dark dungeon' })]
});
check('a confirmed beat keeps must-include', confirmedBeat?.beats[0].mustInclude, true);
check('a confirmed beat keeps its weight', confirmedBeat?.beats[0].importance, 9);
check('a confirmed beat is not marked unconfirmed', renderBeatBlock(confirmedBeat).includes('UNCONFIRMED'), false);

// --- 9. Summary -------------------------------------------------------------
console.log('');
if (failures > 0) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All claim-confirmation checks passed.');
