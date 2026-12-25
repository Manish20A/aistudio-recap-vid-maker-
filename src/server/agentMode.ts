/**
 * Agent Mode router + runtime.
 *
 * Filesystem-first contract:
 *   scratch/agent_sessions/<sessionId>/
 *     session.json, prepare_input.json, pages/, panels/P001.jpg,
 *     artifacts.json, sheet_plan.json, sheets/sheet-01.jpg, sheets_result.json,
 *     sheets.json, scenes.jsonl, draft.jsonl, manifest.json, brief.json,
 *     brief.md, prompt.md, decisions.json, story_bible.md, script.jsonl,
 *     validation.json, import.json, project.json
 *
 * Mounted at /api/agent by apiRouter. The external coding agent (or the Step 1
 * UI, or scripts/recap-agent.mjs) talks to this router over localhost HTTP.
 */
import { Router } from 'express';
import type { Request, Response, NextFunction } from 'express';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import JSZip from 'jszip';
import { scrapeMangaUrl } from './scraper.js';
import {
  AGENT_ALLOWED_FILES,
  AGENT_FILES,
  AGENT_LAYOUT,
  cleanSceneOcr,
  collapseWhitespace,
  emptyDecisions,
  isRecord,
  parseDecisionsInput,
  parseScriptInput,
  previewText,
  renderAgentPrompt,
  renderStoryBible,
  round3,
  sceneHasOcrEvidence,
  sceneIdSet,
  scriptEntriesToMap,
  truncateText
} from './agentCore.js';
import type {
  AgentCounts,
  AgentDecisions,
  AgentProgress,
  AgentScene,
  AgentScriptEntry,
  AgentSession,
  AgentSourceInfo,
  AgentValidationSummary
} from './agentCore.js';
import {
  buildAgentProject,
  computeFinalNarrations,
  summarizeValidation,
  validateAgentScript
} from './agentValidation.js';
import type { AgentValidationResult } from './agentValidation.js';
import {
  formatProjectIntegrityError,
  validateProjectIntegrity
} from '../utils/projectIntegrity.js';

export * from './agentCore.js';
export * from './agentValidation.js';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface AgentRouterOptions {
  sessionRoot?: string;
  pythonBin?: string;
  helperScript?: string;
  projectRoot?: string;
  /** Set false to pass --no-ocr (tests / offline). Default true. */
  ocr?: boolean;
  prepareTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  scrapeImpl?: (url: string) => Promise<{ seriesTitle?: string; chapterTitle?: string; url?: string; imageUrls: string[] }>;
  runPython?: (
    args: string[],
    onProgress: (evt: Partial<AgentProgress> & { phase?: string }) => void
  ) => Promise<{ done?: any }>;
}

const SESSION_ID_RE = /^[a-z0-9][a-z0-9-]{2,48}$/;
const STALE_AFTER_MS = 5 * 60 * 1000;
const MAX_SOURCE_PAGES = 150;
const SCRIPT_BODY_LIMIT = '4mb';

