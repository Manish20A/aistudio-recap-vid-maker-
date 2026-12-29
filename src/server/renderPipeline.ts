/**
 * Segmented 1080p render pipeline.
 *
 * The browser used to hold the entire video (frames, audio buffer and MP4) in
 * one tab's memory, which is impossible for multi-hour recaps (7+ hours needs
 * tens of GB). The render is now split into short, scene-aligned parts:
 *
 *   1. Browser encodes one part of VIDEO ONLY (~2 minutes, ~200 MB) with
 *      WebCodecs + mp4-muxer, uploads the raw MP4 here, and frees the memory.
 *   2. This server builds that part's audio track from the per-scene clips with
 *      ffmpeg, muxes it into the part (video stream copied, never re-encoded)
 *      and stores `parts/part-NNNN.mp4`.
 *   3. After the last part, `/render/finalize` joins the parts losslessly with
 *      ffmpeg's concat demuxer (`-c copy`) into `final.mp4` (faststart).
 *
 * Every part has a content fingerprint. Refreshing the tab (or a server
 * restart) resumes at the first unfinished part because the render id is
 * derived from the project timeline: finished parts are verified and skipped.
 */
import { Router } from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';

const RENDER_ROOT = path.resolve(process.cwd(), 'scratch', 'render_parts');
const BATCH_ASSETS_DIR = path.resolve(process.cwd(), 'scratch', 'batch_assets');
const MAX_PART_BYTES = 900 * 1024 * 1024;

export interface RenderPartScene {
  audioUrl?: string;
  durationSec: number;
}

export interface RenderPartManifest {
  fps: number;
  width?: number;
  height?: number;
  durationSec: number;
  scenes: RenderPartScene[];
}

interface RenderPartMeta {
  index: number;
  fingerprint: string;
  file: string;
  bytes: number;
  durationSec: number;
  scenes: number;
  completedAt: number;
}

interface RenderFinalMeta {
  file: string;
  bytes: number;
  parts: number;
  durationSec: number;
  completedAt: number;
}

interface RenderState {
  projectId: string;
  renderId: string;
  parts: Record<string, RenderPartMeta>;
  final?: RenderFinalMeta;
}

export function safeRenderSegment(raw: unknown, fallback: string, maxLength = 80): string {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, maxLength);
  return cleaned || fallback;
}

function renderIdOf(raw: unknown): string | null {
  const id = String(raw ?? '').trim();
  if (!id || id.length > 96) return null;
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) ? id : null;
}

function renderDir(projectId: unknown, renderId: string): string {
  return path.join(RENDER_ROOT, safeRenderSegment(projectId, 'project'), renderId);
}

function stateFile(dir: string): string {
  return path.join(dir, 'state.json');
}

function partsDir(dir: string): string {
  return path.join(dir, 'parts');
}

function partFile(dir: string, index: number): string {
  return path.join(partsDir(dir), `part-${String(index).padStart(5, '0')}.mp4`);
}

function manifestFile(dir: string, index: number): string {
  return path.join(partsDir(dir), `manifest-${String(index).padStart(5, '0')}.json`);
}

function emptyState(projectId: string, renderId: string): RenderState {
  return { projectId, renderId, parts: {} };
}

function readState(dir: string, projectId: string, renderId: string): RenderState {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(dir), 'utf-8'));
    if (raw && typeof raw === 'object') {
      return {
        projectId,
        renderId,
        parts: raw.parts && typeof raw.parts === 'object' ? raw.parts : {},
        final: raw.final && typeof raw.final === 'object' ? raw.final : undefined
      };
    }
  } catch {
    // Missing or unreadable state starts clean; parts are re-verified by file.
  }
  return emptyState(projectId, renderId);
}

function writeState(dir: string, state: RenderState): void {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${stateFile(dir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), 'utf-8');
  fs.renameSync(tmp, stateFile(dir));
}

function finalPath(dir: string): string {
  return path.join(dir, 'final.mp4');
}

