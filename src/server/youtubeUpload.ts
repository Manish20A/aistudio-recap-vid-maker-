/**
 * Direct YouTube upload (real Google OAuth + resumable video upload).
 *
 * Security model:
 *   - YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET live in .env only and never
 *     reach the browser. The refresh token is stored server-side in
 *     scratch/youtube/oauth-tokens.json (0600) and never leaves the server.
 *   - OAuth uses a one-time `state` value and the authorization-code flow.
 *   - Video bytes are streamed from the Studio straight through the local
 *     server to Google's resumable upload session; nothing is queued in a
 *     temp file and uploads default to `unlisted`.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import type { Request, Response } from 'express';
import { MAX_THUMBNAIL_BYTES } from '../utils/packaging.js';
import { resolveFinalRenderPath } from './renderPipeline.js';

export const YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly'
];

export const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
export const GOOGLE_REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';
export const YOUTUBE_UPLOAD_ENDPOINT = 'https://www.googleapis.com/upload/youtube/v3/videos';
export const YOUTUBE_CHANNELS_ENDPOINT = 'https://www.googleapis.com/youtube/v3/channels';
export const YOUTUBE_THUMBNAIL_ENDPOINT = 'https://www.googleapis.com/upload/youtube/v3/thumbnails/set';
export const DEFAULT_REDIRECT_URI = 'http://localhost:5174/oauth2callback';

export const ALLOWED_PRIVACY = ['unlisted', 'private', 'public'] as const;
export type YouTubePrivacy = (typeof ALLOWED_PRIVACY)[number];

export interface YouTubeConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export type YouTubeErrorCode =
  | 'not_configured'
  | 'not_connected'
  | 'reauth_required'
  | 'oauth_failed'
  | 'api_error'
  | 'invalid_request';

export class YouTubeError extends Error {
  code: YouTubeErrorCode;
  status: number;
  constructor(message: string, code: YouTubeErrorCode, status = 500) {
    super(message);
    this.name = 'YouTubeError';
    this.code = code;
    this.status = status;
  }
}

export interface YouTubeChannel {
  id: string;
  title: string;
}

export interface StoredYouTubeTokens {
  access_token?: string;
  refresh_token?: string;
  /** Epoch millis when the access token expires. */
  expires_at?: number;
  scope?: string;
  token_type?: string;
  channel?: YouTubeChannel | null;
  updated_at?: number;
}

type FetchLike = typeof fetch;

export function getYouTubeConfig(env: NodeJS.ProcessEnv = process.env): YouTubeConfig {
  return {
    clientId: (env.YOUTUBE_CLIENT_ID || '').trim(),
    clientSecret: (env.YOUTUBE_CLIENT_SECRET || '').trim(),
    redirectUri: (env.YOUTUBE_REDIRECT_URI || '').trim() || DEFAULT_REDIRECT_URI
  };
}

export function isYouTubeConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const cfg = getYouTubeConfig(env);
  return Boolean(cfg.clientId && cfg.clientSecret);
}

export function defaultTokenFile(env: NodeJS.ProcessEnv = process.env): string {
  return (env.YOUTUBE_TOKEN_FILE || '').trim() || path.join(process.cwd(), 'scratch', 'youtube', 'oauth-tokens.json');
}

// ---------------------------------------------------------------------------
// Token store
// ---------------------------------------------------------------------------

export function readStoredTokens(tokenFile: string): StoredYouTubeTokens | null {
  try {
    if (!fs.existsSync(tokenFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as StoredYouTubeTokens) : null;
  } catch {
    // A corrupt token file is treated as "not connected" instead of crashing.
    return null;
  }
}

export function writeStoredTokens(tokens: StoredYouTubeTokens, tokenFile: string): void {
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  const tmp = `${tokenFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...tokens, updated_at: Date.now() }, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, tokenFile);
  try {
    fs.chmodSync(tokenFile, 0o600);
  } catch {
    // Windows ignores POSIX modes; the file still lives under gitignored scratch/.
  }
}

export function clearStoredTokens(tokenFile: string): void {
  try {
    if (fs.existsSync(tokenFile)) fs.unlinkSync(tokenFile);
  } catch {
    // Best effort: a locked file is overwritten on the next connect.
  }
}

// ---------------------------------------------------------------------------
// OAuth helpers
// ---------------------------------------------------------------------------

export function buildAuthUrl(config: YouTubeConfig, state: string): string {
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: YOUTUBE_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state
  });
  return `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
}

const oauthStates = new Map<string, number>();
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export function createOAuthState(now = Date.now()): string {
  for (const [key, expiresAt] of oauthStates) {
    if (expiresAt <= now) oauthStates.delete(key);
  }
  const state = crypto.randomBytes(24).toString('hex');
  oauthStates.set(state, now + OAUTH_STATE_TTL_MS);
  return state;
}

export function consumeOAuthState(state: string | undefined, now = Date.now()): boolean {
  if (!state) return false;
  const expiresAt = oauthStates.get(state);
  oauthStates.delete(state);
  return typeof expiresAt === 'number' && expiresAt > now;
}

function errorMessageFromBody(body: any, fallback: string): string {
  if (!body) return fallback;
  if (typeof body === 'string') return body.slice(0, 300) || fallback;
  const err = body.error;
  if (typeof err === 'string') {
    const desc = typeof body.error_description === 'string' ? body.error_description : '';
    return `${err}${desc ? `: ${desc}` : ''}`.slice(0, 300);
  }
  if (err && typeof err === 'object') {
    const msg = typeof err.message === 'string' ? err.message : '';
    if (msg) return msg.slice(0, 300);
  }
  return fallback;
}

async function readErrorBody(res: globalThis.Response): Promise<any> {
  try {
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  } catch {
    return '';
  }
}

async function requestToken(
  params: Record<string, string>,
  fetchImpl: FetchLike
): Promise<any> {
  let res: globalThis.Response;
  try {
    res = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString()
    });
  } catch (err: any) {
    throw new YouTubeError(`Could not reach Google sign-in: ${err?.message || 'network error'}`, 'oauth_failed', 502);
  }
  const body = await readErrorBody(res);
  if (!res.ok) {
    throw new YouTubeError(
      `Google sign-in failed: ${errorMessageFromBody(body, `HTTP ${res.status}`)}`,
      'oauth_failed',
      res.status === 400 || res.status === 401 ? 401 : 502
    );
  }
  return body;
}

export async function exchangeAuthorizationCode(
  code: string,
  config: YouTubeConfig,
  opts: { fetchImpl?: FetchLike; tokenFile?: string } = {}
): Promise<StoredYouTubeTokens> {
  const fetchImpl = opts.fetchImpl || fetch;
  const tokenFile = opts.tokenFile || defaultTokenFile();
  const body = await requestToken(
    {
      code,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: config.redirectUri,
      grant_type: 'authorization_code'
    },
    fetchImpl
  );
  if (!body?.access_token) {
    throw new YouTubeError('Google sign-in did not return an access token.', 'oauth_failed', 502);
  }
  const tokens: StoredYouTubeTokens = {
    access_token: body.access_token,
    refresh_token: body.refresh_token || undefined,
    expires_at: Date.now() + (Number(body.expires_in) || 3600) * 1000,
    scope: body.scope || YOUTUBE_SCOPES.join(' '),
    token_type: body.token_type || 'Bearer',
    channel: null,
    updated_at: Date.now()
  };
  writeStoredTokens(tokens, tokenFile);
  return tokens;
}