function newSessionId(): string {
  return `ag-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
}

function writeTextAtomic(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, text, 'utf-8');
  fs.renameSync(tmp, filePath);
}

function writeJsonAtomic(filePath: string, value: unknown, pretty = false): void {
  writeTextAtomic(filePath, JSON.stringify(value, null, pretty ? 2 : undefined));
}

function writeJsonlAtomic(filePath: string, rows: unknown[]): void {
  writeTextAtomic(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''));
}

function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function contentKindForFile(name: string): string {
  if (name.endsWith('.jsonl')) return 'application/x-ndjson; charset=utf-8';
  if (name.endsWith('.json')) return 'application/json; charset=utf-8';
  if (name.endsWith('.md')) return 'text/markdown; charset=utf-8';
  return 'text/plain; charset=utf-8';
}

function freshProgress(phase: string, message: string): AgentProgress {
  return { phase, current: 0, total: 0, message, updatedAt: Date.now() };
}

function newSessionObject(id: string, source: AgentSourceInfo): AgentSession {
  const now = Date.now();
  return {
    id,
    status: 'preparing',
    createdAt: now,
    updatedAt: now,
    source,
    progress: freshProgress('queued', 'Queued for preparation...'),
    counts: {
      sourcePages: source.pageCount || 0,
      panels: 0,
      scenes: 0,
      sheets: 0,
      kept: 0,
      dropped: 0,
      narrated: 0,
      silent: 0
    },
    layout: { ...AGENT_LAYOUT },
    validation: null,
    finalizedAt: null,
    error: null
  };
}

// ---------------------------------------------------------------------------
// Source helpers
// ---------------------------------------------------------------------------

const IMAGE_EXT_RE = /\.(jpe?g|png|webp|avif)$/i;

function extFromName(name: string): string {
  const match = String(name || '').toLowerCase().match(/\.(jpe?g|png|webp|avif)$/);
  if (!match) return '';
  return match[1] === 'jpeg' ? 'jpg' : match[1];
}

function inferSeriesTitle(name: string): string {
  const base = String(name || '')
    .split(/[\\/]/)
    .pop()!
    .replace(/\.[^.]+$/, '')
    .replace(/[-_]+/g, ' ');
  return collapseWhitespace(base).slice(0, 90) || 'Uploaded Manga';
}

/** Turn a scraped image reference (often /api/proxy-image?url=...) into a real URL. */
export function normalizeImageUrl(imageUrl: string, pageUrl: string): string {
  const raw = String(imageUrl || '').trim();
  if (!raw) return raw;
  let current = raw;
  if (current.startsWith('/api/proxy-image')) {
    try {
      const parsed = new URL(current, 'http://localhost');
      const inner = parsed.searchParams.get('url');
      if (inner && /^https?:\/\//i.test(inner)) return inner;
    } catch {}
  }
  if (current.startsWith('//')) return `https:${current}`;
  if (current.startsWith('/')) {
    try {
      return new URL(current, pageUrl).toString();
    } catch {
      return current;
    }
  }
  return current;
}

async function downloadImageBytes(
  imageUrl: string,
  referer: string,
  fetchImpl: typeof fetch
): Promise<{ bytes: Buffer; ext: string }> {
  const headersFor = (ref: string): Record<string, string> => ({
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    Accept: 'image/avif,image/webp,image/apng,image/png,image/jpeg,image/*,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: ref
  });
  const attempt = async (ref: string) => {
    const signal = typeof AbortSignal !== 'undefined' && (AbortSignal as any).timeout
      ? (AbortSignal as any).timeout(30000)
      : undefined;
    return fetchImpl(imageUrl, { headers: headersFor(ref), signal });
  };
  let imageOrigin = referer;
  try {
    imageOrigin = new URL(imageUrl).origin + '/';
  } catch {}
  let res = await attempt(referer);
  if (!res.ok && imageOrigin !== referer) {
    try {
      res = await attempt(imageOrigin);
    } catch {}
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const contentType = String(res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html') || contentType.includes('application/json')) {
    throw new Error(`unexpected content-type ${contentType.split(';')[0]}`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (!bytes.length) throw new Error('empty response body');
  let ext = '';
  if (contentType.includes('image/webp')) ext = 'webp';
  else if (contentType.includes('image/png')) ext = 'png';
  else if (contentType.includes('image/avif')) ext = 'avif';
  else if (contentType.includes('image/gif')) ext = 'gif';
  else if (contentType.includes('image/jpeg')) ext = 'jpg';
  if (!ext) {
    try {
      const pathExt = extFromName(new URL(imageUrl).pathname);
      if (pathExt) ext = pathExt;
    } catch {}
  }
  return { bytes, ext: ext || 'jpg' };
}

function decodeUploadedFile(file: any): { name: string; buffer: Buffer } | null {
  if (!isRecord(file)) return null;
  const name = String(file.name || 'image.jpg').replace(/[\\/]+/g, '/').split('/').pop() || 'image.jpg';
  let base64 = '';
  const data = file.dataUrl ?? file.data;
  if (typeof data === 'string' && data.startsWith('data:')) {
    const comma = data.indexOf(',');
    if (comma >= 0) base64 = data.slice(comma + 1);
  } else if (typeof data === 'string') {
    base64 = data;
  } else if (typeof file.base64 === 'string') {
    base64 = file.base64;
  }
  if (!base64) return null;
  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length) return null;
  return { name, buffer };
}

async function expandUploads(files: unknown[]): Promise<Array<{ name: string; buffer: Buffer }>> {
  const out: Array<{ name: string; buffer: Buffer }> = [];
  for (const file of files) {
    const decoded = decodeUploadedFile(file);
    if (!decoded) continue;
    if (/\.(zip|cbz)$/i.test(decoded.name)) {
      let zip: JSZip;
      try {
        zip = await JSZip.loadAsync(decoded.buffer);
      } catch {
        throw new Error(`Could not read archive ${decoded.name}`);
      }
      const entries: Array<{ rel: string; entry: JSZip.JSZipObject }> = [];
      zip.forEach((rel, entry) => {
        if (entry.dir) return;
        if (rel.startsWith('__MACOSX/') || /(^|\/)\._/.test(rel)) return;
        if (!IMAGE_EXT_RE.test(rel)) return;
        entries.push({ rel, entry });
      });
      entries.sort((a, b) => naturalCompare(a.rel, b.rel));
      for (const { rel, entry } of entries) {
        const buffer = await entry.async('nodebuffer');
        if (buffer.length) out.push({ name: rel.split('/').pop() || 'page.jpg', buffer });
      }
      continue;
    }
    const looksImage =
      IMAGE_EXT_RE.test(decoded.name) ||
      (isRecord(file) && /^data:image\//i.test(String(file.dataUrl || '')));
    if (!looksImage) continue;
    out.push(decoded);
  }
  out.sort((a, b) => naturalCompare(a.name, b.name));
  return out;
}

// ---------------------------------------------------------------------------
// Router factory
// ---------------------------------------------------------------------------

export function createAgentRouter(options: AgentRouterOptions = {}): Router {
  const router = Router();
  const projectRoot = path.resolve(options.projectRoot || process.cwd());
  const sessionRoot = path.resolve(
    options.sessionRoot ||
      process.env.RECAP_AGENT_SESSIONS_DIR ||
      path.join(projectRoot, 'scratch', 'agent_sessions')
  );
  const pythonBin = options.pythonBin || process.env.RECAP_PYTHON || 'python';
  const helperScript = path.resolve(
    options.helperScript || path.join(projectRoot, 'scripts', 'agent_artifacts.py')
  );
  const ocrEnabled = options.ocr !== false && process.env.RECAP_AGENT_NO_OCR !== '1';
  const prepareTimeoutMs =
    options.prepareTimeoutMs ||
    Number(process.env.RECAP_AGENT_PREPARE_TIMEOUT_MS || 0) ||
    45 * 60 * 1000;
  const fetchImpl: typeof fetch = options.fetchImpl || fetch;
  const scrapeImpl = options.scrapeImpl || ((url: string) => scrapeMangaUrl(url));
  fs.mkdirSync(sessionRoot, { recursive: true });

  /** sessionIds with a live background prepare job in this process. */
  const jobs = new Map<string, { startedAt: number }>();

  // -------------------------------------------------------------------------
  // Session file helpers
  // -------------------------------------------------------------------------

  const sessionDir = (id: string): string | null => {
    if (!SESSION_ID_RE.test(id)) return null;
    const dir = path.resolve(sessionRoot, id);
    if (!dir.startsWith(sessionRoot + path.sep)) return null;
    return dir;
  };

  const sessionFile = (dir: string): string => path.join(dir, 'session.json');

  const readSession = (dir: string): AgentSession | null => {
    try {
      const raw = fs.readFileSync(sessionFile(dir), 'utf-8');
      const parsed = JSON.parse(raw);
      return isRecord(parsed) && typeof parsed.id === 'string' ? (parsed as AgentSession) : null;
    } catch {
      return null;
    }
  };

  const writeSession = (dir: string, session: AgentSession): void => {
    session.updatedAt = Date.now();
    writeJsonAtomic(sessionFile(dir), session, true);
  };

  const refreshStaleSession = (session: AgentSession, dir: string): void => {
    if (session.status !== 'preparing' || jobs.has(session.id)) return;
    const age = Date.now() - (session.updatedAt || 0);
    if (age <= STALE_AFTER_MS) return;
    session.status = 'failed';
    session.error =
      'Preparation was interrupted before it finished (the server restarted or the job stalled). Start a new Agent Mode session.';
    session.progress = {
      phase: 'failed',
      current: session.progress?.current || 0,
      total: session.progress?.total || 0,
      message: 'Preparation interrupted (stale job).',
      updatedAt: Date.now()
    };
    writeSession(dir, session);
  };

  const getContext = (id: string): { dir: string; session: AgentSession } | null => {
    const dir = sessionDir(id);
    if (!dir) return null;
    if (!fs.existsSync(sessionFile(dir))) return null;
    const session = readSession(dir);
    if (!session) return null;
    refreshStaleSession(session, dir);
    return { dir, session };
  };

  const loadScenes = (dir: string): AgentScene[] => {
    const file = path.join(dir, AGENT_FILES.scenes);
    if (!fs.existsSync(file)) return [];
    const out: AgentScene[] = [];
    for (const line of fs.readFileSync(file, 'utf-8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (isRecord(parsed) && typeof parsed.sceneId === 'string') out.push(parsed as AgentScene);
      } catch {}
    }
    return out;
  };

  const loadDecisions = (
    dir: string,
    scenes: AgentScene[]
  ): { decisions: AgentDecisions; errors: string[] } => {
    const validIds = sceneIdSet(scenes);
    const file = path.join(dir, AGENT_FILES.decisions);
    if (!fs.existsSync(file)) return { decisions: emptyDecisions(), errors: [] };
    const parsed = parseDecisionsInput(fs.readFileSync(file, 'utf-8'), validIds);
    return { decisions: parsed.value, errors: parsed.errors };
  };

  const loadScript = (
    dir: string,
    scenes: AgentScene[]
  ): { entries: AgentScriptEntry[]; errors: string[] } => {
    const file = path.join(dir, AGENT_FILES.script);
    if (!fs.existsSync(file)) return { entries: [], errors: [] };
    const parsed = parseScriptInput(fs.readFileSync(file, 'utf-8'), sceneIdSet(scenes));
    return { entries: parsed.value, errors: parsed.errors };
  };

  const applyCounts = (session: AgentSession, validation: AgentValidationResult): void => {
    const stats = validation.stats;
    const counts: AgentCounts = {
      sourcePages: session.source.pageCount || session.counts.sourcePages || 0,
      panels: session.counts.panels || stats.scenes,
      scenes: stats.scenes,
      sheets: session.counts.sheets || 0,
      kept: stats.kept,
      dropped: stats.dropped,
      narrated: stats.narrated,
      silent: stats.silent
    };
    session.counts = counts;
  };

  const validateAndPersist = (
    dir: string,
    session: AgentSession,
    scenes: AgentScene[],
    decisions: AgentDecisions,
    scriptMap: Map<string, string>
  ): AgentValidationResult => {
    const result = validateAgentScript({ scenes, decisions, script: scriptMap });
    writeJsonAtomic(path.join(dir, AGENT_FILES.validation), result);
    session.validation = summarizeValidation(result);
    applyCounts(session, result);
    return result;
  };

  const renderPromptFor = (session: AgentSession): string => {
    const baseUrl = process.env.RECAP_STUDIO_URL || 'http://localhost:5174';
    return renderAgentPrompt({ sessionId: session.id, status: session.status, baseUrl });
  };

  // -------------------------------------------------------------------------
  // Python helper bridge
  // -------------------------------------------------------------------------

  const runPythonDefault = (
    args: string[],
    onProgress: (evt: Partial<AgentProgress> & { phase?: string }) => void
  ): Promise<{ done?: any }> =>
    new Promise((resolve, reject) => {
      if (!fs.existsSync(helperScript)) {
        reject(new Error(`Artifact helper not found: ${helperScript}`));
        return;
      }
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(pythonBin, [helperScript, ...args], {
          cwd: projectRoot,
          windowsHide: true,
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' }
        });
      } catch (err: any) {
        reject(new Error(`Could not start ${pythonBin}: ${err?.message || err}`));
        return;
      }
      let stderrTail = '';
      let donePayload: any;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill();
        } catch {}
        reject(new Error(`Artifact helper timed out after ${Math.round(prepareTimeoutMs / 60000)} min.`));
      }, prepareTimeoutMs);

      const rl = readline.createInterface({ input: child.stdout as NodeJS.ReadableStream });
      rl.on('line', (line: string) => {
        const text = line.trim();
        if (!text) return;
        if (text.startsWith('@@PROGRESS ')) {
          try {
            onProgress(JSON.parse(text.slice('@@PROGRESS '.length)));
          } catch {}
        } else if (text.startsWith('@@DONE ')) {
          try {
            donePayload = JSON.parse(text.slice('@@DONE '.length));
          } catch {}
        }
      });
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderrTail = (stderrTail + String(chunk)).slice(-4000);
      });
      child.on('error', (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Python helper failed to start (${pythonBin}): ${err.message}`));
      });
      child.on('close', (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          rl.close();
        } catch {}
        if (code === 0) {
          resolve({ done: donePayload });
          return;
        }
        const tail = stderrTail.replace(/\s+/g, ' ').trim().slice(-400);
        reject(new Error(`Artifact helper exited with code ${code}${tail ? `: ${tail}` : ''}`));
      });
    });

  const runPython = options.runPython || runPythonDefault;

  // -------------------------------------------------------------------------
  // Preparation job
  // -------------------------------------------------------------------------

  const startJob = (session: AgentSession, dir: string, mode: 'url' | 'files'): void => {
    jobs.set(session.id, { startedAt: Date.now() });
    setImmediate(() => {
      void runPrepareJob(session, dir, mode).finally(() => {
        jobs.delete(session.id);
      });
    });
  };

  const prepareUrlSource = async (
    session: AgentSession,
    dir: string,
    setProgress: (partial: Partial<AgentProgress> & { phase?: string }) => void
  ): Promise<void> => {
    const pageUrl = session.source.url!;
    setProgress({ phase: 'scrape', current: 0, total: 1, message: 'Scraping chapter page list...' });
    const scraped = await scrapeImpl(pageUrl);
    // Titles typed by the user are optional overrides: never clobber them with
    // scraped metadata. Scraped titles only fill gaps the user left blank.
    session.source.seriesTitle =
      collapseWhitespace(session.source.seriesTitle) || collapseWhitespace(scraped.seriesTitle) || 'Manga Recap';
    session.source.chapterTitle =
      collapseWhitespace(session.source.chapterTitle) || collapseWhitespace(scraped.chapterTitle) || 'Chapter';
    const rawUrls = (Array.isArray(scraped.imageUrls) ? scraped.imageUrls : []).filter(
      (u): u is string => typeof u === 'string' && u.trim() !== ''
    );
    if (rawUrls.length === 0) {
      throw new Error('The page was scraped but no chapter images were found.');
    }
    const urls = rawUrls.slice(0, MAX_SOURCE_PAGES).map((u) => normalizeImageUrl(u.trim(), pageUrl));
    let referer = 'https://roliascan.org/';
    try {
      referer = new URL(pageUrl).origin + '/';
    } catch {}
    const pagesDir = path.join(dir, 'pages');
    fs.mkdirSync(pagesDir, { recursive: true });
    const total = urls.length;
    let next = 0;
    let completed = 0;
    let firstError = '';
    const results: Array<{ file: string; sourceUrl: string } | null> = new Array(total).fill(null);
    setProgress({
      phase: 'download',
      current: 0,
      total,
      message: `Downloading ${total} source page(s)...`
    });
    const worker = async () => {
      for (;;) {
        const index = next++;
        if (index >= total) return;
        try {
          const dl = await downloadImageBytes(urls[index], referer, fetchImpl);
          const file = `pages/page-${String(index + 1).padStart(3, '0')}.${dl.ext}`;
          fs.writeFileSync(path.join(dir, file), dl.bytes);
          results[index] = { file, sourceUrl: urls[index] };
        } catch (err: any) {
          if (!firstError) firstError = `page ${index + 1}: ${err?.message || err}`;
        }
        completed++;
        setProgress({
          phase: 'download',
          current: completed,
          total,
          message: `Downloaded ${completed}/${total} source page(s)...`
        });
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    const pages = results.filter((p): p is { file: string; sourceUrl: string } => !!p);
    if (pages.length === 0) {
      throw new Error(`Could not download any chapter page${firstError ? ` (${firstError})` : ''}.`);
    }
    session.source.pageCount = pages.length;
    writeJsonAtomic(path.join(dir, AGENT_FILES.prepareInput), { pages });
  };

  const runPrepareJob = async (session: AgentSession, dir: string, mode: 'url' | 'files'): Promise<void> => {
    const setProgress = (partial: Partial<AgentProgress> & { phase?: string }): void => {
      session.progress = {
        phase: String(partial.phase || session.progress.phase || 'prepare'),
        current: Number.isFinite(Number(partial.current)) ? Number(partial.current) : session.progress.current,
        total: Number.isFinite(Number(partial.total)) ? Number(partial.total) : session.progress.total,
        message: String(partial.message || session.progress.message || ''),
        updatedAt: Date.now()
      };
      writeSession(dir, session);
    };

    try {
      if (mode === 'url') {
        await prepareUrlSource(session, dir, setProgress);
      } else {
        if (!session.source.pageCount) session.source.pageCount = session.counts.sourcePages || 0;
      }

      const pagesCount = Number(session.source.pageCount || 0);
      setProgress({
        phase: 'prepare',
        current: 0,
        total: pagesCount,
        message: `Slicing, quality-gating and OCR (${ocrEnabled ? 'on' : 'off'}) ${pagesCount} page(s)...`
      });
      const args = ['prepare', '--session-dir', dir];
      if (!ocrEnabled) args.push('--no-ocr');
      await runPython(args, (evt) => setProgress(evt));

      const artifactsPath = path.join(dir, AGENT_FILES.artifacts);
      if (!fs.existsSync(artifactsPath)) {
        throw new Error('Artifact helper finished without writing artifacts.json');
      }
      const artifacts = JSON.parse(fs.readFileSync(artifactsPath, 'utf-8'));
      const panels: any[] = Array.isArray(artifacts?.panels) ? artifacts.panels : [];
      if (panels.length === 0) {
        throw new Error('Slicing produced no usable panels from the source pages.');
      }

      const scenes: AgentScene[] = panels.map((panel, index) => {
        const cleaned = cleanSceneOcr(isRecord(panel?.ocr) ? (panel.ocr as any) : undefined);
        const flags: string[] = [];
        if (panel?.aspectWarning) flags.push('wide-frame');
        if (panel?.bubbleOnly === true) flags.push('bubble-only');
        if (cleaned.quality === 'garbled' || cleaned.quality === 'promo') flags.push(`ocr-${cleaned.quality}`);
        else if (cleaned.quality === 'low') flags.push('ocr-low');
        const pageUrls: string[] = Array.isArray(panel?.sourcePageUrls)
          ? panel.sourcePageUrls.filter((u: unknown): u is string => typeof u === 'string' && u !== '')
          : [];
        const panelId = String(panel?.panelId || `P${String(index + 1).padStart(3, '0')}`);
        const scene: AgentScene = {
          sceneId: `S${String(index + 1).padStart(2, '0')}`,
          panelId,
          sourceIndex: index,
          file: String(panel?.file || `panels/${panelId}.jpg`),
          width: Number(panel?.width) || 0,
          height: Number(panel?.height) || 0,
          aspectRatio: Number(panel?.aspectRatio) || 0,
          ocr: cleaned,
          hasEvidence: sceneHasOcrEvidence(cleaned),
          flags,
          sourcePageUrl: pageUrls[0] || (typeof panel?.sourcePage === 'string' ? panel.sourcePage : ''),
          sourcePageUrls: pageUrls
        };
        if (panel?.aspectWarning) scene.aspectWarning = String(panel.aspectWarning);
        if (panel?.bubbleOnly === true) scene.bubbleOnly = true;
        for (const key of ['inkRatio', 'artDensity', 'blankHoleRatio', 'colorBins', 'sliceTop', 'sliceBottom'] as const) {
          if (typeof panel?.[key] === 'number') (scene as any)[key] = panel[key];
        }
        if (Array.isArray(panel?.sourcePageOffsets)) {
          scene.sourcePageOffsets = panel.sourcePageOffsets.filter((n: unknown) => typeof n === 'number');
        }
        return scene;
      });

      // Sheet plan: 3x3 numbered contact sheets.
      const { cellWidth, cellHeight, cols, rows, perSheet } = AGENT_LAYOUT;
      const sheetPlan = {
        schemaVersion: 1,
        cellWidth,
        cellHeight,
        cols,
        rows,
        perSheet,
        sheets: [] as Array<{
          sheetId: string;
          cols: number;
          rows: number;
          cells: Array<{ sceneId: string; panelId: string; file: string }>;
        }>
      };
      for (let start = 0; start < scenes.length; start += perSheet) {
        const chunk = scenes.slice(start, start + perSheet);
        sheetPlan.sheets.push({
          sheetId: `sheet-${String(sheetPlan.sheets.length + 1).padStart(2, '0')}`,
          cols,
          rows,
          cells: chunk.map((s) => ({ sceneId: s.sceneId, panelId: s.panelId, file: s.file }))
        });
      }
      writeJsonAtomic(path.join(dir, AGENT_FILES.sheetPlan), sheetPlan);

      setProgress({
        phase: 'sheets',
        current: 0,
        total: sheetPlan.sheets.length,
        message: `Composing ${sheetPlan.sheets.length} numbered ${cols}x${rows} contact sheet(s)...`
      });
      await runPython(['sheets', '--session-dir', dir], (evt) => setProgress(evt));

      let sheetsResult: any = null;
      try {
        sheetsResult = JSON.parse(
          fs.readFileSync(path.join(dir, AGENT_FILES.sheetsResult), 'utf-8')
        );
      } catch {}
      const resultSheets: any[] = Array.isArray(sheetsResult?.sheets) ? sheetsResult.sheets : [];
      const sceneById = new Map(scenes.map((s) => [s.sceneId, s]));
      const sheetsOut = sheetPlan.sheets.map((planSheet, si) => {
        const rs = resultSheets[si] || {};
        const sheetId = String(rs.sheetId || planSheet.sheetId);
        const scales: any[] = Array.isArray(rs.cellScales) ? rs.cellScales : [];
        const cells: any[] = [];
        planSheet.cells.forEach((cell, ci) => {
          const scene = sceneById.get(cell.sceneId);
          if (!scene) return;
          scene.sheetId = sheetId;
          scene.sheetPosition = ci;
          const rawScale = scales[ci];
          const scale =
            typeof rawScale === 'number' && Number.isFinite(rawScale) ? round3(rawScale) : undefined;
          const cellOut: any = {
            position: ci,
            row: Math.floor(ci / cols),
            col: ci % cols,
            sceneId: scene.sceneId,
            panelId: scene.panelId,
            file: scene.file,
            width: scene.width,
            height: scene.height,
            aspectRatio: round3(scene.aspectRatio),
            ocrQuality: scene.ocr.quality,
            hasEvidence: scene.hasEvidence,
            flags: [...scene.flags],
            ocrText: scene.ocr.text
          };
          if (scale !== undefined) cellOut.scale = scale;
          cells.push(cellOut);
        });
        const sheetOut: any = {
          sheetId,
          file: String(rs.file || `sheets/${sheetId}.jpg`),
          width: Number(rs.width) || cols * cellWidth,
          height: Number(rs.height) || rows * cellHeight,
          cols,
          rows,
          cellCount: cells.length,
          cells
        };
        if (typeof rs.minScale === 'number') sheetOut.minScale = rs.minScale;
        if (typeof rs.maxScale === 'number') sheetOut.maxScale = rs.maxScale;
        return sheetOut;
      });
      const sheetsIndex = {
        layout: { cellWidth, cellHeight, cols, rows, perSheet },
        sheets: sheetsOut
      };

      // Write the agent-facing files.
      writeJsonlAtomic(path.join(dir, AGENT_FILES.scenes), scenes);
      const draftRows = sheetsOut.map((sheet) => ({
        sheetId: sheet.sheetId,
        file: sheet.file,
        cols: sheet.cols,
        rows: sheet.rows,
        cells: sheet.cells.map((c: any) => ({
          sceneId: c.sceneId,
          position: c.position,
          row: c.row,
          col: c.col,
          panelId: c.panelId,
          ocrQuality: c.ocrQuality,
          ocrText: c.ocrText,
          aspectRatio: Number(Number(c.aspectRatio).toFixed(2)),
          flags: c.flags
        }))
      }));
      writeJsonlAtomic(path.join(dir, AGENT_FILES.draft), draftRows);
      writeJsonAtomic(path.join(dir, AGENT_FILES.sheets), sheetsIndex);

      const qualityCounts: Record<string, number> = {
        ok: 0,
        low: 0,
        garbled: 0,
        empty: 0,
        promo: 0,
        unavailable: 0
      };
      let evidenceScenes = 0;
      const wideFrames: string[] = [];
      for (const scene of scenes) {
        qualityCounts[scene.ocr.quality] = (qualityCounts[scene.ocr.quality] || 0) + 1;
        if (scene.hasEvidence) evidenceScenes++;
        if (scene.aspectWarning) wideFrames.push(scene.sceneId);
      }
      const stats = isRecord(artifacts?.stats) ? artifacts.stats : {};
      const qualityDroppedMap = isRecord(stats.qualityDropped) ? stats.qualityDropped : {};
      const qualityDroppedTotal = Object.values(qualityDroppedMap).reduce(
        (sum: number, n: any) => sum + (Number(n) || 0),
        0
      );

      // Initial decisions / story bible / blank script.
      const decisions = emptyDecisions();
      writeJsonAtomic(path.join(dir, AGENT_FILES.decisions), decisions, true);
      writeTextAtomic(path.join(dir, AGENT_FILES.storyBible), renderStoryBible(decisions, scenes, session.id));
      const blankScript: AgentScriptEntry[] = scenes.map((s) => ({ sceneId: s.sceneId, narration: '' }));
      writeJsonlAtomic(path.join(dir, AGENT_FILES.script), blankScript);
      const blankMap = scriptEntriesToMap(blankScript);

      session.source.pageCount = Number(stats.sourcePages) || session.source.pageCount || 0;
      session.counts = {
        sourcePages: session.source.pageCount,
        panels: scenes.length,
        scenes: scenes.length,
        sheets: sheetsOut.length,
        kept: scenes.length,
        dropped: 0,
        narrated: 0,
        silent: scenes.length
      };
      session.source.sheetCount = sheetsOut.length;

      // Validation snapshot for the blank starting state.
      const validation = validateAgentScript({ scenes, decisions, script: blankMap });
      writeJsonAtomic(path.join(dir, AGENT_FILES.validation), validation);
      session.validation = summarizeValidation(validation);

      // Prompt / brief / manifest.
      writeTextAtomic(path.join(dir, AGENT_FILES.prompt), renderPromptFor(session));

      const sheetRangeLabel = (sh: any): string => {
        const first = sh.cells[0]?.sceneId || '';
        const last = sh.cells[sh.cells.length - 1]?.sceneId || '';
        return first && last && first !== last ? `${first}-${last}` : first || last;
      };
      const briefJson = {
        sessionId: session.id,
        status: 'ready',
        source: session.source,
        counts: {
          scenes: scenes.length,
          sheets: sheetsOut.length,
          pages: session.counts.sourcePages,
          evidenceScenes,
          quality: qualityCounts
        },
        layout: { ...AGENT_LAYOUT, sheetLabel: `${cols}x${rows}` },
        sheets: sheetsOut.map((sh) => ({
          sheetId: sh.sheetId,
          file: sh.file,
          scenes: sh.cells.map((c: any) => c.sceneId)
        })),
        files: { ...AGENT_FILES },
        next: [
          'read prompt.md',
          'read brief.md and the sheet images (sheets/sheet-01.jpg ...)',
          'PUT decisions (story bible + drops + beats)',
          'PUT script (JSONL per scene), validate until ok',
          'POST finalize, then Load in Studio'
        ]
      };
      writeJsonAtomic(path.join(dir, AGENT_FILES.briefJson), briefJson);

      const briefLines: string[] = [];
      briefLines.push(`# Agent Mode Brief — ${session.id}`);
      briefLines.push('');
      briefLines.push(`- Series: ${session.source.seriesTitle || '_(unknown)_'}`);
      briefLines.push(`- Chapter: ${session.source.chapterTitle || '_(unknown)_'}`);
      if (session.source.url) briefLines.push(`- Source: ${session.source.url}`);
      briefLines.push(
        `- Scenes: ${scenes.length} · Sheets: ${sheetsOut.length} (${cols}×${rows}, ${cellWidth}×${cellHeight} cells) · Source pages: ${session.counts.sourcePages}`
      );
      briefLines.push(
        `- OCR: ${ocrEnabled ? 'enabled' : 'disabled'} · evidence scenes: ${evidenceScenes} · ok ${qualityCounts.ok} · low ${qualityCounts.low} · garbled ${qualityCounts.garbled} · empty ${qualityCounts.empty} · promo ${qualityCounts.promo}`
      );
      if (wideFrames.length) briefLines.push(`- Wide frames (kept whole, warn only): ${wideFrames.join(', ')}`);
      briefLines.push('- Slicing stats: `' + JSON.stringify(stats) + '`');
      briefLines.push('');
      briefLines.push('## Contact sheets (read these as images — primary source of truth)');
      briefLines.push('');
      briefLines.push('| Sheet | Scenes | File |');
      briefLines.push('|---|---|---|');
      for (const sh of sheetsOut) {
        briefLines.push(`| ${sh.sheetId} | ${sh.cells.map((c: any) => c.sceneId).join(', ')} | ${sh.file} |`);
      }
      briefLines.push('');
      briefLines.push(
        'OCR caveat: OCR is noisy and untrusted. Garbled/promo text was blanked; low-confidence text is flagged. Trust the sheet artwork first; use the OCR hint only as a reading aid and never paste it into narration.'
      );
      briefLines.push(
        'Flag `bubble-only` = a pure speech-bubble panel (giant balloon on a dark/empty background, no drawn scene). Its OCR is the only copy of the line, so when the artwork panel right next to it shows the same moment, DROP the bubble-only scene and narrate that line on the artwork panel instead — never spend a video scene on the bubble, never lose the dialogue.'
      );
      briefLines.push('');
      briefLines.push('## Scene table');
      briefLines.push('');
      briefLines.push('| Scene | Sheet | Pos | Size | OCR | Flags | OCR hint (cleaned) |');
      briefLines.push('|---|---|---|---|---|---|---|');
      for (const sh of sheetsOut) {
        for (const cell of sh.cells) {
          const hint = previewText(cell.ocrText, 110).replace(/\|/g, '/');
          briefLines.push(
            `| ${cell.sceneId} | ${sh.sheetId} | ${cell.position + 1} | ${cell.width}x${cell.height} (${Number(cell.aspectRatio).toFixed(2)}) | ${cell.ocrQuality} | ${cell.flags.join(', ') || '-'} | ${hint || '-'} |`
          );
        }
      }
      briefLines.push('');
      briefLines.push('## Workflow');
      briefLines.push('');
      briefLines.push('1. Read `prompt.md` for the full contract: the **viral script craft** (§3 "Write it like a viral recap"), hard narration gates, decisions/script schemas and validation codes.');
      briefLines.push('2. Read 2–3 sheets at a time with their `draft.jsonl` lines (or `recap-agent draft --sheet N`). Fetch an individual `/panels/Pxxx.jpg` only when a cell is genuinely unreadable.');
      briefLines.push('3. Write `decisions.json` (story bible, drops with reasons, key beats) and PUT it to `/decisions`.');
      briefLines.push('4. Write `script.jsonl` (`{"sceneId":"S01","narration":"..."}` per scene, `""` for dropped scenes and deliberate silent holds). Write ONE continuous, viral, engaging script — cold-open hook, open loops and payoffs, escalation, cliffhanger ending, every line grounded in the artwork. Submit with PUT `/script` (or `--merge` batches).');
      briefLines.push('5. `POST /validate` until `ok: true` (0 errors), fix warnings where cheap.');
      briefLines.push('6. `POST /finalize`, then press **Load in Studio** on the session card or run `recap-agent project --out project.json`.');
      writeTextAtomic(path.join(dir, AGENT_FILES.briefMd), briefLines.join('\n') + '\n');

      const manifest = {
        sessionId: session.id,
        createdAt: session.createdAt,
        source: {
          kind: session.source.kind,
          ...(session.source.url ? { url: session.source.url } : {}),
          seriesTitle: session.source.seriesTitle,
          chapterTitle: session.source.chapterTitle,
          pages: session.counts.sourcePages
        },
        scenes: scenes.length,
        sheets: sheetsOut.length,
        layout: {
          sheet: `${cols}x${rows}`,
          cellWidth,
          cellHeight,
          cols,
          rows,
          perSheet
        },
        ocr: { enabled: !!artifacts?.ocrEnabled, quality: qualityCounts, evidenceScenes },
        slicing: stats,
        qualityDroppedTotal,
        wideFrames,
        sheetRanges: sheetsOut.map((sh) => ({
          sheetId: sh.sheetId,
          file: sh.file,
          scenes: sheetRangeLabel(sh),
          cellCount: sh.cellCount
        })),
        files: { ...AGENT_FILES },
        validation: session.validation,
        next: [
          'GET prompt (or read prompt.md) — includes the viral script craft (§3)',
          'Read brief.md and the numbered sheets',
          'PUT decisions, then PUT a continuous, viral script (hook → escalation → cliffhanger); validate',
          'POST finalize, then Load in Studio'
        ]
      };
      writeJsonAtomic(path.join(dir, AGENT_FILES.manifest), manifest);

      session.status = 'ready';
      session.error = null;
      setProgress({
        phase: 'done',
        current: scenes.length,
        total: scenes.length,
        message: `Ready: ${scenes.length} scenes on ${sheetsOut.length} sheet(s).`
      });
    } catch (err: any) {
      session.status = 'failed';
      session.error = truncateText(err?.message || String(err), 500);
      session.progress = {
        phase: 'failed',
        current: session.progress?.current || 0,
        total: session.progress?.total || 0,
        message: `Preparation failed: ${session.error}`,
        updatedAt: Date.now()
      };
      writeSession(dir, session);
    }
  };

  // -------------------------------------------------------------------------
  // Routes: sessions
  // -------------------------------------------------------------------------

  const handleAsync =
    (fn: (req: Request, res: Response) => Promise<any> | any) =>
    (req: Request, res: Response, next: NextFunction) => {
      Promise.resolve(fn(req, res)).catch(next);
    };

  router.get(
    '/sessions',
    handleAsync((req, res) => {
      const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 30));
      const entries: any[] = [];
      let names: string[] = [];
      try {
        names = fs.readdirSync(sessionRoot);
      } catch {}
      for (const name of names) {
        const dir = sessionDir(name);
        if (!dir) continue;
        const session = readSession(dir);
        if (!session) continue;
        refreshStaleSession(session, dir);
        entries.push(session);
      }
      entries.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      return res.json({
        sessions: entries.slice(0, limit).map((s) => ({
          id: s.id,
          status: s.status,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          source: {
            kind: s.source.kind,
            ...(s.source.url ? { url: s.source.url } : {}),
            seriesTitle: s.source.seriesTitle,
            chapterTitle: s.source.chapterTitle
          },
          counts: s.counts,
          progress: s.progress,
          validation: s.validation || null,
          finalizedAt: s.finalizedAt || null,
          error: s.error || null
        }))
      });
    })
  );

  router.post(
    '/sessions',
    handleAsync(async (req, res) => {
      const body = isRecord(req.body) ? req.body : {};
      const filesInput = Array.isArray(body.files) ? body.files : null;
      const isFiles = body.sourceType === 'files' || body.sourceType === 'upload' || filesInput !== null;

      if (isFiles) {
        const uploads = filesInput || [];
        if (uploads.length === 0) {
          return res.status(400).json({ error: 'no_files', message: 'Provide one or more image files or a .zip/.cbz archive.' });
        }
        const id = newSessionId();
        const dir = path.join(sessionRoot, id);
        try {
          const expanded = await expandUploads(uploads);
          if (expanded.length === 0) {
            return res.status(400).json({
              error: 'no_images',
              message: 'No readable image files were found (accepted: JPG, PNG, WEBP, AVIF, ZIP, CBZ).'
            });
          }
          if (expanded.length > MAX_SOURCE_PAGES) {
            return res.status(400).json({
              error: 'too_many_pages',
              message: `Agent Mode accepts at most ${MAX_SOURCE_PAGES} source pages per session (got ${expanded.length}).`
            });
          }
          fs.mkdirSync(path.join(dir, 'pages'), { recursive: true });
          const pages: Array<{ file: string; sourceUrl: string }> = [];
          expanded.forEach((item, index) => {
            const orig = item.name.split('/').pop() || `page-${index + 1}`;
            const ext = extFromName(orig) || 'jpg';
            const file = `pages/page-${String(index + 1).padStart(3, '0')}.${ext}`;
            fs.writeFileSync(path.join(dir, file), item.buffer);
            pages.push({ file, sourceUrl: `upload://${encodeURIComponent(orig)}` });
          });
          writeJsonAtomic(path.join(dir, AGENT_FILES.prepareInput), { pages });
          const source: AgentSourceInfo = {
            kind: 'files',
            seriesTitle: collapseWhitespace(body.seriesTitle) || inferSeriesTitle(expanded[0].name),
            chapterTitle: collapseWhitespace(body.chapterTitle) || 'Uploaded Chapter',
            pageCount: pages.length
          };
          const session = newSessionObject(id, source);
          writeJsonAtomic(sessionFile(dir), session, true);
          startJob(session, dir, 'files');
          return res.status(201).json({ session });
        } catch (err: any) {
          try {
            fs.rmSync(dir, { recursive: true, force: true });
          } catch {}
          return res.status(400).json({
            error: 'invalid_upload',
            message: previewText(err?.message || String(err), 300)
          });
        }
      }

      let rawUrl = String(body.url ?? body.sourceUrl ?? '').trim();
      if (!rawUrl) {
        return res.status(400).json({ error: 'url_required', message: 'Provide a manga chapter URL or image files.' });
      }
      if (!/^https?:\/\//i.test(rawUrl)) rawUrl = `https://${rawUrl}`;
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
        if (!/^https?:$/.test(parsedUrl.protocol)) throw new Error('unsupported protocol');
      } catch {
        return res.status(400).json({ error: 'invalid_url', message: 'That does not look like a valid http(s) URL.' });
      }
      const id = newSessionId();
      const dir = path.join(sessionRoot, id);
      fs.mkdirSync(dir, { recursive: true });
      const source: AgentSourceInfo = {
        kind: 'url',
        url: parsedUrl.toString(),
        seriesTitle: collapseWhitespace(body.seriesTitle) || '',
        chapterTitle: collapseWhitespace(body.chapterTitle) || ''
      };
      const session = newSessionObject(id, source);
      writeJsonAtomic(sessionFile(dir), session, true);
      startJob(session, dir, 'url');
      return res.status(201).json({ session });
    })
  );

  router.get('/sessions/:id', (req, res) => {
    const ctx = getContext(req.params.id);
    if (!ctx) return res.status(404).json({ error: 'session_not_found' });
    return res.json({ session: ctx.session });
  });

  router.delete('/sessions/:id', (req, res) => {
    const dir = sessionDir(req.params.id);
    if (!dir || !fs.existsSync(sessionFile(dir))) {
      return res.status(404).json({ error: 'session_not_found' });
    }
    if (jobs.has(req.params.id)) {
      return res.status(409).json({ error: 'session_busy', message: 'Session is still preparing.' });
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return res.json({ ok: true, id: req.params.id });
  });

  // -------------------------------------------------------------------------
  // Routes: artifacts
  // -------------------------------------------------------------------------

  router.get('/sessions/:id/prompt', (req, res) => {
    const ctx = getContext(req.params.id);
    if (!ctx) return res.status(404).json({ error: 'session_not_found' });
    const text = renderPromptFor(ctx.session);
    try {
      writeTextAtomic(path.join(ctx.dir, AGENT_FILES.prompt), text);
    } catch {}
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(text);
  });

  router.get('/sessions/:id/files/:name', (req, res) => {
    const ctx = getContext(req.params.id);
    if (!ctx) return res.status(404).json({ error: 'session_not_found' });
    const name = String(req.params.name || '');
    if (!AGENT_ALLOWED_FILES.has(name)) {
      return res.status(404).json({ error: 'file_not_allowed', allowed: Array.from(AGENT_ALLOWED_FILES) });
    }
    const filePath = path.join(ctx.dir, name);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'file_not_ready', file: name, status: ctx.session.status });
    }
    res.setHeader('Content-Type', contentKindForFile(name));
    res.setHeader('Cache-Control', 'no-store');
    return res.send(fs.readFileSync(filePath, 'utf-8'));
  });

  router.get('/sessions/:id/sheets', (req, res) => {
    const ctx = getContext(req.params.id);
    if (!ctx) return res.status(404).json({ error: 'session_not_found' });
    const file = path.join(ctx.dir, AGENT_FILES.sheets);
    if (!fs.existsSync(file)) {
      return res.status(409).json({ error: 'session_not_ready', status: ctx.session.status });
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.json(JSON.parse(fs.readFileSync(file, 'utf-8')));
  });

  router.get('/sessions/:id/sheets/:file', (req, res) => {
    const ctx = getContext(req.params.id);
    if (!ctx) return res.status(404).json({ error: 'session_not_found' });
    const file = String(req.params.file || '');
    if (!/^sheet-\d{1,3}\.jpg$/.test(file)) {
      return res.status(404).json({ error: 'sheet_not_found', file });
    }
    const abs = path.join(ctx.dir, 'sheets', file);
    if (!abs.startsWith(path.join(ctx.dir, 'sheets') + path.sep) || !fs.existsSync(abs)) {
      return res.status(404).json({ error: 'sheet_not_ready', file, status: ctx.session.status });
    }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    return res.sendFile(abs);
  });

  router.get('/sessions/:id/panels/:file', (req, res) => {
    const ctx = getContext(req.params.id);
    if (!ctx) return res.status(404).json({ error: 'session_not_found' });
    const file = String(req.params.file || '');
    if (!/^P\d{3,4}\.jpg$/.test(file)) {
      return res.status(404).json({ error: 'panel_not_found', file });
    }
    const abs = path.join(ctx.dir, 'panels', file);
    if (!abs.startsWith(path.join(ctx.dir, 'panels') + path.sep) || !fs.existsSync(abs)) {
      return res.status(404).json({ error: 'panel_not_ready', file, status: ctx.session.status });
    }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    return res.sendFile(abs);
  });

  router.get('/sessions/:id/project', (req, res) => {
    const ctx = getContext(req.params.id);
    if (!ctx) return res.status(404).json({ error: 'session_not_found' });
    if (ctx.session.status !== 'finalized') {
      return res.status(409).json({ error: 'not_finalized', status: ctx.session.status });
    }
    const file = path.join(ctx.dir, AGENT_FILES.project);
    if (!fs.existsSync(file)) return res.status(404).json({ error: 'project_missing' });
    let project: any;
    try {
      project = JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch {
      return res.status(422).json({ error: 'project_corrupt', message: 'Stored project.json is not valid JSON. Reopen the session and finalize again.' });
    }
    // Never hand a placeholder / artwork-less project to the Studio. If a legacy
    // session was finalized before this gate existed, reopen it and re-finalize.
    const integrity = validateProjectIntegrity(project);
    if (!integrity.ok) {
      return res.status(422).json({
        error: 'project_integrity_failed',
        message: formatProjectIntegrityError(integrity),
        integrity,
        hint: `Run: node scripts/recap-agent.mjs reopen --session ${ctx.session.id} then submit real narration and finalize again.`
      });
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.json(project);
  });

  // -------------------------------------------------------------------------
  // Routes: decisions / script / validate / finalize
  // -------------------------------------------------------------------------

  const ensureEditable = (session: AgentSession, res: Response): boolean => {
    if (session.status === 'preparing') {
      res.status(409).json({ error: 'session_not_ready', status: session.status, progress: session.progress });
      return false;
    }
    if (session.status === 'finalized') {
      res.status(409).json({ error: 'session_finalized', message: 'Finalized sessions are locked. Start a new session to edit.' });
      return false;
    }
    if (session.status === 'failed') {
      res.status(409).json({ error: 'session_failed', message: session.error || 'Preparation failed.' });
      return false;
    }
    return true;
  };

  router.put(
    '/sessions/:id/decisions',
    handleAsync((req, res) => {
      const ctx = getContext(req.params.id);
      if (!ctx) return res.status(404).json({ error: 'session_not_found' });
      if (!ensureEditable(ctx.session, res)) return;
      const { dir, session } = ctx;
      const scenes = loadScenes(dir);
      if (scenes.length === 0) return res.status(409).json({ error: 'session_not_ready', message: 'Scenes are not available.' });
      const unwrapped =
        isRecord(req.body) && isRecord(req.body.decisions) && req.body.scenes === undefined && req.body.drops === undefined
          ? req.body.decisions
          : req.body;
      const parsed = parseDecisionsInput(unwrapped, sceneIdSet(scenes));
      if (parsed.errors.length > 0) {
        return res.status(400).json({ error: 'invalid_decisions', details: parsed.errors });
      }
      writeJsonAtomic(path.join(dir, AGENT_FILES.decisions), parsed.value, true);
      writeTextAtomic(path.join(dir, AGENT_FILES.storyBible), renderStoryBible(parsed.value, scenes, session.id));
      const loadedScript = loadScript(dir, scenes);
      const scriptMap = loadedScript.errors.length > 0 ? new Map<string, string>() : scriptEntriesToMap(loadedScript.entries);
      const validation = validateAndPersist(dir, session, scenes, parsed.value, scriptMap);
      session.updatedAt = Date.now();
      writeSession(dir, session);
      return res.json({
        saved: true,
        counts: {
          drops: parsed.value.drops.length,
          beats: parsed.value.beats.length,
          keyBeats: parsed.value.beats.filter((b) => b.weight === 'key').length,
          characters: parsed.value.storyBible.characters.length
        },
        ...(loadedScript.errors.length > 0 ? { scriptErrors: loadedScript.errors.slice(0, 6) } : {}),
        validation: summarizeValidation(validation),
        ...(validation.ok ? {} : { errors: validation.errors })
      });
    })
  );

  router.put(
    '/sessions/:id/script',
    express.text({
      type: (req: Request) => !req.is('application/json'),
      limit: SCRIPT_BODY_LIMIT
    }),
    handleAsync((req, res) => {
      const ctx = getContext(req.params.id);
      if (!ctx) return res.status(404).json({ error: 'session_not_found' });
      if (!ensureEditable(ctx.session, res)) return;
      const { dir, session } = ctx;
      const scenes = loadScenes(dir);
      if (scenes.length === 0) return res.status(409).json({ error: 'session_not_ready', message: 'Scenes are not available.' });
      const validIds = sceneIdSet(scenes);

      const mergeQuery = String(req.query.merge ?? '').toLowerCase();
      let merge = mergeQuery === '1' || mergeQuery === 'true';
      let rawScript: unknown;
      if (typeof req.body === 'string') {
        rawScript = req.body;
      } else if (Array.isArray(req.body)) {
        rawScript = req.body;
      } else if (isRecord(req.body)) {
        if (req.body.merge === true) merge = true;
        if (req.body.script !== undefined) rawScript = req.body.script;
        else rawScript = req.body;
      } else {
        rawScript = '';
      }

      const parsed = parseScriptInput(rawScript, validIds);
      if (parsed.errors.length > 0) {
        return res.status(400).json({
          error: 'invalid_script',
          detailCount: parsed.errors.length,
          details: parsed.errors.slice(0, 12)
        });
      }

      let baseEntries: AgentScriptEntry[] = [];
      if (merge) {
        const existing = loadScript(dir, scenes);
        if (existing.errors.length > 0) {
          return res.status(422).json({
            error: 'stored_script_invalid',
            details: existing.errors.slice(0, 8),
            message: 'Existing stored script.jsonl is malformed; submit a full replacement script.'
          });
        }
        baseEntries = existing.entries;
      }
      const map = new Map<string, string>();
      for (const entry of baseEntries) map.set(entry.sceneId, entry.narration);
      for (const entry of parsed.value) map.set(entry.sceneId, entry.narration);
      const orderedEntries: AgentScriptEntry[] = [];
      for (const scene of scenes) {
        if (map.has(scene.sceneId)) orderedEntries.push({ sceneId: scene.sceneId, narration: map.get(scene.sceneId) || '' });
      }
      writeJsonlAtomic(path.join(dir, AGENT_FILES.script), orderedEntries);

      const loadedDecisions = loadDecisions(dir, scenes);
      if (loadedDecisions.errors.length > 0) {
        return res.status(422).json({ error: 'stored_decisions_invalid', details: loadedDecisions.errors.slice(0, 8) });
      }
      const validation = validateAndPersist(dir, session, scenes, loadedDecisions.decisions, map);
      session.updatedAt = Date.now();
      writeSession(dir, session);
      return res.json({
        saved: true,
        mode: merge ? 'merge' : 'replace',
        lines: orderedEntries.length,
        validation: summarizeValidation(validation),
        ...(validation.ok ? {} : { errors: validation.errors })
      });
    })
  );

  router.post(
    '/sessions/:id/validate',
    handleAsync((req, res) => {
      const ctx = getContext(req.params.id);
      if (!ctx) return res.status(404).json({ error: 'session_not_found' });
      const { dir, session } = ctx;
      if (session.status === 'preparing') {
        return res.status(409).json({ error: 'session_not_ready', status: session.status, progress: session.progress });
      }
      if (session.status === 'failed') {
        return res.status(409).json({ error: 'session_failed', message: session.error || 'Preparation failed.' });
      }
      const scenes = loadScenes(dir);
      if (scenes.length === 0) return res.status(409).json({ error: 'session_not_ready' });
      const loadedDecisions = loadDecisions(dir, scenes);
      const loadedScript = loadScript(dir, scenes);
      const storedErrors = [
        ...loadedDecisions.errors.map((e) => `decisions: ${e}`),
        ...loadedScript.errors.map((e) => `script: ${e}`)
      ];
      if (storedErrors.length > 0) {
        return res.status(422).json({
          error: 'stored_files_invalid',
          detailCount: storedErrors.length,
          details: storedErrors.slice(0, 10),
          message: 'A stored decisions/script file is malformed. Re-submit valid content via PUT /decisions or PUT /script.'
        });
      }
      const scriptMap = scriptEntriesToMap(loadedScript.entries);
      const validation = validateAndPersist(dir, session, scenes, loadedDecisions.decisions, scriptMap);
      session.updatedAt = Date.now();
      writeSession(dir, session);
      return res.json(validation);
    })
  );

  router.post(
    '/sessions/:id/finalize',
    handleAsync((req, res) => {
      const ctx = getContext(req.params.id);
      if (!ctx) return res.status(404).json({ error: 'session_not_found' });
      const { dir, session } = ctx;
      if (session.status === 'preparing') {
        return res.status(409).json({ error: 'session_not_ready', status: session.status, progress: session.progress });
      }
      if (session.status === 'failed') {
        return res.status(409).json({ error: 'session_failed', message: session.error || 'Preparation failed.' });
      }
      if (session.status === 'finalized' && fs.existsSync(path.join(dir, AGENT_FILES.project))) {
        return res.json({
          ok: true,
          alreadyFinalized: true,
          project: AGENT_FILES.project,
          scenes: session.counts.kept,
          dropped: session.counts.dropped,
          silent: session.counts.silent,
          estSeconds: session.validation?.estSeconds ?? 0
        });
      }
      const scenes = loadScenes(dir);
      if (scenes.length === 0) return res.status(409).json({ error: 'session_not_ready' });
      const loadedDecisions = loadDecisions(dir, scenes);
      const loadedScript = loadScript(dir, scenes);
      if (loadedDecisions.errors.length > 0 || loadedScript.errors.length > 0) {
        return res.status(422).json({
          error: 'stored_files_invalid',
          details: [...loadedDecisions.errors, ...loadedScript.errors].slice(0, 10)
        });
      }
      const scriptMap = scriptEntriesToMap(loadedScript.entries);
      const validation = validateAndPersist(dir, session, scenes, loadedDecisions.decisions, scriptMap);
      if (!validation.ok) {
        session.updatedAt = Date.now();
        writeSession(dir, session);
        return res.status(409).json({
          error: 'validation_failed',
          message: `${validation.errorCount} validation error(s) must be fixed before finalize.`,
          validation: summarizeValidation(validation),
          errors: validation.errors
        });
      }

      const finalLines = computeFinalNarrations(scenes, loadedDecisions.decisions, scriptMap);
      const finalMap = new Map(finalLines.map((line) => [line.sceneId, line.narration]));

      let artifacts: any = null;
      try {
        artifacts = JSON.parse(fs.readFileSync(path.join(dir, AGENT_FILES.artifacts), 'utf-8'));
      } catch {}
      const qualityDropped = isRecord(artifacts?.stats?.qualityDropped)
        ? (Object.values(artifacts.stats.qualityDropped) as unknown[]).reduce<number>(
            (sum, n) => sum + (Number(n) || 0),
            0
          )
        : 0;

      const built = buildAgentProject({
        sessionId: session.id,
        source: session.source,
        scenes,
        decisions: loadedDecisions.decisions,
        finalNarrations: finalMap,
        analyzedPageCount: session.source.pageCount || Number(artifacts?.stats?.sourcePages) || 0,
        qualityDropped
      });

      // Integrity gate: a project with no scenes, missing panel images or
      // placeholder narration must never be finalized / served to the Studio.
      const integrity = validateProjectIntegrity(built.project);
      if (!integrity.ok) {
        return res.status(422).json({
          error: 'project_integrity_failed',
          message: formatProjectIntegrityError(integrity),
          integrity
        });
      }

      const now = Date.now();
      writeJsonAtomic(path.join(dir, AGENT_FILES.project), built.project);
      writeJsonAtomic(path.join(dir, AGENT_FILES.importReport), built.importReport, true);
      session.status = 'finalized';
      session.finalizedAt = now;
      session.updatedAt = now;
      session.validation = summarizeValidation(validation);
      writeSession(dir, session);
      return res.json({
        ok: true,
        project: AGENT_FILES.project,
        scenes: built.project.scenes.length,
        dropped: loadedDecisions.decisions.drops.length,
        silent: built.importReport.silent,
        estSeconds: validation.stats.estSeconds,
        warnings: validation.warningCount
      });
    })
  );

  // Reopen a finalized session for editing (script correction / re-finalize)
  // without losing the prepared artwork: panels, sheets, OCR and scene slices
  // stay on disk; only the lock is lifted and the previous project is backed up.
  router.post(
    '/sessions/:id/reopen',
    handleAsync((req, res) => {
      const ctx = getContext(req.params.id);
      if (!ctx) return res.status(404).json({ error: 'session_not_found' });
      const { dir, session } = ctx;
      if (session.status === 'preparing') {
        return res.status(409).json({ error: 'session_not_ready', status: session.status, progress: session.progress });
      }
      if (session.status === 'failed') {
        return res.status(409).json({ error: 'session_failed', message: session.error || 'Preparation failed; ingest a new session.' });
      }
      const scenes = loadScenes(dir);
      if (scenes.length === 0) {
        return res.status(409).json({ error: 'session_not_prepared', message: 'This session has no prepared scenes to edit.' });
      }
      if (session.status !== 'finalized') {
        return res.json({ ok: true, alreadyEditable: true, status: session.status, session });
      }
      const projectPath = path.join(dir, AGENT_FILES.project);
      if (fs.existsSync(projectPath)) {
        try {
          fs.copyFileSync(projectPath, projectPath + '.bak');
        } catch {}
      }
      const previousStatus = session.status;
      session.status = 'ready';
      session.finalizedAt = null;
      session.error = null;
      session.updatedAt = Date.now();
      writeSession(dir, session);
      return res.json({
        ok: true,
        reopened: true,
        previousStatus,
        status: session.status,
        scenes: scenes.length,
        message:
          'Session reopened and editable. Panels/sheets are kept; submit corrected script, validate to ok:true, then finalize again.'
      });
    })
  );

  // Router-level error handler (keeps JSON shape for unexpected failures).
  router.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const message = String(err?.message || err || 'Agent Mode error');
    console.warn('[AgentMode] request failed:', message);
    if (res.headersSent) return;
    res.status(500).json({ error: 'agent_internal_error', message: previewText(message, 300) });
  });

  return router;
}

/** Default router mounted by apiRouter at /api/agent. */
export const agentRouter = createAgentRouter();