function partExists(dir: string, index: number): boolean {
  try {
    return fs.statSync(partFile(dir, index)).size > 0;
  } catch {
    return false;
  }
}

/** Absolute path of a finished render (used by the YouTube from-render upload). */
export function resolveFinalRenderPath(projectId: unknown, renderIdRaw: unknown): string | null {
  const rid = renderIdOf(renderIdRaw);
  if (!rid) return null;
  const dir = renderDir(projectId, rid);
  const state = readState(dir, String(projectId || ''), rid);
  if (!state.final) return null;
  const abs = finalPath(dir);
  try {
    if (fs.statSync(abs).size > 0) return abs;
  } catch {
    // fall through
  }
  return null;
}

function runProcess(cmd: string, args: string[], cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (err: any) {
      reject(new Error(`${cmd} could not be started: ${err?.message || err}`));
      return;
    }
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(-8000);
    });
    child.on('error', (err: any) => {
      reject(new Error(`${cmd} failed to run: ${err?.message || err}`));
    });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited with code ${code}: ${stderr.trim().slice(-1500)}`));
    });
  });
}

const AUDIO_EXT_BY_MIME: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/webm': 'webm',
  'audio/flac': 'flac'
};

function extFromPath(file: string): string {
  const ext = path.extname(file).replace('.', '').toLowerCase();
  return /^[a-z0-9]{2,5}$/.test(ext) ? ext : 'mp3';
}

/**
 * Turn a scene's audioUrl into a local file path the ffmpeg child can read.
 * - /api/batch-assets/...  -> the persisted file on disk (no HTTP hop)
 * - data:audio/...;base64  -> temp file
 * - blob: / anything else  -> fetched over HTTP and cached as a temp file
 */
async function resolveAudioInput(
  audioUrl: string,
  tmpDir: string,
  slot: number,
  cache: Map<string, string>
): Promise<string> {
  const url = String(audioUrl || '').trim();
  if (!url) throw new Error('empty audio url');
  if (cache.has(url)) return cache.get(url)!;

  let result: string | null = null;

  if (url.startsWith('data:')) {
    const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)?(?:;[^,]*)?;base64,([\s\S]+)$/i.exec(url);
    if (!match) throw new Error('unsupported data URI');
    const ext = AUDIO_EXT_BY_MIME[(match[1] || '').toLowerCase()] || 'mp3';
    result = path.join(tmpDir, `inline-${slot}.${ext}`);
    await fsp.writeFile(result, Buffer.from(match[2], 'base64'));
  } else {
    let parsed: URL | null = null;
    try {
      parsed = new URL(url, 'http://127.0.0.1');
    } catch {
      parsed = null;
    }
    const isLocalHost =
      !parsed || !parsed.hostname || parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    const pathname = parsed ? decodeURIComponent(parsed.pathname) : '';
    const batchMatch = /^\/api\/batch-assets\/([^/]+)\/(panel|audio)\/([^/]+)$/.exec(pathname);
    if (batchMatch && isLocalHost) {
      const file = batchMatch[3];
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file) || file.includes('..')) {
        throw new Error('invalid batch asset name');
      }
      const abs = path.join(BATCH_ASSETS_DIR, batchMatch[1], batchMatch[2], file);
      if (fs.existsSync(abs)) {
        result = abs;
      }
    }
    if (!result) {
      // Remote / blob / unusual same-origin URL: fetch the bytes once.
      const target = parsed ? parsed.toString() : url;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 60_000);
      try {
        const res = await fetch(target, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length === 0) throw new Error('empty audio response');
        const ctype = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        const ext = AUDIO_EXT_BY_MIME[ctype] || extFromPath(pathname || '.mp3');
        result = path.join(tmpDir, `remote-${slot}.${ext}`);
        await fsp.writeFile(result, buf);
      } finally {
        clearTimeout(timeout);
      }
    }
  }

  cache.set(url, result);
  return result;
}

const fmtSec = (n: number) => Math.max(0, Number(n) || 0).toFixed(6);

/**
 * Mux one uploaded video-only part with its audio track.
 * The video stream is stream-copied (zero quality loss, near instant).
 */
async function muxPartAudio(
  dir: string,
  index: number,
  manifest: RenderPartManifest,
  videoPath: string,
  outPath: string
): Promise<{ durationSec: number }> {
  const scenes = Array.isArray(manifest.scenes) ? manifest.scenes : [];
  if (scenes.length === 0) throw new Error('Part manifest has no scenes.');
  const tmpDir = path.join(dir, 'audio-tmp', String(index));
  await fsp.mkdir(tmpDir, { recursive: true });
  try {
    const audioPaths: (string | null)[] = [];
    const cache = new Map<string, string>();
    for (let i = 0; i < scenes.length; i++) {
      const url = scenes[i]?.audioUrl;
      if (url && typeof url === 'string' && url.trim()) {
        try {
          audioPaths.push(await resolveAudioInput(url, tmpDir, i, cache));
        } catch (err: any) {
          throw new Error(`Audio for scene ${i + 1} in part ${index + 1} is unavailable: ${err?.message || err}`);
        }
      } else {
        audioPaths.push(null);
      }
    }

    const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y', '-i', videoPath];
    const audioInputIndex: number[] = [];
    let nextInput = 1;
    for (let i = 0; i < scenes.length; i++) {
      if (audioPaths[i]) {
        args.push('-i', audioPaths[i]!);
        audioInputIndex[i] = nextInput++;
      } else {
        audioInputIndex[i] = -1;
      }
    }

    const filters: string[] = [];
    const labels: string[] = [];
    for (let i = 0; i < scenes.length; i++) {
      const dur = fmtSec(scenes[i].durationSec);
      const label = `a${i}`;
      if (audioInputIndex[i] >= 0) {
        filters.push(
          `[${audioInputIndex[i]}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
            `apad,atrim=0:${dur},asetpts=PTS-STARTPTS[${label}]`
        );
      } else {
        filters.push(
          `anullsrc=r=44100:cl=stereo,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
            `atrim=0:${dur},asetpts=PTS-STARTPTS[${label}]`
        );
      }
      labels.push(`[${label}]`);
    }
    filters.push(`${labels.join('')}concat=n=${scenes.length}:v=0:a=1[aout]`);

    args.push(
      '-filter_complex',
      filters.join(';'),
      '-map',
      '0:v:0',
      '-map',
      '[aout]',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      outPath
    );

    await runProcess('ffmpeg', args);
    const stat = await fsp.stat(outPath);
    if (!stat.isFile() || stat.size === 0) throw new Error('ffmpeg produced no output.');
    const durationSec = scenes.reduce((acc, s) => acc + Math.max(0, Number(s.durationSec) || 0), 0);
    return { durationSec };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function cleanupOtherRenders(projectId: string, keepRenderId: string): Promise<void> {
  const projectDir = path.join(RENDER_ROOT, safeRenderSegment(projectId, 'project'));
  let entries: fs.Dirent[] = [];
  try {
    entries = await fsp.readdir(projectDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === keepRenderId) continue;
    await fsp.rm(path.join(projectDir, entry.name), { recursive: true, force: true }).catch(() => undefined);
  }
}

export const renderRouter = Router();

/** GET /api/render/status?projectId&renderId — parts + final available for resume. */
renderRouter.get('/status', (req, res) => {
  const renderId = renderIdOf(req.query.renderId);
  if (!renderId) return res.status(400).json({ error: 'renderId is required' });
  const projectId = String(req.query.projectId || '');
  const dir = renderDir(projectId, renderId);
  const state = readState(dir, projectId, renderId);

  const parts: RenderPartMeta[] = [];
  for (const meta of Object.values(state.parts)) {
    if (meta && typeof meta.index === 'number' && partExists(dir, meta.index)) {
      parts.push(meta);
    }
  }
  parts.sort((a, b) => a.index - b.index);

  let final: (RenderFinalMeta & { url: string }) | null = null;
  if (state.final) {
    try {
      const st = fs.statSync(finalPath(dir));
      if (st.size > 0) {
        final = {
          ...state.final,
          bytes: st.size,
          url: `/api/render/final?projectId=${encodeURIComponent(projectId)}&renderId=${encodeURIComponent(renderId)}`
        };
      }
    } catch {
      final = null;
    }
  }

  return res.json({ ok: true, projectId, renderId, parts, final });
});

/**
 * POST /api/render/part/prepare
 * Body: { projectId, renderId, index, fingerprint, totalParts, manifest }
 * Returns { skip: true } when an identical part is already complete, otherwise
 * the upload URL for the raw video-only MP4.
 */
renderRouter.post('/part/prepare', async (req, res) => {
  try {
    const body = req.body || {};
    const projectId = String(body.projectId || '');
    const renderId = renderIdOf(body.renderId);
    const index = Number(body.index);
    const totalParts = Number(body.totalParts);
    const fingerprint = String(body.fingerprint || '');
    const manifest = body.manifest as RenderPartManifest | undefined;

    if (!renderId) return res.status(400).json({ error: 'renderId is required' });
    if (!Number.isInteger(index) || index < 0) return res.status(400).json({ error: 'index is invalid' });
    if (!Number.isInteger(totalParts) || totalParts < 1) return res.status(400).json({ error: 'totalParts is invalid' });
    if (!fingerprint) return res.status(400).json({ error: 'fingerprint is required' });
    if (!manifest || !Array.isArray(manifest.scenes) || manifest.scenes.length === 0) {
      return res.status(400).json({ error: 'manifest.scenes is required' });
    }
    if (!(Number(manifest.fps) > 0) || !(Number(manifest.durationSec) > 0)) {
      return res.status(400).json({ error: 'manifest.fps and manifest.durationSec are required' });
    }

    const dir = renderDir(projectId, renderId);
    const pdir = partsDir(dir);
    await fsp.mkdir(pdir, { recursive: true });
    if (index === 0) await cleanupOtherRenders(projectId, renderId);

    const state = readState(dir, projectId, renderId);
    if (state.final && fs.existsSync(finalPath(dir))) {
      return res.json({
        ok: true,
        skip: true,
        final: {
          ...state.final,
          url: `/api/render/final?projectId=${encodeURIComponent(projectId)}&renderId=${encodeURIComponent(renderId)}`
        }
      });
    }

    // A fresh render for this id: forget parts beyond the new part count.
    let changed = false;
    for (const key of Object.keys(state.parts)) {
      if (Number(key) >= totalParts) {
        delete state.parts[key];
        changed = true;
      }
    }
    if (changed) writeState(dir, state);

    const existing = state.parts[String(index)];
    if (existing && existing.fingerprint === fingerprint && partExists(dir, index)) {
      return res.json({ ok: true, skip: true, part: existing });
    }

    // Stale or mismatched part: drop it before accepting new bytes.
    if (existing) {
      delete state.parts[String(index)];
      writeState(dir, state);
    }
    await fsp.rm(partFile(dir, index), { force: true }).catch(() => undefined);
    await fsp.writeFile(manifestFile(dir, index), JSON.stringify(manifest), 'utf-8');

    const query = new URLSearchParams({
      projectId,
      renderId,
      index: String(index),
      fingerprint
    });
    return res.json({ ok: true, skip: false, uploadUrl: `/api/render/part-video?${query.toString()}` });
  } catch (error: any) {
    console.warn('[Render] prepare failed:', error?.message || error);
    return res.status(500).json({ error: String(error?.message || error) });
  }
});

/**
 * POST /api/render/part-video?projectId&renderId&index&fingerprint
 * Raw body: video-only MP4 (H.264). Streams to disk, muxes audio, responds
 * with the completed part metadata. Memory use is a few MB regardless of size.
 */
renderRouter.post('/part-video', async (req, res) => {
  const projectId = String(req.query.projectId || '');
  const renderId = renderIdOf(req.query.renderId);
  const index = Number(req.query.index);
  const fingerprint = String(req.query.fingerprint || '');
  if (!renderId || !Number.isInteger(index) || index < 0 || !fingerprint) {
    req.resume();
    return res.status(400).json({ error: 'projectId, renderId, index and fingerprint are required' });
  }

  const dir = renderDir(projectId, renderId);
  const pdir = partsDir(dir);
  const rawVideo = path.join(pdir, `raw-${String(index).padStart(5, '0')}.mp4`);
  const finalOut = partFile(dir, index);

  try {
    const mfPath = manifestFile(dir, index);
    if (!fs.existsSync(mfPath)) {
      req.resume();
      return res.status(409).json({ error: 'Prepare this part before uploading it.' });
    }
    const manifest = JSON.parse(await fsp.readFile(mfPath, 'utf-8')) as RenderPartManifest;

    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_PART_BYTES) {
      req.resume();
      return res.status(413).json({ error: 'Part is too large.' });
    }

    // Count bytes inside the pipeline (attaching a 'data' listener directly to
    // req would switch it to flowing mode and race the pipe).
    let bytes = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length;
        if (bytes > MAX_PART_BYTES) {
          cb(new Error('Part upload exceeded the size limit.'));
          return;
        }
        cb(null, chunk);
      }
    });
    try {
      await pipeline(req, counter, fs.createWriteStream(rawVideo));
    } catch (streamErr: any) {
      await fsp.rm(rawVideo, { force: true }).catch(() => undefined);
      if (!res.headersSent) {
        return res.status(400).json({ error: `Video part upload failed: ${streamErr?.message || streamErr}` });
      }
      return undefined;
    }
    if (bytes === 0) {
      await fsp.rm(rawVideo, { force: true }).catch(() => undefined);
      return res.status(400).json({ error: 'No video data was received.' });
    }

    const tmpOut = `${finalOut}.tmp.mp4`;
    await fsp.rm(tmpOut, { force: true }).catch(() => undefined);
    const { durationSec } = await muxPartAudio(dir, index, manifest, rawVideo, tmpOut);
    await fsp.rename(tmpOut, finalOut);
    await fsp.rm(rawVideo, { force: true }).catch(() => undefined);
    await fsp.rm(mfPath, { force: true }).catch(() => undefined);

    const stat = await fsp.stat(finalOut);
    const part: RenderPartMeta = {
      index,
      fingerprint,
      file: path.basename(finalOut),
      bytes: stat.size,
      durationSec,
      scenes: manifest.scenes.length,
      completedAt: Date.now()
    };
    const state = readState(dir, projectId, renderId);
    // A finalize may have raced an upload retry; never resurrect parts of a
    // finished render.
    if (!state.final) {
      state.parts[String(index)] = part;
      writeState(dir, state);
    }
    return res.json({ ok: true, part });
  } catch (error: any) {
    console.warn(`[Render] part ${index + 1} failed:`, error?.message || error);
    await fsp.rm(rawVideo, { force: true }).catch(() => undefined);
    await fsp.rm(`${finalOut}.tmp.mp4`, { force: true }).catch(() => undefined);
    if (!res.headersSent) {
      return res.status(500).json({ error: `Could not finish render part ${index + 1}: ${error?.message || error}` });
    }
    return undefined;
  }
});

/**
 * POST /api/render/finalize  Body: { projectId, renderId, expectedParts }
 * Losslessly joins all completed parts into final.mp4, then deletes the
 * intermediate parts to reclaim disk space.
 */
renderRouter.post('/finalize', async (req, res) => {
  const projectId = String(req.body?.projectId || '');
  const renderId = renderIdOf(req.body?.renderId);
  const expectedParts = Number(req.body?.expectedParts);
  if (!renderId || !Number.isInteger(expectedParts) || expectedParts < 1) {
    return res.status(400).json({ error: 'projectId, renderId and expectedParts are required' });
  }
  const dir = renderDir(projectId, renderId);
  const url = `/api/render/final?projectId=${encodeURIComponent(projectId)}&renderId=${encodeURIComponent(renderId)}`;
  try {
    const state = readState(dir, projectId, renderId);
    if (state.final && state.final.parts === expectedParts && fs.existsSync(finalPath(dir))) {
      return res.json({ ok: true, url, bytes: state.final.bytes, parts: state.final.parts, durationSec: state.final.durationSec });
    }
    if (state.final) {
      // Timeline changed within the same render id (should not happen): redo.
      state.final = undefined;
      writeState(dir, state);
    }

    const missing: number[] = [];
    const parts: RenderPartMeta[] = [];
    for (let i = 0; i < expectedParts; i++) {
      const meta = state.parts[String(i)];
      if (!meta || !partExists(dir, i)) missing.push(i);
      else parts.push(meta);
    }
    if (missing.length > 0) {
      return res.status(409).json({
        error: `Render is not complete yet (${missing.length} part${missing.length === 1 ? '' : 's'} missing).`,
        missing
      });
    }

    const listPath = path.join(partsDir(dir), 'concat.txt');
    const lines = parts.map((p) => `file '${partFile(dir, p.index).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
    await fsp.writeFile(listPath, lines.join('\n') + '\n', 'utf-8');

    const tmpFinal = path.join(dir, 'final.tmp.mp4');
    await fsp.rm(tmpFinal, { force: true }).catch(() => undefined);
    await runProcess('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      listPath,
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      tmpFinal
    ]);
    const stat = await fsp.stat(tmpFinal);
    if (!stat.isFile() || stat.size === 0) throw new Error('ffmpeg produced no final file.');
    await fsp.rm(finalPath(dir), { force: true }).catch(() => undefined);
    await fsp.rename(tmpFinal, finalPath(dir));

    const final: RenderFinalMeta = {
      file: 'final.mp4',
      bytes: stat.size,
      parts: expectedParts,
      durationSec: parts.reduce((acc, p) => acc + (Number(p.durationSec) || 0), 0),
      completedAt: Date.now()
    };
    state.final = final;
    writeState(dir, state);

    // Final file is complete: intermediate parts are no longer needed for
    // resume (a finished render is returned from state alone).
    await fsp.rm(partsDir(dir), { recursive: true, force: true }).catch(() => undefined);
    await fsp.rm(path.join(dir, 'audio-tmp'), { recursive: true, force: true }).catch(() => undefined);

    return res.json({ ok: true, url, bytes: final.bytes, parts: final.parts, durationSec: final.durationSec });
  } catch (error: any) {
    console.warn('[Render] finalize failed:', error?.message || error);
    return res.status(500).json({ error: `Could not join the render parts: ${error?.message || error}` });
  }
});

/** GET /api/render/final?projectId&renderId[&download=1] — streams the final MP4. */
renderRouter.get('/final', (req, res) => {
  const projectId = String(req.query.projectId || '');
  const renderId = renderIdOf(req.query.renderId);
  if (!renderId) return res.status(400).json({ error: 'renderId is required' });
  const dir = renderDir(projectId, renderId);
  const abs = finalPath(dir);
  if (!fs.existsSync(abs)) return res.status(404).json({ error: 'Rendered video not found. Render it again.' });
  if (req.query.download === '1') {
    const name = safeRenderSegment(req.query.name, 'recap_1080p', 100);
    res.setHeader('Content-Disposition', `attachment; filename="${name}.mp4"`);
  }
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Cache-Control', 'no-store');
  return res.sendFile(abs);
});