/**
 * Returns a valid access token, refreshing it with the stored refresh token
 * when it is missing or about to expire.
 */
export async function getValidAccessToken(
  config: YouTubeConfig,
  opts: { fetchImpl?: FetchLike; tokenFile?: string; now?: number; forceRefresh?: boolean } = {}
): Promise<{ accessToken: string; tokens: StoredYouTubeTokens }> {
  const fetchImpl = opts.fetchImpl || fetch;
  const tokenFile = opts.tokenFile || defaultTokenFile();
  const now = opts.now ?? Date.now();
  const tokens = readStoredTokens(tokenFile);
  if (!tokens || (!tokens.access_token && !tokens.refresh_token)) {
    throw new YouTubeError(
      'YouTube channel is not connected yet. Click "Connect YouTube" and approve access.',
      'not_connected',
      401
    );
  }
  if (!opts.forceRefresh && tokens.access_token && (tokens.expires_at || 0) - 60_000 > now) {
    return { accessToken: tokens.access_token, tokens };
  }
  if (!tokens.refresh_token) {
    throw new YouTubeError(
      'YouTube authorization expired. Click "Connect YouTube" to sign in again.',
      'reauth_required',
      401
    );
  }
  let body: any;
  try {
    body = await requestToken(
      {
        refresh_token: tokens.refresh_token,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        grant_type: 'refresh_token'
      },
      fetchImpl
    );
  } catch (err: any) {
    const message = String(err?.message || '');
    if (/invalid_grant|expired|revoked/i.test(message)) {
      throw new YouTubeError(
        'YouTube authorization expired or was revoked. Click "Connect YouTube" to sign in again.',
        'reauth_required',
        401
      );
    }
    throw err;
  }
  if (!body?.access_token) {
    throw new YouTubeError('Google did not return a refreshed access token.', 'reauth_required', 401);
  }
  const updated: StoredYouTubeTokens = {
    ...tokens,
    access_token: body.access_token,
    refresh_token: body.refresh_token || tokens.refresh_token,
    expires_at: now + (Number(body.expires_in) || 3600) * 1000,
    scope: body.scope || tokens.scope,
    updated_at: now
  };
  writeStoredTokens(updated, tokenFile);
  return { accessToken: updated.access_token!, tokens: updated };
}

export async function fetchChannel(
  accessToken: string,
  fetchImpl: FetchLike = fetch
): Promise<YouTubeChannel | null> {
  let res: globalThis.Response;
  try {
    res = await fetchImpl(`${YOUTUBE_CHANNELS_ENDPOINT}?part=snippet&mine=true`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
  } catch {
    return null;
  }
  if (res.status === 401) {
    throw new YouTubeError(
      'YouTube rejected the saved authorization. Click "Connect YouTube" to sign in again.',
      'reauth_required',
      401
    );
  }
  if (!res.ok) return null;
  try {
    const data: any = await res.json();
    const item = Array.isArray(data?.items) ? data.items[0] : null;
    if (!item?.id) return null;
    return { id: String(item.id), title: String(item.snippet?.title || item.id) };
  } catch {
    return null;
  }
}

export interface YouTubeStatus {
  configured: boolean;
  connected: boolean;
  channelTitle: string | null;
  channelId: string | null;
  redirectUri: string;
  reauthRequired?: boolean;
  scopes: string[];
}

export async function getYouTubeStatus(
  opts: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike; tokenFile?: string } = {}
): Promise<YouTubeStatus> {
  const env = opts.env || process.env;
  const config = getYouTubeConfig(env);
  const configured = Boolean(config.clientId && config.clientSecret);
  const base: YouTubeStatus = {
    configured,
    connected: false,
    channelTitle: null,
    channelId: null,
    redirectUri: config.redirectUri,
    scopes: YOUTUBE_SCOPES
  };
  if (!configured) return base;

  const tokenFile = opts.tokenFile || defaultTokenFile(env);
  const stored = readStoredTokens(tokenFile);
  if (!stored || (!stored.access_token && !stored.refresh_token)) return base;

  const fetchImpl = opts.fetchImpl || fetch;
  let accessToken: string;
  let tokens: StoredYouTubeTokens;
  try {
    ({ accessToken, tokens } = await getValidAccessToken(config, { fetchImpl, tokenFile }));
  } catch (err) {
    if (err instanceof YouTubeError && (err.code === 'not_connected' || err.code === 'reauth_required')) {
      return { ...base, reauthRequired: err.code === 'reauth_required' };
    }
    return { ...base, reauthRequired: true };
  }

  let channel = tokens.channel || null;
  try {
    const fresh = await fetchChannel(accessToken, fetchImpl);
    if (fresh) {
      channel = fresh;
      writeStoredTokens({ ...tokens, channel }, tokenFile);
    }
  } catch (err) {
    if (err instanceof YouTubeError && err.code === 'reauth_required') {
      return { ...base, reauthRequired: true };
    }
  }
  return {
    ...base,
    connected: true,
    channelTitle: channel?.title || null,
    channelId: channel?.id || null
  };
}

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

export interface YouTubeUploadMetadata {
  title: string;
  description: string;
  tags: string[];
  privacyStatus: YouTubePrivacy;
}

export function normalizeUploadMetadata(input: any): YouTubeUploadMetadata {
  const rawTitle = typeof input?.title === 'string' ? input.title.trim() : '';
  const title = (rawTitle || 'Manga Recap').slice(0, 100);
  const description = (typeof input?.description === 'string' ? input.description : '').slice(0, 5000);
  const rawTags: unknown[] = Array.isArray(input?.tags)
    ? input.tags
    : typeof input?.tags === 'string'
      ? input.tags.split(',')
      : [];
  const tags = rawTags
    .map((t) => (typeof t === 'string' ? t.trim() : ''))
    .filter((t) => t.length > 0 && t.length <= 60)
    .slice(0, 30);
  const privacyRaw = typeof input?.privacyStatus === 'string' ? input.privacyStatus.toLowerCase() : 'unlisted';
  const privacyStatus = (ALLOWED_PRIVACY as readonly string[]).includes(privacyRaw)
    ? (privacyRaw as YouTubePrivacy)
    : 'unlisted';
  return { title, description, tags, privacyStatus };
}

export function buildVideoResource(meta: YouTubeUploadMetadata) {
  return {
    snippet: {
      title: meta.title,
      description: meta.description,
      tags: meta.tags,
      categoryId: '24' // Entertainment
    },
    status: {
      // Always explicit: direct uploads default to Unlisted.
      privacyStatus: meta.privacyStatus || 'unlisted',
      selfDeclaredMadeForKids: false
    }
  };
}

export interface YouTubeUploadResult {
  videoId: string;
  url: string;
  watchUrl: string;
  privacyStatus: string;
  title: string;
  /** Present only when a thumbnail was supplied. */
  thumbnailSet?: boolean;
  thumbnailWarning?: string;
}

export interface UploadThumbnail {
  buffer: Buffer;
  contentType: string;
}

