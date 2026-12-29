/**
 * Agent Mode core (pure logic, no I/O): shared types, OCR cleaning,
 * decisions + script parsing, and prompt / story-bible rendering.
 *
 * Agent Mode lets an external coding agent (OpenCode / Codex / Antigravity)
 * drive the expensive half of the recap pipeline the Studio already owns:
 * scrape -> download -> slice -> OCR -> numbered 3x3 contact sheets. The agent
 * reads the sheets, writes a decisions/story-bible file and a scene-mapped
 * script, validates it against the same recap gates the native pipeline uses,
 * and finalizes into a loadable RecapProject.
 *
 * Everything here is token-frugal by design: files hold the bulk, API
 * responses are compact summaries, validation errors are grouped by code.
 */
import {
  sanitizeOcrText,
  isScanlationOrPromoText,
  isGarbledText
} from '../utils/scanlationCleaner.js';
import { hasGarbledOcrToken } from '../utils/printedVoice.js';
import {
  chooseSmartTransition as chooseSmartTransitionBase,
  type TransitionSceneLike
} from '../utils/transitionDirector.js';
import type { SceneTransition } from '../types/recap.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const AGENT_LAYOUT = { cellWidth: 420, cellHeight: 600, cols: 3, rows: 3, perSheet: 9 } as const;
export const AGENT_WPM = 160;
export const AGENT_SILENT_SECONDS = 2.5;
export const AGENT_MIN_WORDS = 5;
export const AGENT_MAX_WORDS = 48;
export const AGENT_MAX_SENTENCES = 2;
/** EasyOCR average confidence below this keeps the text but marks it "low". */
export const AGENT_LOW_OCR_CONFIDENCE = 0.55;
const MAX_OCR_SOURCE_CHARS = 4000;

export const AGENT_FILES = {
  artifacts: 'artifacts.json',
  prepareInput: 'prepare_input.json',
  sheetPlan: 'sheet_plan.json',
  sheetsResult: 'sheets_result.json',
  sheets: 'sheets.json',
  scenes: 'scenes.jsonl',
  draft: 'draft.jsonl',
  manifest: 'manifest.json',
  briefJson: 'brief.json',
  briefMd: 'brief.md',
  prompt: 'prompt.md',
  decisions: 'decisions.json',
  storyBible: 'story_bible.md',
  script: 'script.jsonl',
  validation: 'validation.json',
  importReport: 'import.json',
  project: 'project.json'
} as const;

/** Files an agent may fetch through GET /sessions/:id/files/:name. */
export const AGENT_ALLOWED_FILES = new Set<string>([
  AGENT_FILES.manifest,
  AGENT_FILES.briefJson,
  AGENT_FILES.briefMd,
  AGENT_FILES.prompt,
  AGENT_FILES.scenes,
  AGENT_FILES.draft,
  AGENT_FILES.sheets,
  AGENT_FILES.sheetPlan,
  AGENT_FILES.sheetsResult,
  AGENT_FILES.artifacts,
  AGENT_FILES.decisions,
  AGENT_FILES.storyBible,
  AGENT_FILES.script,
  AGENT_FILES.validation,
  AGENT_FILES.project,
  AGENT_FILES.importReport
]);

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type AgentOcrQuality = 'ok' | 'low' | 'garbled' | 'empty' | 'promo' | 'unavailable';
export type AgentSessionStatus = 'preparing' | 'ready' | 'finalized' | 'failed';
export type AgentSourceKind = 'url' | 'files';

export interface AgentSourceInfo {
  kind: AgentSourceKind;
  url?: string;
  seriesTitle: string;
  chapterTitle: string;
  pageCount?: number;
  sheetCount?: number;
}

export interface AgentProgress {
  phase: string;
  current: number;
  total: number;
  message: string;
  updatedAt: number;
}

export interface AgentCounts {
  sourcePages: number;
  panels: number;
  scenes: number;
  sheets: number;
  kept: number;
  dropped: number;
  narrated: number;
  silent: number;
}

export interface AgentValidationSummary {
  ok: boolean;
  errorCount: number;
  warningCount: number;
  errorCodes: Record<string, number>;
  warningCodes: Record<string, number>;
  kept: number;
  narrated: number;
  silent: number;
  estSeconds: number;
  checkedAt: number;
}

export interface AgentSession {
  id: string;
  status: AgentSessionStatus;
  createdAt: number;
  updatedAt: number;
  source: AgentSourceInfo;
  progress: AgentProgress;
  counts: AgentCounts;
  layout: { cellWidth: number; cellHeight: number; cols: number; rows: number; perSheet: number };
  validation?: AgentValidationSummary | null;
  finalizedAt?: number | null;
  error?: string | null;
}

export interface AgentSceneOcr {
  /** Cleaned text; empty when unusable (garbled / promo / unavailable). */
  text: string;
  quality: AgentOcrQuality;
  confidence?: number;
  rawChars?: number;
}

export interface AgentScene {
  sceneId: string;
  panelId: string;
  sourceIndex: number;
  sheetId?: string;
  sheetPosition?: number;
  file: string;
  width: number;
  height: number;
  aspectRatio: number;
  aspectWarning?: string;
  inkRatio?: number;
  artDensity?: number;
  blankHoleRatio?: number;
  colorBins?: number;
  /** Pure speech-bubble panel on a dark / empty background (no drawn scene). */
  bubbleOnly?: boolean;
  sourcePageUrl?: string;
  sourcePageUrls?: string[];
  sourcePageOffsets?: number[];
  sliceTop?: number;
  sliceBottom?: number;
  ocr: AgentSceneOcr;
  hasEvidence: boolean;
  flags: string[];
}

