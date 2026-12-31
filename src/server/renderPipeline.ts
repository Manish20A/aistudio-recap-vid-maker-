/**
 * Segmented 1080p render pipeline with content-keyed chunks.
 *
 * The browser renders VIDEO ONLY in short, scene-aligned chunks (~16 scenes,
 * ~2 minutes, ~200 MB) with WebCodecs + mp4-muxer, uploads each raw chunk, and
 * frees the memory. The server muxes that chunk's narration audio (video
 * stream copied, never re-encoded) and stores it under a content hash:
 *
 *   scratch/render_parts/<projectId>/chunks/<chunkKey>.mp4
 *
 * A chunk's key covers only the scenes inside it (plus the first scene of the
 * next chunk for the transition tail), the render settings, fps and bitrate. It
 * does NOT depend on the rest of the timeline, so:
 *   - rendering can start as soon as the first chunks' scenes are blanked and
 *     voiced, while the rest of the project is still being prepared;
 *   - refreshing the tab / restarting the server / editing one scene only ever
 *     re-renders the chunks whose own content changed;
 *   - an unchanged timeline still maps to the same render id
 *     (`seg-<timelineHash>`), so a finished final.mp4 is reused immediately.
 *
 * After the last chunk, `/render/finalize` joins the ordered chunk list
 * losslessly with ffmpeg's concat demuxer (`-c copy`) into
 * `<projectId>/<renderId>/final.mp4` (faststart), removes older finals of the
 * same project to free disk, and prunes chunks that are no longer part of the
 * timeline. Chunks that ARE part of the timeline are kept, so a later edit only
 * needs the touched chunks re-rendered.
 */
import { Router } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';

const RENDER_ROOT = path.resolve(process.cwd(), 'scratch', 'render_parts');
const BATCH_ASSETS_DIR = path.resolve(process.cwd(), 'scratch', 'batch_assets');
const MAX_PART_BYTES = 900 * 1024 * 1024;
const MAX_CHUNKS_PER_REQUEST = 20000;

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

interface RenderChunkMeta {
  key: string;
  file: string;
  bytes: number;
  durationSec: number;
  scenes: number;
  completedAt: number;
}

interface RenderFinalMeta {
  file: string;
  bytes: number;
  /** Number of chunks joined into the final file. */
  parts: number;
  durationSec: number;
  completedAt: number;
  /** Digest of the ordered chunk key list this final.mp4 was built from. */
  chunksHash?: string;
}

interface RenderState {
  projectId: string;
  renderId: string;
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

function chunkKeyOf(raw: unknown): string | null {
  const key = String(raw ?? '').trim();
  if (!key || key.length > 96) return null;
  return /^[A-Za-z0-9_-]{8,96}$/.test(key) ? key : null;
}

function projectDir(projectId: unknown): string {
  return path.join(RENDER_ROOT, safeRenderSegment(projectId, 'project'));
}

function renderDir(projectId: unknown, renderId: string): string {
  return path.join(projectDir(projectId), renderId);
}

function chunksDir(projectId: unknown): string {
  return path.join(projectDir(projectId), 'chunks');
}

function chunkFile(projectId: unknown, key: string): string {
  return path.join(chunksDir(projectId), `${key}.mp4`);
}

function chunkMetaFile(projectId: unknown, key: string): string {
  return path.join(chunksDir(projectId), `${key}.json`);
}

function workDir(projectId: unknown): string {
  return path.join(projectDir(projectId), 'work');
}

function stateFile(dir: string): string {
  return path.join(dir, 'state.json');
}

function finalPath(dir: string): string {
  return path.join(dir, 'final.mp4');
}

function emptyState(projectId: string, renderId: string): RenderState {
  return { projectId, renderId };
}

function readState(dir: string, projectId: string, renderId: string): RenderState {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(dir), 'utf-8'));
    if (raw && typeof raw === 'object') {
      return {
        projectId,
        renderId,
        final: raw.final && typeof raw.final === 'object' ? (raw.final as RenderFinalMeta) : undefined
      };
    }
  } catch {
    // Missing or unreadable state starts clean; the final file is the truth.
  }
  return emptyState(projectId, renderId);
}