/**
 * Parses a base64 image data URL into bytes for thumbnails.set. Returns null
 * when no thumbnail was supplied; throws a 400 YouTubeError when the data URL
 * is malformed or over YouTube's 2 MB thumbnail limit.
 */
export function decodeThumbnailDataUrl(dataUrl: unknown): UploadThumbnail | null {
  if (dataUrl === undefined || dataUrl === null || dataUrl === '') return null;
  if (typeof dataUrl !== 'string') {
    throw new YouTubeError('Thumbnail must be an image data URL.', 'invalid_request', 400);
  }
  const match = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([\s\S]+)$/i.exec(dataUrl.trim());
  if (!match) {
    throw new YouTubeError('Thumbnail must be a JPEG, PNG or WebP image.', 'invalid_request', 400);
  }
  const contentType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  let buffer: Buffer;
  try {
    buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  } catch {
    throw new YouTubeError('Thumbnail image data is not valid base64.', 'invalid_request', 400);
  }
  if (buffer.length === 0) {
    throw new YouTubeError('Thumbnail image is empty.', 'invalid_request', 400);
  }
  if (buffer.length > MAX_THUMBNAIL_BYTES) {
    throw new YouTubeError('Thumbnail is larger than YouTube\'s 2 MB limit.', 'invalid_request', 400);
  }
  return { buffer, contentType };
}

/**
 * Sets the custom thumbnail for an uploaded video (uses the same youtube.upload
 * scope as the video upload). YouTube may still take a few minutes to show it.
 */