export interface AgentStoryCharacter {
  name: string;
  role: string;
  facts: string;
}

export interface AgentStoryBible {
  genreTone: string;
  synopsis: string;
  characters: AgentStoryCharacter[];
  terms: string[];
  continuity: string;
}

export interface AgentDecisionDrop {
  sceneId: string;
  reason: string;
}

export type AgentBeatWeight = 'key' | 'support' | 'silent';

export interface AgentDecisionBeat {
  sceneId: string;
  beat: string;
  weight: AgentBeatWeight;
  characters: string[];
}

export interface AgentDecisions {
  version: 1;
  updatedAt: number;
  storyBible: AgentStoryBible;
  drops: AgentDecisionDrop[];
  beats: AgentDecisionBeat[];
  notes: string;
}

export interface AgentScriptEntry {
  sceneId: string;
  narration: string;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function collapseWhitespace(text: unknown): string {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

export function truncateText(text: unknown, max: number): string {
  const s = collapseWhitespace(text);
  return s.length > max ? s.slice(0, Math.max(0, max - 1)) + '…' : s;
}

export function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function countAlnum(text: string): number {
  return (String(text || '').match(/[A-Za-z0-9]/g) || []).length;
}

export function countWords(text: string): number {
  return collapseWhitespace(text)
    .split(' ')
    .filter((w) => /[A-Za-z0-9]/.test(w)).length;
}

export function countSentences(text: string): number {
  const clean = collapseWhitespace(text);
  if (!clean) return 0;
  const parts = clean
    .split(/[.!?]+(?:\s+|$)/)
    .map((p) => p.trim())
    .filter((p) => /[A-Za-z0-9]/.test(p));
  return Math.max(1, parts.length);
}

/** Scene IDs are S01, S02 ... (S100 for 100+). Accept s1 / S1 as S01. */
export function normalizeSceneId(raw: unknown, validIds: Set<string>): string {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (validIds.has(text)) return text;
  const upper = text.toUpperCase();
  if (validIds.has(upper)) return upper;
  const match = upper.match(/^S0*(\d{1,4})$/);
  if (match) {
    const padded = 'S' + match[1].padStart(2, '0');
    if (validIds.has(padded)) return padded;
  }
  return text;
}

export function sceneIdSet(scenes: Array<{ sceneId: string }>): Set<string> {
  return new Set(scenes.map((s) => s.sceneId));
}

// ---------------------------------------------------------------------------
// OCR cleaning
// ---------------------------------------------------------------------------

/**
 * Clean one panel's OCR. Garbled/promo/unavailable text is dropped to "" so a
 * downstream agent can never copy OCR noise into narration by accident. Low
 * confidence text is kept (it is often still readable) and marked `low`.
 */
export function cleanSceneOcr(
  ocr?: { text?: unknown; confidence?: unknown; error?: unknown } | null
): AgentSceneOcr {
  if (!ocr || typeof ocr !== 'object') return { text: '', quality: 'unavailable', rawChars: 0 };
  let raw = collapseWhitespace(ocr.text);
  if (raw.length > MAX_OCR_SOURCE_CHARS) raw = raw.slice(0, MAX_OCR_SOURCE_CHARS);
  const confidence =
    typeof ocr.confidence === 'number' && Number.isFinite(ocr.confidence)
      ? Math.max(0, Math.min(1, Math.round(ocr.confidence * 1000) / 1000))
      : undefined;
  const base: AgentSceneOcr = { text: '', quality: 'empty', rawChars: raw.length };
  if (confidence !== undefined) base.confidence = confidence;
  if (!raw) {
    return { ...base, quality: ocr.error ? 'unavailable' : 'empty' };
  }
  if (isScanlationOrPromoText(raw)) return { ...base, quality: 'promo' };
  const sanitized = collapseWhitespace(sanitizeOcrText(raw));
  if (!sanitized) return { ...base, quality: 'promo' };
  if ((sanitized.match(/[A-Za-z]/g) || []).length < 3) return { ...base, quality: 'garbled' };
  if (isGarbledText(sanitized) || hasGarbledOcrToken(sanitized)) {
    return { ...base, quality: 'garbled' };
  }
  if (confidence !== undefined && confidence < AGENT_LOW_OCR_CONFIDENCE) {
    return { ...base, text: sanitized, quality: 'low' };
  }
  return { ...base, text: sanitized, quality: 'ok' };
}

/** Clean OCR counts as evidence only when it carries at least six alphanumerics. */
export function sceneHasOcrEvidence(ocr: AgentSceneOcr): boolean {
  return (ocr.quality === 'ok' || ocr.quality === 'low') && countAlnum(ocr.text) >= 6;
}

// ---------------------------------------------------------------------------
// Decisions parsing / normalization
// ---------------------------------------------------------------------------

export function emptyDecisions(now = Date.now()): AgentDecisions {
  return {
    version: 1,
    updatedAt: now,
    storyBible: { genreTone: '', synopsis: '', characters: [], terms: [], continuity: '' },
    drops: [],
    beats: [],
    notes: ''
  };
}

export interface AgentParseResult<T> {
  value: T;
  errors: string[];
}

function asStringList(value: unknown, maxItems: number, maxLen: number): string[] {
  const out: string[] = [];
  const push = (raw: unknown) => {
    const text = collapseWhitespace(raw);
    if (!text) return;
    if (out.some((x) => x.toLowerCase() === text.toLowerCase())) return;
    if (out.length < maxItems) out.push(text.slice(0, maxLen));
  };
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string' || typeof item === 'number') push(item);
    }
  } else if (typeof value === 'string') {
    for (const part of value.split(/[,;\n]+/)) push(part);
  }
  return out;
}