function writeState(dir: string, state: RenderState): void {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${stateFile(dir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), 'utf-8');
  fs.renameSync(tmp, stateFile(dir));
}

function readChunkMeta(projectId: unknown, key: string): RenderChunkMeta | null {
  try {
    const file = chunkFile(projectId, key);
    const st = fs.statSync(file);
    if (!st.isFile() || st.size <= 0) return null;
    const raw = JSON.parse(fs.readFileSync(chunkMetaFile(projectId, key), 'utf-8'));
    return {
      key,
      file: path.basename(file),
      bytes: st.size,
      durationSec: Math.max(0, Number(raw?.durationSec) || 0),
      scenes: Math.max(0, Number(raw?.scenes) || 0),
      completedAt: Number(raw?.completedAt) || 0
    };
  } catch {
    return null;
  }
}

function writeChunkMeta(projectId: unknown, meta: RenderChunkMeta): void {
  const dir = chunksDir(projectId);
  fs.mkdirSync(dir, { recursive: true });
  const target = chunkMetaFile(projectId, meta.key);
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(meta), 'utf-8');
  fs.renameSync(tmp, target);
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
 * Mux one uploaded video-only chunk with its audio track.
 * The video stream is stream-copied (zero quality loss, near instant).
 */
async function muxPartAudio(
  workRoot: string,
  label: string,
  manifest: RenderPartManifest,
  videoPath: string,
  outPath: string
): Promise<{ durationSec: number }> {
  const scenes = Array.isArray(manifest.scenes) ? manifest.scenes : [];
  if (scenes.length === 0) throw new Error('Chunk manifest has no scenes.');
  const tmpDir = path.join(
    workRoot,
    'audio-tmp',
    `${label}-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
  );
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
          throw new Error(`Audio for scene ${i + 1} in chunk ${label} is unavailable: ${err?.message || err}`);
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
      const filterLabel = `a${i}`;
      if (audioInputIndex[i] >= 0) {
        filters.push(
          `[${audioInputIndex[i]}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
            `apad,atrim=0:${dur},asetpts=PTS-STARTPTS[${filterLabel}]`
        );
      } else {
        filters.push(
          `anullsrc=r=44100:cl=stereo,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
            `atrim=0:${dur},asetpts=PTS-STARTPTS[${filterLabel}]`
        );
      }
      labels.push(`[${filterLabel}]`);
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

/**
 * Remove finals of older timelines for this project (only `seg-*` directories;
 * `chunks/` and `work/` hold reusable content-keyed data and are never touched).
 */
async function cleanupOtherRenders(projectId: unknown, keepRenderId: string): Promise<void> {
  const dir = projectDir(projectId);
  let entries: fs.Dirent[] = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === keepRenderId) continue;
    if (!entry.name.startsWith('seg-')) continue;
    await fsp.rm(path.join(dir, entry.name), { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Delete chunks (and their meta) that are not part of the current timeline. */
async function pruneChunks(projectId: unknown, keepKeys: Set<string>): Promise<void> {
  const dir = chunksDir(projectId);
  let entries: string[] = [];
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const m = /^([A-Za-z0-9_-]+)\.(mp4|json)$/.exec(name);
    if (!m) continue;
    if (keepKeys.has(m[1])) continue;
    await fsp.rm(path.join(dir, name), { force: true }).catch(() => undefined);
  }
  // Any leftover per-chunk work files (manifests, raw uploads, temp muxes) are
  // stale once the whole timeline has been finalized.
  await fsp.rm(workDir(projectId), { recursive: true, force: true }).catch(() => undefined);
}

function chunksHashOf(keys: string[]): string {
  return crypto.createHash('sha1').update(keys.join(',')).digest('hex');
}

function finalUrlFor(projectId: string, renderId: string): string {
  return `/api/render/final?projectId=${encodeURIComponent(projectId)}&renderId=${encodeURIComponent(renderId)}`;
}

export const renderRouter = Router();

const RENDER_DEBUG_LOG = path.resolve(process.cwd(), 'scratch', 'render_debug.log');
const RENDER_DEBUG_MAX_BYTES = 2 * 1024 * 1024;

/**
 * POST /api/render/debug
 * Appends one JSON line from the client's background render loop to
 * scratch/render_debug.log (truncated when it grows past 2 MB). Diagnostics
 * only; never fails the request because of a logging error.
 */
renderRouter.post('/debug', (req, res) => {
  try {
    fs.mkdirSync(path.dirname(RENDER_DEBUG_LOG), { recursive: true });
    try {
      const st = fs.statSync(RENDER_DEBUG_LOG);
      if (st.size > RENDER_DEBUG_MAX_BYTES) fs.truncateSync(RENDER_DEBUG_LOG, 0);
    } catch {
      // no log yet
    }
    const payload = req.body && typeof req.body === 'object' ? req.body : {};
    const line = JSON.stringify({ serverAt: Date.now(), ...payload });
    fs.appendFileSync(RENDER_DEBUG_LOG, line + '\n', 'utf-8');
  } catch {
    // ignore diagnostics failures
  }
  return res.json({ ok: true });
});

/**
 * POST /api/render/status
 * Body: { projectId, renderId, keys: string[] }
 * Returns which of the given content-keyed chunks already exist on the server
 * plus the finished final for this exact timeline (if any).
 */
renderRouter.post('/status', (req, res) => {
  const body = req.body || {};
  const projectId = String(body.projectId || '');
  const renderId = renderIdOf(body.renderId);
  if (!renderId) return res.status(400).json({ error: 'renderId is required' });
  const keysIn: unknown[] = Array.isArray(body.keys) ? body.keys : [];

  const chunks: Record<string, RenderChunkMeta> = {};
  for (const raw of keysIn.slice(0, MAX_CHUNKS_PER_REQUEST)) {
    const key = chunkKeyOf(raw);
    if (!key || chunks[key]) continue;
    const meta = readChunkMeta(projectId, key);
    if (meta) chunks[key] = meta;
  }

  const dir = renderDir(projectId, renderId);
  const state = readState(dir, projectId, renderId);
  let final: (RenderFinalMeta & { url: string }) | null = null;
  if (state.final) {
    try {
      const st = fs.statSync(finalPath(dir));
      if (st.size > 0) {
        final = { ...state.final, bytes: st.size, url: finalUrlFor(projectId, renderId) };
      }
    } catch {
      final = null;
    }
  }

  return res.json({ ok: true, projectId, renderId, chunks, final });
});

/**
 * POST /api/render/chunk/prepare
 * Body: { projectId, key, manifest }
 * Returns { skip: true } when this exact chunk is already stored, otherwise the
 * upload URL for the raw video-only MP4. The manifest (scene audio URLs and
 * truncated durations) is written next to the chunk so the upload handler can
 * mux it without holding state in memory.
 */
renderRouter.post('/chunk/prepare', async (req, res) => {
  try {
    const body = req.body || {};
    const projectId = String(body.projectId || '');
    const key = chunkKeyOf(body.key);
    const manifest = body.manifest as RenderPartManifest | undefined;

    if (!key) return res.status(400).json({ error: 'key is invalid' });
    if (!manifest || !Array.isArray(manifest.scenes) || manifest.scenes.length === 0) {
      return res.status(400).json({ error: 'manifest.scenes is required' });
    }
    if (!(Number(manifest.fps) > 0) || !(Number(manifest.durationSec) > 0)) {
      return res.status(400).json({ error: 'manifest.fps and manifest.durationSec are required' });
    }

    const existing = readChunkMeta(projectId, key);
    if (existing) return res.json({ ok: true, skip: true, chunk: existing });

    const wdir = workDir(projectId);
    await fsp.mkdir(wdir, { recursive: true });
    await fsp.mkdir(chunksDir(projectId), { recursive: true });
    await fsp.writeFile(path.join(wdir, `manifest-${key}.json`), JSON.stringify(manifest), 'utf-8');

    const query = new URLSearchParams({ projectId, key });
    return res.json({ ok: true, skip: false, uploadUrl: `/api/render/chunk-video?${query.toString()}` });
  } catch (error: any) {
    console.warn('[Render] chunk prepare failed:', error?.message || error);
    return res.status(500).json({ error: String(error?.message || error) });
  }
});

/**
 * POST /api/render/chunk-video?projectId&key
 * Raw body: video-only MP4 (H.264). Streams to disk, muxes audio, stores the
 * chunk under its content key. Memory use is a few MB regardless of size.
 */
renderRouter.post('/chunk-video', async (req, res) => {
  const projectId = String(req.query.projectId || '');
  const key = chunkKeyOf(req.query.key);
  if (!key) {
    req.resume();
    return res.status(400).json({ error: 'projectId and key are required' });
  }

  const wdir = workDir(projectId);
  // Unique raw path per request: the background renderer and a resumed export
  // may briefly race to upload the same content key; they must never write
  // into the same file at once.
  const rawVideo = path.join(
    wdir,
    `raw-${key}-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.mp4`
  );
  const mfPath = path.join(wdir, `manifest-${key}.json`);
  const finalOut = chunkFile(projectId, key);
  const tmpOut = path.join(wdir, `out-${key}-${process.pid}-${Date.now()}.tmp.mp4`);

  try {
    const already = readChunkMeta(projectId, key);
    if (already) {
      req.resume();
      return res.json({ ok: true, skip: true, chunk: already });
    }
    if (!fs.existsSync(mfPath)) {
      req.resume();
      return res.status(409).json({ error: 'Prepare this chunk before uploading it.' });
    }
    const manifest = JSON.parse(await fsp.readFile(mfPath, 'utf-8')) as RenderPartManifest;

    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_PART_BYTES) {
      req.resume();
      return res.status(413).json({ error: 'Chunk is too large.' });
    }

    // Count bytes inside the pipeline (attaching a 'data' listener directly to
    // req would switch it to flowing mode and race the pipe).
    let bytes = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length;
        if (bytes > MAX_PART_BYTES) {
          cb(new Error('Chunk upload exceeded the size limit.'));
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
        return res.status(400).json({ error: `Video chunk upload failed: ${streamErr?.message || streamErr}` });
      }
      return undefined;
    }
    if (bytes === 0) {
      await fsp.rm(rawVideo, { force: true }).catch(() => undefined);
      return res.status(400).json({ error: 'No video data was received.' });
    }

    await fsp.mkdir(chunksDir(projectId), { recursive: true });
    await fsp.rm(tmpOut, { force: true }).catch(() => undefined);
    const { durationSec } = await muxPartAudio(wdir, key, manifest, rawVideo, tmpOut);
    // Another request for the same content may have finished while this one
    // was encoding/uploading: keep whichever landed first.
    const raced = readChunkMeta(projectId, key);
    if (raced) {
      await fsp.rm(tmpOut, { force: true }).catch(() => undefined);
    } else {
      try {
        await fsp.rename(tmpOut, finalOut);
      } catch {
        await fsp.rm(finalOut, { force: true }).catch(() => undefined);
        await fsp.rename(tmpOut, finalOut);
      }
      const stat = await fsp.stat(finalOut);
      const meta: RenderChunkMeta = {
        key,
        file: path.basename(finalOut),
        bytes: stat.size,
        durationSec,
        scenes: manifest.scenes.length,
        completedAt: Date.now()
      };
      writeChunkMeta(projectId, meta);
    }
    await fsp.rm(rawVideo, { force: true }).catch(() => undefined);
    await fsp.rm(mfPath, { force: true }).catch(() => undefined);
    await fsp.rm(tmpOut, { force: true }).catch(() => undefined);

    const stored = readChunkMeta(projectId, key);
    if (!stored) throw new Error('Chunk was muxed but could not be verified on disk.');
    return res.json({ ok: true, chunk: stored });
  } catch (error: any) {
    console.warn(`[Render] chunk ${key} failed:`, error?.message || error);
    await fsp.rm(rawVideo, { force: true }).catch(() => undefined);
    await fsp.rm(tmpOut, { force: true }).catch(() => undefined);
    if (!res.headersSent) {
      return res.status(500).json({ error: `Could not finish render chunk: ${error?.message || error}` });
    }
    return undefined;
  }
});

/**
 * POST /api/render/finalize  Body: { projectId, renderId, keys: string[] }
 * Losslessly joins the ordered content-keyed chunks into final.mp4. Older
 * finals of the project are removed first to free disk; chunks that are part
 * of this timeline are kept (content-keyed) so a later small edit only has to
 * re-render the chunks whose content changed. Chunks no longer referenced are
 * pruned.
 */
renderRouter.post('/finalize', async (req, res) => {
  const projectId = String(req.body?.projectId || '');
  const renderId = renderIdOf(req.body?.renderId);
  const rawKeys: unknown[] = Array.isArray(req.body?.keys) ? req.body.keys : [];
  const keys: string[] = [];
  for (const raw of rawKeys.slice(0, MAX_CHUNKS_PER_REQUEST)) {
    const key = chunkKeyOf(raw);
    if (!key) {
      return res.status(400).json({ error: 'keys contains an invalid chunk key' });
    }
    keys.push(key);
  }
  if (!renderId || keys.length === 0) {
    return res.status(400).json({ error: 'projectId, renderId and keys are required' });
  }
  const dir = renderDir(projectId, renderId);
  const url = finalUrlFor(projectId, renderId);
  const listHash = chunksHashOf(keys);
  try {
    const state = readState(dir, projectId, renderId);
    if (state.final && state.final.chunksHash === listHash && fs.existsSync(finalPath(dir))) {
      return res.json({ ok: true, url, bytes: state.final.bytes, parts: state.final.parts, durationSec: state.final.durationSec });
    }

    const missing: string[] = [];
    const metas: RenderChunkMeta[] = [];
    for (const key of keys) {
      const meta = readChunkMeta(projectId, key);
      if (!meta) missing.push(key);
      else metas.push(meta);
    }
    if (missing.length > 0) {
      return res.status(409).json({
        error: `Render is not complete yet (${missing.length} chunk${missing.length === 1 ? '' : 's'} missing).`,
        missing: missing.slice(0, 50)
      });
    }

    // Free disk before writing the new final: older finals (other render ids)
    // and any stale final in this dir are no longer the current timeline.
    await cleanupOtherRenders(projectId, renderId);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.rm(finalPath(dir), { force: true }).catch(() => undefined);

    const wdir = workDir(projectId);
    await fsp.mkdir(wdir, { recursive: true });
    const listPath = path.join(wdir, `concat-${renderId}.txt`);
    const lines = keys.map((key) => `file '${chunkFile(projectId, key).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
    await fsp.writeFile(listPath, lines.join('\n') + '\n', 'utf-8');

    const tmpFinal = path.join(dir, 'final.tmp.mp4');
    await fsp.rm(tmpFinal, { force: true }).catch(() => undefined);
    try {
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
        parts: keys.length,
        durationSec: metas.reduce((acc, m) => acc + (Number(m.durationSec) || 0), 0),
        completedAt: Date.now(),
        chunksHash: listHash
      };
      state.final = final;
      writeState(dir, state);
      await fsp.rm(listPath, { force: true }).catch(() => undefined);

      // Keep only chunks that belong to the current timeline.
      await pruneChunks(projectId, new Set(keys));

      return res.json({ ok: true, url, bytes: final.bytes, parts: final.parts, durationSec: final.durationSec });
    } catch (err) {
      await fsp.rm(tmpFinal, { force: true }).catch(() => undefined);
      await fsp.rm(listPath, { force: true }).catch(() => undefined);
      throw err;
    }
  } catch (error: any) {
    console.warn('[Render] finalize failed:', error?.message || error);
    return res.status(500).json({ error: `Could not join the render chunks: ${error?.message || error}` });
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

/** Default folder for "Save 1080p Video": <drive of the Studio>:\RecapDownloads. */
const DEFAULT_DOWNLOAD_DIR =
  (process.env.STUDIO_DOWNLOAD_DIR || '').trim() || path.join(path.parse(process.cwd()).root, 'RecapDownloads');

function sanitizeDownloadName(raw: unknown): string {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/\.mp4$/i, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 110);
  return cleaned || 'recap_1080p';
}

/**
 * POST /api/render/save-copy  Body: { projectId, renderId, name?, folder? }
 *
 * "Download" without pushing tens of GB through the browser (and onto the
 * browser's often-full C: drive): saves the finished final.mp4 into a folder
 * on this PC. Default is <Studio drive>:\RecapDownloads (override with
 * STUDIO_DOWNLOAD_DIR or the request's folder).
 *
 * On the same volume the save is an NTFS hard link: instant and zero extra
 * disk space. The link keeps the video bytes alive even if the render folder
 * is pruned or replaced by a later render. On another volume it falls back to
 * a real copy (atomic temp file + rename).
 */
renderRouter.post('/save-copy', async (req, res) => {
  try {
    const projectId = String(req.body?.projectId || '');
    const renderId = renderIdOf(req.body?.renderId);
    if (!renderId) return res.status(400).json({ error: 'renderId is required' });
    const src = finalPath(renderDir(projectId, renderId));
    let st: fs.Stats;
    try {
      st = await fsp.stat(src);
    } catch {
      return res.status(404).json({ error: 'Rendered video not found. Render it again.' });
    }
    if (!st.isFile() || st.size <= 0) {
      return res.status(404).json({ error: 'Rendered video not found. Render it again.' });
    }

    const rawFolder = typeof req.body?.folder === 'string' ? req.body.folder.trim() : '';
    const requested = rawFolder || DEFAULT_DOWNLOAD_DIR;
    if (!path.isAbsolute(requested)) {
      return res.status(400).json({ error: 'Download folder must be a full path like D:\\RecapDownloads' });
    }
    const folder = path.resolve(requested);
    try {
      let fst: fs.Stats | null = null;
      try {
        fst = await fsp.stat(folder);
      } catch {
        fst = null;
      }
      if (!fst) {
        // Only create the folder when it does not exist yet. Node's recursive
        // mkdir rejects existing drive roots like "D:\\" with EPERM on Windows,
        // so stat first and never call mkdir on an existing folder.
        await fsp.mkdir(folder, { recursive: true });
        fst = await fsp.stat(folder);
      }
      if (!fst.isDirectory()) {
        return res.status(400).json({ error: `${folder} is not a folder.` });
      }
    } catch (err: any) {
      return res.status(400).json({ error: `Could not open the download folder ${folder}: ${err?.message || err}` });
    }

    const base = sanitizeDownloadName(req.body?.name);
    const dest = path.join(folder, `${base}.mp4`);
    try {
      const dst = await fsp.stat(dest);
      if (dst.isFile() && dst.size === st.size) {
        return res.json({
          success: true,
          path: dest,
          folder,
          fileName: `${base}.mp4`,
          bytes: st.size,
          method: 'existing'
        });
      }
    } catch {
      // not saved there yet
    }

    const tmp = path.join(folder, `.${base}.${process.pid}.${Date.now()}.saving`);
    let method: 'hardlink' | 'copy' = 'hardlink';
    try {
      await fsp.link(src, tmp);
    } catch (linkErr: any) {
      if (linkErr?.code === 'EEXIST') await fsp.rm(tmp, { force: true }).catch(() => undefined);
      method = 'copy';
      try {
        await fsp.copyFile(src, tmp);
      } catch (copyErr: any) {
        await fsp.rm(tmp, { force: true }).catch(() => undefined);
        if (copyErr?.code === 'ENOSPC') {
          return res.status(507).json({
            error: `Not enough free space in ${folder} to save the video (~${(st.size / 1e9).toFixed(1)} GB needed). Pick a folder on a drive with enough free space.`
          });
        }
        throw copyErr;
      }
    }
    try {
      await fsp.rename(tmp, dest);
    } catch (renameErr) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      throw renameErr;
    }
    return res.json({
      success: true,
      path: dest,
      folder,
      fileName: `${base}.mp4`,
      bytes: st.size,
      method
    });
  } catch (err: any) {
    console.error('[Render] save-copy failed:', err?.message || err);
    return res.status(500).json({ error: `Could not save the video: ${err?.message || err}` });
  }
});