export async function setThumbnail(
  accessToken: string,
  videoId: string,
  thumbnail: UploadThumbnail,
  fetchImpl: FetchLike = fetch
): Promise<void> {
  let res: globalThis.Response;
  try {
    res = await fetchImpl(`${YOUTUBE_THUMBNAIL_ENDPOINT}?videoId=${encodeURIComponent(videoId)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': thumbnail.contentType,
        'Content-Length': String(thumbnail.buffer.length)
      },
      body: thumbnail.buffer as unknown as BodyInit
    });
  } catch (err: any) {
    throw new YouTubeError(`Could not reach YouTube to set the thumbnail: ${err?.message || 'network error'}`, 'api_error', 502);
  }
  if (!res.ok) {
    const body = await readErrorBody(res);
    const message = errorMessageFromBody(body, `HTTP ${res.status}`);
    throw new YouTubeError(`YouTube rejected the thumbnail: ${message}`, 'api_error', res.status || 502);
  }
}

export interface UploadVideoOptions {
  accessToken: string;
  metadata: YouTubeUploadMetadata;
  /** Video bytes, or a web stream when proxying a browser upload. */
  video: BodyInit | Buffer | Uint8Array;
  /** Byte length of the video when known; required for streaming bodies. */
  videoLength?: number;
  contentType?: string;
  /** Optional channel thumbnail uploaded right after the video. */
  thumbnail?: UploadThumbnail | null;
  fetchImpl?: FetchLike;
}

export async function uploadVideo(opts: UploadVideoOptions): Promise<YouTubeUploadResult> {
  const fetchImpl = opts.fetchImpl || fetch;
  const { accessToken, metadata } = opts;
  if (!accessToken) {
    throw new YouTubeError('Google OAuth access token is required to upload directly to YouTube.', 'not_connected', 401);
  }
  const contentType = opts.contentType || 'video/mp4';

  const initHeaders: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json; charset=UTF-8',
    'X-Upload-Content-Type': contentType
  };
  if (opts.videoLength && opts.videoLength > 0) {
    initHeaders['X-Upload-Content-Length'] = String(opts.videoLength);
  }

  let initRes: globalThis.Response;
  try {
    initRes = await fetchImpl(`${YOUTUBE_UPLOAD_ENDPOINT}?uploadType=resumable&part=snippet,status`, {
      method: 'POST',
      headers: initHeaders,
      body: JSON.stringify(buildVideoResource(metadata))
    });
  } catch (err: any) {
    throw new YouTubeError(`Could not reach YouTube: ${err?.message || 'network error'}`, 'api_error', 502);
  }

  if (!initRes.ok) {
    const body = await readErrorBody(initRes);
    const message = errorMessageFromBody(body, `HTTP ${initRes.status}`);
    if (initRes.status === 401) {
      throw new YouTubeError(
        `YouTube rejected the saved authorization (${message}). Click "Connect YouTube" to sign in again.`,
        'reauth_required',
        401
      );
    }
    throw new YouTubeError(`YouTube upload was rejected: ${message}`, 'api_error', initRes.status || 502);
  }

  const uploadUrl = initRes.headers.get('location') || initRes.headers.get('Location');
  if (!uploadUrl) {
    throw new YouTubeError('YouTube did not return a resumable upload URL.', 'api_error', 502);
  }

  const putHeaders: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': contentType
  };
  if (opts.videoLength && opts.videoLength > 0) {
    putHeaders['Content-Length'] = String(opts.videoLength);
  }

  const isStream = typeof (opts.video as any)?.getReader === 'function';
  const putInit: any = {
    method: 'PUT',
    headers: putHeaders,
    body: opts.video as any
  };
  if (isStream) putInit.duplex = 'half';

  let putRes: globalThis.Response;
  try {
    putRes = await fetchImpl(uploadUrl, putInit);
  } catch (err: any) {
    throw new YouTubeError(`Upload to YouTube failed: ${err?.message || 'network error'}`, 'api_error', 502);
  }

  const body = await readErrorBody(putRes);
  if (!putRes.ok) {
    const message = errorMessageFromBody(body, `HTTP ${putRes.status}`);
    throw new YouTubeError(`YouTube upload failed: ${message}`, 'api_error', putRes.status || 502);
  }
  const videoId = typeof body?.id === 'string' ? body.id : '';
  if (!videoId) {
    throw new YouTubeError('YouTube finished the upload but returned no video id.', 'api_error', 502);
  }
  const result: YouTubeUploadResult = {
    videoId,
    url: `https://youtu.be/${videoId}`,
    watchUrl: `https://www.youtube.com/watch?v=${videoId}`,
    privacyStatus: body?.status?.privacyStatus || metadata.privacyStatus,
    title: body?.snippet?.title || metadata.title
  };

  // The video is already live on the channel at this point. A thumbnail
  // rejection (e.g. channel not phone-verified) must not fail the upload.
  if (opts.thumbnail) {
    try {
      await setThumbnail(accessToken, videoId, opts.thumbnail, fetchImpl);
      result.thumbnailSet = true;
    } catch (err: any) {
      result.thumbnailSet = false;
      result.thumbnailWarning = err?.message || 'YouTube rejected the thumbnail.';
    }
  }
  return result;
}

export async function revokeStoredToken(
  opts: { fetchImpl?: FetchLike; tokenFile?: string } = {}
): Promise<void> {
  const tokenFile = opts.tokenFile || defaultTokenFile();
  const tokens = readStoredTokens(tokenFile);
  clearStoredTokens(tokenFile);
  const token = tokens?.refresh_token || tokens?.access_token;
  if (!token) return;
  try {
    await (opts.fetchImpl || fetch)(`${GOOGLE_REVOKE_ENDPOINT}?token=${encodeURIComponent(token)}`, { method: 'POST' });
  } catch {
    // Local tokens are already gone; revocation is best-effort.
  }
}

// ---------------------------------------------------------------------------
// Pending uploads (metadata handshake between Studio and the raw video POST)
// ---------------------------------------------------------------------------

interface PendingUpload {
  metadata: YouTubeUploadMetadata;
  thumbnail: UploadThumbnail | null;
  expiresAt: number;
}

export interface PendingUploadPayload {
  metadata: YouTubeUploadMetadata;
  thumbnail: UploadThumbnail | null;
}

const pendingUploads = new Map<string, PendingUpload>();
const PENDING_UPLOAD_TTL_MS = 30 * 60 * 1000;

const UPLOAD_ID_RE = /^[a-f0-9]{32}$/;

function isValidUploadId(id: string): boolean {
  return UPLOAD_ID_RE.test(id);
}

/**
 * Upload state lives on disk (scratch/youtube_uploads) so a browser refresh,
 * a network drop or a Studio server restart never strands an in-flight upload:
 * pending upload sessions survive a restart, and resumable upload jobs are
 * picked up again by resumePersistedUploadJobs() when the server starts.
 */
function uploadStateDir(): string {
  return (process.env.YOUTUBE_UPLOAD_DIR || '').trim() || path.join(process.cwd(), 'scratch', 'youtube_uploads');
}

function ensureUploadStateDir(): string {
  const dir = uploadStateDir();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function pendingFile(id: string): string {
  return path.join(uploadStateDir(), `pending-${id}.json`);
}

function pendingThumbFile(id: string): string {
  return path.join(uploadStateDir(), `pending-${id}.thumb`);
}

function writeFileAtomic(file: string, data: string | Buffer): void {
  ensureUploadStateDir();
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

function removeFileQuietly(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // best-effort cleanup
  }
}

interface PendingUploadDisk {
  metadata: YouTubeUploadMetadata;
  hasThumbnail: boolean;
  thumbnailContentType?: string;
  expiresAt: number;
}

export function createPendingUpload(
  metadata: YouTubeUploadMetadata,
  opts: { thumbnail?: UploadThumbnail | null; now?: number } = {}
): string {
  const now = opts.now ?? Date.now();
  for (const [key, value] of pendingUploads) {
    if (value.expiresAt <= now) pendingUploads.delete(key);
  }
  const id = crypto.randomBytes(16).toString('hex');
  const thumbnail = opts.thumbnail || null;
  pendingUploads.set(id, { metadata, thumbnail, expiresAt: now + PENDING_UPLOAD_TTL_MS });
  try {
    if (thumbnail) writeFileAtomic(pendingThumbFile(id), thumbnail.buffer);
    const disk: PendingUploadDisk = {
      metadata,
      hasThumbnail: Boolean(thumbnail),
      thumbnailContentType: thumbnail?.contentType,
      expiresAt: now + PENDING_UPLOAD_TTL_MS
    };
    writeFileAtomic(pendingFile(id), JSON.stringify(disk));
  } catch (err: any) {
    // The in-memory entry still works for the common same-process case.
    console.warn('[youtube] Could not persist pending upload session:', err?.message || err);
  }
  return id;
}

export function takePendingUpload(id: string, now = Date.now()): PendingUploadPayload | null {
  if (!isValidUploadId(id)) return null;
  let entry: PendingUpload | undefined = pendingUploads.get(id);
  pendingUploads.delete(id);
  let disk: PendingUploadDisk | null = null;
  try {
    if (fs.existsSync(pendingFile(id))) {
      disk = JSON.parse(fs.readFileSync(pendingFile(id), 'utf8'));
    }
  } catch {
    disk = null;
  }
  let thumbnail: UploadThumbnail | null = entry?.thumbnail || null;
  if (!thumbnail && disk?.hasThumbnail) {
    try {
      const buffer = fs.readFileSync(pendingThumbFile(id));
      if (buffer.length > 0) {
        thumbnail = { buffer, contentType: disk.thumbnailContentType || 'image/jpeg' };
      }
    } catch {
      thumbnail = null;
    }
  }
  removeFileQuietly(pendingFile(id));
  removeFileQuietly(pendingThumbFile(id));
  const resolved: PendingUpload | null = entry || (disk ? { metadata: disk.metadata, thumbnail, expiresAt: disk.expiresAt } : null);
  if (!resolved || resolved.expiresAt <= now) return null;
  return { metadata: resolved.metadata, thumbnail };
}

// ---------------------------------------------------------------------------
// Express handlers
// ---------------------------------------------------------------------------

function appRedirect(res: Response, params: Record<string, string>): void {
  const qs = new URLSearchParams(params).toString();
  res.redirect(302, `/?${qs}`);
}

export async function youtubeStatusHandler(_req: Request, res: Response) {
  try {
    const status = await getYouTubeStatus();
    return res.json(status);
  } catch (err: any) {
    return res.status(500).json({ error: `Could not read YouTube status: ${err?.message || 'unknown error'}` });
  }
}

export function youtubeOAuthStartHandler(_req: Request, res: Response) {
  const config = getYouTubeConfig();
  if (!config.clientId || !config.clientSecret) {
    return res.status(400).json({
      error:
        'YouTube is not configured. Add YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET to .env, then restart the Studio server.'
    });
  }
  const state = createOAuthState();
  return res.redirect(302, buildAuthUrl(config, state));
}

export async function youtubeOAuthCallbackHandler(req: Request, res: Response) {
  const config = getYouTubeConfig();
  const { code, state, error } = req.query as Record<string, string | undefined>;

  if (error) {
    return appRedirect(res, { youtube: 'error', message: String(error).slice(0, 120) });
  }
  if (!config.clientId || !config.clientSecret) {
    return appRedirect(res, { youtube: 'error', message: 'YouTube OAuth keys are missing from .env' });
  }
  if (!consumeOAuthState(state)) {
    return appRedirect(res, {
      youtube: 'error',
      message: 'Sign-in link expired or was already used. Click "Connect YouTube" again.'
    });
  }
  if (!code) {
    return appRedirect(res, { youtube: 'error', message: 'Google did not return an authorization code.' });
  }

  try {
    await exchangeAuthorizationCode(code, config);
    const tokenFile = defaultTokenFile();
    try {
      const { accessToken, tokens } = await getValidAccessToken(config, { tokenFile });
      const channel = await fetchChannel(accessToken);
      if (channel) writeStoredTokens({ ...tokens, channel }, tokenFile);
    } catch {
      // The upload token is already saved; the channel name is cosmetic.
    }
    return appRedirect(res, { youtube: 'connected' });
  } catch (err: any) {
    const message = err instanceof YouTubeError ? err.message : 'Google sign-in failed. Please try again.';
    return appRedirect(res, { youtube: 'error', message: message.slice(0, 200) });
  }
}

export async function youtubeDisconnectHandler(_req: Request, res: Response) {
  try {
    await revokeStoredToken();
    return res.json({ success: true });
  } catch {
    return res.json({ success: true });
  }
}

export function youtubeUploadInitHandler(req: Request, res: Response) {
  if (!isYouTubeConfigured()) {
    return res.status(400).json({
      error:
        'YouTube is not configured. Add YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET to .env, then restart the Studio server.'
    });
  }
  const metadata = normalizeUploadMetadata(req.body);
  let thumbnail: UploadThumbnail | null = null;
  try {
    thumbnail = decodeThumbnailDataUrl(req.body?.thumbnailDataUrl);
  } catch (err: any) {
    return res.status(err instanceof YouTubeError ? err.status : 400).json({
      error: err?.message || 'Invalid thumbnail image.',
      code: 'invalid_request'
    });
  }
  const uploadId = createPendingUpload(metadata, { thumbnail });
  return res.json({
    success: true,
    uploadId,
    metadata,
    thumbnail: Boolean(thumbnail)
  });
}

export async function youtubeUploadHandler(req: Request, res: Response) {
  const uploadId = String(req.params.uploadId || '');
  const pending = takePendingUpload(uploadId);
  if (!pending) {
    req.resume();
    return res.status(404).json({ error: 'Upload session expired or was not found. Start the upload again.' });
  }
  const { metadata, thumbnail } = pending;
  if (!isYouTubeConfigured()) {
    req.resume();
    return res.status(400).json({
      error:
        'YouTube is not configured. Add YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET to .env, then restart the Studio server.'
    });
  }

  const config = getYouTubeConfig();
  let accessToken: string;
  try {
    ({ accessToken } = await getValidAccessToken(config));
  } catch (err: any) {
    req.resume();
    const status = err instanceof YouTubeError ? err.status : 500;
    const code = err instanceof YouTubeError ? err.code : 'api_error';
    return res.status(status).json({ error: err?.message || 'YouTube authorization failed.', code });
  }

  const contentLength = Number(req.headers['content-length'] || 0);
  const contentType = String(req.headers['content-type'] || 'video/mp4').split(';')[0] || 'video/mp4';
  if (contentLength <= 0) {
    // Browser uploads normally carry Content-Length. If a client uses chunked
    // transfer encoding, buffer the request so Google still gets a sized body.
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    } catch {
      return res.status(400).json({ error: 'Video upload stream was interrupted.' });
    }
    if (chunks.length === 0) {
      return res.status(400).json({ error: 'No video data was received.' });
    }
    const buffer = Buffer.concat(chunks);
    try {
      const result = await uploadVideo({
        accessToken,
        metadata,
        video: buffer,
        videoLength: buffer.length,
        contentType,
        thumbnail
      });
      return res.json({ success: true, ...result });
    } catch (err: any) {
      const status = err instanceof YouTubeError ? err.status : 500;
      const code = err instanceof YouTubeError ? err.code : 'api_error';
      return res.status(status).json({ error: err?.message || 'YouTube upload failed.', code });
    }
  }

  try {
    const body = Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>;
    const result = await uploadVideo({
      accessToken,
      metadata,
      video: body as any,
      videoLength: contentLength,
      contentType,
      thumbnail
    });
    return res.json({ success: true, ...result });
  } catch (err: any) {
    const status = err instanceof YouTubeError ? err.status : 500;
    const code = err instanceof YouTubeError ? err.code : 'api_error';
    // If the client disconnected mid-upload the response is simply dropped.
    if (!res.headersSent) {
      return res.status(status).json({ error: err?.message || 'YouTube upload failed.', code });
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Server-side rendered video upload (persistent + resumable)
//
// The segmented renderer leaves the finished MP4 on the Studio machine at
// scratch/render_parts/<project>/<renderId>/final.mp4. Instead of asking the
// browser to re-upload tens of GB, the server streams that file from disk
// straight into YouTube's resumable upload session.
//
// Resilience:
//  - Each job is persisted to scratch/youtube_uploads/job-<uploadId>.json
//    (metadata, YouTube session URI, committed byte offset, result/error).
//  - The file is sent in 32 MiB Content-Range chunks. On a network drop,
//    5xx/429 or a lost response the loop asks YouTube how many bytes are
//    committed (PUT Content-Range: bytes */total), then continues from there;
//    it keeps retrying with capped backoff until the network is back.
//  - A browser refresh only stops polling: the upload keeps running server-side
//    and the refreshed Studio re-attaches to the same job by uploadId.
//  - A server restart resumes "uploading" jobs on startup from the persisted
//    session URI + committed offset.
// ---------------------------------------------------------------------------

const RESUMABLE_CHUNK_BYTES = 32 * 1024 * 1024;
const UPLOAD_RETRY_BASE_MS = 2000;
const UPLOAD_RETRY_MAX_MS = 60_000;
const UPLOAD_JOB_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function jobFile(id: string): string {
  return path.join(uploadStateDir(), `job-${id}.json`);
}

function jobThumbFile(id: string): string {
  return path.join(uploadStateDir(), `job-${id}.thumb`);
}

function isFatalTokenError(err: any): boolean {
  if (!(err instanceof YouTubeError)) return false;
  if (err.code === 'reauth_required' || err.code === 'not_connected' || err.code === 'not_configured') return true;
  return err.code === 'oauth_failed' && err.status === 401;
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/** Parses a Google resumable `Range: bytes=0-N` header into "bytes committed". */
function parseCommittedOffset(rangeHeader: string | null, total: number): number {
  if (!rangeHeader) return 0;
  const m = /bytes=(\d+)-(\d+)/i.exec(rangeHeader);
  if (!m) return 0;
  const last = Number(m[2]);
  if (!Number.isFinite(last) || last < 0) return 0;
  return Math.max(0, Math.min(total, last + 1));
}

async function readFileSlice(fh: fs.promises.FileHandle, offset: number, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await fh.read(buf, filled, length - filled, offset + filled);
    if (bytesRead <= 0) {
      throw new YouTubeError(
        'The rendered video file ended before its expected length. Render it again, then upload.',
        'invalid_request',
        404
      );
    }
    filled += bytesRead;
  }
  return buf;
}

async function initResumableSession(
  fetchImpl: FetchLike,
  accessToken: string,
  metadata: YouTubeUploadMetadata,
  total: number,
  contentType: string
): Promise<string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json; charset=UTF-8',
    'X-Upload-Content-Type': contentType,
    'X-Upload-Content-Length': String(total)
  };
  let initRes: globalThis.Response;
  try {
    initRes = await fetchImpl(`${YOUTUBE_UPLOAD_ENDPOINT}?uploadType=resumable&part=snippet,status`, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildVideoResource(metadata))
    });
  } catch (err: any) {
    throw new YouTubeError(`Could not reach YouTube: ${err?.message || 'network error'}`, 'api_error', 502);
  }
  if (!initRes.ok) {
    const body = await readErrorBody(initRes);
    const message = errorMessageFromBody(body, `HTTP ${initRes.status}`);
    if (initRes.status === 401) {
      throw new YouTubeError(`YouTube rejected the saved authorization (${message}).`, 'reauth_required', 401);
    }
    throw new YouTubeError(`YouTube upload was rejected: ${message}`, 'api_error', initRes.status || 502);
  }
  const uploadUrl = initRes.headers.get('location') || initRes.headers.get('Location');
  if (!uploadUrl) {
    throw new YouTubeError('YouTube did not return a resumable upload URL.', 'api_error', 502);
  }
  return uploadUrl;
}