function normalizeWeight(raw: unknown): AgentBeatWeight {
  const text = String(raw ?? '').trim().toLowerCase();
  if (text === 'key' || text === 'support' || text === 'silent') return text;
  return 'support';
}

function cleanStoryBible(raw: unknown): AgentStoryBible {
  const b = isRecord(raw) ? raw : {};
  const characters: AgentStoryCharacter[] = [];
  const seen = new Set<string>();
  const list = Array.isArray(b.characters) ? b.characters : [];
  for (const item of list) {
    if (characters.length >= 40) break;
    let name = '';
    let role = '';
    let facts = '';
    if (typeof item === 'string') {
      name = collapseWhitespace(item).slice(0, 80);
    } else if (isRecord(item)) {
      name = collapseWhitespace(item.name ?? item.character ?? '').slice(0, 80);
      role = collapseWhitespace(item.role ?? item.archetype ?? '').slice(0, 80);
      facts = collapseWhitespace(
        item.facts ?? item.fact ?? item.description ?? item.notes ?? item.details ?? ''
      ).slice(0, 500);
    }
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    characters.push({ name, role, facts });
  }
  return {
    genreTone: collapseWhitespace(b.genreTone ?? b.genre ?? b.tone ?? '').slice(0, 100),
    synopsis: collapseWhitespace(b.synopsis ?? b.summary ?? '').slice(0, 3000),
    characters,
    terms: asStringList(b.terms ?? b.glossary, 40, 100),
    continuity: collapseWhitespace(b.continuity ?? b.continuityNotes ?? '').slice(0, 2000)
  };
}

/**
 * Accepts the canonical decisions file or the compact alternate
 *   { scenes: [{ sceneId, keep: false, reason } | { sceneId, beat, weight, characters }] }
 * plus optional storyBible / notes. Unknown scene IDs are rejected.
 */
export function parseDecisionsInput(
  input: unknown,
  validIds: Set<string> | string[]
): AgentParseResult<AgentDecisions> {
  const valid = validIds instanceof Set ? validIds : new Set(validIds);
  const errors: string[] = [];
  let raw: unknown = input;
  if (typeof raw === 'string') {
    const text = raw.replace(/^\uFEFF/, '').trim();
    if (!text) raw = {};
    else {
      try {
        raw = JSON.parse(text);
      } catch (err: any) {
        return { value: emptyDecisions(), errors: [`invalid JSON: ${err?.message || err}`] };
      }
    }
  }
  if (!isRecord(raw)) {
    return { value: emptyDecisions(), errors: ['decisions must be a JSON object'] };
  }

  const dropMap = new Map<string, AgentDecisionDrop>();
  const beatMap = new Map<string, AgentDecisionBeat>();
  const unknown = new Set<string>();
  const addError = (msg: string) => {
    if (errors.length < 12) errors.push(msg);
  };
  const noteUnknown = (rawId: string, where: string) => {
    const key = rawId || '(missing)';
    if (!unknown.has(key)) {
      unknown.add(key);
      addError(`unknown sceneId "${key}" in ${where}`);
    }
  };

  const readSceneId = (entry: Record<string, any>, where: string): string | null => {
    const rawId = entry.sceneId ?? entry.scene ?? entry.id;
    if (rawId === undefined || rawId === null || String(rawId).trim() === '') {
      addError(`${where}: missing sceneId`);
      return null;
    }
    const id = normalizeSceneId(rawId, valid);
    if (!valid.has(id)) {
      noteUnknown(String(rawId).trim(), where);
      return null;
    }
    return id;
  };

  const readDrop = (entry: unknown, where: string) => {
    if (typeof entry === 'string') {
      const id = normalizeSceneId(entry, valid);
      if (!valid.has(id)) return noteUnknown(entry, where);
      if (!dropMap.has(id)) dropMap.set(id, { sceneId: id, reason: 'not needed for the recap' });
      return;
    }
    if (!isRecord(entry)) {
      addError(`${where}: drop entry must be an object`);
      return;
    }
    const id = readSceneId(entry, where);
    if (!id) return;
    const reason =
      collapseWhitespace(entry.reason ?? entry.dropReason ?? entry.note ?? '').slice(0, 240) ||
      'not needed for the recap';
    dropMap.set(id, { sceneId: id, reason });
  };

  const readBeat = (entry: unknown, where: string) => {
    if (!isRecord(entry)) {
      addError(`${where}: beat entry must be an object`);
      return;
    }
    const id = readSceneId(entry, where);
    if (!id) return;
    beatMap.set(id, {
      sceneId: id,
      beat: collapseWhitespace(entry.beat ?? entry.description ?? entry.summary ?? '').slice(0, 400),
      weight: normalizeWeight(entry.weight),
      characters: Array.isArray(entry.characters)
        ? asStringList(entry.characters, 12, 80)
        : asStringList(entry.characters, 12, 80)
    });
  };

  if (Array.isArray(raw.scenes)) {
    raw.scenes.forEach((entry: unknown, index: number) => {
      if (!isRecord(entry)) {
        addError(`scenes[${index}]: must be an object`);
        return;
      }
      const id = readSceneId(entry, `scenes[${index}]`);
      if (!id) return;
      if (entry.keep === false || entry.drop === true) {
        const reason =
          collapseWhitespace(entry.reason ?? entry.dropReason ?? '').slice(0, 240) ||
          'not needed for the recap';
        if (!dropMap.has(id)) dropMap.set(id, { sceneId: id, reason });
        return;
      }
      const hasBeatField = entry.beat !== undefined || entry.weight !== undefined;
      if (hasBeatField) {
        beatMap.set(id, {
          sceneId: id,
          beat: collapseWhitespace(entry.beat ?? entry.description ?? '').slice(0, 400),
          weight: normalizeWeight(entry.weight),
          characters: Array.isArray(entry.characters)
            ? asStringList(entry.characters, 12, 80)
            : []
        });
      }
    });
  }
  if (raw.drops !== undefined) {
    if (!Array.isArray(raw.drops)) addError('drops must be an array');
    else raw.drops.forEach((entry: unknown, i: number) => readDrop(entry, `drops[${i}]`));
  }
  if (raw.beats !== undefined) {
    if (!Array.isArray(raw.beats)) addError('beats must be an array');
    else raw.beats.forEach((entry: unknown, i: number) => readBeat(entry, `beats[${i}]`));
  }

  // A dropped scene cannot also be a beat: the drop wins.
  for (const id of dropMap.keys()) beatMap.delete(id);

  const order = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
  const decisions: AgentDecisions = {
    version: 1,
    updatedAt: Date.now(),
    storyBible: cleanStoryBible(raw.storyBible),
    drops: Array.from(dropMap.values()).sort((a, b) => order(a.sceneId, b.sceneId)),
    beats: Array.from(beatMap.values()).sort((a, b) => order(a.sceneId, b.sceneId)),
    notes: collapseWhitespace(raw.notes ?? '').slice(0, 2000)
  };
  return { value: decisions, errors };
}

