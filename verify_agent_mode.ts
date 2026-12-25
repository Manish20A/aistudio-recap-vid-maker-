/**
 * Agent Mode harness.
 *
 * Proves the external-coding-agent contract without any LLM call:
 *   1. OCR cleaning drops garbled / promo / empty text and keeps low-confidence text marked `low`,
 *   2. scene-ID normalization accepts s1 / S1 / S001 and leaves unknowns alone,
 *   3. decisions parsing accepts the canonical shape and the compact alternate, rejects unknown
 *      scene IDs, lets drops win over beats, dedupes and caps fields,
 *   4. script parsing accepts JSONL, JSON arrays, `{scenes:[...]}`, single entries, scene maps,
 *      code fences and BOMs, and reports unknown / duplicate / non-string entries,
 *   5. validation reports every error code (missing_line, dropped_scene_narrated,
 *      silent_with_evidence, silent_key_beat, too_short, too_long, unclean_line, copied_ocr,
 *      stock_cliche_only) and warning code (stock_capped, repairable, quality_*), groups issues
 *      and caps scene IDs / items,
 *   6. finalize helper repairs lines and applies the one-use stock-phrase cap deterministically,
 *   7. the project builder maps kept scenes to panels, durations, ledger, coverage and story arc,
 *   8. the Express router runs the full lifecycle over HTTP (files upload, URL scrape/download with
 *      proxy unwrapping + Referer retry, zip expansion, progress, edits, merge, validation,
 *      finalize, project fetch, lock, delete, stale recovery, busy guard) using the real Python
 *      artifact helper (OCR off) plus a mocked helper for deterministic branch coverage.
 *
 * Run with: npx tsx verify_agent_mode.ts  (or npm run verify:agent)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import JSZip from 'jszip';
import {
  AGENT_ALLOWED_FILES,
  AGENT_FILES,
  AGENT_LAYOUT,
  cleanSceneOcr,
  countSentences,
  countWords,
  emptyDecisions,
  normalizeSceneId,
  parseDecisionsInput,
  parseScriptInput,
  previewText,
  renderAgentPrompt,
  renderStoryBible,
  sceneHasOcrEvidence,
  sceneIdSet,
  scriptEntriesToMap,
  truncateText
} from './src/server/agentCore.js';
import type { AgentScene, AgentScriptEntry } from './src/server/agentCore.js';
import {
  buildAgentProject,
  computeFinalNarrations,
  estimateSceneDuration,
  hasCopiedOcrNgram,
  repairLineForAgent,
  summarizeValidation,
  toScriptMap,
  validateAgentScript
} from './src/server/agentValidation.js';
import { createAgentRouter, normalizeImageUrl } from './src/server/agentMode.js';

let checks = 0;
let failures = 0;
const failedLabels: string[] = [];
const section = (name: string) => console.log(`\n# ${name}`);
const check = (label: string, actual: unknown, expected: unknown) => {
  checks++;
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) return;
  failures++;
  failedLabels.push(label);
  console.log(`FAIL ${label} -> got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);
};
const checkTrue = (label: string, cond: boolean, detail?: unknown) => {
  checks++;
  if (cond) return;
  failures++;
  failedLabels.push(label);
  console.log(`FAIL ${label}${detail !== undefined ? ` -> ${JSON.stringify(detail)}` : ''}`);
};

const sceneFromId = (id: string): AgentScene => {
  const ocr = cleanSceneOcr({ text: '', confidence: 0.9 });
  const n = Number(String(id).replace(/^S/, '')) || 1;
  return {
    sceneId: id,
    panelId: `P${String(n).padStart(3, '0')}`,
    sourceIndex: n - 1,
    file: `panels/P${String(n).padStart(3, '0')}.jpg`,
    width: 800,
    height: 600,
    aspectRatio: 1.33,
    ocr,
    hasEvidence: sceneHasOcrEvidence(ocr),
    flags: []
  };
};

const makeScene = (id: string, ocrText = '', confidence = 0.95, extra: Partial<AgentScene> = {}): AgentScene => {
  const ocr = cleanSceneOcr({ text: ocrText, confidence });
  const base = sceneFromId(id);
  return { ...base, ocr, hasEvidence: sceneHasOcrEvidence(ocr), ...extra };
};

const findGroup = (result: any, code: string): any =>
  (result.errors as any[]).find((g) => g.code === code) ||
  (result.warnings as any[]).find((g) => g.code === code);

// ---------------------------------------------------------------------------
// 1. OCR cleaning
// ---------------------------------------------------------------------------
function testOcrCleaning(): void {
  section('OCR cleaning & evidence');
  const okOcr = cleanSceneOcr({ text: '  The old master   reveals a hidden seal. ', confidence: 0.92 });
  check('ok: quality', okOcr.quality, 'ok');
  check('ok: text collapsed', okOcr.text, 'The old master reveals a hidden seal.');
  check('ok: confidence rounded', okOcr.confidence, 0.92);
  check('ok: rawChars = collapsed source length', okOcr.rawChars, 37);
  check('ok: evidence true', sceneHasOcrEvidence(okOcr), true);

  const lowOcr = cleanSceneOcr({ text: 'The old master reveals a hidden seal.', confidence: 0.3 });
  check('low: kept but marked low', [lowOcr.quality, lowOcr.text], ['low', 'The old master reveals a hidden seal.']);
  check('low: still counts as evidence', sceneHasOcrEvidence(lowOcr), true);
  check('boundary 0.55 stays ok', cleanSceneOcr({ text: 'The old master reveals a hidden seal.', confidence: 0.55 }).quality, 'ok');

  const garbleToken = cleanSceneOcr({ text: 'mlst congeratlla shlt', confidence: 0.9 });
  check('garbled token: blanked', [garbleToken.quality, garbleToken.text], ['garbled', '']);
  check('garbled: no evidence', sceneHasOcrEvidence(garbleToken), false);
  const garbleShort = cleanSceneOcr({ text: 'a b', confidence: 0.9 });
  check('under 3 letters: garbled', [garbleShort.quality, garbleShort.text], ['garbled', '']);

  const promo = cleanSceneOcr({ text: 'Join our Discord for early access to the latest chapters!', confidence: 0.99 });
  check('promo: blanked', [promo.quality, promo.text], ['promo', '']);
  check('promo: no evidence', sceneHasOcrEvidence(promo), false);

  const empty = cleanSceneOcr({ text: '   ', confidence: 0.5 });
  check('empty: quality', [empty.quality, empty.text], ['empty', '']);
  check('unavailable: error field', cleanSceneOcr({ text: '', error: 'reader crashed' }).quality, 'unavailable');
  check('unavailable: undefined', cleanSceneOcr(undefined).quality, 'unavailable');
  check('unavailable: null', cleanSceneOcr(null).quality, 'unavailable');

  const three = cleanSceneOcr({ text: 'abc', confidence: 0.9 });
  check('short ok text has no evidence (<6 alnum)', [three.quality, sceneHasOcrEvidence(three)], ['ok', false]);
}

// ---------------------------------------------------------------------------
// 2. Scene-ID normalization
// ---------------------------------------------------------------------------
function testSceneIds(): void {
  section('Scene ID normalization');
  const ids = new Set(['S01', 'S02', 'S10', 'S100']);
  check('lowercase unpadded', normalizeSceneId('s1', ids), 'S01');
  check('uppercase unpadded', normalizeSceneId('S2', ids), 'S02');
  check('zero padded', normalizeSceneId('S010', ids), 'S10');
  check('three digits with zero pad', normalizeSceneId('S100', ids), 'S100');
  check('lowercase three digits', normalizeSceneId('s100', ids), 'S100');
  check('unknown is returned as-is', normalizeSceneId('S99', ids), 'S99');
  check('empty is empty', normalizeSceneId('', ids), '');
  check('sceneIdSet builds a set', Array.from(sceneIdSet([{ sceneId: 'S01' }, { sceneId: 'S02' }])).sort(), ['S01', 'S02']);
}

// ---------------------------------------------------------------------------
// 3. Decisions parsing
// ---------------------------------------------------------------------------
function testDecisionsParsing(): void {
  section('Decisions parsing');
  const valid = new Set(['S01', 'S02', 'S03', 'S04']);

  const canonical = parseDecisionsInput(
    {
      version: 1,
      storyBible: {
        genreTone: ' dark   fantasy ',
        synopsis: 'A synopsis.',
        characters: [
          { name: 'Hero', role: 'protagonist', facts: 'Carries a blade.' },
          { name: ' hero ', role: 'duplicate', facts: 'ignored' },
          'Mentor',
          { role: 'no name' }
        ],
        terms: ['Blade', 'blade', 'The Order'],
        continuity: 'Night.'
      },
      drops: [{ sceneId: 's4', reason: '  filler   panel ' }, 'S03'],
      beats: [
        { sceneId: 's1', beat: 'Hero enters the ring.', weight: 'KEY', characters: ['Hero', 'Hero', 'Mentor'] },
        { sceneId: 'S02', beat: 'Mentor watches.', weight: 'boss' },
        { sceneId: 'S03', beat: 'Dropped beat loses', weight: 'key' },
        { sceneId: 'S04', beat: 'dropped too', weight: 'key' }
      ],
      notes: ' Keep consistent. '
    },
    valid
  );
  check('canonical: no errors', canonical.errors, []);
  check('canonical: version + updatedAt number', [canonical.value.version, typeof canonical.value.updatedAt], [1, 'number']);
  check('canonical: genreTone trimmed/collapsed', canonical.value.storyBible.genreTone, 'dark fantasy');
  check('canonical: synopsis + continuity', [canonical.value.storyBible.synopsis, canonical.value.storyBible.continuity], ['A synopsis.', 'Night.']);
  check('canonical: cast deduped, string shorthand, nameless skipped', canonical.value.storyBible.characters, [
    { name: 'Hero', role: 'protagonist', facts: 'Carries a blade.' },
    { name: 'Mentor', role: '', facts: '' }
  ]);
  check('canonical: terms deduped case-insensitively', canonical.value.storyBible.terms, ['Blade', 'The Order']);
  check('canonical: drops sorted + reason cleaned + default reason', canonical.value.drops, [
    { sceneId: 'S03', reason: 'not needed for the recap' },
    { sceneId: 'S04', reason: 'filler panel' }
  ]);
  check('canonical: drops win over beats; weights normalized', canonical.value.beats, [
    { sceneId: 'S01', beat: 'Hero enters the ring.', weight: 'key', characters: ['Hero', 'Mentor'] },
    { sceneId: 'S02', beat: 'Mentor watches.', weight: 'support', characters: [] }
  ]);
  check('canonical: notes trimmed', canonical.value.notes, 'Keep consistent.');

  const alt = parseDecisionsInput(
    {
      scenes: [
        { sceneId: 's2', keep: false, reason: 'promo text' },
        { sceneId: 'S01', beat: 'Hero enters.', weight: 'key', characters: ['Hero'] },
        { sceneId: 'S03' },
        { sceneId: 'S04', drop: true }
      ],
      storyBible: { genreTone: 'action' }
    },
    valid
  );
  check('alternate: no errors', alt.errors, []);
  check('alternate: drops (drop:true + keep:false)', alt.value.drops, [
    { sceneId: 'S02', reason: 'promo text' },
    { sceneId: 'S04', reason: 'not needed for the recap' }
  ]);
  check('alternate: beats (scene without beat fields ignored)', alt.value.beats, [
    { sceneId: 'S01', beat: 'Hero enters.', weight: 'key', characters: ['Hero'] }
  ]);
  check('alternate: genreTone', alt.value.storyBible.genreTone, 'action');

  const altDropWins = parseDecisionsInput(
    {
      scenes: [
        { sceneId: 'S01', keep: false, reason: 'cut' },
        { sceneId: 'S01', beat: 'x', weight: 'key' }
      ]
    },
    valid
  );
  check('alternate: drop wins over beat for the same scene', [altDropWins.value.drops.length, altDropWins.value.beats.length], [1, 0]);

  const unknown = parseDecisionsInput(
    { drops: [{ sceneId: 'S77', reason: 'x' }], beats: [{ sceneId: 'S88', beat: 'b' }] },
    valid
  );
  check('unknown: nothing silently kept', [unknown.value.drops.length, unknown.value.beats.length], [0, 0]);
  check('unknown: two errors', unknown.errors.length, 2);
  checkTrue('unknown: drop error names S77', unknown.errors.some((e) => e.includes('S77') && e.includes('drops[0]')), unknown.errors);
  checkTrue('unknown: beat error names S88', unknown.errors.some((e) => e.includes('S88') && e.includes('beats[0]')), unknown.errors);

  const malformed = parseDecisionsInput({ drops: [42, { reason: 'x' }], beats: ['nope'] }, valid);
  check('malformed entries produce errors', malformed.errors.length, 3);
  checkTrue('malformed drops[0]', malformed.errors.some((e) => e.includes('drops[0]') && e.includes('object')), malformed.errors);
  checkTrue('malformed drops[1] missing sceneId', malformed.errors.some((e) => e.includes('drops[1]') && e.includes('missing sceneId')), malformed.errors);
  checkTrue('malformed beats[0]', malformed.errors.some((e) => e.includes('beats[0]') && e.includes('object')), malformed.errors);

  const fromString = parseDecisionsInput('\uFEFF' + JSON.stringify({ drops: ['S01'], storyBible: { genreTone: 't' } }), valid);
  check('JSON string accepted with BOM stripped', [fromString.errors.length, fromString.value.drops[0]?.sceneId], [0, 'S01']);
  checkTrue('invalid JSON string errors', parseDecisionsInput('{not json', valid).errors[0].startsWith('invalid JSON'));
  check('array rejected', parseDecisionsInput([], valid).errors, ['decisions must be a JSON object']);
  const empty = parseDecisionsInput({}, valid);
  check('empty object is clean', empty.errors, []);
  check('empty decisions defaults', [empty.value.drops, empty.value.beats, empty.value.notes, empty.value.storyBible.genreTone], [[], [], '', '']);

  const capped = parseDecisionsInput(
    {
      storyBible: {
        genreTone: 'g'.repeat(200),
        synopsis: 's'.repeat(3500),
        continuity: 'c'.repeat(2500),
        characters: Array.from({ length: 45 }, (_, i) => ({
          name: `Char ${i + 1}`,
          role: 'r'.repeat(120),
          facts: 'f'.repeat(700)
        })),
        terms: Array.from({ length: 50 }, (_, i) => `term ${i + 1}`)
      },
      drops: [{ sceneId: 'S01', reason: 'r'.repeat(300) }],
      beats: [{ sceneId: 'S02', beat: 'b'.repeat(500), characters: Array.from({ length: 20 }, (_, i) => `c${i + 1}`) }],
      notes: 'n'.repeat(2500)
    },
    valid
  );
  check('caps: genreTone 100', capped.value.storyBible.genreTone.length, 100);
  check('caps: synopsis 3000', capped.value.storyBible.synopsis.length, 3000);
  check('caps: continuity 2000', capped.value.storyBible.continuity.length, 2000);
  check('caps: cast 40', capped.value.storyBible.characters.length, 40);
  check('caps: role 80', capped.value.storyBible.characters[0].role.length, 80);
  check('caps: facts 500', capped.value.storyBible.characters[0].facts.length, 500);
  check('caps: terms 40', capped.value.storyBible.terms.length, 40);
  check('caps: drop reason 240', capped.value.drops[0].reason.length, 240);
  check('caps: beat 400', capped.value.beats[0].beat.length, 400);
  check('caps: beat characters 12', capped.value.beats[0].characters.length, 12);
  check('caps: notes 2000', capped.value.notes.length, 2000);
}

// ---------------------------------------------------------------------------
// 4. Script parsing
// ---------------------------------------------------------------------------
function testScriptParsing(): void {
  section('Script parsing');
  const sids = new Set(['S01', 'S02', 'S03']);

  const jsonl = '\uFEFF```jsonl\n{"sceneId":"s1","narration":"  He steps   into the ring. "}\n\n{"sceneId":"S02","text":"She turns."}\n{"id":"S003","line":"They wait."}\n```\n';
  const p1 = parseScriptInput(jsonl, sids);
  check('JSONL: no errors', p1.errors, []);
  check('JSONL: fences/BOM stripped, IDs normalized, whitespace collapsed, aliases read', p1.value, [
    { sceneId: 'S01', narration: 'He steps into the ring.' },
    { sceneId: 'S02', narration: 'She turns.' },
    { sceneId: 'S03', narration: 'They wait.' }
  ]);

  const arr = parseScriptInput(
    [
      { sceneId: 'S01', narration: 'A.' },
      { sceneId: 'S02', narration: '' }
    ],
    sids
  );
  check('array accepted (blank narration = silent hold, not an error)', arr, {
    value: [
      { sceneId: 'S01', narration: 'A.' },
      { sceneId: 'S02', narration: '' }
    ],
    errors: []
  });

  const wrapped = parseScriptInput('```json\n{"scenes":[{"sceneId":"S03","narration":"C."}]}\n```', sids);
  check('{scenes:[...]} + fences accepted', wrapped.errors, []);
  check('{scenes:[...]} value', wrapped.value, [{ sceneId: 'S03', narration: 'C.' }]);

  check('single entry object accepted', parseScriptInput({ sceneId: 'S02', narration: 'B.' }, sids).value, [{ sceneId: 'S02', narration: 'B.' }]);
  const singleStr = parseScriptInput('{"sceneId":"S02","narration":"B."}', sids);
  check('single-entry JSON string accepted', [singleStr.errors.length, singleStr.value[0]?.sceneId], [0, 'S02']);

  const map = parseScriptInput('{"s1":"One.","S02":"","S03":"Three."}', sids);
  check('sceneId->narration map accepted', map.errors.length === 0 ? map.value : map, [
    { sceneId: 'S01', narration: 'One.' },
    { sceneId: 'S02', narration: '' },
    { sceneId: 'S03', narration: 'Three.' }
  ]);
  checkTrue('map with unknown key rejected', parseScriptInput('{"S01":"One.","NOPE":"x"}', sids).errors.length > 0);
  checkTrue('JSON object that is neither scenes nor entry rejected', parseScriptInput('{"foo":1,"bar":2}', sids).errors.length > 0);

  const bad = parseScriptInput(
    [
      '{"sceneId":"S99","narration":"x"}',
      '{"sceneId":"S01","narration":"one"}',
      '{"sceneId":"s1","narration":"two"}',
      '{"sceneId":"S02","narration":123}',
      '{"narration":"no id"}',
      '{"sceneId":"S03"}',
      'not json at all'
    ].join('\n'),
    sids
  );
  check('bad JSONL: five errors', bad.errors.length, 5);
  checkTrue('bad JSONL: unknown scene', bad.errors.some((e) => e.includes('line 1') && e.includes('S99')), bad.errors);
  checkTrue('bad JSONL: duplicate id', bad.errors.some((e) => e.includes('line 3') && e.includes('duplicate')), bad.errors);
  checkTrue('bad JSONL: narration must be a string', bad.errors.some((e) => e.includes('line 4') && e.includes('narration must be a string')), bad.errors);
  checkTrue('bad JSONL: missing sceneId', bad.errors.some((e) => e.includes('line 5') && e.includes('missing sceneId')), bad.errors);
  checkTrue('bad JSONL: invalid JSON', bad.errors.some((e) => e.includes('line 7') && e.includes('invalid JSON')), bad.errors);
  check('bad JSONL: only valid rows survive', bad.value, [
    { sceneId: 'S01', narration: 'one' },
    { sceneId: 'S03', narration: '' }
  ]);

  checkTrue('array item must be an object', parseScriptInput([42], sids).errors.length > 0);
  checkTrue('non-string/object input rejected', parseScriptInput(42, sids).errors.length > 0);
  check('blank input is an empty valid script', parseScriptInput('   \n ', sids), { value: [], errors: [] });

  const mapObj = scriptEntriesToMap([
    { sceneId: 'S01', narration: 'one' },
    { sceneId: 'S02', narration: '' }
  ]);
  check('scriptEntriesToMap', [mapObj.get('S01'), mapObj.has('S02'), mapObj.get('S02')], ['one', true, '']);
  check('toScriptMap accepts record + array', [toScriptMap({ S01: 'x' }).get('S01'), toScriptMap([{ sceneId: 'S02', narration: 'y' }]).get('S02')], ['x', 'y']);
}

// ---------------------------------------------------------------------------
// 5. Validation
// ---------------------------------------------------------------------------
function testValidation(): void {
  section('Validation: silent holds, drops, missing lines');
  {
    const scenes = [
      makeScene('S01', 'The ancient dragon awakens beneath the frozen mountain tonight'),
      makeScene('S02', 'The old master reveals a hidden seal beneath his sleeve', 0.3),
      makeScene('S03', 'mlst congeratlla shlt'),
      makeScene('S04', 'Join our Discord for early access to the latest chapters!'),
      makeScene('S05', ''),
      makeScene('S06', 'She grabs the broken blade and turns to face the guards')
    ];
    const decisions = parseDecisionsInput(
      {
        drops: [{ sceneId: 'S04', reason: 'promo card' }],
        beats: [
          { sceneId: 'S05', beat: 'silent stare', weight: 'key' },
          { sceneId: 'S03', beat: 'garbled beat', weight: 'support' }
        ]
      },
      sceneIdSet(scenes)
    ).value;
    const script = new Map<string, string>([
      ['S01', ''],
      ['S02', 'She grabs the broken blade and turns to face the guards.'],
      ['S03', ''],
      ['S04', 'The champion laughs, then drives a fist into his ribs.'],
      ['S05', '']
    ]);
    const result = validateAgentScript({ scenes, decisions, script });
    check('ok false', result.ok, false);
    check('four errors', result.errorCount, 4);
    check('error codes in first-seen order', result.errors.map((g) => g.code), [
      'silent_with_evidence',
      'dropped_scene_narrated',
      'silent_key_beat',
      'missing_line'
    ]);
    check('silent_with_evidence scene', findGroup(result, 'silent_with_evidence').sceneIds, ['S01']);
    check('silent_key_beat scene', findGroup(result, 'silent_key_beat').sceneIds, ['S05']);
    check('dropped_scene_narrated scene', findGroup(result, 'dropped_scene_narrated').sceneIds, ['S04']);
    check('missing_line scene', findGroup(result, 'missing_line').sceneIds, ['S06']);
    const swe = findGroup(result, 'silent_with_evidence');
    check('issue item shape', [swe.severity, swe.count, swe.items[0].sceneId, typeof swe.items[0].detail], ['error', 1, 'S01', 'string']);
    checkTrue('error item carries a suggestion', typeof swe.items[0].suggestion === 'string' && swe.items[0].suggestion.length > 0);
    check('stats', result.stats, {
      scenes: 6,
      kept: 5,
      dropped: 1,
      narrated: 1,
      silent: 4,
      silentWithEvidence: 1,
      silentNoEvidence: 1,
      words: 11,
      estSeconds: 14,
      estMinutes: 0.2
    });
    const summary = summarizeValidation(result);
    check('summary ok/errorCount', [summary.ok, summary.errorCount], [false, 4]);
    check('summary errorCodes', summary.errorCodes, {
      silent_with_evidence: 1,
      dropped_scene_narrated: 1,
      silent_key_beat: 1,
      missing_line: 1
    });
    check('summary counts + estSeconds', [summary.kept, summary.narrated, summary.silent, summary.estSeconds], [5, 1, 4, 14]);
    checkTrue('summary warningCodes object', typeof summary.warningCodes === 'object' && summary.warningCodes !== null);
  }

  section('Validation: line gates, copied OCR, lengths');
  {
    const scenes = [
      makeScene('S01', 'The ancient dragon awakens beneath the frozen mountain tonight'),
      makeScene('S02'),
      makeScene('S03'),
      makeScene('S04'),
      makeScene('S05'),
      makeScene('S06'),
      makeScene('S07'),
      makeScene('S08')
    ];
    const script = new Map<string, string>([
      ['S01', 'The ancient dragon awakens beneath the frozen mountain.'],
      ['S02', 'He falls.'],
      ['S03', 'He steps into the ring and challenges the champion. The champion laughs, then drives a fist into his ribs. She grabs the broken blade and turns to face the guards.'],
      ['S04', `"I can't believe you did this!"`],
      ['S05', 'The protagonist steps into the ring and challenges the champion.'],
      ['S06', 'This panel shows the champion laughing at the challenger.'],
      ['S07', 'The champion laughs, then drives a fist into his ribs.'],
      ['S08', '']
    ]);
    const result = validateAgentScript({ scenes, decisions: emptyDecisions(), script });
    check('ok false', result.ok, false);
    check('copied_ocr catches the 8-word copy', findGroup(result, 'copied_ocr').sceneIds, ['S01']);
    checkTrue('too_short catches "He falls."', findGroup(result, 'too_short').sceneIds.includes('S02'));
    check('too_long catches 3 sentences', findGroup(result, 'too_long').sceneIds, ['S03']);
    const unclean = findGroup(result, 'unclean_line');
    checkTrue('unclean_line covers raw dialogue, placeholder repair, panel description', ['S04', 'S05', 'S06'].every((id) => unclean.sceneIds.includes(id)), unclean.sceneIds);
    checkTrue('clean lines are not flagged unclean', !unclean.sceneIds.includes('S07'), unclean.sceneIds);
    const rawItem = unclean.items.find((i: any) => i.sceneId === 'S04');
    checkTrue('raw dialogue diagnosis', rawItem.detail.includes('raw dialogue'), rawItem);
    checkTrue('raw dialogue has no passing repair suggestion', !rawItem.suggestion, rawItem);
    const placeholderItem = unclean.items.find((i: any) => i.sceneId === 'S05');
    check('unclean suggestion is the repaired, gate-passing line', placeholderItem.suggestion, 'He steps into the ring and challenges the champion.');
    const panelItem = unclean.items.find((i: any) => i.sceneId === 'S06');
    checkTrue('panel-description diagnosis', panelItem.detail.includes('meta/staging') && panelItem.detail.includes('panel'), panelItem);
    checkTrue('no errors on the clean narrated scene', !result.errors.some((g: any) => g.sceneIds.includes('S07')), result.errors.map((g: any) => [g.code, g.sceneIds]));
    check('silent non-key scene without evidence is allowed', [result.stats.narrated, result.stats.silent, result.stats.silentNoEvidence], [7, 1, 1]);
    const repairable = findGroup(result, 'repairable');
    checkTrue('repairable warns S04 + S05', repairable.sceneIds.includes('S04') && repairable.sceneIds.includes('S05'), repairable.sceneIds);
    check('repairable suggestion for S05', repairable.items.find((i: any) => i.sceneId === 'S05').suggestion, 'He steps into the ring and challenges the champion.');
    check('summary.errorCodes keys', Object.keys(summarizeValidation(result).errorCodes).sort(), ['copied_ocr', 'too_long', 'too_short', 'unclean_line']);
    checkTrue('summary.warningCodes has quality warnings', summarizeValidation(result).warningCodes.quality_repetition >= 1);
  }

  section('Validation: stock-phrase cap');
  {
    const docket = 'The ancient dragon awakens beneath the frozen mountain tonight';
    const scenes = [makeScene('S01', docket), makeScene('S02', docket), makeScene('S03', docket), makeScene('S04', docket)];
    const script = new Map<string, string>([
      ['S01', 'Suddenly, the old master reveals a hidden seal beneath his sleeve.'],
      ['S02', 'To his surprise, she grabs the broken blade and turns to face the guards.'],
      ['S03', 'Suddenly, to his surprise.'],
      ['S04', 'Suddenly, she grabs the broken blade and turns to face the guards.']
    ]);
    const result = validateAgentScript({ scenes, decisions: emptyDecisions(), script });
    const cliche = findGroup(result, 'stock_cliche_only');
    check('stock_cliche_only is an error on an evidence panel', [cliche.severity, cliche.sceneIds], ['error', ['S03']]);
    const capped = findGroup(result, 'stock_capped');
    check('stock_capped warns the trimmed line', [capped.severity, capped.count, capped.sceneIds], ['warning', 1, ['S04']]);
    check('stock_capped suggestion is the trimmed line', capped.items[0].suggestion, 'She grabs the broken blade and turns to face the guards.');
    checkTrue('robotic phrase warning present', result.warnings.some((g) => g.code === 'quality_robotic_phrase' && g.sceneIds.includes('S04')));

    const warnScenes = [makeScene('S01'), makeScene('S02')];
    const warnScript = new Map<string, string>([
      ['S01', 'Suddenly, the old master reveals a hidden seal beneath his sleeve.'],
      ['S02', 'Suddenly.']
    ]);
    const warnResult = validateAgentScript({ scenes: warnScenes, decisions: emptyDecisions(), script: warnScript });
    checkTrue('no stock_cliche_only error without evidence', !warnResult.errors.some((g) => g.code === 'stock_cliche_only'), warnResult.errors.map((g) => g.code));
    const warnCapped = findGroup(warnResult, 'stock_capped');
    checkTrue('stock_capped turns it into a silent hold (no suggestion)', warnCapped.sceneIds.includes('S02') && warnCapped.items[0].detail.includes('silent hold') && !warnCapped.items[0].suggestion, warnCapped.items);
  }

  section('Validation: quality warnings, grouping caps, silent holds');
  {
    const repeatScenes = [makeScene('S01'), makeScene('S02')];
    const repeatScript = new Map<string, string>([
      ['S01', 'The champion throws his head back and laughs.'],
      ['S02', 'The champion drives a fist into his ribs.']
    ]);
    const repeatResult = validateAgentScript({ scenes: repeatScenes, decisions: emptyDecisions(), script: repeatScript });
    check('repeated opening: no errors', [repeatResult.ok, repeatResult.errorCount], [true, 0]);
    const opening = findGroup(repeatResult, 'quality_repeated_opening');
    check('quality_repeated_opening flagged on the second line', [opening.severity, opening.sceneIds], ['warning', ['S02']]);
  }
  {
    const many = Array.from({ length: 30 }, (_, i) => sceneFromId(`S${String(i + 1).padStart(2, '0')}`));
    const result = validateAgentScript({ scenes: many, decisions: emptyDecisions(), script: new Map() });
    check('30 missing lines = 30 errors in 1 group', [result.errorCount, result.errors.length], [30, 1]);
    const g = result.errors[0];
    check('group counts', [g.code, g.count, g.severity], ['missing_line', 30, 'error']);
    check('group sceneIds capped at 24', g.sceneIds.length, 24);
    check('group moreScenes', g.moreScenes, 6);
    check('group items capped at 6', g.items.length, 6);
    check('group moreItems', g.moreItems, 24);
    check('group item sceneIds', [g.items[0].sceneId, g.items[5].sceneId], ['S01', 'S06']);
    check('stats for 30 silent scenes', [result.stats.scenes, result.stats.kept, result.stats.silent, result.stats.estSeconds, result.stats.estMinutes], [30, 30, 30, 75, 1.3]);
    check('summary errorCodes', summarizeValidation(result).errorCodes, { missing_line: 30 });
  }
  {
    const scenes = [sceneFromId('S01'), sceneFromId('S02')];
    const result = validateAgentScript({
      scenes,
      decisions: emptyDecisions(),
      script: new Map([
        ['S01', ''],
        ['S02', '']
      ])
    });
    check('deliberate silent holds without evidence are ok', [result.ok, result.errorCount, result.warningCount], [true, 0, 0]);
    check('silent hold stats', [result.stats.silent, result.stats.silentNoEvidence, result.stats.silentWithEvidence, result.stats.estSeconds], [2, 2, 0, 5]);
  }
  {
    const scenes = [makeScene('S01', 'The ancient dragon awakens beneath the frozen mountain tonight')];
    const result = validateAgentScript({
      scenes,
      decisions: emptyDecisions(),
      script: new Map([['S01', 'Suddenly, the old master reveals a hidden seal beneath his sleeve.']]),
      now: 1700000000123
    });
    check('checkedAt honours now', [result.version, result.checkedAt], [1, 1700000000123]);
  }
}

// ---------------------------------------------------------------------------
// 6. Finalize helpers
// ---------------------------------------------------------------------------
function testFinalizeHelpers(): void {
  section('Finalize helpers (repair + stock cap)');
  check('repairLineForAgent capitalizes repaired pronoun', repairLineForAgent('The protagonist steps into the ring and challenges the champion.'), 'He steps into the ring and challenges the champion.');
  check('repairLineForAgent keeps clean text unchanged', repairLineForAgent('The champion laughs, then drives a fist into his ribs.'), 'The champion laughs, then drives a fist into his ribs.');
  check('repairLineForAgent blank stays blank', repairLineForAgent('   '), '');

  const scenes = [sceneFromId('S01'), sceneFromId('S02'), sceneFromId('S03'), sceneFromId('S04')];
  const decisions = parseDecisionsInput({ drops: [{ sceneId: 'S04', reason: 'cut' }] }, sceneIdSet(scenes)).value;
  const script = new Map<string, string>([
    ['S01', 'Suddenly, the old master reveals a hidden seal beneath his sleeve.'],
    ['S02', 'Suddenly, she grabs the broken blade and turns to face the guards.'],
    ['S03', 'The protagonist steps into the ring and challenges the champion.'],
    ['S04', 'Ignored line for a dropped scene.']
  ]);
  const finalLines = computeFinalNarrations(scenes, decisions, script);
  check('dropped scene is excluded from final lines', finalLines.map((l) => l.sceneId), ['S01', 'S02', 'S03']);
  check('first stock label survives, second is trimmed', [finalLines[0].stockTrimmed, finalLines[1].stockTrimmed, finalLines[1].narration], [false, true, 'She grabs the broken blade and turns to face the guards.']);
  check('repaired flag + capitalized repair', [finalLines[2].repaired, finalLines[2].narration], [true, 'He steps into the ring and challenges the champion.']);

  check('estimateSceneDuration silent', estimateSceneDuration(''), 2.5);
  check('estimateSceneDuration floor 2.4', estimateSceneDuration('One'), 2.4);
  check('estimateSceneDuration 8 words = 3.0', estimateSceneDuration('one two three four five six seven eight'), 3);
  check('estimateSceneDuration 10 words = 3.8', estimateSceneDuration('one two three four five six seven eight nine ten'), 3.8);
  check('countWords / countSentences', [countWords('He stops. He turns!'), countSentences('He stops. He turns!')], [4, 2]);
  check('previewText / truncateText', [previewText('a'.repeat(10), 5), truncateText('a'.repeat(10), 5)], ['aaaa…', 'aaaa…']);

  section('Copied OCR n-gram');
  const ocr = 'The ancient dragon awakens beneath the frozen mountain tonight';
  check('6+ contiguous words copied', hasCopiedOcrNgram('The ancient dragon awakens beneath the frozen mountain.', ocr), true);
  check('case/punctuation insensitive', hasCopiedOcrNgram('the ancient dragon, awakens beneath the frozen!', ocr), true);
  check('5 words is not enough', hasCopiedOcrNgram('The ancient dragon awakens beneath.', ocr), false);
  check('reordered words are not a copy', hasCopiedOcrNgram('Frozen mountain the beneath awakens dragon ancient.', ocr), false);
}

// ---------------------------------------------------------------------------
// 7. Project builder + bible/prompt rendering
// ---------------------------------------------------------------------------
function testProjectBuilder(): void {
  section('Project builder');
  const scenes: AgentScene[] = [
    makeScene('S01', 'Clean ocr one', 0.9, {
      sourceIndex: 0,
      sourcePageUrl: 'https://cdn.test/page-1.jpg',
      sourcePageUrls: ['https://cdn.test/page-1.jpg']
    }),
    makeScene('S02', '', 0.9, {
      sourceIndex: 1,
      sourcePageUrl: 'https://cdn.test/page-2.jpg',
      sourcePageUrls: ['https://cdn.test/page-2.jpg']
    }),
    makeScene('S03', '', 0.9, { sourceIndex: 2 }),
    makeScene('S04', '', 0.9, { sourceIndex: 3, sourcePageUrl: 'https://cdn.test/page-4.jpg', sourcePageUrls: ['https://cdn.test/page-4.jpg'] })
  ];
  const decisions = parseDecisionsInput(
    {
      storyBible: {
        genreTone: 'dark revenge',
        synopsis: 'A challenger rises.',
        characters: [
          { name: 'Rin', role: 'protagonist', facts: 'A young fighter. He seeks revenge.' },
          { name: 'Kael', role: 'antagonist', facts: 'The reigning champion.' }
        ],
        terms: ['the ring'],
        continuity: 'Arena at night.'
      },
      drops: [{ sceneId: 'S03', reason: 'duplicate reaction' }],
      beats: [
        { sceneId: 'S01', beat: 'Rin steps into the ring.', weight: 'key', characters: ['Rin'] },
        { sceneId: 'S02', beat: 'Kael watches from the corner.', weight: 'support', characters: ['Kael'] },
        { sceneId: 'S03', beat: 'Dropped beat', weight: 'key' },
        { sceneId: 'S04', beat: 'Rin takes the belt.', weight: 'key', characters: ['Rin'] }
      ]
    },
    sceneIdSet(scenes)
  ).value;
  check('fixture decisions clean', decisions.drops.length === 1 && decisions.beats.length === 3, true);

  const finalMap = new Map<string, string>([
    ['S01', 'He steps into the ring and challenges the champion.'],
    ['S02', ''],
    ['S03', 'ignored'],
    ['S04', 'She grabs the broken blade and turns to face the guards.']
  ]);
  const built = buildAgentProject({
    sessionId: 'ag-test-0001',
    source: {
      kind: 'url',
      url: 'https://reader.test/ch/1',
      seriesTitle: 'Test Series',
      chapterTitle: 'Chapter 1',
      pageCount: 12
    },
    scenes,
    decisions,
    finalNarrations: finalMap,
    qualityDropped: 2,
    now: 1700000000000
  });
  const p = built.project;
  check('project id + titles + source', [p.id, p.seriesTitle, p.chapterTitle, p.sourceUrl, p.seriesKey], [
    'project-ag-test-0001',
    'Test Series',
    'Chapter 1',
    'https://reader.test/ch/1',
    'https://reader.test/ch/1'
  ]);
  check('project defaults', [p.tone, p.storyDensity, p.targetMinutes, p.narrationWpm, p.updatedAt], ['auto', 0.86, 9, 160, 1700000000000]);
  check('project settings copy createDefaultProject', [p.settings.voice, p.settings.voiceSpeed, p.settings.aspectRatio, p.settings.framingMode, p.settings.aiProvider, p.settings.automation.autoPublishPrivacy], ['cloned_voice', 1, '16:9', 'fit-blur', 'cloud', 'unlisted']);
  check('kept scenes only, reindexed panelIndex / original sourceIndex', p.scenes.map((s) => [s.id, s.panelId, s.panelIndex, s.sourceIndex]), [
    ['scene-s01', 'P001', 0, 0],
    ['scene-s02', 'P002', 1, 1],
    ['scene-s04', 'P004', 2, 3]
  ]);
  const urlBase = '/api/agent/sessions/ag-test-0001/panels/';
  check('scene image URLs', p.scenes.map((s) => [s.imageUrl, s.originalImageUrl, s.uncleanedImageUrl]), [
    [`${urlBase}P001.jpg`, `${urlBase}P001.jpg`, `${urlBase}P001.jpg`],
    [`${urlBase}P002.jpg`, `${urlBase}P002.jpg`, `${urlBase}P002.jpg`],
    [`${urlBase}P004.jpg`, `${urlBase}P004.jpg`, `${urlBase}P004.jpg`]
  ]);
  check('thumbnail is the first scene image', p.thumbnailUrl, `${urlBase}P001.jpg`);
  check('scene 1 fields', [
    p.scenes[0].narration,
    p.scenes[0].duration,
    p.scenes[0].cameraMotion,
    p.scenes[0].transition,
    p.scenes[0].sfx,
    p.scenes[0].intensity,
    p.scenes[0].audioUrl,
    p.scenes[0].ocrScanned,
    p.scenes[0].ocrText,
    p.scenes[0].visualDescription,
    p.scenes[0].charactersPresent,
    p.scenes[0].isSpeechBubbleCleaned,
    p.scenes[0].isMarginsTrimmed,
    p.scenes[0].isFlaggedForDeletion,
    p.scenes[0].fullStripSourceUrl,
    p.scenes[0].sourcePageUrl,
    p.scenes[0].sourcePageUrls
  ], [
    'He steps into the ring and challenges the champion.',
    3.4,
    'zoom-in',
    'whip-zoom',
    'none',
    'high',
    '',
    true,
    'Clean ocr one',
    'Rin steps into the ring.',
    ['Rin'],
    false,
    false,
    false,
    'https://cdn.test/page-1.jpg',
    'https://cdn.test/page-1.jpg',
    ['https://cdn.test/page-1.jpg']
  ]);
  check('scene 2 silent hold fields', [
    p.scenes[1].narration,
    p.scenes[1].duration,
    p.scenes[1].transition,
    p.scenes[1].intensity,
    p.scenes[1].visualDescription,
    p.scenes[1].charactersPresent,
    p.scenes[1].fullStripSourceUrl
  ], ['', 2.5, 'cross-fade', 'medium', 'Kael watches from the corner.', ['Kael'], 'https://cdn.test/page-2.jpg']);
  check('scene 3 fields', [p.scenes[2].narration, p.scenes[2].duration, p.scenes[2].transition, p.scenes[2].intensity, p.scenes[2].visualDescription], [
    'She grabs the broken blade and turns to face the guards.',
    4.1,
    'whip-zoom',
    'high',
    'Rin takes the belt.'
  ]);

  check('sceneLedger', (p.sceneLedger || []).map((l) => [l.label, l.sceneIndex, l.panelIndex, l.keep, l.narrativeValue, l.characters, l.visualDescription, l.continuity?.sceneTransitionType]), [
    ['Scene 1 (S01)', 0, 0, true, 'high', ['Rin'], 'Rin steps into the ring.', 'continuous_action'],
    ['Scene 2 (S02)', 1, 1, true, 'medium', ['Kael'], 'Kael watches from the corner.', 'continuous_action'],
    ['Scene 3 (S04)', 2, 2, true, 'high', ['Rin'], 'Rin takes the belt.', 'continuous_action']
  ]);
  check('slicedPanelCount counts scenes before drops', p.slicedPanelCount, 4);
  const cov = p.scriptCoverage!;
  check('scriptCoverage', {
    panels: cov.panels,
    scenes: cov.scenes,
    dropped: cov.dropped,
    slicedPanels: cov.slicedPanels,
    prunedBeforeScript: cov.prunedBeforeScript,
    toneApplied: cov.toneApplied,
    scriptWarnings: cov.scriptWarnings,
    characterBible: cov.characterBible
  }, {
    panels: 4,
    scenes: 3,
    dropped: [{ panelIndex: 2, reason: 'duplicate reaction' }],
    slicedPanels: 6,
    prunedBeforeScript: 2,
    toneApplied: 'dark revenge',
    scriptWarnings: [],
    characterBible: { characters: 2, facts: 3, state: 0 }
  });

  const arc = p.chapterStoryArc!;
  check('chapterStoryArc basics', [arc.seriesTitle, arc.genreTone, arc.synopsis, arc.analyzedPageCount], ['Test Series', 'dark revenge', 'A challenger rises.', 12]);
  check('chapterStoryArc cast', arc.characters, [
    { name: 'Rin', role: 'protagonist', appearanceOrPower: 'A young fighter. He seeks revenge.' },
    { name: 'Kael', role: 'antagonist', appearanceOrPower: 'The reigning champion.' }
  ]);
  check('chapterStoryArc keyMoments = kept key beats only', arc.keyMoments.map((m) => m.description), ['Rin steps into the ring.', 'Rin takes the belt.']);
  checkTrue('chapterStoryArc fullNarrativeFlow has no dropped beat', arc.fullNarrativeFlow.includes('Rin steps into the ring.') && !arc.fullNarrativeFlow.includes('Dropped beat'));

  check('import report summary', [built.importReport.sessionId, built.importReport.finalizedAt, built.importReport.kept, built.importReport.dropped, built.importReport.silent], ['ag-test-0001', 1700000000000, 3, 1, 1]);
  check('import report scenes', built.importReport.scenes.map((s) => [s.sceneId, s.panelId, s.sceneIndex, s.silent]), [
    ['S01', 'P001', 0, false],
    ['S02', 'P002', 1, true],
    ['S04', 'P004', 2, false]
  ]);
  check('import report droppedScenes', built.importReport.droppedScenes, [{ sceneId: 'S03', reason: 'duplicate reaction' }]);

  const fallback = buildAgentProject({
    sessionId: 'ag-test-0002',
    source: { kind: 'files', seriesTitle: '', chapterTitle: '' },
    scenes: [sceneFromId('S01')],
    decisions: emptyDecisions(1700000000001),
    finalNarrations: new Map([['S01', '']]),
    now: 1700000000001
  });
  check('fallback titles + silent project', [fallback.project.seriesTitle, fallback.project.chapterTitle, fallback.project.sourceUrl, fallback.project.chapterStoryArc?.genreTone, fallback.project.chapterStoryArc?.synopsis, fallback.project.scenes[0].duration], [
    'Manga Recap',
    'Agent Mode Chapter',
    '',
    'AI Agent Recap',
    'Chapter recap prepared in Agent Mode.',
    2.5
  ]);

  section('Story bible & prompt rendering');
  const bibleMd = renderStoryBible(decisions, scenes, 'ag-test-0001');
  checkTrue('bible header + sections', bibleMd.includes('# Story Bible — session ag-test-0001') && bibleMd.includes('## Cast') && bibleMd.includes('## Drops (1)'));
  checkTrue('bible lists cast role/facts', bibleMd.includes('**Rin** — protagonist: A young fighter. He seeks revenge.'));
  checkTrue('bible marks key beat with cast', bibleMd.includes('S01 ★ key [Rin]: Rin steps into the ring.'));
  checkTrue('bible lists drop reason', bibleMd.includes('S03: duplicate reaction'));
  checkTrue('bible omits empty notes', !bibleMd.includes('## Notes'));
  const bareBible = renderStoryBible(emptyDecisions(), scenes);
  checkTrue('bare bible has placeholders', bareBible.includes('_(not set)_') && bareBible.includes('_(no characters recorded yet)_'));

  const promptMd = renderAgentPrompt({ sessionId: 'ag-test-0001', baseUrl: 'http://localhost:5174/' });
  checkTrue('prompt names session + API base', promptMd.includes('ag-test-0001') && promptMd.includes('http://localhost:5174/api/agent/sessions/ag-test-0001/...'));
  checkTrue('prompt documents rules + codes', ['silent_with_evidence', 'copied_ocr', 'stock_cliche_only', 'dropped_scene_narrated', 'decisions.json', 'script.jsonl', 'Load in Studio', '3×3'].every((s) => promptMd.includes(s)));
  checkTrue('prompt tells the agent not to paste OCR/dialogue', promptMd.includes('Never copy printed text') && promptMd.includes('No meta or analysis voice'));
  checkTrue('prompt tells the agent to prefer drawn artwork over bubble-only panels', promptMd.includes('Prefer drawn artwork over speech bubbles') && promptMd.includes('Show the drawing, not the balloon') && promptMd.includes('bubble-only'));
  checkTrue('allowlist excludes session.json', AGENT_ALLOWED_FILES.has('decisions.json') && !AGENT_ALLOWED_FILES.has('session.json'));
}

// ---------------------------------------------------------------------------
// HTTP helpers for router tests
// ---------------------------------------------------------------------------
interface ApiResult {
  status: number;
  text: string;
  json: any;
  contentType: string;
}

async function api(
  base: string,
  pathname: string,
  options: { method?: string; json?: unknown; text?: string; contentType?: string } = {}
): Promise<ApiResult> {
  const headers: Record<string, string> = {};
  let body: string | undefined;
  if (options.json !== undefined) {
    body = JSON.stringify(options.json);
    headers['Content-Type'] = 'application/json';
  } else if (options.text !== undefined) {
    body = options.text;
    if (options.contentType) headers['Content-Type'] = options.contentType;
  }
  const res = await fetch(`${base}${pathname}`, { method: options.method || 'GET', headers, body });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, text, json, contentType: res.headers.get('content-type') || '' };
}

async function startRouterServer(
  router: express.Router
): Promise<{ base: string; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json({ limit: '80mb' }));
  app.use('/api/agent', router);
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: 'test_app_error', message: String(err?.message || err) });
  });
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      })
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitForSessionDone(base: string, id: string, timeoutMs = 300000): Promise<any> {
  const started = Date.now();
  for (;;) {
    const res = await api(base, `/api/agent/sessions/${id}`);
    const session = res.json?.session;
    if (session && session.status !== 'preparing') return session;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for session ${id}`);
    await sleep(250);
  }
}

/**
 * Deterministic stand-in for scripts/agent_artifacts.py: writes two panels per
 * source page and one JPEG-stub sheet per plan sheet. Used for URL scrape,
 * zip upload, busy-guard and stale-session coverage so those tests do not pay
 * EasyOCR / Pillow time.
 */