function buildUploadResult(body: any, metadata: YouTubeUploadMetadata): YouTubeUploadResult {
  const videoId = typeof body?.id === 'string' ? body.id : '';
  if (!videoId) {
    throw new YouTubeError('YouTube finished the upload but returned no video id.', 'api_error', 502);
  }
  return {
    videoId,
    url: `https://youtu.be/${videoId}`,
    watchUrl: `https://www.youtube.com/watch?v=${videoId}`,
    privacyStatus: body?.status?.privacyStatus || metadata.privacyStatus,
    title: body?.snippet?.title || metadata.title
  };
}

export interface ResumableUploadProgress {
  loaded: number;
  total: number;
}

export interface ResumableUploadRetryInfo {
  error: string;
  attempt: number;
  delayMs: number;
}

export interface ResumableFileUploadOptions {
  filePath: string;
  total?: number;
  metadata: YouTubeUploadMetadata;
  contentType?: string;
  /** Existing Google resumable session URI to continue (persisted job). */
  sessionUrl?: string | null;
  /** Last known committed byte count (hint; YouTube is asked on resume). */
  committedBytes?: number;
  getAccessToken: (opts?: { forceRefresh?: boolean }) => Promise<string>;
  fetchImpl?: FetchLike;
  chunkSize?: number;
  onSession?: (sessionUrl: string) => void | Promise<void>;
  onProgress?: (progress: ResumableUploadProgress) => void | Promise<void>;
  onRetrying?: (info: ResumableUploadRetryInfo) => void | Promise<void>;
  sleepImpl?: (ms: number) => Promise<void>;
}