// ---------------------------------------------------------------------------
// Script parsing
// ---------------------------------------------------------------------------

function stripCodeFences(text: string): string {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  return lines
    .filter((line) => !/^\s*```[A-Za-z0-9_-]*\s*$/.test(line))
    .join('\n');
}

function parseScriptEntryList(
  list: unknown[],
  valid: Set<string>,
  errors: string[],
  where: string,
  entries: AgentScriptEntry[],
  seen: Set<string>
): void {
  list.forEach((item, index) => {
    if (!isRecord(item)) {
      errors.push(`${where}[${index}]: entry must be an object like {"sceneId":"S01","narration":"..."}`);
      return;
    }
    const rawId = item.sceneId ?? item.scene ?? item.id;
    if (rawId === undefined || rawId === null || String(rawId).trim() === '') {
      errors.push(`${where}[${index}]: missing sceneId`);
      return;
    }
    const sceneId = normalizeSceneId(rawId, valid);
    if (!valid.has(sceneId)) {
      errors.push(`${where}[${index}]: unknown sceneId "${String(rawId).trim()}"`);
      return;
    }
    if (seen.has(sceneId)) {
      errors.push(`${where}[${index}]: duplicate sceneId "${sceneId}"`);
      return;
    }
    const narrationRaw = item.narration ?? item.text ?? item.line;
    if (narrationRaw !== undefined && narrationRaw !== null && typeof narrationRaw !== 'string') {
      errors.push(`${where}[${index}] ${sceneId}: narration must be a string`);
      return;
    }
    seen.add(sceneId);
    entries.push({ sceneId, narration: collapseWhitespace(narrationRaw ?? '') });
  });
}

/**
 * Accepts JSONL (one {sceneId,narration} per line), a JSON array, or a
 * { scenes: [...] } / { sceneId: "..." } record. Entry-level problems are
 * returned in `errors`; an empty error list means the input is structurally
 * valid (blank narration is an explicit silent hold, checked by validation).
 */
export function parseScriptInput(
  input: unknown,
  validIds: Set<string> | string[]
): AgentParseResult<AgentScriptEntry[]> {
  const valid = validIds instanceof Set ? validIds : new Set(validIds);
  const errors: string[] = [];
  const entries: AgentScriptEntry[] = [];
  const seen = new Set<string>();

  if (Array.isArray(input) || isRecord(input)) {
    parseScriptEntryList([input].flat() as unknown[], valid, errors, 'script', entries, seen);
    return { value: entries, errors };
  }
  if (typeof input !== 'string') {
    return { value: [], errors: ['script must be JSONL text, a JSON array, or {"scenes":[...]}'] };
  }
  const text = stripCodeFences(input).trim();
  if (!text) return { value: [], errors: [] };

  // Whole-document JSON first (array, {scenes:[...]}, pretty object, single line).
  if (text.startsWith('[') || text.startsWith('{')) {
    let parsed: unknown;
    let wholeOk = false;
    try {
      parsed = JSON.parse(text);
      wholeOk = true;
    } catch {
      wholeOk = false;
    }
    if (wholeOk) {
      if (Array.isArray(parsed)) {
        parseScriptEntryList(parsed, valid, errors, 'script', entries, seen);
        return { value: entries, errors };
      }
      if (isRecord(parsed)) {
        if (Array.isArray(parsed.scenes)) {
          parseScriptEntryList(parsed.scenes, valid, errors, 'scenes', entries, seen);
          return { value: entries, errors };
        }
        if (parsed.sceneId !== undefined || parsed.id !== undefined || parsed.narration !== undefined) {
          parseScriptEntryList([parsed], valid, errors, 'script', entries, seen);
          return { value: entries, errors };
        }
        // { "S01": "line", "S02": "" } convenience map.
        const keys = Object.keys(parsed);
        const allStrings = keys.length > 0 && keys.every((k) => typeof parsed[k] === 'string');
        if (allStrings && keys.every((k) => valid.has(normalizeSceneId(k, valid)))) {
          const list = keys.map((k) => ({ sceneId: k, narration: parsed[k] }));
          parseScriptEntryList(list, valid, errors, 'script', entries, seen);
          return { value: entries, errors };
        }
        return {
          value: [],
          errors: ['script JSON must be an array of {sceneId, narration} or an object with a "scenes" array']
        };
      }
    }
  }

  // JSONL: one entry per line. (A pretty-printed multi-line object reaches
  // here only if the whole-document parse failed, so it is reported per line.)
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  lines.forEach((line, index) => {
    let item: unknown;
    try {
      item = JSON.parse(line);
    } catch {
      errors.push(`line ${index + 1}: invalid JSON`);
      return;
    }
    if (Array.isArray(item)) {
      parseScriptEntryList(item, valid, errors, `line ${index + 1}`, entries, seen);
    } else if (isRecord(item) && Array.isArray(item.scenes)) {
      parseScriptEntryList(item.scenes, valid, errors, `line ${index + 1}`, entries, seen);
    } else {
      parseScriptEntryList([item], valid, errors, `line ${index + 1}`, entries, seen);
    }
  });
  return { value: entries, errors };
}

export function scriptEntriesToMap(entries: AgentScriptEntry[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of entries) map.set(entry.sceneId, entry.narration);
  return map;
}

// ---------------------------------------------------------------------------
// Story bible rendering
// ---------------------------------------------------------------------------

export function renderStoryBible(decisions: AgentDecisions, scenes: AgentScene[], sessionId?: string): string {
  const bible = decisions.storyBible;
  const sceneIndex = new Map(scenes.map((s) => [s.sceneId, s]));
  const lines: string[] = [];
  lines.push(`# Story Bible${sessionId ? ` — session ${sessionId}` : ''}`);
  lines.push('');
  lines.push(`- Genre / tone: ${bible.genreTone || '_(not set)_'}`);
  lines.push(`- Synopsis: ${bible.synopsis || '_(not written yet)_'}`);
  if (bible.continuity) lines.push(`- Continuity: ${bible.continuity}`);
  lines.push('');
  lines.push('## Cast');
  if (bible.characters.length === 0) {
    lines.push('_(no characters recorded yet)_');
  } else {
    for (const c of bible.characters) {
      lines.push(`- **${c.name}**${c.role ? ` — ${c.role}` : ''}${c.facts ? `: ${c.facts}` : ''}`);
    }
  }
  lines.push('');
  lines.push('## Terms');
  lines.push(bible.terms.length ? bible.terms.map((t) => `- ${t}`).join('\n') : '_(none)_');
  lines.push('');
  lines.push(`## Drops (${decisions.drops.length})`);
  if (decisions.drops.length === 0) lines.push('_(none)_');
  else {
    for (const d of decisions.drops) lines.push(`- ${d.sceneId}: ${d.reason}`);
  }
  lines.push('');
  lines.push(`## Beats (${decisions.beats.length})`);
  if (decisions.beats.length === 0) lines.push('_(none)_');
  else {
    for (const b of decisions.beats) {
      const scene = sceneIndex.get(b.sceneId);
      const who = b.characters.length ? ` [${b.characters.join(', ')}]` : '';
      lines.push(
        `- ${b.sceneId}${b.weight === 'key' ? ' ★ key' : b.weight === 'silent' ? ' (silent)' : ''}${who}: ${
          b.beat || (scene ? `(no description; OCR: ${truncateText(scene.ocr.text, 80) || 'none'})` : '')
        }`
      );
    }
  }
  if (decisions.notes) {
    lines.push('');
    lines.push('## Notes');
    lines.push(decisions.notes);
  }
  return lines.join('\n').trimEnd() + '\n';
}

// ---------------------------------------------------------------------------
// Prompt for an external coding agent
// ---------------------------------------------------------------------------

export interface AgentPromptContext {
  sessionId: string;
  status?: AgentSessionStatus;
  baseUrl?: string;
}

export function renderAgentPrompt(ctx: AgentPromptContext): string {
  const id = ctx.sessionId;
  const base = (ctx.baseUrl || 'http://localhost:5174').replace(/\/$/, '');
  return `# Recap Studio — AI Agent Mode (session \`${id}\`)

You are the script writer and story editor for one manga/manhwa chapter. Recap Studio has already scraped, downloaded, sliced, quality-gated and OCR'd the chapter, and composed numbered contact sheets. Your job: read the sheets, decide what matters, write a grounded, natural, viral-quality recap script mapped to scene IDs, validate it, finalize, and hand the project back to the Studio.

All work happens through the session API (\`${base}/api/agent/sessions/${id}/...\`) or the CLI helper (\`node scripts/recap-agent.mjs <command> --session ${id}\`). Prefer the CLI: every command prints compact JSON and never dumps whole files into your context.

## 1. Read these files (in this order, on demand)

- \`GET /manifest.json\` (or CLI \`status\`) — counts, file map, layouts. Tiny.
- \`GET /brief.md\` — story-bible starter: sheets, scene table with cleaned OCR hints.
- \`GET /sheets\` — sheet index: which scene IDs sit in which cell of which sheet image.
- Sheet images: \`GET /sheets/sheet-01.jpg\`, \`sheet-02.jpg\`, ... — numbered 3×3 contact sheets (420×600 cells, crimson badge = scene ID). **Read them as images. They are the primary source of truth.**
- \`GET /draft.jsonl\` (CLI \`draft --sheet N\`) — one JSON line per sheet: cells, aspect ratios, OCR quality + cleaned OCR hint per scene.
- \`GET /scenes.jsonl\` (CLI \`scenes --sheet N\`) — full scene metadata for one sheet, if you need dimensions/provenance.
- Individual panels on demand: \`GET /panels/P001.jpg\` (mapped from scene ID via the sheet index). Use these only to settle a genuinely unclear panel.

OCR is noisy and untrusted. Garbled / promotional / empty OCR has already been blanked out; low-confidence text is flagged \`"low"\`. Treat the sheet artwork as evidence and OCR text as a hint, never as ready-to-voice prose.

## 2. Decide (story bible + drops + key beats)

Look at every sheet and write \`decisions.json\` (PUT it to \`/decisions\`, or CLI \`save-decisions <file>\`). Canonical shape:

\`\`\`json
{
  "version": 1,
  "storyBible": {
    "genreTone": "dark revenge fantasy",
    "synopsis": "One or two grounded sentences on what happens in this chapter.",
    "characters": [{ "name": "Lee Do-yun", "role": "protagonist", "facts": "Debt-ridden driver who takes a lethal job." }],
    "terms": ["Jung Min-jae", "the syndicate"],
    "continuity": "Optional notes on time/place/state that must stay consistent."
  },
  "drops": [{ "sceneId": "S07", "reason": "scanlation credit card" }],
  "beats": [{ "sceneId": "S09", "beat": "Do-yun opens the briefcase and finds the bomb.", "weight": "key", "characters": ["Lee Do-yun"] }],
  "notes": "optional"
}
\`\`\`

- \`weight\` is \`"key"\` (essential story turn; MUST be narrated), \`"support"\` (default texture beat), or \`"silent"\` (intentional silent hold).
- A compact alternate is accepted too: \`{ "scenes": [{ "sceneId": "S07", "keep": false, "reason": "..." }, { "sceneId": "S09", "beat": "...", "weight": "key" }], "storyBible": {...} }\`. Drops win over beats. Unknown scene IDs are rejected.
- Drop scenes that are not story-relevant: scanlation credits/promos, title cards, recap/duplicate frames, empty or unreadable art, repeated beats. Every drop needs a short reason.
- **Prefer drawn artwork over speech bubbles.** A scene flagged \`bubble-only\` (in \`draft.jsonl\` / \`scenes.jsonl\`, or visibly a giant speech balloon on a black/empty background with no characters) is a text-only panel. Its OCR carries the line, but a video scene must show the drawing. When the panel right next to it shows the actual scene (characters, faces, the action), drop the \`bubble-only\` scene with reason \`text-only speech bubble; artwork panel carries the line\` and narrate that line on the artwork panel next to it. Dropping the bubble scene must never drop the dialogue — the line rides on the artwork scene.
- Use stable names from \`storyBible.characters\` in the narration so naming stays consistent. Do not invent names, numbers or events the sheets do not show.
- Every PUT rewrites \`story_bible.md\` and re-runs validation.

## 3. Write the script (one line per scene)

Write the script as JSONL in scene order (\`script.jsonl\`), then submit it:

\`\`\`json
{"sceneId":"S01","narration":"Lee Do-yun drives to a deadly meeting with Jung Min-jae."}
{"sceneId":"S02","narration":""}
{"sceneId":"S07","narration":""}
\`\`\`

- One \`{"sceneId","narration"}\` object per scene. Dropped scenes and deliberate silent holds use \`"narration": ""\`.
- Submit the whole file with PUT \`/script\` (or CLI \`submit <file>\`), or a batch with \`"merge": true\` (CLI \`submit <file> --merge\`) to patch individual scenes.
- \`submit <file>\` prints compact validation errors; use \`validate\` for the full grouped report.
- \`parse\` errors (bad JSON, unknown/duplicate scene IDs, non-string narration) are rejected with HTTP 400 and nothing is saved. Content problems are saved and reported as validation errors.

### Write it like a viral recap (craft — apply this automatically, do not wait to be told)

You are not captioning panels. You are telling one continuous, addictive story that a viewer can follow with their eyes closed. The hard gates below keep each line clean; THIS section is what makes the recap viral.

1. **One continuous chain.** Line N must grow out of line N-1: its consequence, the reaction to it, the next move, or the question it opens. Before writing a batch, re-read the last narrated line from the previous batch and continue from it. Never reset the scene, and never write isolated captions that could be shuffled without anyone noticing.
2. **Cold-open hook.** The first 1–2 narrated lines are the trailer. State the most startling concrete situation the opening pages establish — who wants what, who stands in the way, what it costs to fail — in plain, high-tension sentences. No "In this chapter", "Today we meet", "The story begins", no backstory dump. If the opening pages are calm setup, frame the tension they plant (the debt, the threat, the secret, the deadline).
3. **Open loops, then payoffs.** Early on, name the question the viewer now needs answered (will he survive the night? what is behind that door? why did she betray him?). Let it hang. Pay it off where the chapter pays it off. When a loop closes, open the next one from the fallout.
4. **Escalate.** Every 4–6 narrated lines something must change: a new obstacle, a reveal, a loss, a threat getting closer. Never summarise the same beat twice. If two neighbouring panels show the same beat, keep the sharper one and drop the other with a reason.
5. **Strong verbs, concrete nouns, short punch lines.** Name the actor and the action ("Kang Min-ho slams the vault door"), not vague states ("there is tension"). Vary sentence length: a short, hard sentence on the big turn; a fuller sentence to carry cause and effect. Vary how lines start — never open two consecutive lines with the same word, and do not lean on "He/She/They + same verb"; vary with the name, a concrete noun, or the action.
6. **End on the strongest turn, not a summary.** The last narrated line of the chapter is the cliffhanger: the reveal, the threat, the decision, the door opening. Do not wrap up, do not moralise, do not preview "next time".
7. **Viral is not lying.** Every beat, name, number and threat must be visible in the sheets. Never invent a betrayal, a system, a power, a death or a relationship to make it punchier. If the chapter is quiet, create pull with clarity, stakes and forward motion — the real question the panels raise — not fake events.
8. **Voice.** One consistent narrator, third person, one tense for the whole chapter (past or present, matching the story bible's tone). Paraphrase dialogue into what it means; never paste speech. Match the genre: dark revenge reads cold and sharp, comedy reads light, horror reads tense.
9. **Show the drawing, not the balloon.** A scene is chosen for what the viewer sees. A pure speech-bubble panel (flagged \`bubble-only\`: a giant balloon on a dark/empty background, no characters) is never the frame for a moment that has a drawn artwork panel beside it. Drop the bubble scene, keep the artwork panel, and let the bubble's line ride on the artwork narration — the dialogue must survive even though the bubble frame does not.

Quick self-check before submitting each batch:
- Does the first line make you want the second?
- Does every line depend on the line before it?
- Is at least one open question pulling the viewer forward right now?
- Could a viewer who only hears the audio still follow who did what and why?
- Does every moment that has drawn artwork use the artwork panel instead of a \`bubble-only\` text panel?
- Does the last narrated line make moving to the next chapter feel mandatory?

### Narration rules (hard gates — same ones the native pipeline uses)

1. **Natural third-person recap prose.** 5–48 words, at most 2 sentences; 8–35 words is the sweet spot. Subject-verb sentences. No fragments, no stacked noun phrases, no gerund-only captions.
2. **Grounded in that panel.** Only say what the panel (or its clean OCR hint) supports. Never invent names, numbers, off-screen events or motives. No temporal leakage from later panels.
3. **Never copy printed text.** Six or more consecutive words copied from the scene's OCR is flagged. Report dialogue or captions in your own third-person words; do not paste bubbles, all-caps shouting, or first/second-person speech ("I can't believe you did this!" is raw dialogue).
4. **No meta or analysis voice.** Never mention "this panel", "the frame", "the reader", "we see", "the artwork", "next", or talk about the chapter as a chapter.
5. **No stock recap clichés.** Phrases like "suddenly", "little did he know", "at that moment", "to his surprise", "what happened next", "and that's when", "without wasting any time", "before he could even react" are capped at ONE use per chapter; a line made only of them is stripped to silence. Write concrete, specific sentences instead.
6. **No helper subjects.** Do not write "the figure", "a person", "someone"; name the character or use a concrete noun ("the driver", "the old master").
7. **Silent holds are deliberate and narrow.** Blank narration is allowed only when the panel has no readable printed evidence (no OCR hint) and is not a key beat. Blank on a scene with clean OCR hints is an error — narrate it or drop it with a reason. A blank line on a \`"key"\` beat is an error.
8. **Dropped scenes must stay silent.** A non-empty line for a dropped scene is an error.
9. Keep past/present tense consistent across the chapter; write in the story bible's tone.

## 4. Validation codes

Errors (must reach 0 before finalize):

| code | meaning | fix |
|---|---|---|
| \`missing_line\` | kept scene has no entry in the script | add a line for it (or drop the scene with a reason) |
| \`dropped_scene_narrated\` | dropped scene still has narration | set its narration to "" |
| \`silent_with_evidence\` | blank line on a scene with clean OCR evidence | write a grounded line, or drop the scene |
| \`silent_key_beat\` | blank line on a \`"key"\` beat | narrate it or change its weight / drop it |
| \`too_short\` | fewer than 5 words | expand into a complete, concrete sentence |
| \`too_long\` | more than 48 words or more than 2 sentences | split the beat across neighbouring scenes or tighten |
| \`unclean_line\` | fails the recap line gate (raw dialogue, meta/staging, caption description, fragment) | rewrite in third person; \`suggestion\` is a deterministic repair when one exists |
| \`copied_ocr\` | six+ words copied from the panel's printed text | paraphrase it |
| \`stock_cliche_only\` | line is only a stock cliché and the chapter cap strips it to empty on an evidence panel | rewrite with concrete detail |

Warnings (fix the cheap ones; they do not block finalize): \`stock_capped\` (a repeated stock phrase will be trimmed), \`repairable\` (deterministic cleanup will slightly change the line — \`suggestion\` shows how), \`quality_repetition\`, \`quality_repeated_opening\`, \`quality_filler\`, \`quality_robotic_phrase\`, \`quality_name_consistency\`.

Validation is grouped: \`{ code, severity, count, sceneIds, items: [{ sceneId, detail, suggestion? }], moreScenes?, moreItems? }\`. Fix by code (all \`silent_with_evidence\` scenes at once), re-run \`validate\`, repeat until \`ok: true\`. Aim to resolve warnings too — repeated openings and repeated information are the most common reasons a recap sounds machine-written.

## 5. Finalize and load in the Studio

When \`validate\` returns \`"ok": true\`, POST \`/finalize\` (CLI \`finalize\`). This applies the deterministic repairs and the stock-phrase cap, builds \`project.json\`, and locks the session. Then either:

- press **Load in Studio** on the Agent Mode session card (Step 1) — it fetches \`/project\` and opens Step 4 with the scenes, or
- the user can run \`node scripts/recap-agent.mjs project --session ${id} --out <file>\` to save the project JSON.

The loaded project has every kept scene mapped to its panel image, narration, duration estimate, scene ledger, script coverage and chapter story arc. In the Studio, generate the cloned-voice TTS (Step 4) and export (Step 5). Silent-hold scenes stay silent by design.

## 6. CLI cheat sheet (\`--session ${id}\` may be omitted when \`RECAP_AGENT_SESSION\` is set)

\`\`\`bash
node scripts/recap-agent.mjs status --session ${id}          # progress + counts + validation summary
node scripts/recap-agent.mjs brief --session ${id}           # read brief.md (story-bible starter)
node scripts/recap-agent.mjs sheets --session ${id}          # sheet index (JSON)
node scripts/recap-agent.mjs draft --session ${id} --sheet 1 # compact cell/OCR table for one sheet
node scripts/recap-agent.mjs scenes --session ${id} --sheet 1
node scripts/recap-agent.mjs save-decisions decisions.json --session ${id}
node scripts/recap-agent.mjs submit script.jsonl --session ${id} [--merge]
node scripts/recap-agent.mjs validate --session ${id}
node scripts/recap-agent.mjs finalize --session ${id}
node scripts/recap-agent.mjs project --session ${id} --out project.json
\`\`\`

Base URL: \`RECAP_STUDIO_URL\` (default \`${base}\`). Working directory: the Studio project root. Session files also live under \`scratch/agent_sessions/${id}/\` on this machine, but prefer the API/CLI so validation and story-bible side effects never get skipped.

## 7. Working style

- Read one batch of sheets at a time (e.g. 2–3 sheets), write decisions for those scenes, then the script lines for those scenes. Do not try to hold the whole chapter in context.
- Keep your own notes short. The files are the memory: \`decisions.json\`, \`story_bible.md\`, \`script.jsonl\`, \`validation.json\`.
- If a sheet image is unreadable (too small / cropped), fetch the individual panel (\`/panels/Pxxx.jpg\`) for those cells before writing about them; never guess from garbled OCR.
- Do not finalize while any error remains. Do not narrate dropped scenes.
- Never print or store API keys. Agent Mode needs no model keys of its own — you are the model.
`;
}

// ---------------------------------------------------------------------------
// Misc formatting shared by router
// ---------------------------------------------------------------------------

export function previewText(text: unknown, max = 160): string {
  const clean = collapseWhitespace(text);
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

const VARIED_TRANSITION_ORDER: SceneTransition[] = [
  'cross-fade',
  'whip-zoom',
  'slide-up',
  'flash-cut',
  'blur-dissolve',
  'zoom-through',
  'slash-wipe',
  'dip-to-black',
  'hard-cut',
  'whip-left',
  'glitch-reset',
  'slide-down'
];

/**
 * Position-only fallback kept for backward compatibility. It no longer
 * alternates two values: it walks a balanced 12-move ring so no two adjacent
 * indices (or two moves inside a 10-scene window) repeat.
 * New code should use `chooseSmartTransition` / `assignSmartTransitions`.
 */
export function transitionForIndex(index: number): SceneTransition {
  const n = VARIED_TRANSITION_ORDER.length;
  return VARIED_TRANSITION_ORDER[((Math.trunc(index) % n) + n) % n];
}

/**
 * Narratively smart transition pick: narration/visual/OCR cues + panel
 * aspect ratio + chapter continuity, with strict anti-repetition (never the
 * same move twice in a row except a legal cross-fade pair inside a calm beat,
 * and at most two uses of any move per sliding 10-scene window).
 */
export function chooseSmartTransition(
  scene: TransitionSceneLike | null | undefined,
  prevScene: TransitionSceneLike | null | undefined,
  nextScene: TransitionSceneLike | null | undefined,
  index: number = 0,
  prevTransition?: SceneTransition | string | null,
  transitionHistory?: ReadonlyArray<string | null | undefined>
): SceneTransition {
  return chooseSmartTransitionBase(
    scene,
    prevScene,
    nextScene,
    index,
    prevTransition,
    transitionHistory
  );
}