function makeMockPython(opts: { gate?: Promise<void>; calls?: string[][] } = {}) {
  return async (
    args: string[],
    onProgress: (evt: { phase?: string; current?: number; total?: number; message?: string }) => void
  ): Promise<{ done?: any }> => {
    opts.calls?.push(args);
    const dir = path.resolve(args[args.indexOf('--session-dir') + 1]);
    if (args[0] === 'prepare') {
      onProgress({ phase: 'prepare', current: 0, total: 1, message: 'mock prepare' });
      if (opts.gate) await opts.gate;
      const spec = JSON.parse(fs.readFileSync(path.join(dir, AGENT_FILES.prepareInput), 'utf-8'));
      const panels: any[] = [];
      let n = 0;
      for (const page of spec.pages || []) {
        for (let k = 0; k < 2; k++) {
          n++;
          const panelId = `P${String(n).padStart(3, '0')}`;
          const rel = `panels/${panelId}.jpg`;
          fs.mkdirSync(path.join(dir, 'panels'), { recursive: true });
          fs.writeFileSync(path.join(dir, rel), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
          panels.push({
            panelId,
            sourceIndex: n - 1,
            file: rel,
            width: 760,
            height: 500,
            aspectRatio: 1.52,
            sourcePage: page.file,
            sourcePageUrls: [page.sourceUrl],
            ocr: { text: '' }
          });
        }
      }
      const artifacts = {
        schemaVersion: 1,
        generatedAt: Date.now(),
        ocrEnabled: false,
        sourcePages: (spec.pages || []).length,
        strips: [],
        stats: {
          sourcePages: (spec.pages || []).length,
          slicedPanels: panels.length,
          qualityDropped: { 'blank-hole': 1 }
        },
        panels
      };
      fs.writeFileSync(path.join(dir, AGENT_FILES.artifacts), JSON.stringify(artifacts), 'utf-8');
      onProgress({ phase: 'prepare', current: 1, total: 1, message: 'mock prepare done' });
      return { done: { panels: panels.length } };
    }
    if (args[0] === 'sheets') {
      const plan = JSON.parse(fs.readFileSync(path.join(dir, AGENT_FILES.sheetPlan), 'utf-8'));
      fs.mkdirSync(path.join(dir, 'sheets'), { recursive: true });
      const sheets = plan.sheets.map((sheet: any) => {
        const file = `sheets/${sheet.sheetId}.jpg`;
        fs.writeFileSync(path.join(dir, file), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        return {
          sheetId: sheet.sheetId,
          file,
          width: 1260,
          height: 1800,
          cellScales: sheet.cells.map(() => 0.52)
        };
      });
      fs.writeFileSync(path.join(dir, AGENT_FILES.sheetsResult), JSON.stringify({ sheets }), 'utf-8');
      onProgress({ phase: 'sheets', current: sheets.length, total: sheets.length, message: 'mock sheets done' });
      return { done: { sheets: sheets.length } };
    }
    return { done: {} };
  };
}

async function routerTests(): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'recap-agent-verify-'));
  try {
    // -----------------------------------------------------------------------
    // URL scrape + download + zip upload + busy + stale (mocked network/helper)
    // -----------------------------------------------------------------------
    section('Router: URL scrape + download (mocked network + helper)');
    const mockRoot = path.join(tmpRoot, 'mock');
    const mockCalls: string[][] = [];
    const fetchCalls: Array<{ url: string; referer: string }> = [];
    const mockFetch = (async (input: any, init?: any) => {
      const url = String(input);
      const headers = new Headers(init?.headers || {});
      const referer = headers.get('referer') || '';
      fetchCalls.push({ url, referer });
      if (url === 'https://cdn.example.com/pages/01.png?token=abc') {
        if (referer === 'https://reader.example.com/') return new Response('forbidden', { status: 403 });
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: { 'content-type': 'image/png' }
        });
      }
      if (url === 'https://img.example.com/02.jpg') {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
          status: 200,
          headers: { 'content-type': 'image/jpeg' }
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
    const mockRouter = createAgentRouter({
      sessionRoot: mockRoot,
      ocr: false,
      projectRoot: process.cwd(),
      runPython: makeMockPython({ calls: mockCalls }),
      fetchImpl: mockFetch,
      scrapeImpl: async () => ({
        seriesTitle: 'Mock Scraper Series',
        chapterTitle: 'Chapter 42',
        url: 'https://reader.example.com/mock/chapter-42',
        imageUrls: [
          '/api/proxy-image?url=' + encodeURIComponent('https://cdn.example.com/pages/01.png?token=abc'),
          '//img.example.com/02.jpg',
          'https://missing.example.com/03.webp'
        ]
      })
    });
    const mockSrv = await startRouterServer(mockRouter);
    try {
      check('empty session list', (await api(mockSrv.base, '/api/agent/sessions')).json, { sessions: [] });

      check(
        'normalizeImageUrl unwraps proxy-image',
        normalizeImageUrl('/api/proxy-image?url=' + encodeURIComponent('https://cdn.example.com/a.webp?x=1'), 'https://reader.example.com/ch/1'),
        'https://cdn.example.com/a.webp?x=1'
      );
      check('normalizeImageUrl protocol-relative', normalizeImageUrl('//img.example.com/p.jpg', 'https://reader.example.com/ch/1'), 'https://img.example.com/p.jpg');
      check('normalizeImageUrl root-relative', normalizeImageUrl('/uploads/p.jpg', 'https://reader.example.com/ch/1'), 'https://reader.example.com/uploads/p.jpg');
      check('normalizeImageUrl absolute untouched', normalizeImageUrl('https://x.test/p.jpg', 'https://reader.example.com/ch/1'), 'https://x.test/p.jpg');

      const urlRes = await api(mockSrv.base, '/api/agent/sessions', {
        method: 'POST',
        json: { url: 'reader.example.com/mock/chapter-42' }
      });
      check('URL session created -> 201 preparing', [urlRes.status, urlRes.json.session.status, urlRes.json.session.source.kind], [201, 'preparing', 'url']);
      const urlId: string = urlRes.json.session.id;
      checkTrue('URL session id format', /^ag-[a-z0-9]+-[0-9a-f]{4}$/.test(urlId), urlId);
      check('URL normalized to https in session source', urlRes.json.session.source.url, 'https://reader.example.com/mock/chapter-42');
      check('URL session without titles starts blank (no placeholder persisted)', [
        urlRes.json.session.source.seriesTitle,
        urlRes.json.session.source.chapterTitle
      ], ['', '']);

      const urlSession = await waitForSessionDone(mockSrv.base, urlId);
      check('URL session ready with scraped metadata', [
        urlSession.status,
        urlSession.source.seriesTitle,
        urlSession.source.chapterTitle,
        urlSession.source.pageCount,
        urlSession.source.sheetCount
      ], ['ready', 'Mock Scraper Series', 'Chapter 42', 2, 1]);
      check('URL session counts (2 pages -> 4 panels -> 1 sheet; 3rd image 404 skipped)', [
        urlSession.counts.sourcePages,
        urlSession.counts.panels,
        urlSession.counts.scenes,
        urlSession.counts.sheets,
        urlSession.counts.kept,
        urlSession.counts.dropped,
        urlSession.counts.narrated,
        urlSession.counts.silent
      ], [2, 4, 4, 1, 4, 0, 0, 4]);
      check('URL session ends with no error + done progress', [urlSession.error, urlSession.progress.phase], [null, 'done']);
      check('staged pages use content-type extensions', fs.readdirSync(path.join(mockRoot, urlId, 'pages')).sort(), ['page-001.png', 'page-002.jpg']);
      const pngBytes = fs.readFileSync(path.join(mockRoot, urlId, 'pages', 'page-001.png'));
      check('staged page bytes downloaded', [pngBytes.length, pngBytes[0], pngBytes[1]], [4, 0x89, 0x50]);
      checkTrue(
        'blocked hotlink retried with image-origin Referer',
        fetchCalls.some((c) => c.url === 'https://cdn.example.com/pages/01.png?token=abc' && c.referer === 'https://reader.example.com/') &&
          fetchCalls.some((c) => c.url === 'https://cdn.example.com/pages/01.png?token=abc' && c.referer === 'https://cdn.example.com/'),
        fetchCalls
      );
      check('helper called with prepare + sheets and --no-ocr', mockCalls.map((a) => [a[0], a.includes('--no-ocr')]), [['prepare', true], ['sheets', false]]);

      // Optional URL titles: user-typed titles are overrides, scraped titles only fill gaps.
      const titledRes1 = await api(mockSrv.base, '/api/agent/sessions', {
        method: 'POST',
        json: { url: 'https://reader.example.com/mock/chapter-42', seriesTitle: '  My Own Title  ' }
      });
      const titledId1: string = titledRes1.json.session.id;
      check('URL session keeps user series title before scrape', [titledRes1.status, titledRes1.json.session.source.seriesTitle, titledRes1.json.session.source.chapterTitle], [201, 'My Own Title', '']);
      const titledSession1 = await waitForSessionDone(mockSrv.base, titledId1);
      check('URL session preserves user series title, fills blank chapter from scraper', [
        titledSession1.status,
        titledSession1.source.seriesTitle,
        titledSession1.source.chapterTitle
      ], ['ready', 'My Own Title', 'Chapter 42']);

      const titledRes2 = await api(mockSrv.base, '/api/agent/sessions', {
        method: 'POST',
        json: { url: 'https://reader.example.com/mock/chapter-42', chapterTitle: 'Side Story 3' }
      });
      const titledId2: string = titledRes2.json.session.id;
      const titledSession2 = await waitForSessionDone(mockSrv.base, titledId2);
      check('URL session preserves user chapter title, fills blank series from scraper', [
        titledSession2.status,
        titledSession2.source.seriesTitle,
        titledSession2.source.chapterTitle
      ], ['ready', 'Mock Scraper Series', 'Side Story 3']);

      const urlDir = path.join(mockRoot, urlId);
      const plan = JSON.parse(fs.readFileSync(path.join(urlDir, 'sheet_plan.json'), 'utf-8'));
      check('sheet plan layout + cells', [plan.cellWidth, plan.cellHeight, plan.cols, plan.rows, plan.perSheet, plan.sheets.length, plan.sheets[0].cells.length], [420, 600, 3, 3, 9, 1, 4]);
      check('sheet plan cells carry scene/panel/file', plan.sheets[0].cells[0], { sceneId: 'S01', panelId: 'P001', file: 'panels/P001.jpg' });
      const draft = fs.readFileSync(path.join(urlDir, 'draft.jsonl'), 'utf-8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      check('draft.jsonl has one line per sheet with cell metadata', [draft.length, draft[0].sheetId, draft[0].cells.length, draft[0].cells[0].sceneId, draft[0].cells[0].ocrQuality], [1, 'sheet-01', 4, 'S01', 'empty']);
      const sheetsIdx = await api(mockSrv.base, `/api/agent/sessions/${urlId}/sheets`);
      check('GET sheets index includes layout + cells', [sheetsIdx.status, sheetsIdx.json.layout, sheetsIdx.json.sheets[0].cells[0].file], [200, { ...AGENT_LAYOUT }, 'panels/P001.jpg']);
      const briefMarkdown = await api(mockSrv.base, `/api/agent/sessions/${urlId}/files/brief.md`);
      checkTrue('brief.md ready with sheet table', briefMarkdown.status === 200 && briefMarkdown.text.includes('Agent Mode Brief') && briefMarkdown.text.includes('sheet-01'));
      const prepInput = await api(mockSrv.base, `/api/agent/sessions/${urlId}/files/prepare_input.json`);
      check('internal prepare_input.json not exposed', [prepInput.status, prepInput.json?.error], [404, 'file_not_allowed']);
      const promptAgain = await api(mockSrv.base, `/api/agent/sessions/${urlId}/prompt`);
      checkTrue('GET prompt returns markdown and rewrites prompt.md', promptAgain.status === 200 && promptAgain.contentType.includes('text/markdown') && promptAgain.text.includes(urlId));
      const sheetImg = await fetch(`${mockSrv.base}/api/agent/sessions/${urlId}/sheets/sheet-01.jpg`);
      check('sheet image served', [sheetImg.status, sheetImg.headers.get('content-type')], [200, 'image/jpeg']);

      // ------------------------------ input validation
      section('Router: request validation');
      check('files with empty list -> 400 no_files', [(await api(mockSrv.base, '/api/agent/sessions', { method: 'POST', json: { sourceType: 'files', files: [] } })).json.error], ['no_files']);
      check('missing url -> 400 url_required', [(await api(mockSrv.base, '/api/agent/sessions', { method: 'POST', json: {} })).json.error], ['url_required']);
      const badUrl = await api(mockSrv.base, '/api/agent/sessions', { method: 'POST', json: { url: 'http://' } });
      check('malformed url -> 400 invalid_url', [badUrl.status, badUrl.json.error], [400, 'invalid_url']);
      const noImages = await api(mockSrv.base, '/api/agent/sessions', {
        method: 'POST',
        json: { sourceType: 'files', files: [{ name: 'notes.txt', dataUrl: 'data:text/plain;base64,aGVsbG8=' }] }
      });
      check('non-image upload -> 400 no_images', [noImages.status, noImages.json.error], [400, 'no_images']);

      // ------------------------------ zip upload
      section('Router: ZIP upload expansion');
      const zip = new JSZip();
      zip.file('ch2/10.jpg', Buffer.from([0xff, 0xd8, 0x0a, 0xd9]));
      zip.file('ch2/02.jpg', Buffer.from([0xff, 0xd8, 0x02, 0xd9]));
      zip.file('ch2/01.jpg', Buffer.from([0xff, 0xd8, 0x01, 0xd9]));
      zip.file('__MACOSX/ch2/._01.jpg', Buffer.from([0x00, 0x01]));
      zip.file('notes.txt', 'ignore me');
      const zipB64 = (await zip.generateAsync({ type: 'nodebuffer' })).toString('base64');
      const zipRes = await api(mockSrv.base, '/api/agent/sessions', {
        method: 'POST',
        json: {
          sourceType: 'files',
          files: [{ name: 'chapter.zip', dataUrl: `data:application/zip;base64,${zipB64}` }],
          seriesTitle: 'Archive Series',
          chapterTitle: 'Ch 2'
        }
      });
      check('zip upload -> 201 preparing', [zipRes.status, zipRes.json.session.status], [201, 'preparing']);
      const zipId: string = zipRes.json.session.id;
      const zipSession = await waitForSessionDone(mockSrv.base, zipId);
      check('zip session ready', [zipSession.status, zipSession.source.kind, zipSession.source.seriesTitle, zipSession.source.chapterTitle, zipSession.source.pageCount], ['ready', 'files', 'Archive Series', 'Ch 2', 3]);
      const zipDir = path.join(mockRoot, zipId);
      const zipInput = JSON.parse(fs.readFileSync(path.join(zipDir, 'prepare_input.json'), 'utf-8'));
      check('zip: natural-sorted pages, macOS junk + non-images skipped', zipInput.pages, [
        { file: 'pages/page-001.jpg', sourceUrl: 'upload://01.jpg' },
        { file: 'pages/page-002.jpg', sourceUrl: 'upload://02.jpg' },
        { file: 'pages/page-003.jpg', sourceUrl: 'upload://10.jpg' }
      ]);
      check('zip: page bytes preserved in natural order', fs.readFileSync(path.join(zipDir, 'pages', 'page-001.jpg'))[2], 0x01);
      check('zip: counts (2 mock panels per page)', [zipSession.counts.scenes, zipSession.counts.sheets, zipSession.counts.sourcePages], [6, 1, 3]);

      // ------------------------------ stale session
      section('Router: stale preparing sessions');
      const staleId = 'ag-stale-0001';
      const staleDir = path.join(mockRoot, staleId);
      fs.mkdirSync(staleDir, { recursive: true });
      const staleTime = Date.now() - 10 * 60 * 1000;
      fs.writeFileSync(
        path.join(staleDir, 'session.json'),
        JSON.stringify({
          id: staleId,
          status: 'preparing',
          createdAt: staleTime,
          updatedAt: staleTime,
          source: { kind: 'url', url: 'https://reader.example.com/stale', seriesTitle: 'Stale', chapterTitle: 'Ch' },
          progress: { phase: 'prepare', current: 0, total: 2, message: 'Slicing...', updatedAt: staleTime },
          counts: { sourcePages: 0, panels: 0, scenes: 0, sheets: 0, kept: 0, dropped: 0, narrated: 0, silent: 0 },
          layout: { ...AGENT_LAYOUT },
          validation: null,
          finalizedAt: null,
          error: null
        }),
        'utf-8'
      );
      const staleRes = await api(mockSrv.base, `/api/agent/sessions/${staleId}`);
      check('stale preparing session marked failed on GET', [staleRes.status, staleRes.json.session.status, typeof staleRes.json.session.error], [200, 'failed', 'string']);
      checkTrue('stale error explains interruption', /interrupted/i.test(staleRes.json.session.error || ''), staleRes.json.session.error);
      check('stale failure persisted to session.json', JSON.parse(fs.readFileSync(path.join(staleDir, 'session.json'), 'utf-8')).status, 'failed');
      const listLimited = await api(mockSrv.base, '/api/agent/sessions?limit=2');
      check('list honours limit (newest first)', [listLimited.status, listLimited.json.sessions.length, listLimited.json.sessions.map((s: any) => s.status)], [200, 2, ['ready', 'ready']]);
      const fullList = await api(mockSrv.base, '/api/agent/sessions');
      check('list includes stale failed session', fullList.json.sessions.map((s: any) => s.id), [zipId, titledId2, titledId1, urlId, staleId]);
    } finally {
      await mockSrv.close();
    }

    // ------------------------------ busy guard + delete
    section('Router: busy guard + delete');
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const busyRoot = path.join(tmpRoot, 'busy');
    const busySrv = await startRouterServer(
      createAgentRouter({
        sessionRoot: busyRoot,
        ocr: false,
        projectRoot: process.cwd(),
        runPython: makeMockPython({ gate })
      })
    );
    try {
      const tinyPng = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
      const busyRes = await api(busySrv.base, '/api/agent/sessions', {
        method: 'POST',
        json: { sourceType: 'files', files: [{ name: 'episode-12.png', dataUrl: tinyPng }] }
      });
      check('image upload -> 201', busyRes.status, 201);
      const busyId: string = busyRes.json.session.id;
      check('series title inferred from filename when omitted', [busyRes.json.session.source.seriesTitle, busyRes.json.session.source.chapterTitle], ['episode 12', 'Uploaded Chapter']);
      const delBusy = await api(busySrv.base, `/api/agent/sessions/${busyId}`, { method: 'DELETE' });
      check('delete while preparing -> 409 session_busy', [delBusy.status, delBusy.json.error], [409, 'session_busy']);
      check('decisions while preparing -> 409 session_not_ready', (await api(busySrv.base, `/api/agent/sessions/${busyId}/decisions`, { method: 'PUT', json: {} })).json.error, 'session_not_ready');
      check('script while preparing -> 409 session_not_ready', (await api(busySrv.base, `/api/agent/sessions/${busyId}/script`, { method: 'PUT', text: '{}', contentType: 'application/x-ndjson' })).json.error, 'session_not_ready');
      check('validate while preparing -> 409 session_not_ready', (await api(busySrv.base, `/api/agent/sessions/${busyId}/validate`, { method: 'POST', json: {} })).json.error, 'session_not_ready');
      check('finalize while preparing -> 409 session_not_ready', (await api(busySrv.base, `/api/agent/sessions/${busyId}/finalize`, { method: 'POST', json: {} })).json.error, 'session_not_ready');
      check('project while preparing -> 409 not_finalized', (await api(busySrv.base, `/api/agent/sessions/${busyId}/project`)).json.error, 'not_finalized');
      releaseGate();
      const busyReady = await waitForSessionDone(busySrv.base, busyId);
      check('busy session finishes after gate release', [busyReady.status, busyReady.counts.scenes], ['ready', 2]);
      const delOk = await api(busySrv.base, `/api/agent/sessions/${busyId}`, { method: 'DELETE' });
      check('delete after ready', [delOk.status, delOk.json], [200, { ok: true, id: busyId }]);
      check('deleted session is gone', (await api(busySrv.base, `/api/agent/sessions/${busyId}`)).status, 404);
      check('delete missing session -> 404', (await api(busySrv.base, '/api/agent/sessions/ag-missing-0000', { method: 'DELETE' })).status, 404);
    } finally {
      await busySrv.close();
    }

    // -----------------------------------------------------------------------
    // Real Python helper lifecycle (OCR off, single uploaded page)
    // -----------------------------------------------------------------------
    section('Router: real Python lifecycle (upload -> sheets -> decisions -> script -> validate -> finalize)');
    const realRoot = path.join(tmpRoot, 'real');
    const realSrv = await startRouterServer(
      createAgentRouter({
        sessionRoot: realRoot,
        ocr: false,
        projectRoot: process.cwd()
      })
    );
    try {
      const sid = (n: number) => `S${String(n).padStart(2, '0')}`;
      const pid = (n: number) => `P${String(n).padStart(3, '0')}`;
      const pageBytes = fs.readFileSync(path.join(process.cwd(), 'scratch', 'src', '0001.webp'));
      const uploadRes = await api(realSrv.base, '/api/agent/sessions', {
        method: 'POST',
        json: {
          sourceType: 'files',
          seriesTitle: 'Smoke Series',
          chapterTitle: 'Chapter 7',
          files: [{ name: '0001.webp', dataUrl: `data:image/webp;base64,${pageBytes.toString('base64')}` }]
        }
      });
      check(
        'real: upload -> 201 preparing with titles',
        [uploadRes.status, uploadRes.json.session.status, uploadRes.json.session.source.kind, uploadRes.json.session.source.seriesTitle, uploadRes.json.session.source.chapterTitle],
        [201, 'preparing', 'files', 'Smoke Series', 'Chapter 7']
      );
      const id: string = uploadRes.json.session.id;
      const ready = await waitForSessionDone(realSrv.base, id);
      const nScenes: number = ready.counts.scenes;
      const expectedSheets = Math.ceil(nScenes / 9);
      const kept = nScenes - 1;
      const lastId = sid(nScenes);
      check('real: status ready, no error, done progress, not finalized', [ready.status, ready.error, ready.progress.phase, ready.finalizedAt], ['ready', null, 'done', null]);
      checkTrue('real: one page slices into at least 3 scenes', nScenes >= 3, nScenes);
      check(
        'real: counts reflect panels/scenes/sheets/silent holds',
        [ready.counts.sourcePages, ready.counts.panels, ready.counts.scenes, ready.counts.sheets, ready.counts.kept, ready.counts.dropped, ready.counts.narrated, ready.counts.silent],
        [1, nScenes, nScenes, expectedSheets, nScenes, 0, 0, nScenes]
      );
      check('real: source pageCount/sheetCount updated', [ready.source.pageCount, ready.source.sheetCount], [1, expectedSheets]);
      check(
        'real: initial blank validation is ok (intentional silent holds, no OCR evidence)',
        [ready.validation.ok, ready.validation.errorCount, ready.validation.warningCount, ready.validation.kept, ready.validation.narrated, ready.validation.silent],
        [true, 0, 0, nScenes, 0, nScenes]
      );

      const dir = path.join(realRoot, id);
      const expectedFiles = [
        'session.json',
        'prepare_input.json',
        'pages/page-001.webp',
        'artifacts.json',
        'sheet_plan.json',
        'sheets/sheet-01.jpg',
        'sheets_result.json',
        'sheets.json',
        'scenes.jsonl',
        'draft.jsonl',
        'manifest.json',
        'brief.json',
        'brief.md',
        'prompt.md',
        'decisions.json',
        'story_bible.md',
        'script.jsonl',
        'validation.json'
      ];
      for (const f of expectedFiles) {
        checkTrue(`real: session file written: ${f}`, fs.existsSync(path.join(dir, f)));
      }
      for (let i = 1; i <= nScenes; i++) {
        checkTrue(`real: panel written: panels/${pid(i)}.jpg`, fs.existsSync(path.join(dir, 'panels', `${pid(i)}.jpg`)));
      }
      check('real: uploaded page staged byte-identical', fs.readFileSync(path.join(dir, 'pages', 'page-001.webp')).equals(pageBytes), true);

      const plan = JSON.parse(fs.readFileSync(path.join(dir, 'sheet_plan.json'), 'utf-8'));
      check('real: sheet_plan top-level layout keys (Python reads these)', [plan.schemaVersion, plan.cellWidth, plan.cellHeight, plan.cols, plan.rows, plan.perSheet, plan.sheets.length], [1, 420, 600, 3, 3, 9, expectedSheets]);
      check('real: plan sheet carries scene/panel/file cells', [plan.sheets[0].sheetId, plan.sheets[0].cols, plan.sheets[0].rows, plan.sheets[0].cells[0]], ['sheet-01', 3, 3, { sceneId: 'S01', panelId: 'P001', file: 'panels/P001.jpg' }]);
      check(
        'real: plan chunks scenes nine per 3x3 sheet in order',
        plan.sheets.flatMap((s: any) => s.cells.map((c: any) => c.sceneId)),
        Array.from({ length: nScenes }, (_, i) => sid(i + 1))
      );

      const sheetsIdx = await api(realSrv.base, `/api/agent/sessions/${id}/sheets`);
      check(
        'real: GET sheets -> layout + sheet rows',
        [sheetsIdx.status, sheetsIdx.json.layout, sheetsIdx.json.sheets.length, sheetsIdx.json.sheets[0].sheetId, sheetsIdx.json.sheets[0].file, sheetsIdx.json.sheets[0].cols, sheetsIdx.json.sheets[0].rows, sheetsIdx.json.sheets[0].width, sheetsIdx.json.sheets[0].height],
        [200, { ...AGENT_LAYOUT }, expectedSheets, 'sheet-01', 'sheets/sheet-01.jpg', 3, 3, 1260, 1800]
      );
      const flatCells = sheetsIdx.json.sheets.flatMap((s: any) => s.cells);
      check('real: sheet cells cover every scene in order', flatCells.map((c: any) => [c.sceneId, c.panelId, c.file]), Array.from({ length: nScenes }, (_, i) => [sid(i + 1), pid(i + 1), `panels/${pid(i + 1)}.jpg`]));
      checkTrue(
        'real: cells carry grid position, empty OCR (off), numeric readable scale',
        flatCells.every((c: any, i: number) => {
          const within = i % 9;
          return (
            c.position === within &&
            c.row === Math.floor(within / 3) &&
            c.col === within % 3 &&
            c.ocrQuality === 'empty' &&
            c.ocrText === '' &&
            c.hasEvidence === false &&
            typeof c.scale === 'number' &&
            c.scale > 0.2 &&
            c.scale <= 1.01 &&
            fs.existsSync(path.join(dir, c.file))
          );
        }),
        flatCells.map((c: any) => [c.sceneId, c.position, c.row, c.col, c.ocrQuality, c.scale])
      );
      const sheetR = JSON.parse(fs.readFileSync(path.join(dir, 'sheets_result.json'), 'utf-8'));
      check('real: sheets_result.json records sheet size + per-cell scales', [sheetR.sheets.length, sheetR.sheets[0].sheetId, sheetR.sheets[0].file, sheetR.sheets[0].width, sheetR.sheets[0].height, sheetR.sheets[0].cells, sheetR.sheets[0].cellScales.length], [expectedSheets, 'sheet-01', 'sheets/sheet-01.jpg', 1260, 1800, Math.min(9, nScenes), Math.min(9, nScenes)]);

      const sceneRows = fs
        .readFileSync(path.join(dir, 'scenes.jsonl'), 'utf-8')
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line));
      check('real: scenes.jsonl rows map 1:1 to IDs/panels/files', sceneRows.map((s: any) => [s.sceneId, s.panelId, s.file, s.sourceIndex]), Array.from({ length: nScenes }, (_, i) => [sid(i + 1), pid(i + 1), `panels/${pid(i + 1)}.jpg`, i]));
      checkTrue(
        'real: scenes carry OCR-off empty OCR, upload source URLs and sheet membership',
        sceneRows.every(
          (s: any) =>
            s.ocr.quality === 'empty' &&
            s.ocr.text === '' &&
            s.hasEvidence === false &&
            s.sourcePageUrl === 'upload://0001.webp' &&
            JSON.stringify(s.sourcePageUrls) === JSON.stringify(['upload://0001.webp']) &&
            s.sheetId === `sheet-${String(Math.floor(s.sourceIndex / 9) + 1).padStart(2, '0')}` &&
            typeof s.sheetPosition === 'number'
        ),
        sceneRows[0]
      );
      const draftRows = fs
        .readFileSync(path.join(dir, 'draft.jsonl'), 'utf-8')
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line));
      check(
        'real: draft.jsonl has one compact row per sheet starting with S01',
        [draftRows.length, draftRows[0].sheetId, draftRows[0].file, draftRows[0].cells.length, draftRows[0].cells[0].sceneId, draftRows[0].cells[0].panelId, draftRows[0].cells[0].ocrQuality, Array.isArray(draftRows[0].cells[0].flags)],
        [expectedSheets, 'sheet-01', 'sheets/sheet-01.jpg', Math.min(9, nScenes), 'S01', 'P001', 'empty', true]
      );

      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf-8'));
      check(
        'real: manifest records source, counts, layout, OCR off, file map',
        [manifest.sessionId, manifest.source.kind, manifest.source.seriesTitle, manifest.source.chapterTitle, manifest.source.pages, manifest.scenes, manifest.sheets, manifest.layout, manifest.ocr.enabled, manifest.ocr.evidenceScenes, manifest.sheetRanges[0].sheetId, manifest.sheetRanges[0].file, manifest.sheetRanges[0].cellCount, manifest.files.project],
        [id, 'files', 'Smoke Series', 'Chapter 7', 1, nScenes, expectedSheets, { sheet: '3x3', cellWidth: 420, cellHeight: 600, cols: 3, rows: 3, perSheet: 9 }, false, 0, 'sheet-01', 'sheets/sheet-01.jpg', Math.min(9, nScenes), 'project.json']
      );

      for (const name of [
        'manifest.json',
        'brief.json',
        'brief.md',
        'prompt.md',
        'scenes.jsonl',
        'draft.jsonl',
        'sheets.json',
        'sheet_plan.json',
        'sheets_result.json',
        'artifacts.json',
        'decisions.json',
        'story_bible.md',
        'script.jsonl',
        'validation.json'
      ]) {
        const r = await api(realSrv.base, `/api/agent/sessions/${id}/files/${name}`);
        check(`real: GET files/${name} -> 200`, r.status, 200);
      }
      const mdBrief = await api(realSrv.base, `/api/agent/sessions/${id}/files/brief.md`);
      checkTrue(
        'real: brief.md names session/series/chapter/sheets and the OCR caveat',
        mdBrief.text.includes(`Agent Mode Brief \u2014 ${id}`) &&
          mdBrief.text.includes('Smoke Series') &&
          mdBrief.text.includes('Chapter 7') &&
          mdBrief.text.includes('sheet-01') &&
          mdBrief.text.includes('OCR: disabled') &&
          mdBrief.text.includes('OCR is noisy and untrusted') &&
          mdBrief.text.includes('| S01 | sheet-01 | 1 |'),
        mdBrief.text.slice(0, 500)
      );
      const mdPrompt = await api(realSrv.base, `/api/agent/sessions/${id}/files/prompt.md`);
      checkTrue(
        'real: prompt.md carries the session contract',
        mdPrompt.text.includes(id) && mdPrompt.text.includes('silent_with_evidence') && mdPrompt.text.includes('Load in Studio') && mdPrompt.text.includes('script.jsonl') && mdPrompt.text.includes('decisions.json') && mdPrompt.text.includes('POST `/finalize`'),
        mdPrompt.text.slice(0, 200)
      );
      const mdBible = await api(realSrv.base, `/api/agent/sessions/${id}/files/story_bible.md`);
      checkTrue('real: initial story_bible.md has placeholder sections', mdBible.text.includes(`# Story Bible \u2014 session ${id}`) && mdBible.text.includes('_(not set)_') && mdBible.text.includes('_(no characters recorded yet)_'), mdBible.text.slice(0, 300));
      for (const name of ['session.json', 'prepare_input.json', 'nope.txt']) {
        const r = await api(realSrv.base, `/api/agent/sessions/${id}/files/${name}`);
        check(`real: disallowed file ${name} -> 404 file_not_allowed`, [r.status, r.json?.error], [404, 'file_not_allowed']);
      }

      const sheetRes = await fetch(`${realSrv.base}/api/agent/sessions/${id}/sheets/sheet-01.jpg`);
      const sheetBuf = Buffer.from(await sheetRes.arrayBuffer());
      check('real: sheet image served as JPEG', [sheetRes.status, sheetRes.headers.get('content-type'), sheetBuf[0], sheetBuf[1], sheetBuf.length > 1000], [200, 'image/jpeg', 0xff, 0xd8, true]);
      const panelRes = await fetch(`${realSrv.base}/api/agent/sessions/${id}/panels/P001.jpg`);
      const panelBuf = Buffer.from(await panelRes.arrayBuffer());
      check('real: panel image served as JPEG', [panelRes.status, panelRes.headers.get('content-type'), panelBuf[0], panelBuf[1], panelBuf.length > 1000], [200, 'image/jpeg', 0xff, 0xd8, true]);
      for (const bad of ['sheets/sheet-99.jpg', 'sheets/sheet-01.png', 'sheets/brief.md']) {
        check(`real: bad sheet file -> 404 (${bad})`, (await api(realSrv.base, `/api/agent/sessions/${id}/${bad}`)).status, 404);
      }
      for (const bad of ['panels/P999.jpg', 'panels/P1.jpg', 'panels/session.json']) {
        check(`real: bad panel file -> 404 (${bad})`, (await api(realSrv.base, `/api/agent/sessions/${id}/${bad}`)).status, 404);
      }

      const projectLocked = await api(realSrv.base, `/api/agent/sessions/${id}/project`);
      check('real: project before finalize -> 409 not_finalized', [projectLocked.status, projectLocked.json.error], [409, 'not_finalized']);

      // ------------------------------ decisions
      const beforeDecisions = fs.readFileSync(path.join(dir, 'decisions.json'), 'utf-8');
      const badDecisions = await api(realSrv.base, `/api/agent/sessions/${id}/decisions`, {
        method: 'PUT',
        json: { drops: [{ sceneId: 'S999', reason: 'nope' }], beats: [{ sceneId: 'S998', beat: 'x' }] }
      });
      check('real: decisions with unknown scene IDs -> 400 invalid_decisions + details', [badDecisions.status, badDecisions.json.error, Array.isArray(badDecisions.json.details), badDecisions.json.details.length], [400, 'invalid_decisions', true, 2]);
      check('real: rejected decisions leave decisions.json untouched', fs.readFileSync(path.join(dir, 'decisions.json'), 'utf-8'), beforeDecisions);

      const storyBible = {
        genreTone: 'martial arts revenge',
        synopsis: 'A young fighter steps into the ring and challenges the reigning champion.',
        characters: [
          { name: 'The Challenger', role: 'protagonist', facts: 'Young fighter who challenges the champion. He fights with a broken blade.' },
          { name: 'The Champion', role: 'antagonist', facts: 'Reigning champion with a heavy right hand.' }
        ],
        terms: ['the ring', 'the champion'],
        continuity: 'The arena is loud and packed.'
      };
      const keyDecisions = {
        version: 1,
        storyBible,
        beats: [
          { sceneId: 'S01', beat: 'The challenger steps into the ring and faces the champion.', weight: 'key', characters: ['The Challenger', 'The Champion'] },
          { sceneId: 'S03', beat: 'The champion drives a fist into his ribs.', weight: 'key', characters: ['The Champion', 'The Challenger'] }
        ],
        notes: 'Keep the crowd out of narration except where the panel shows it.'
      };
      const keyRes = await api(realSrv.base, `/api/agent/sessions/${id}/decisions`, { method: 'PUT', json: keyDecisions });
      check(
        'real: key-beat decisions saved but validation flags silent_key_beat',
        [keyRes.status, keyRes.json.saved, keyRes.json.counts, keyRes.json.validation.ok, keyRes.json.validation.errorCodes],
        [200, true, { drops: 0, beats: 2, keyBeats: 2, characters: 2 }, false, { silent_key_beat: 2 }]
      );
      check('real: decisions error group names S01 + S03', keyRes.json.errors?.map((g: any) => [g.code, g.sceneIds]), [['silent_key_beat', ['S01', 'S03']]]);
      const storedDecisions = JSON.parse(fs.readFileSync(path.join(dir, 'decisions.json'), 'utf-8'));
      check(
        'real: decisions.json stored canonical (story bible + beats + notes + defaults)',
        [storedDecisions.version, typeof storedDecisions.updatedAt, storedDecisions.storyBible, storedDecisions.drops, storedDecisions.beats, storedDecisions.notes],
        [1, 'number', storyBible, [], keyDecisions.beats, keyDecisions.notes]
      );
      const bibleAfter = await api(realSrv.base, `/api/agent/sessions/${id}/files/story_bible.md`);
      checkTrue(
        'real: story_bible.md rewritten with cast, key beats, notes',
        bibleAfter.text.includes(`# Story Bible \u2014 session ${id}`) &&
          bibleAfter.text.includes('- **The Challenger** \u2014 protagonist: Young fighter who challenges the champion. He fights with a broken blade.') &&
          bibleAfter.text.includes('- S01 \u2605 key [The Challenger, The Champion]: The challenger steps into the ring and faces the champion.') &&
          bibleAfter.text.includes('- the ring') &&
          bibleAfter.text.includes('## Notes\nKeep the crowd out of narration except where the panel shows it.'),
        bibleAfter.text.slice(0, 600)
      );

      const blocked = await api(realSrv.base, `/api/agent/sessions/${id}/finalize`, { method: 'POST', json: {} });
      check(
        'real: finalize blocked with 409 validation_failed + summary + errors',
        [blocked.status, blocked.json.error, blocked.json.validation?.ok, blocked.json.validation?.errorCodes, blocked.json.errors?.map((g: any) => g.code)],
        [409, 'validation_failed', false, { silent_key_beat: 2 }, ['silent_key_beat']]
      );
      check(
        'real: blocked finalize leaves session ready and writes no project/import files',
        [JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf-8')).status, fs.existsSync(path.join(dir, 'project.json')), fs.existsSync(path.join(dir, 'import.json'))],
        ['ready', false, false]
      );

      const beatsNoKey = [
        { sceneId: 'S01', beat: 'The challenger steps into the ring and faces the champion.', weight: 'support', characters: ['The Challenger', 'The Champion'] },
        { sceneId: 'S02', beat: 'The champion throws his head back and laughs at the challenge.', weight: 'support', characters: ['The Champion'] }
      ];
      const dropReason = 'repeated reaction shot, no new story beat';
      const dropDecisions = {
        version: 1,
        storyBible,
        drops: [{ sceneId: lastId, reason: dropReason }],
        beats: beatsNoKey,
        notes: keyDecisions.notes
      };
      const dropRes = await api(realSrv.base, `/api/agent/sessions/${id}/decisions`, { method: 'PUT', json: dropDecisions });
      check(
        'real: dropping the last scene validates ok (blank script = intentional silent holds)',
        [dropRes.status, dropRes.json.saved, dropRes.json.counts, dropRes.json.validation.ok, dropRes.json.validation.errorCount, dropRes.json.validation.kept, dropRes.json.validation.narrated, dropRes.json.validation.silent, 'errors' in dropRes.json],
        [200, true, { drops: 1, beats: 2, keyBeats: 0, characters: 2 }, true, 0, kept, 0, kept, false]
      );
      const bibleDrops = await api(realSrv.base, `/api/agent/sessions/${id}/files/story_bible.md`);
      checkTrue('real: story_bible.md lists the drop with its reason', bibleDrops.text.includes('## Drops (1)') && bibleDrops.text.includes(`- ${lastId}: ${dropReason}`), bibleDrops.text.slice(-500));

      // ------------------------------ script input errors
      const storedScriptBefore = fs.readFileSync(path.join(dir, 'script.jsonl'), 'utf-8');
      const badScripts = [
        { label: 'unknown scene', body: '{"sceneId":"S999","narration":"He steps into the ring and challenges the champion."}\n' },
        { label: 'non-string narration', body: '{"sceneId":"S01","narration":123}\n' },
        { label: 'malformed JSON', body: 'not json at all\n' },
        { label: 'duplicate scene', body: '{"sceneId":"S01","narration":"One line here."}\n{"sceneId":"s1","narration":"Two line here."}\n' }
      ];
      for (const bad of badScripts) {
        const r = await api(realSrv.base, `/api/agent/sessions/${id}/script`, { method: 'PUT', text: bad.body, contentType: 'application/x-ndjson' });
        check(`real: invalid script (${bad.label}) -> 400 invalid_script with details`, [r.status, r.json.error, Array.isArray(r.json.details), r.json.details.length >= 1, r.json.detailCount >= 1], [400, 'invalid_script', true, true, true]);
      }
      check('real: rejected scripts leave script.jsonl untouched', fs.readFileSync(path.join(dir, 'script.jsonl'), 'utf-8'), storedScriptBefore);

      // ------------------------------ script edits
      const L1 = 'He steps into the ring and challenges the champion.';
      const L2 = 'The champion throws his head back and laughs.';
      const partial = await api(realSrv.base, `/api/agent/sessions/${id}/script`, {
        method: 'PUT',
        text: `{"sceneId":"S01","narration":"${L1}"}\n`,
        contentType: 'application/x-ndjson'
      });
      check(
        'real: partial replace saves 1 line, reports missing_line for every other kept scene',
        [partial.status, partial.json.saved, partial.json.mode, partial.json.lines, partial.json.validation.ok, partial.json.validation.errorCodes, partial.json.validation.kept, partial.json.validation.narrated, partial.json.validation.silent],
        [200, true, 'replace', 1, false, { missing_line: kept - 1 }, kept, 1, kept - 1]
      );
      const missingGroup = (partial.json.errors || []).find((g: any) => g.code === 'missing_line');
      check('real: missing_line lists kept scenes S02..S{kept} (never S01 or the dropped scene)', missingGroup?.sceneIds, Array.from({ length: kept - 1 }, (_, i) => sid(i + 2)));
      checkTrue('real: dropped scene is not reported missing', lastId !== 'S01' && !(missingGroup?.sceneIds || []).includes(lastId), missingGroup?.sceneIds);
      check('real: partial replace writes only the submitted line', fs.readFileSync(path.join(dir, 'script.jsonl'), 'utf-8'), `{"sceneId":"S01","narration":"${L1}"}\n`);

      const merged = await api(realSrv.base, `/api/agent/sessions/${id}/script?merge=1`, {
        method: 'PUT',
        text: `{"sceneId":"S02","narration":"${L2}"}\n`,
        contentType: 'application/x-ndjson'
      });
      check(
        'real: ?merge=1 overlays S02 on the stored script',
        [merged.status, merged.json.saved, merged.json.mode, merged.json.lines, merged.json.validation.ok, merged.json.validation.errorCodes, merged.json.validation.narrated, merged.json.validation.silent],
        [200, true, 'merge', 2, false, { missing_line: kept - 2 }, 2, kept - 2]
      );
      check('real: merged script.jsonl keeps S01 and S02 in scene order', fs.readFileSync(path.join(dir, 'script.jsonl'), 'utf-8'), `{"sceneId":"S01","narration":"${L1}"}\n{"sceneId":"S02","narration":"${L2}"}\n`);

      const fullEntries = Array.from({ length: kept }, (_, i) => ({ sceneId: sid(i + 1), narration: i === 0 ? L1 : i === 1 ? L2 : '' }));
      const fullWords = countWords(L1) + countWords(L2);
      const fullEst = Math.round((fullWords / 160) * 60 + (kept - 2) * 2.5);
      const fullRes = await api(realSrv.base, `/api/agent/sessions/${id}/script`, {
        method: 'PUT',
        json: { script: fullEntries, merge: false }
      });
      check(
        'real: JSON {script, merge:false} full replacement clears missing_line and validates ok',
        [fullRes.status, fullRes.json.saved, fullRes.json.mode, fullRes.json.lines, fullRes.json.validation.ok, fullRes.json.validation.errorCount, fullRes.json.validation.warningCodes, fullRes.json.validation.kept, fullRes.json.validation.narrated, fullRes.json.validation.silent, fullRes.json.validation.estSeconds],
        [200, true, 'replace', kept, true, 0, {}, kept, 2, kept - 2, fullEst]
      );

      // ------------------------------ final decisions + validate
      const finalDecisions = {
        version: 1,
        storyBible,
        drops: [{ sceneId: lastId, reason: dropReason }],
        beats: [
          { sceneId: 'S01', beat: 'The challenger steps into the ring and faces the champion.', weight: 'support', characters: ['The Challenger', 'The Champion'] },
          { sceneId: 'S02', beat: 'The champion throws his head back and laughs at the challenge.', weight: 'key', characters: ['The Champion'] }
        ],
        notes: keyDecisions.notes
      };
      const finalDecRes = await api(realSrv.base, `/api/agent/sessions/${id}/decisions`, { method: 'PUT', json: finalDecisions });
      check(
        'real: final decisions mark S02 key now that it is narrated -> validation ok',
        [finalDecRes.status, finalDecRes.json.saved, finalDecRes.json.counts, finalDecRes.json.validation.ok, finalDecRes.json.validation.errorCount, finalDecRes.json.validation.narrated, finalDecRes.json.validation.silent, finalDecRes.json.validation.estSeconds],
        [200, true, { drops: 1, beats: 2, keyBeats: 1, characters: 2 }, true, 0, 2, kept - 2, fullEst]
      );

      const validated = await api(realSrv.base, `/api/agent/sessions/${id}/validate`, { method: 'POST', json: {} });
      check(
        'real: POST validate returns the full result',
        [validated.status, validated.json.version, validated.json.ok, validated.json.errorCount, validated.json.errors, Array.isArray(validated.json.warnings), validated.json.warnings.length, typeof validated.json.checkedAt],
        [200, 1, true, 0, [], true, 0, 'number']
      );
      const vstats = validated.json.stats || {};
      check(
        'real: validate stats match the script + silent holds',
        [vstats.scenes, vstats.kept, vstats.dropped, vstats.narrated, vstats.silent, vstats.silentWithEvidence, vstats.silentNoEvidence, vstats.words, vstats.estSeconds, vstats.estMinutes],
        [nScenes, kept, 1, 2, kept - 2, 0, kept - 2, fullWords, fullEst, Math.round((fullEst / 60) * 10) / 10]
      );
      check('real: validation.json persisted with the full result', JSON.parse(fs.readFileSync(path.join(dir, 'validation.json'), 'utf-8')), validated.json);

      // ------------------------------ finalize
      const finalizedAtBefore = Date.now();
      const fin = await api(realSrv.base, `/api/agent/sessions/${id}/finalize`, { method: 'POST', json: {} });
      check(
        'real: finalize succeeds',
        [fin.status, fin.json.ok, fin.json.project, fin.json.scenes, fin.json.dropped, fin.json.silent, fin.json.estSeconds, fin.json.warnings],
        [200, true, 'project.json', kept, 1, kept - 2, fullEst, validated.json.warningCount]
      );
      const finAgain = await api(realSrv.base, `/api/agent/sessions/${id}/finalize`, { method: 'POST', json: {} });
      check('real: repeat finalize is idempotent', [finAgain.status, finAgain.json.ok, finAgain.json.alreadyFinalized, finAgain.json.scenes, finAgain.json.dropped, finAgain.json.silent, finAgain.json.estSeconds], [200, true, true, kept, 1, kept - 2, fullEst]);

      const finalizedSession = (await api(realSrv.base, `/api/agent/sessions/${id}`)).json.session;
      check(
        'real: session is finalized with finalizedAt + validation summary + counts',
        [finalizedSession.status, typeof finalizedSession.finalizedAt, finalizedSession.finalizedAt >= finalizedAtBefore, finalizedSession.validation.ok, finalizedSession.counts.kept, finalizedSession.counts.dropped, finalizedSession.counts.narrated, finalizedSession.counts.silent],
        ['finalized', 'number', true, true, kept, 1, 2, kept - 2]
      );

      // ------------------------------ project
      const projRes = await api(realSrv.base, `/api/agent/sessions/${id}/project`);
      const proj = projRes.json;
      const panelBase = `/api/agent/sessions/${id}/panels/`;
      check(
        'real: project header: id, titles, defaults, first-panel thumbnail',
        [projRes.status, proj.id, proj.seriesTitle, proj.chapterTitle, proj.sourceUrl, proj.seriesKey, proj.thumbnailUrl, proj.tone, proj.storyDensity, proj.targetMinutes, proj.narrationWpm, proj.slicedPanelCount],
        [200, `project-${id}`, 'Smoke Series', 'Chapter 7', '', 'Smoke Series', `${panelBase}P001.jpg`, 'auto', 0.86, 9, 160, nScenes]
      );
      check(
        'real: project scenes are kept scenes only, reindexed, with sibling image URLs',
        proj.scenes.map((s: any) => [s.id, s.panelId, s.panelIndex, s.sourceIndex, s.narration, s.imageUrl, s.originalImageUrl, s.uncleanedImageUrl, s.audioUrl, s.cameraMotion, s.sfx, s.ocrText, s.ocrScanned]),
        Array.from({ length: kept }, (_, i) => {
          const narration = i === 0 ? L1 : i === 1 ? L2 : '';
          const img = `${panelBase}${pid(i + 1)}.jpg`;
          return [`scene-${sid(i + 1).toLowerCase()}`, pid(i + 1), i, i, narration, img, img, img, '', 'zoom-in', 'none', '', true];
        })
      );
      check(
        'real: scene durations, alternating transitions, key-beat intensity, clean flags',
        proj.scenes.map((s: any) => [s.duration, s.transition, s.intensity, s.isSpeechBubbleCleaned, s.isMarginsTrimmed, s.isFlaggedForDeletion]),
        Array.from({ length: kept }, (_, i) => [
          estimateSceneDuration(i === 0 ? L1 : i === 1 ? L2 : ''),
          i % 2 === 0 ? 'whip-zoom' : 'cross-fade',
          i === 1 ? 'high' : 'medium',
          false,
          false,
          false
        ])
      );
      check(
        'real: beat text + cast flow into visualDescription/charactersPresent',
        proj.scenes.map((s: any) => [s.visualDescription, s.charactersPresent, s.fullStripSourceUrl, s.sourcePageUrl, s.sourcePageUrls]),
        Array.from({ length: kept }, (_, i) => [
          i === 0 ? 'The challenger steps into the ring and faces the champion.' : i === 1 ? 'The champion throws his head back and laughs at the challenge.' : '',
          i === 0 ? ['The Challenger', 'The Champion'] : i === 1 ? ['The Champion'] : [],
          'upload://0001.webp',
          'upload://0001.webp',
          ['upload://0001.webp']
        ])
      );
      check(
        'real: sceneLedger labels and narrative values follow the beats',
        (proj.sceneLedger || []).map((l: any) => [l.label, l.sceneIndex, l.panelIndex, l.keep, l.narrativeValue, l.characters, l.visualDescription]),
        Array.from({ length: kept }, (_, i) => [
          `Scene ${i + 1} (${sid(i + 1)})`,
          i,
          i,
          true,
          i === 1 ? 'high' : 'medium',
          i === 0 ? ['The Challenger', 'The Champion'] : i === 1 ? ['The Champion'] : [],
          i === 0 ? 'The challenger steps into the ring and faces the champion.' : i === 1 ? 'The champion throws his head back and laughs at the challenge.' : ''
        ])
      );

      const artifacts = JSON.parse(fs.readFileSync(path.join(dir, 'artifacts.json'), 'utf-8'));
      const qualityDropped = artifacts.stats && artifacts.stats.qualityDropped && typeof artifacts.stats.qualityDropped === 'object' ? artifacts.stats.qualityDropped : {};
      const qualityDroppedTotal = Object.values(qualityDropped).reduce<number>((sum, n: any) => sum + (Number(n) || 0), 0);
      check('real: artifacts stats: 1 source page, slicedPanels = scenes, qualityDropped map', [artifacts.stats.sourcePages, artifacts.stats.slicedPanels, typeof artifacts.stats.qualityDropped, qualityDroppedTotal >= 1], [1, nScenes, 'object', true]);
      const expectedFacts = storyBible.characters.reduce((sum, c) => sum + c.facts.split(/[.;]\s+/).filter(Boolean).length, 0);
      check(
        'real: scriptCoverage records drops, pruned quality panels, tone and cast facts',
        {
          panels: proj.scriptCoverage.panels,
          scenes: proj.scriptCoverage.scenes,
          dropped: proj.scriptCoverage.dropped,
          slicedPanels: proj.scriptCoverage.slicedPanels,
          prunedBeforeScript: proj.scriptCoverage.prunedBeforeScript,
          toneApplied: proj.scriptCoverage.toneApplied,
          scriptWarnings: proj.scriptCoverage.scriptWarnings,
          characterBible: proj.scriptCoverage.characterBible
        },
        {
          panels: nScenes,
          scenes: kept,
          dropped: [{ panelIndex: nScenes - 1, reason: dropReason }],
          slicedPanels: nScenes + qualityDroppedTotal,
          prunedBeforeScript: qualityDroppedTotal,
          toneApplied: 'martial arts revenge',
          scriptWarnings: [],
          characterBible: { characters: 2, facts: expectedFacts, state: 0 }
        }
      );
      check(
        'real: chapterStoryArc carries synopsis, cast, kept key beat and page count',
        [proj.chapterStoryArc.seriesTitle, proj.chapterStoryArc.genreTone, proj.chapterStoryArc.synopsis, proj.chapterStoryArc.analyzedPageCount, proj.chapterStoryArc.characters, proj.chapterStoryArc.keyMoments, proj.chapterStoryArc.fullNarrativeFlow],
        [
          'Smoke Series',
          'martial arts revenge',
          storyBible.synopsis,
          1,
          [
            { name: 'The Challenger', role: 'protagonist', appearanceOrPower: storyBible.characters[0].facts },
            { name: 'The Champion', role: 'antagonist', appearanceOrPower: storyBible.characters[1].facts }
          ],
          [{ beat: 'The champion throws his head back and laughs at the challenge.', description: 'The champion throws his head back and laughs at the challenge.' }],
          'The champion throws his head back and laughs at the challenge.'
        ]
      );

      const importReport = JSON.parse(fs.readFileSync(path.join(dir, 'import.json'), 'utf-8'));
      check(
        'real: import.json mirrors the kept scenes and dropped scene',
        [importReport.sessionId, importReport.kept, importReport.dropped, importReport.silent, importReport.scenes.map((s: any) => [s.sceneId, s.panelId, s.sceneIndex, s.narration, s.silent]), importReport.droppedScenes],
        [
          id,
          kept,
          1,
          kept - 2,
          Array.from({ length: kept }, (_, i) => [sid(i + 1), pid(i + 1), i, i === 0 ? L1 : i === 1 ? L2 : '', i >= 2]),
          [{ sceneId: lastId, reason: dropReason }]
        ]
      );
      check('real: files/project.json matches /project', JSON.parse((await api(realSrv.base, `/api/agent/sessions/${id}/files/project.json`)).text), proj);
      check('real: files/import.json matches import.json on disk', JSON.parse((await api(realSrv.base, `/api/agent/sessions/${id}/files/import.json`)).text), importReport);

      const imgRes = await fetch(`${realSrv.base}${proj.scenes[0].imageUrl}`);
      const thumbRes = await fetch(`${realSrv.base}${proj.thumbnailUrl}`);
      check('real: project imageUrl + thumbnailUrl resolve to served JPEGs', [imgRes.status, imgRes.headers.get('content-type'), thumbRes.status, thumbRes.headers.get('content-type')], [200, 'image/jpeg', 200, 'image/jpeg']);

      // ------------------------------ finalized lock + post-finalize validate
      const lockedDecisions = await api(realSrv.base, `/api/agent/sessions/${id}/decisions`, { method: 'PUT', json: dropDecisions });
      const lockedScript = await api(realSrv.base, `/api/agent/sessions/${id}/script`, { method: 'PUT', text: '{"sceneId":"S01","narration":"x"}\n', contentType: 'application/x-ndjson' });
      check('real: finalized session rejects decisions + script edits with 409 session_finalized', [lockedDecisions.status, lockedDecisions.json.error, lockedScript.status, lockedScript.json.error], [409, 'session_finalized', 409, 'session_finalized']);
      check('real: locked edits leave decisions/script files unchanged', [JSON.parse(fs.readFileSync(path.join(dir, 'decisions.json'), 'utf-8')).beats, fs.readFileSync(path.join(dir, 'script.jsonl'), 'utf-8')], [finalDecisions.beats, Array.from({ length: kept }, (_, i) => JSON.stringify({ sceneId: sid(i + 1), narration: i === 0 ? L1 : i === 1 ? L2 : '' })).join('\n') + '\n']);

      const postValidate = await api(realSrv.base, `/api/agent/sessions/${id}/validate`, { method: 'POST', json: {} });
      check('real: validate is still allowed after finalize and stays ok', [postValidate.status, postValidate.json.ok, postValidate.json.stats.kept, postValidate.json.stats.narrated, postValidate.json.stats.silent], [200, true, kept, 2, kept - 2]);

      const listAfter = await api(realSrv.base, '/api/agent/sessions');
      check(
        'real: list surfaces the finalized session',
        [listAfter.status, listAfter.json.sessions.length, listAfter.json.sessions[0].id, listAfter.json.sessions[0].status, listAfter.json.sessions[0].counts.kept, listAfter.json.sessions[0].finalizedAt >= finalizedAtBefore],
        [200, 1, id, 'finalized', kept, true]
      );

      const del = await api(realSrv.base, `/api/agent/sessions/${id}`, { method: 'DELETE' });
      check('real: delete finalized session', [del.status, del.json], [200, { ok: true, id }]);
      check('real: delete removes the session directory', fs.existsSync(dir), false);
    } finally {
      await realSrv.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  testOcrCleaning();
  testSceneIds();
  testDecisionsParsing();
  testScriptParsing();
  testValidation();
  testFinalizeHelpers();
  testProjectBuilder();
  await routerTests();

  console.log(`\n${failures === 0 ? 'ALL PASS' : 'FAILURES'} — ${checks - failures}/${checks} checks passed`);
  if (failures > 0) {
    console.log('Failed checks:');
    for (const label of failedLabels) console.log(` - ${label}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