/**
 * Uploads a file to YouTube with the resumable protocol, in Content-Range
 * chunks. Transient failures (network loss, 408/429/5xx, lost responses,
 * expired OAuth access token, expired upload session) are retried forever with
 * capped backoff without restarting from zero bytes; only fatal problems
 * (revoked authorization, invalid request) throw.
 */
export async function uploadFileResumable(opts: ResumableFileUploadOptions): Promise<YouTubeUploadResult> {
  const fetchImpl = opts.fetchImpl || fetch;
  const metadata = opts.metadata;
  const contentType = opts.contentType || 'video/mp4';
  const rawChunk = opts.chunkSize || Number(process.env.YOUTUBE_UPLOAD_CHUNK_BYTES) || RESUMABLE_CHUNK_BYTES;
  // Google requires every non-final chunk to be a multiple of 256 KiB.
  const chunkSize = Math.max(256 * 1024, Math.floor(rawChunk / (256 * 1024)) * 256 * 1024);
  const sleep = opts.sleepImpl || ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const stat = await fs.promises.stat(opts.filePath).catch(() => null);
  const total = opts.total && opts.total > 0 ? opts.total : stat?.size || 0;
  if (!stat || total <= 0 || stat.size < total) {
    throw new YouTubeError(
      'The rendered 1080p video was not found or is incomplete on the Studio server. Render it again, then upload.',
      'invalid_request',
      404
    );
  }

  const fh = await fs.promises.open(opts.filePath, 'r');
  let sessionUrl: string | null = opts.sessionUrl || null;
  let offset = Math.max(0, Math.min(total, opts.committedBytes || 0));
  // A resumed session's committed offset is only a hint: ask YouTube first.
  let needStatusCheck = Boolean(sessionUrl);
  let attempt = 0;
  let forceRefresh = false;

  const waitRetry = async (message: string): Promise<void> => {
    attempt += 1;
    const delayMs = Math.min(UPLOAD_RETRY_MAX_MS, UPLOAD_RETRY_BASE_MS * 2 ** Math.min(6, attempt - 1));
    try {
      await opts.onRetrying?.({ error: message, attempt, delayMs });
    } catch {
      // progress callbacks must never break the upload
    }
    await sleep(delayMs);
  };

  const reportProgress = async (): Promise<void> => {
    try {
      await opts.onProgress?.({ loaded: offset, total });
    } catch {
      // cosmetic
    }
  };

  const markSession = async (url: string | null): Promise<void> => {
    sessionUrl = url;
    try {
      if (url) await opts.onSession?.(url);
    } catch {
      // persistence failures must never break the upload
    }
  };

  const getToken = async (): Promise<string> => {
    const force = forceRefresh;
    forceRefresh = false;
    return opts.getAccessToken(force ? { forceRefresh: true } : undefined);
  };

  try {
    while (true) {
      let accessToken: string;
      try {
        accessToken = await getToken();
      } catch (err: any) {
        if (isFatalTokenError(err)) throw err;
        await waitRetry(err?.message || 'Could not refresh YouTube authorization.');
        continue;
      }

      if (!sessionUrl) {
        try {
          const created = await initResumableSession(fetchImpl, accessToken, metadata, total, contentType);
          offset = 0;
          needStatusCheck = false;
          await markSession(created);
          await reportProgress();
        } catch (err: any) {
          if (err instanceof YouTubeError && err.status === 401) {
            forceRefresh = true;
            await waitRetry(err.message || 'YouTube authorization expired.');
            continue;
          }
          if (err instanceof YouTubeError && !isTransientHttpStatus(err.status)) throw err;
          await waitRetry(err?.message || 'Could not start the YouTube upload session.');
          continue;
        }
      }

      // Status query: asks YouTube for the first byte not yet received, or for
      // the finished video resource when every byte was already committed.
      if (needStatusCheck) {
        let qRes: globalThis.Response;
        try {
          qRes = await fetchImpl(sessionUrl, {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Length': '0',
              'Content-Range': `bytes */${total}`
            }
          });
        } catch (err: any) {
          await waitRetry(`Could not reach YouTube (${err?.message || 'network error'}).`);
          continue;
        }
        if (qRes.status === 200 || qRes.status === 201) {
          const body = await readErrorBody(qRes);
          offset = total;
          await reportProgress();
          return buildUploadResult(body, metadata);
        }
        if (qRes.status === 308) {
          await readErrorBody(qRes); // drain the body
          offset = parseCommittedOffset(qRes.headers.get('range'), total);
          needStatusCheck = false;
          attempt = 0;
          await reportProgress();
          continue;
        }
        const body = await readErrorBody(qRes);
        if (qRes.status === 401) {
          forceRefresh = true;
          await waitRetry('YouTube authorization expired; refreshing it.');
          continue;
        }
        if (qRes.status === 404 || qRes.status === 410) {
          await markSession(null);
          offset = 0;
          needStatusCheck = false;
          await reportProgress();
          await waitRetry('The YouTube upload session expired; starting a new session.');
          continue;
        }
        if (isTransientHttpStatus(qRes.status)) {
          await waitRetry(
            `YouTube status check failed (HTTP ${qRes.status}): ${errorMessageFromBody(body, 'temporary error')}`
          );
          continue;
        }
        throw new YouTubeError(
          `YouTube upload status check failed: ${errorMessageFromBody(body, `HTTP ${qRes.status}`)}`,
          'api_error',
          qRes.status || 502
        );
      }

      if (offset >= total) {
        needStatusCheck = true;
        continue;
      }

      const end = Math.min(total, offset + chunkSize);
      const length = end - offset;
      let chunk: Buffer;
      try {
        chunk = await readFileSlice(fh, offset, length);
      } catch (err: any) {
        throw err instanceof YouTubeError
          ? err
          : new YouTubeError(`Could not read the rendered video: ${err?.message || err}`, 'invalid_request', 500);
      }

      let putRes: globalThis.Response;
      try {
        putRes = await fetchImpl(sessionUrl, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': contentType,
            'Content-Length': String(length),
            'Content-Range': `bytes ${offset}-${end - 1}/${total}`
          },
          body: chunk as unknown as BodyInit
        });
      } catch (err: any) {
        // The chunk may or may not have reached Google: ask for the committed
        // offset before sending anything again (no duplicated bytes).
        needStatusCheck = true;
        await waitRetry(
          `Upload interrupted (${err?.message || 'network error'}); progress is saved and will continue automatically.`
        );
        continue;
      }

      if (putRes.status === 200 || putRes.status === 201) {
        const body = await readErrorBody(putRes);
        offset = total;
        await reportProgress();
        return buildUploadResult(body, metadata);
      }

      if (putRes.status === 308) {
        await readErrorBody(putRes);
        const committed = parseCommittedOffset(putRes.headers.get('range'), total);
        if (committed > offset) {
          offset = committed;
          attempt = 0;
          await reportProgress();
        } else {
          needStatusCheck = true;
          await waitRetry('YouTube has not accepted the last chunk yet; checking the committed offset.');
        }
        continue;
      }

      const body = await readErrorBody(putRes);
      const message = errorMessageFromBody(body, `HTTP ${putRes.status}`);
      if (putRes.status === 401) {
        forceRefresh = true;
        await waitRetry('YouTube authorization expired; refreshing it.');
        continue;
      }
      if (putRes.status === 404 || putRes.status === 410) {
        await markSession(null);
        offset = 0;
        await reportProgress();
        await waitRetry('The YouTube upload session expired; starting a new session.');
        continue;
      }
      if (isTransientHttpStatus(putRes.status)) {
        needStatusCheck = true;
        await waitRetry(`YouTube upload failed (HTTP ${putRes.status}): ${message}`);
        continue;
      }
      throw new YouTubeError(`YouTube upload failed: ${message}`, 'api_error', putRes.status || 502);
    }
  } finally {
    await fh.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Persistent upload jobs
// ---------------------------------------------------------------------------

export type UploadJobStatus = 'uploading' | 'done' | 'error';

export interface UploadJob {
  uploadId: string;
  status: UploadJobStatus;
  projectId: string;
  renderId: string;
  finalPath: string;
  total: number;
  loaded: number;
  percent: number;
  metadata: YouTubeUploadMetadata;
  contentType: string;
  hasThumbnail: boolean;
  thumbnailContentType?: string;
  uploadUrl: string | null;
  createdAt: number;
  updatedAt: number;
  error?: string;
  errorCode?: string;
  retrying?: boolean;
  lastError?: string;
  attempts?: number;
  result?: YouTubeUploadResult;
  completedAt?: number;
}

export interface UploadJobSnapshot {
  loaded: number;
  total: number;
  percent: number;
  updatedAt: number;
  status: UploadJobStatus;
  done: boolean;
  error?: string;
  errorCode?: string;
  retrying: boolean;
  lastError?: string;
  attempts?: number;
  result?: YouTubeUploadResult;
}

const uploadJobs = new Map<string, UploadJob>();
const uploadJobLoops = new Map<string, Promise<void>>();

function jobPercent(loaded: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(99, Math.floor((loaded / total) * 100)));
}

function jobSnapshot(job: UploadJob): UploadJobSnapshot {
  return {
    loaded: job.loaded,
    total: job.total,
    percent: job.status === 'done' ? 100 : jobPercent(job.loaded, job.total),
    updatedAt: job.updatedAt,
    status: job.status,
    done: job.status === 'done',
    error: job.error,
    errorCode: job.errorCode,
    retrying: Boolean(job.retrying),
    lastError: job.lastError,
    attempts: job.attempts,
    result: job.result
  };
}

function persistUploadJob(job: UploadJob): void {
  try {
    writeFileAtomic(jobFile(job.uploadId), JSON.stringify(job));
  } catch (err: any) {
    console.warn('[youtube] Could not persist upload job:', err?.message || err);
  }
}

function loadJobFromDisk(uploadId: string): UploadJob | null {
  if (!isValidUploadId(uploadId)) return null;
  const cached = uploadJobs.get(uploadId);
  if (cached) return cached;
  try {
    const file = jobFile(uploadId);
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as UploadJob;
    if (!parsed || parsed.uploadId !== uploadId) return null;
    uploadJobs.set(uploadId, parsed);
    return parsed;
  } catch {
    return null;
  }
}

async function applyJobThumbnail(job: UploadJob, result: YouTubeUploadResult): Promise<void> {
  if (!job.hasThumbnail) return;
  let buffer: Buffer;
  try {
    buffer = fs.readFileSync(jobThumbFile(job.uploadId));
  } catch {
    return;
  }
  if (!buffer.length) return;
  const thumbnail: UploadThumbnail = { buffer, contentType: job.thumbnailContentType || 'image/jpeg' };
  const config = getYouTubeConfig();
  let lastError: any = null;
  for (let i = 0; i < 4; i++) {
    try {
      const { accessToken } = await getValidAccessToken(config);
      await setThumbnail(accessToken, result.videoId, thumbnail);
      result.thumbnailSet = true;
      return;
    } catch (err: any) {
      lastError = err;
      if (err instanceof YouTubeError && !isTransientHttpStatus(err.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 1500 * (i + 1)));
    }
  }
  // The video is already live on the channel: a thumbnail rejection must not
  // fail the upload.
  result.thumbnailSet = false;
  result.thumbnailWarning = lastError?.message || 'YouTube rejected the thumbnail.';
}

async function runUploadJob(job: UploadJob): Promise<void> {
  job.status = 'uploading';
  job.error = undefined;
  job.errorCode = undefined;
  job.retrying = false;
  job.lastError = undefined;
  job.updatedAt = Date.now();
  persistUploadJob(job);
  try {
    const config = getYouTubeConfig();
    const result = await uploadFileResumable({
      filePath: job.finalPath,
      total: job.total,
      metadata: job.metadata,
      contentType: job.contentType,
      sessionUrl: job.uploadUrl,
      committedBytes: job.loaded,
      getAccessToken: async (o) =>
        (await getValidAccessToken(config, o?.forceRefresh ? { forceRefresh: true } : {})).accessToken,
      onSession: (url) => {
        job.uploadUrl = url;
        job.updatedAt = Date.now();
        persistUploadJob(job);
      },
      onProgress: ({ loaded, total }) => {
        job.loaded = loaded;
        job.total = total;
        job.percent = jobPercent(loaded, total);
        job.retrying = false;
        job.lastError = undefined;
        job.updatedAt = Date.now();
        persistUploadJob(job);
      },
      onRetrying: ({ error, attempt }) => {
        job.retrying = true;
        job.lastError = error;
        job.attempts = attempt;
        job.updatedAt = Date.now();
        persistUploadJob(job);
      }
    });

    await applyJobThumbnail(job, result);

    job.status = 'done';
    job.loaded = job.total;
    job.percent = 100;
    job.result = result;
    job.completedAt = Date.now();
    job.updatedAt = Date.now();
    job.retrying = false;
    job.lastError = undefined;
    job.error = undefined;
    job.errorCode = undefined;
    job.uploadUrl = null;
    persistUploadJob(job);
    console.log(`[youtube] Upload job ${job.uploadId} finished: ${result.url}`);
  } catch (err: any) {
    job.status = 'error';
    job.error = err?.message || 'YouTube upload failed.';
    job.errorCode = err instanceof YouTubeError ? err.code : 'api_error';
    job.retrying = false;
    job.updatedAt = Date.now();
    persistUploadJob(job);
    console.warn(`[youtube] Upload job ${job.uploadId} stopped: ${job.error}`);
  }
}

function launchUploadJob(job: UploadJob): void {
  if (uploadJobLoops.has(job.uploadId)) return;
  const loop = runUploadJob(job)
    .catch((err) => {
      console.warn('[youtube] Unexpected upload loop failure:', err);
    })
    .finally(() => {
      if (uploadJobLoops.get(job.uploadId) === loop) uploadJobLoops.delete(job.uploadId);
    });
  uploadJobLoops.set(job.uploadId, loop);
}

/**
 * Called once when the Studio server starts: any upload job that was still
 * "uploading" when the server stopped is continued from its persisted YouTube
 * session URI + committed offset (or from 0 if YouTube expired the session).
 */
export function resumePersistedUploadJobs(): void {
  try {
    const dir = uploadStateDir();
    if (!fs.existsSync(dir)) return;
    const now = Date.now();
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (name.startsWith('pending-') && name.endsWith('.json')) {
        const id = name.slice('pending-'.length, -'.json'.length);
        let expired = true;
        try {
          const data = JSON.parse(fs.readFileSync(full, 'utf8')) as PendingUploadDisk;
          expired = !data || data.expiresAt <= now;
        } catch {
          expired = true;
        }
        if (expired) {
          removeFileQuietly(full);
          if (isValidUploadId(id)) removeFileQuietly(pendingThumbFile(id));
        }
        continue;
      }
      if (!name.startsWith('job-') || !name.endsWith('.json')) continue;
      const id = name.slice('job-'.length, -'.json'.length);
      if (!isValidUploadId(id)) continue;
      let job: UploadJob | null = null;
      try {
        job = JSON.parse(fs.readFileSync(full, 'utf8')) as UploadJob;
      } catch {
        job = null;
      }
      if (!job || job.uploadId !== id) continue;
      if (job.status !== 'uploading') {
        if (job.updatedAt && now - job.updatedAt > UPLOAD_JOB_RETENTION_MS) {
          removeFileQuietly(full);
          removeFileQuietly(jobThumbFile(id));
        }
        continue;
      }
      if (!fs.existsSync(job.finalPath)) {
        job.status = 'error';
        job.error = 'The rendered 1080p video is no longer on disk. Render it again, then upload.';
        job.errorCode = 'invalid_request';
        job.updatedAt = now;
        persistUploadJob(job);
        continue;
      }
      uploadJobs.set(id, job);
      console.log(
        `[youtube] Resuming upload job ${id} at ${jobPercent(job.loaded, job.total)}% (${job.loaded}/${job.total} bytes committed)`
      );
      launchUploadJob(job);
    }
  } catch (err: any) {
    console.warn('[youtube] Could not resume persisted upload jobs:', err?.message || err);
  }
}

export function youtubeUploadProgressHandler(req: Request, res: Response) {
  const uploadId = String(req.params.uploadId || '');
  if (!isValidUploadId(uploadId)) return res.status(404).json({ progress: null });
  const job = loadJobFromDisk(uploadId);
  if (!job) return res.json({ progress: null });
  return res.json({ progress: jobSnapshot(job) });
}

export async function youtubeUploadFromRenderHandler(req: Request, res: Response) {
  const uploadId = String(req.params.uploadId || '');
  if (!isValidUploadId(uploadId)) {
    return res.status(404).json({ error: 'Upload session expired or was not found. Start the upload again.' });
  }
  if (!isYouTubeConfigured()) {
    return res.status(400).json({
      error:
        'YouTube is not configured. Add YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET to .env, then restart the Studio server.'
    });
  }

  // 1. Existing persistent job: re-attach (or restart a failed one) instead of
  //    starting over. This is what a refreshed browser / retry hits.
  const existing = loadJobFromDisk(uploadId);
  if (existing) {
    if (existing.status === 'done' && existing.result) {
      return res.json({
        success: true,
        uploadId,
        done: true,
        progress: jobSnapshot(existing),
        ...existing.result
      });
    }
    if (existing.status === 'error') {
      const fatalAuth =
        existing.errorCode === 'reauth_required' ||
        existing.errorCode === 'not_connected' ||
        existing.errorCode === 'not_configured';
      if (fatalAuth) {
        return res.status(401).json({
          error: existing.error || 'YouTube authorization failed.',
          code: existing.errorCode
        });
      }
      // Retry the same job (keeps whatever YouTube already committed).
      if (!fs.existsSync(existing.finalPath)) {
        return res.status(404).json({
          error: 'The rendered 1080p video is no longer on disk. Render it again, then upload.'
        });
      }
      existing.status = 'uploading';
      existing.error = undefined;
      existing.errorCode = undefined;
      existing.retrying = false;
      existing.attempts = 0;
      existing.updatedAt = Date.now();
      persistUploadJob(existing);
      launchUploadJob(existing);
    } else {
      launchUploadJob(existing);
    }
    return res.json({ success: true, started: true, uploadId, progress: jobSnapshot(existing) });
  }

  // 2. New job: consume the pending metadata handshake created by /upload/init.
  const pending = takePendingUpload(uploadId);
  if (!pending) {
    return res.status(404).json({ error: 'Upload session expired or was not found. Start the upload again.' });
  }
  const { metadata, thumbnail } = pending;
  const projectId = String(req.body?.projectId || '');
  const renderId = String(req.body?.renderId || '');
  const finalPath = resolveFinalRenderPath(projectId, renderId);
  if (!finalPath) {
    return res.status(404).json({
      error: 'The rendered 1080p video was not found on the Studio server. Render it again, then upload.'
    });
  }
  let total = 0;
  try {
    total = fs.statSync(finalPath).size;
  } catch {
    total = 0;
  }
  if (total <= 0) {
    return res.status(404).json({ error: 'The rendered 1080p video file is empty. Render it again.' });
  }

  const now = Date.now();
  const job: UploadJob = {
    uploadId,
    status: 'uploading',
    projectId,
    renderId,
    finalPath,
    total,
    loaded: 0,
    percent: 0,
    metadata,
    contentType: 'video/mp4',
    hasThumbnail: Boolean(thumbnail),
    thumbnailContentType: thumbnail?.contentType,
    uploadUrl: null,
    createdAt: now,
    updatedAt: now
  };
  if (thumbnail) {
    try {
      writeFileAtomic(jobThumbFile(uploadId), thumbnail.buffer);
    } catch (err: any) {
      job.hasThumbnail = false;
      console.warn('[youtube] Could not persist upload thumbnail:', err?.message || err);
    }
  }
  uploadJobs.set(uploadId, job);
  persistUploadJob(job);
  launchUploadJob(job);
  // Respond immediately: the upload runs in the background and survives this
  // browser tab (and a server restart); the client polls /progress.
  return res.json({ success: true, started: true, uploadId, progress: jobSnapshot(job) });
}
