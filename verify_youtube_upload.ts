/**
 * Direct YouTube upload + Channel Watermark default tests.
 *
 * Locks in:
 *   - OAuth authorization-code flow: auth URL params/scopes/state, one-time
 *     state, code exchange, token persistence, automatic refresh, revoke;
 *   - status reporting never leaks client secret / access / refresh tokens;
 *   - resumable upload sends snippet + status with privacyStatus 'unlisted'
 *     by default and streams the exact video bytes to Google's upload URL;
 *   - metadata handshake: /upload/init + /upload/:uploadId one-time session;
 *   - Express handlers end-to-end (status, oauth start/callback, init, upload);
 *   - Channel Watermark default text is "Manwah-Recap-Kun".
 *
 * Run: npx tsx verify_youtube_upload.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import {
  ALLOWED_PRIVACY,
  DEFAULT_REDIRECT_URI,
  GOOGLE_AUTH_ENDPOINT,
  GOOGLE_REVOKE_ENDPOINT,
  GOOGLE_TOKEN_ENDPOINT,
  YOUTUBE_CHANNELS_ENDPOINT,
  YOUTUBE_SCOPES,
  YOUTUBE_THUMBNAIL_ENDPOINT,
  YOUTUBE_UPLOAD_ENDPOINT,
  YouTubeError,
  buildAuthUrl,
  buildVideoResource,
  consumeOAuthState,
  createOAuthState,
  createPendingUpload,
  decodeThumbnailDataUrl,
  exchangeAuthorizationCode,
  fetchChannel,
  getValidAccessToken,
  getYouTubeConfig,
  getYouTubeStatus,
  isYouTubeConfigured,
  normalizeUploadMetadata,
  readStoredTokens,
  revokeStoredToken,
  setThumbnail,
  takePendingUpload,
  uploadVideo,
  writeStoredTokens,
  youtubeDisconnectHandler,
  youtubeOAuthCallbackHandler,
  youtubeOAuthStartHandler,
  youtubeStatusHandler,
  youtubeUploadHandler,
  youtubeUploadInitHandler
} from './src/server/youtubeUpload';
import {
  buildFallbackPackaging,
  buildPackagingPrompt,
  buildPackagingTimeline,
  formatTimestamp,
  normalizePackaging,
  pickBestTitle,
  sampleTimeline,
  sanitizeTimelinePayload
} from './src/utils/packaging';

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}`);
    throw err;
  }
}

const TEST_ENV = {
  YOUTUBE_CLIENT_ID: 'test-client-id.apps.googleusercontent.com',
  YOUTUBE_CLIENT_SECRET: 'test-client-secret',
  YOUTUBE_REDIRECT_URI: DEFAULT_REDIRECT_URI
} as NodeJS.ProcessEnv;
const TEST_CONFIG = getYouTubeConfig(TEST_ENV);
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-verify-'));
let fileCounter = 0;
function tempTokenFile(): string {
  fileCounter++;
  return path.join(TMP_DIR, `tokens-${fileCounter}.json`);
}

/** Reads a fetch RequestInit body (string, URLSearchParams, bytes or web stream). */
async function readInitBody(init: any): Promise<Buffer> {
  const body = init?.body;
  if (body == null) return Buffer.alloc(0);
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  throw new Error(`Unsupported body type in mock fetch: ${Object.prototype.toString.call(body)}`);
}

function headerValue(init: any, name: string): string | undefined {
  const headers = init?.headers;
  if (!headers) return undefined;
  if (typeof headers.get === 'function') return headers.get(name) ?? undefined;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return String(v);
  }
  return undefined;
}

function jsonResponse(body: any, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers }
  });
}

type GoogleCall = { url: string; init: any; body: Buffer };
function makeGoogleMock(router: (call: GoogleCall) => Response | Promise<Response>) {
  const calls: GoogleCall[] = [];
  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = typeof input === 'string' ? input : input?.url || String(input);
    const body = await readInitBody(init);
    const call = { url, init, body };
    calls.push(call);
    return router(call);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

async function expectYouTubeError(
  fn: () => Promise<unknown>,
  expected: { code: string; status: number; message?: RegExp }
): Promise<YouTubeError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof YouTubeError, `expected YouTubeError, got ${err}`);
    assert.equal(err.code, expected.code);
    assert.equal(err.status, expected.status);
    if (expected.message) assert.match(err.message, expected.message);
    return err;
  }
  throw new Error('expected the call to reject');
}

// ---------------------------------------------------------------------------
// Config & auth URL
// ---------------------------------------------------------------------------

await check('config: unconfigured by default, redirect URI falls back to localhost callback', () => {
  const empty = getYouTubeConfig({} as NodeJS.ProcessEnv);
  assert.equal(empty.clientId, '');
  assert.equal(empty.clientSecret, '');
  assert.equal(empty.redirectUri, 'http://localhost:5174/oauth2callback');
  assert.equal(isYouTubeConfigured({} as NodeJS.ProcessEnv), false);
  assert.equal(isYouTubeConfigured(TEST_ENV), true);
  const cfg = getYouTubeConfig({ ...TEST_ENV, YOUTUBE_CLIENT_ID: '  id  ', YOUTUBE_CLIENT_SECRET: ' sec ' } as NodeJS.ProcessEnv);
  assert.equal(cfg.clientId, 'id');
  assert.equal(cfg.clientSecret, 'sec');
});

await check('auth URL requests offline upload-only access with CSRF state', () => {
  const url = new URL(buildAuthUrl(TEST_CONFIG, 'state-123'));
  assert.equal(`${url.origin}${url.pathname}`, GOOGLE_AUTH_ENDPOINT);
  assert.equal(url.searchParams.get('client_id'), TEST_CONFIG.clientId);
  assert.equal(url.searchParams.get('redirect_uri'), DEFAULT_REDIRECT_URI);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.equal(url.searchParams.get('include_granted_scopes'), 'true');
  assert.equal(url.searchParams.get('state'), 'state-123');
  const scopes = (url.searchParams.get('scope') || '').split(' ');
  assert.deepEqual(scopes, YOUTUBE_SCOPES);
  assert.ok(scopes.includes('https://www.googleapis.com/auth/youtube.upload'));
  assert.ok(!scopes.includes('https://www.googleapis.com/auth/youtube')); // no broad write scope
  assert.ok(!url.toString().includes(TEST_CONFIG.clientSecret));
});

await check('oauth state is one-time and expires', () => {
  const state = createOAuthState(1000);
  assert.equal(consumeOAuthState(state, 1001), true);
  assert.equal(consumeOAuthState(state, 1001), false);
  const stale = createOAuthState(1000);
  assert.equal(consumeOAuthState(stale, 1000 + 11 * 60 * 1000), false);
  assert.equal(consumeOAuthState(''), false);
  assert.equal(consumeOAuthState(undefined), false);
});

// ---------------------------------------------------------------------------
// Token exchange / refresh / store
// ---------------------------------------------------------------------------

await check('authorization code exchange posts the right grant and persists tokens', async () => {
  const tokenFile = tempTokenFile();
  const { fetchImpl, calls } = makeGoogleMock(() =>
    jsonResponse({
      access_token: 'access-1',
      refresh_token: 'refresh-1',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: YOUTUBE_SCOPES.join(' ')
    })
  );
  const tokens = await exchangeAuthorizationCode('auth-code-1', TEST_CONFIG, { fetchImpl, tokenFile });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, GOOGLE_TOKEN_ENDPOINT);
  assert.equal(calls[0].init.method, 'POST');
  const params = new URLSearchParams(calls[0].body.toString('utf8'));
  assert.equal(params.get('code'), 'auth-code-1');
  assert.equal(params.get('client_id'), TEST_CONFIG.clientId);
  assert.equal(params.get('client_secret'), TEST_CONFIG.clientSecret);
  assert.equal(params.get('redirect_uri'), DEFAULT_REDIRECT_URI);
  assert.equal(params.get('grant_type'), 'authorization_code');
  assert.equal(tokens.access_token, 'access-1');
  assert.equal(tokens.refresh_token, 'refresh-1');
  assert.ok((tokens.expires_at || 0) > Date.now() + 3500 * 1000);

  const stored = readStoredTokens(tokenFile);
  assert.equal(stored?.access_token, 'access-1');
  assert.equal(stored?.refresh_token, 'refresh-1');
});

await check('failed token exchange surfaces a sanitized OAuth error', async () => {
  const tokenFile = tempTokenFile();
  const { fetchImpl } = makeGoogleMock(() =>
    jsonResponse({ error: 'redirect_uri_mismatch', error_description: 'Bad Request' }, 400)
  );
  await expectYouTubeError(
    () => exchangeAuthorizationCode('bad', TEST_CONFIG, { fetchImpl, tokenFile }),
    { code: 'oauth_failed', status: 401, message: /redirect_uri_mismatch/ }
  );
  assert.equal(readStoredTokens(tokenFile), null);
});

await check('valid access token is reused without calling Google', async () => {
  const tokenFile = tempTokenFile();
  writeStoredTokens(
    { access_token: 'fresh', refresh_token: 'r', expires_at: Date.now() + 3600 * 1000 },
    tokenFile
  );
  const { fetchImpl, calls } = makeGoogleMock(() => {
    throw new Error('should not be called');
  });
  const { accessToken } = await getValidAccessToken(TEST_CONFIG, { fetchImpl, tokenFile });
  assert.equal(accessToken, 'fresh');
  assert.equal(calls.length, 0);
});

await check('expired access token is refreshed with the stored refresh token', async () => {
  const tokenFile = tempTokenFile();
  writeStoredTokens(
    { access_token: 'old', refresh_token: 'refresh-keep', expires_at: Date.now() - 1000, channel: { id: 'UC1', title: 'Chan' } },
    tokenFile
  );
  const { fetchImpl, calls } = makeGoogleMock(() => jsonResponse({ access_token: 'new-token', expires_in: 3600 }));
  const { accessToken } = await getValidAccessToken(TEST_CONFIG, { fetchImpl, tokenFile });
  assert.equal(accessToken, 'new-token');
  assert.equal(calls.length, 1);
  const params = new URLSearchParams(calls[0].body.toString('utf8'));
  assert.equal(params.get('grant_type'), 'refresh_token');
  assert.equal(params.get('refresh_token'), 'refresh-keep');
  assert.equal(params.get('client_id'), TEST_CONFIG.clientId);
  assert.equal(params.get('client_secret'), TEST_CONFIG.clientSecret);
  const stored = readStoredTokens(tokenFile);
  assert.equal(stored?.access_token, 'new-token');
  assert.equal(stored?.refresh_token, 'refresh-keep');
  assert.deepEqual(stored?.channel, { id: 'UC1', title: 'Chan' });
});

await check('missing tokens -> not_connected 401; expired without refresh -> reauth_required', async () => {
  await expectYouTubeError(() => getValidAccessToken(TEST_CONFIG, { tokenFile: tempTokenFile() }), {
    code: 'not_connected',
    status: 401
  });
  const tokenFile = tempTokenFile();
  writeStoredTokens({ access_token: 'old', expires_at: Date.now() - 1000 }, tokenFile);
  await expectYouTubeError(() => getValidAccessToken(TEST_CONFIG, { tokenFile }), {
    code: 'reauth_required',
    status: 401
  });
});

await check('revoked refresh token (invalid_grant) maps to reauth_required', async () => {
  const tokenFile = tempTokenFile();
  writeStoredTokens({ access_token: 'old', refresh_token: 'revoked', expires_at: Date.now() - 1000 }, tokenFile);
  const { fetchImpl } = makeGoogleMock(() => jsonResponse({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400));
  await expectYouTubeError(() => getValidAccessToken(TEST_CONFIG, { fetchImpl, tokenFile }), {
    code: 'reauth_required',
    status: 401,
    message: /expired or was revoked/i
  });
});

await check('network failure during token refresh returns oauth_failed 502', async () => {
  const tokenFile = tempTokenFile();
  writeStoredTokens({ refresh_token: 'r' }, tokenFile);
  const { fetchImpl } = makeGoogleMock(() => {
    throw new Error('ECONNREFUSED');
  });
  await expectYouTubeError(() => getValidAccessToken(TEST_CONFIG, { fetchImpl, tokenFile }), {
    code: 'oauth_failed',
    status: 502
  });
});

await check('fetchChannel reads the authorized channel and 401 maps to reauth_required', async () => {
  const { fetchImpl, calls } = makeGoogleMock(() =>
    jsonResponse({ items: [{ id: 'UC123', snippet: { title: 'Manwah Recap Channel' } }] })
  );
  const channel = await fetchChannel('tok', fetchImpl);
  assert.deepEqual(channel, { id: 'UC123', title: 'Manwah Recap Channel' });
  assert.ok(calls[0].url.startsWith(`${YOUTUBE_CHANNELS_ENDPOINT}?`));
  assert.match(calls[0].url, /mine=true/);
  assert.equal(headerValue(calls[0].init, 'Authorization'), 'Bearer tok');

  const unauthorized = makeGoogleMock(() => jsonResponse({ error: { message: 'Unauthorized' } }, 401));
  await expectYouTubeError(() => fetchChannel('bad', unauthorized.fetchImpl), {
    code: 'reauth_required',
    status: 401
  });
});

await check('status reports connection + channel and never exposes secrets or tokens', async () => {
  const unconfigured = await getYouTubeStatus({ env: {} as NodeJS.ProcessEnv, tokenFile: tempTokenFile() });
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.connected, false);

  const noToken = await getYouTubeStatus({ env: TEST_ENV, tokenFile: tempTokenFile() });
  assert.equal(noToken.configured, true);
  assert.equal(noToken.connected, false);

  const tokenFile = tempTokenFile();
  writeStoredTokens(
    { access_token: 'access-secret', refresh_token: 'refresh-secret', expires_at: Date.now() + 3600 * 1000 },
    tokenFile
  );
  const { fetchImpl } = makeGoogleMock(() =>
    jsonResponse({ items: [{ id: 'UC9', snippet: { title: 'My Recap Channel' } }] })
  );
  const status = await getYouTubeStatus({ env: TEST_ENV, fetchImpl, tokenFile });
  assert.equal(status.configured, true);
  assert.equal(status.connected, true);
  assert.equal(status.channelTitle, 'My Recap Channel');
  assert.equal(status.channelId, 'UC9');
  assert.equal(status.redirectUri, DEFAULT_REDIRECT_URI);
  const serialized = JSON.stringify(status);
  assert.ok(!serialized.includes('access-secret'));
  assert.ok(!serialized.includes('refresh-secret'));
  assert.ok(!serialized.includes(TEST_CONFIG.clientSecret));
  assert.ok(!serialized.includes(TEST_CONFIG.clientId));
});

await check('disconnect revokes the token remotely and deletes the local store', async () => {
  const tokenFile = tempTokenFile();
  writeStoredTokens({ refresh_token: 'refresh-revoke', access_token: 'a' }, tokenFile);
  const { fetchImpl, calls } = makeGoogleMock(() => jsonResponse({}));
  await revokeStoredToken({ fetchImpl, tokenFile });
  assert.equal(readStoredTokens(tokenFile), null);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.startsWith(`${GOOGLE_REVOKE_ENDPOINT}?token=`));
  assert.match(calls[0].url, /refresh-revoke/);
  assert.equal(calls[0].init.method, 'POST');
});

// ---------------------------------------------------------------------------
// Metadata & upload
// ---------------------------------------------------------------------------

await check('metadata defaults to unlisted and sanitizes title/description/tags/privacy', () => {
  const def = normalizeUploadMetadata({ title: '  My Recap  ' });
  assert.equal(def.title, 'My Recap');
  assert.equal(def.privacyStatus, 'unlisted');
  assert.deepEqual(def.tags, []);
  assert.equal(normalizeUploadMetadata({}).title, 'Manga Recap');
  assert.equal(normalizeUploadMetadata({ title: 'x'.repeat(200) }).title.length, 100);
  assert.equal(normalizeUploadMetadata({ description: 'd'.repeat(6000) }).description.length, 5000);
  assert.equal(normalizeUploadMetadata({ privacyStatus: 'PUBLIC' }).privacyStatus, 'public');
  assert.equal(normalizeUploadMetadata({ privacyStatus: 'private' }).privacyStatus, 'private');
  assert.equal(normalizeUploadMetadata({ privacyStatus: 'secret-unlisted-link' }).privacyStatus, 'unlisted');
  assert.deepEqual(normalizeUploadMetadata({ tags: ' a , b ,, c ' }).tags, ['a', 'b', 'c']);
  assert.deepEqual(normalizeUploadMetadata({ tags: ['a', 'b'] }).tags, ['a', 'b']);
  assert.equal(normalizeUploadMetadata({ tags: Array.from({ length: 50 }, (_, i) => `t${i}`) }).tags.length, 30);
  assert.deepEqual([...ALLOWED_PRIVACY], ['unlisted', 'private', 'public']);

  const resource = buildVideoResource(def);
  assert.equal(resource.status.privacyStatus, 'unlisted');
  assert.equal(resource.status.selfDeclaredMadeForKids, false);
  assert.equal(resource.snippet.categoryId, '24');
  assert.equal(resource.snippet.title, 'My Recap');
});

await check('uploadVideo creates a resumable session and PUTs the exact video bytes', async () => {
  const video = Buffer.alloc(64 * 1024 + 17);
  for (let i = 0; i < video.length; i++) video[i] = (i * 31) & 0xff;
  const uploadUrl = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=session-1';
  const { fetchImpl, calls } = makeGoogleMock((call) => {
    if (call.url.startsWith(YOUTUBE_UPLOAD_ENDPOINT) && call.init.method === 'POST') {
      return jsonResponse({}, 200, { Location: uploadUrl });
    }
    if (call.url === uploadUrl && call.init.method === 'PUT') {
      return jsonResponse(
        {
          id: 'vid123',
          snippet: { title: 'Recap Title' },
          status: { privacyStatus: 'unlisted' }
        },
        200
      );
    }
    throw new Error(`unexpected call ${call.init.method} ${call.url}`);
  });

  const metadata = normalizeUploadMetadata({
    title: 'Recap Title',
    description: 'Desc',
    tags: ['manga', 'recap']
  });
  const result = await uploadVideo({
    accessToken: 'token-abc',
    metadata,
    video: new Uint8Array(video),
    videoLength: video.length,
    contentType: 'video/mp4',
    fetchImpl
  });

  assert.equal(calls.length, 2);
  const [initCall, putCall] = calls;

  assert.ok(initCall.url.startsWith(`${YOUTUBE_UPLOAD_ENDPOINT}?`));
  const initUrl = new URL(initCall.url);
  assert.equal(initUrl.searchParams.get('uploadType'), 'resumable');
  assert.equal(initUrl.searchParams.get('part'), 'snippet,status');
  assert.equal(headerValue(initCall.init, 'Authorization'), 'Bearer token-abc');
  assert.equal(headerValue(initCall.init, 'X-Upload-Content-Type'), 'video/mp4');
  assert.equal(headerValue(initCall.init, 'X-Upload-Content-Length'), String(video.length));
  const sentMeta = JSON.parse(initCall.body.toString('utf8'));
  assert.equal(sentMeta.status.privacyStatus, 'unlisted');
  assert.equal(sentMeta.status.selfDeclaredMadeForKids, false);
  assert.equal(sentMeta.snippet.title, 'Recap Title');
  assert.equal(sentMeta.snippet.description, 'Desc');
  assert.deepEqual(sentMeta.snippet.tags, ['manga', 'recap']);
  assert.equal(sentMeta.snippet.categoryId, '24');

  assert.equal(putCall.url, uploadUrl);
  assert.equal(putCall.init.method, 'PUT');
  assert.equal(headerValue(putCall.init, 'Authorization'), 'Bearer token-abc');
  assert.equal(headerValue(putCall.init, 'Content-Type'), 'video/mp4');
  assert.equal(headerValue(putCall.init, 'Content-Length'), String(video.length));
  assert.equal(putCall.body.length, video.length);
  assert.ok(putCall.body.equals(video), 'uploaded bytes must match the rendered video exactly');

  assert.deepEqual(result, {
    videoId: 'vid123',
    url: 'https://youtu.be/vid123',
    watchUrl: 'https://www.youtube.com/watch?v=vid123',
    privacyStatus: 'unlisted',
    title: 'Recap Title'
  });
});

await check('uploadVideo tolerates a missing Location header and expired auth', async () => {
  const metadata = normalizeUploadMetadata({ title: 'T' });
  const noLocation = makeGoogleMock(() => jsonResponse({}, 200));
  await expectYouTubeError(
    () => uploadVideo({ accessToken: 'tok', metadata, video: Buffer.from('abc'), fetchImpl: noLocation.fetchImpl }),
    { code: 'api_error', status: 502, message: /resumable upload URL/i }
  );

  const unauthorized = makeGoogleMock(() => jsonResponse({ error: { message: 'Invalid Credentials' } }, 401));
  const err = await expectYouTubeError(
    () => uploadVideo({ accessToken: 'secret-token-value', metadata, video: Buffer.from('abc'), fetchImpl: unauthorized.fetchImpl }),
    { code: 'reauth_required', status: 401, message: /Invalid Credentials/ }
  );
  assert.ok(!err.message.includes('secret-token-value'), 'error must not echo the access token');

  const rejectedPut = makeGoogleMock((call) => {
    if (call.init.method === 'POST') {
      return jsonResponse({}, 200, { Location: 'https://upload.example/session' });
    }
    return jsonResponse({ error: { message: 'quotaExceeded: upload limit reached' } }, 400);
  });
  await expectYouTubeError(
    () => uploadVideo({ accessToken: 'tok', metadata, video: Buffer.from('abc'), fetchImpl: rejectedPut.fetchImpl }),
    { code: 'api_error', status: 400, message: /quotaExceeded/ }
  );

  await expectYouTubeError(
    () => uploadVideo({ accessToken: '', metadata, video: Buffer.from('abc'), fetchImpl: noLocation.fetchImpl }),
    { code: 'not_connected', status: 401 }
  );
});

await check('pending upload sessions are one-time and expire (metadata + thumbnail)', () => {
  const meta = normalizeUploadMetadata({ title: 'Once' });
  const thumb = decodeThumbnailDataUrl(`data:image/png;base64,${Buffer.from('thumb-bytes').toString('base64')}`);
  assert.ok(thumb);
  const id = createPendingUpload(meta, { thumbnail: thumb, now: 1000 });
  const taken = takePendingUpload(id, 1001);
  assert.equal(taken?.metadata.title, 'Once');
  assert.equal(taken?.thumbnail?.contentType, 'image/png');
  assert.equal(taken?.thumbnail?.buffer.toString(), 'thumb-bytes');
  assert.equal(takePendingUpload(id, 1002), null);
  const expired = createPendingUpload(meta, { now: 1000 });
  assert.equal(takePendingUpload(expired, 1000 + 31 * 60 * 1000), null);
  const noThumb = createPendingUpload(meta, { now: 1000 });
  const takenNoThumb = takePendingUpload(noThumb, 1001);
  assert.equal(takenNoThumb?.thumbnail, null);
});

await check('decodeThumbnailDataUrl accepts JPEG/PNG/WebP <= 2 MB and rejects junk', () => {
  const bytes = Buffer.from([1, 2, 3, 4, 5]);
  for (const [mime, expected] of [
    ['image/png', 'image/png'],
    ['image/jpeg', 'image/jpeg'],
    ['image/jpg', 'image/jpeg'],
    ['image/webp', 'image/webp']
  ] as const) {
    const thumb = decodeThumbnailDataUrl(`data:${mime};base64,${bytes.toString('base64')}`);
    assert.equal(thumb?.contentType, expected);
    assert.ok(thumb?.buffer.equals(bytes));
  }
  assert.equal(decodeThumbnailDataUrl(undefined), null);
  assert.equal(decodeThumbnailDataUrl(''), null);
  for (const bad of [
    'https://example.com/thumb.png',
    'data:image/gif;base64,AAAA',
    'data:text/plain;base64,AAAA',
    'data:image/png;base64,',
    123
  ]) {
    assert.throws(() => decodeThumbnailDataUrl(bad), (err: any) => err instanceof YouTubeError && err.status === 400);
  }
  const oversize = `data:image/png;base64,${Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64')}`;
  assert.throws(
    () => decodeThumbnailDataUrl(oversize),
    (err: any) => err instanceof YouTubeError && err.status === 400 && /2 MB/.test(err.message)
  );
});

await check('uploadVideo sets the thumbnail after upload; a thumbnail rejection is non-fatal', async () => {
  const video = Buffer.from('video-bytes');
  const uploadUrl = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=s-thumb';
  const thumbBytes = Buffer.from('fake-jpeg-thumbnail');
  const makeRouter = (thumbResponse: Response): ((call: GoogleCall) => Response) => (call) => {
    if (call.url.startsWith(YOUTUBE_UPLOAD_ENDPOINT) && call.init.method === 'POST') {
      return jsonResponse({}, 200, { Location: uploadUrl });
    }
    if (call.url === uploadUrl && call.init.method === 'PUT') {
      return jsonResponse({ id: 'vidThumb', snippet: { title: 'T' }, status: { privacyStatus: 'unlisted' } });
    }
    if (call.url.startsWith(`${YOUTUBE_THUMBNAIL_ENDPOINT}?`)) return thumbResponse;
    throw new Error(`unexpected call ${call.init.method} ${call.url}`);
  };

  const metadata = normalizeUploadMetadata({ title: 'T' });
  const thumbnail = { buffer: thumbBytes, contentType: 'image/jpeg' };

  const ok = makeGoogleMock(makeRouter(jsonResponse({ items: [{ default: { url: 'https://i.ytimg.com/x.jpg' } }] })));
  const result = await uploadVideo({ accessToken: 'tok', metadata, video, fetchImpl: ok.fetchImpl, thumbnail });
  assert.equal(result.videoId, 'vidThumb');
  assert.equal(result.thumbnailSet, true);
  assert.equal(result.thumbnailWarning, undefined);
  assert.equal(ok.calls.length, 3, 'init + PUT + thumbnails.set');
  const thumbCall = ok.calls[2];
  assert.ok(thumbCall.url.startsWith(`${YOUTUBE_THUMBNAIL_ENDPOINT}?`));
  assert.equal(new URL(thumbCall.url).searchParams.get('videoId'), 'vidThumb');
  assert.equal(headerValue(thumbCall.init, 'Authorization'), 'Bearer tok');
  assert.equal(headerValue(thumbCall.init, 'Content-Type'), 'image/jpeg');
  assert.equal(headerValue(thumbCall.init, 'Content-Length'), String(thumbBytes.length));
  assert.ok(thumbCall.body.equals(thumbBytes), 'thumbnail bytes must be sent unchanged');

  const fail = makeGoogleMock(
    makeRouter(jsonResponse({ error: { message: 'The authenticated user doesn\'t have a channel or the channel is not verified.' } }, 403))
  );
  const failed = await uploadVideo({ accessToken: 'tok', metadata, video, fetchImpl: fail.fetchImpl, thumbnail });
  assert.equal(failed.videoId, 'vidThumb');
  assert.equal(failed.thumbnailSet, false);
  assert.match(failed.thumbnailWarning || '', /thumbnail/i);
  assert.match(failed.thumbnailWarning || '', /verified/);

  // Without a thumbnail, thumbnails.set is never called.
  const none = makeGoogleMock(makeRouter(jsonResponse({}, 200)));
  const plain = await uploadVideo({ accessToken: 'tok', metadata, video, fetchImpl: none.fetchImpl });
  assert.equal(none.calls.length, 2);
  assert.equal(plain.thumbnailSet, undefined);

  // Direct setThumbnail failure surfaces a YouTubeError.
  const direct = makeGoogleMock(() => jsonResponse({ error: { message: 'forbidden' } }, 403));
  await expectYouTubeError(() => setThumbnail('tok', 'v1', thumbnail, direct.fetchImpl), {
    code: 'api_error',
    status: 403,
    message: /rejected the thumbnail/i
  });
});

// ---------------------------------------------------------------------------
// Express handlers end-to-end against a mocked Google
// ---------------------------------------------------------------------------

await check('HTTP handlers: status, oauth start -> callback, init -> streamed upload', async () => {
  const prevEnv = { ...process.env };
  const tokenFile = tempTokenFile();
  Object.assign(process.env, TEST_ENV, { YOUTUBE_TOKEN_FILE: tokenFile });

  const originalFetch = globalThis.fetch;
  const googleCalls: GoogleCall[] = [];
  const videoBytes = Buffer.alloc(256 * 1024 + 7);
  for (let i = 0; i < videoBytes.length; i++) videoBytes[i] = (i * 17 + 3) & 0xff;
  let uploadUrlSeen: string | null = null;

  const googleRouter = async (call: GoogleCall): Promise<Response> => {
    if (call.url === GOOGLE_TOKEN_ENDPOINT) {
      const params = new URLSearchParams(call.body.toString('utf8'));
      if (params.get('grant_type') === 'authorization_code') {
        assert.equal(params.get('code'), 'http-code-1');
        return jsonResponse({
          access_token: 'http-access-1',
          refresh_token: 'http-refresh-1',
          expires_in: 3600,
          token_type: 'Bearer',
          scope: YOUTUBE_SCOPES.join(' ')
        });
      }
      throw new Error('unexpected token grant');
    }
    if (call.url.startsWith(`${YOUTUBE_CHANNELS_ENDPOINT}?`)) {
      return jsonResponse({ items: [{ id: 'UC-HTTP', snippet: { title: 'HTTP Channel' } }] });
    }
    if (call.url.startsWith(`${YOUTUBE_UPLOAD_ENDPOINT}?`) && call.init.method === 'POST') {
      uploadUrlSeen = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=http-session';
      return jsonResponse({}, 200, { Location: uploadUrlSeen });
    }
    if (uploadUrlSeen && call.url === uploadUrlSeen && call.init.method === 'PUT') {
      return jsonResponse({ id: 'httpVideo99', status: { privacyStatus: 'unlisted' }, snippet: { title: 'Streamed Recap' } });
    }
    if (call.url.startsWith(`${YOUTUBE_THUMBNAIL_ENDPOINT}?`)) {
      return jsonResponse({ items: [{ default: { url: 'https://i.ytimg.com/vi/httpVideo99/maxresdefault.jpg' } }] });
    }
    throw new Error(`unexpected Google call ${call.init.method} ${call.url}`);
  };

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input?.url || String(input);
    if (url.startsWith('http://127.0.0.1:')) return originalFetch(input, init);
    const body = await readInitBody(init);
    const call = { url, init: init || {}, body };
    googleCalls.push(call);
    return googleRouter(call);
  }) as typeof fetch;

  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.get('/api/youtube/status', youtubeStatusHandler);
  app.get('/api/youtube/oauth/start', youtubeOAuthStartHandler);
  app.get('/oauth2callback', youtubeOAuthCallbackHandler);
  app.get('/api/youtube/oauth/callback', youtubeOAuthCallbackHandler);
  app.post('/api/youtube/disconnect', youtubeDisconnectHandler);
  app.post('/api/youtube/upload/init', youtubeUploadInitHandler);
  app.post('/api/youtube/upload/:uploadId', youtubeUploadHandler);

  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const port = (server.address() as any).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Not connected yet (configured, no token file).
    let res = await fetch(`${base}/api/youtube/status`);
    let data: any = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.configured, true);
    assert.equal(data.connected, false);
    const statusText = JSON.stringify(data);
    assert.ok(!statusText.includes(TEST_CONFIG.clientSecret));
    assert.ok(!statusText.includes(TEST_CONFIG.clientId));

    // 2. Upload before connecting -> init works but upload is rejected with 401.
    res = await fetch(`${base}/api/youtube/upload/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Nope' })
    });
    data = await res.json();
    assert.equal(res.status, 200);
    assert.ok(typeof data.uploadId === 'string' && data.uploadId.length >= 16);
    res = await fetch(`${base}/api/youtube/upload/${data.uploadId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'video/mp4' },
      body: videoBytes
    });
    data = await res.json();
    assert.equal(res.status, 401);
    assert.equal(data.code, 'not_connected');
    assert.match(data.error, /not connected/i);

    // 3. OAuth start -> Google consent redirect with state.
    res = await fetch(`${base}/api/youtube/oauth/start`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    const startLocation = res.headers.get('location') || '';
    const startUrl = new URL(startLocation);
    assert.equal(`${startUrl.origin}${startUrl.pathname}`, GOOGLE_AUTH_ENDPOINT);
    assert.equal(startUrl.searchParams.get('client_id'), TEST_CONFIG.clientId);
    assert.equal(startUrl.searchParams.get('redirect_uri'), DEFAULT_REDIRECT_URI);
    assert.equal(startUrl.searchParams.get('access_type'), 'offline');
    assert.ok((startUrl.searchParams.get('scope') || '').includes('youtube.upload'));
    const state = startUrl.searchParams.get('state') || '';
    assert.ok(state.length >= 32);

    // 4. Callback with a forged state is rejected (no token exchange happens).
    res = await fetch(`${base}/oauth2callback?code=http-code-1&state=forged`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location') || '', /^\/\?youtube=error/);
    assert.equal(readStoredTokens(tokenFile), null);

    // 5. Callback with the real state exchanges the code, stores tokens, redirects to the Studio.
    res = await fetch(`${base}/oauth2callback?code=http-code-1&state=${state}`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/?youtube=connected');
    const stored = readStoredTokens(tokenFile);
    assert.equal(stored?.refresh_token, 'http-refresh-1');
    assert.equal(stored?.access_token, 'http-access-1');
    assert.deepEqual(stored?.channel, { id: 'UC-HTTP', title: 'HTTP Channel' });
    assert.ok(!fs.readFileSync(tokenFile, 'utf8').includes(TEST_CONFIG.clientSecret), 'client secret must never be written to the token file');

    // 6. Replaying the same state fails.
    res = await fetch(`${base}/oauth2callback?code=http-code-1&state=${state}`, { redirect: 'manual' });
    assert.match(res.headers.get('location') || '', /^\/\?youtube=error/);

    // 7. Status now reports the connected channel.
    res = await fetch(`${base}/api/youtube/status`);
    data = await res.json();
    assert.equal(data.connected, true);
    assert.equal(data.channelTitle, 'HTTP Channel');
    assert.equal(data.channelId, 'UC-HTTP');

    // 8a. A bad thumbnail data URL is rejected at init with 400 (nothing queued).
    res = await fetch(`${base}/api/youtube/upload/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Bad Thumb', thumbnailDataUrl: 'https://example.com/not-a-data-url.png' })
    });
    data = await res.json();
    assert.equal(res.status, 400);
    assert.equal(data.code, 'invalid_request');
    assert.match(data.error, /thumbnail/i);

    // 8b. Init + raw streamed upload + thumbnail attached to the same upload.
    const httpThumb = Buffer.from('http-thumb-jpeg-bytes-123');
    res = await fetch(`${base}/api/youtube/upload/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Streamed Recap',
        description: 'Chapter 1 recap',
        tags: 'manhwa, recap',
        privacyStatus: 'unlisted',
        thumbnailDataUrl: `data:image/jpeg;base64,${httpThumb.toString('base64')}`
      })
    });
    data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.metadata.privacyStatus, 'unlisted');
    assert.equal(data.thumbnail, true);
    const uploadId = data.uploadId;

    res = await fetch(`${base}/api/youtube/upload/${uploadId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'video/mp4' },
      body: videoBytes
    });
    data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    assert.equal(data.success, true);
    assert.equal(data.videoId, 'httpVideo99');
    assert.equal(data.url, 'https://youtu.be/httpVideo99');
    assert.equal(data.privacyStatus, 'unlisted');
    assert.equal(data.thumbnailSet, true);
    const thumbCall = googleCalls.find((c) => c.url.startsWith(`${YOUTUBE_THUMBNAIL_ENDPOINT}?`));
    assert.ok(thumbCall, 'expected thumbnails.set to be called');
    assert.equal(new URL(thumbCall!.url).searchParams.get('videoId'), 'httpVideo99');
    assert.equal(headerValue(thumbCall!.init, 'Authorization'), 'Bearer http-access-1');
    assert.equal(headerValue(thumbCall!.init, 'Content-Type'), 'image/jpeg');
    assert.ok(thumbCall!.body.equals(httpThumb), 'thumbnail bytes must reach Google intact');

    // The streamed bytes arrived at Google's resumable session intact.
    const putCall = googleCalls.find((c) => c.init.method === 'PUT');
    assert.ok(putCall, 'expected a PUT to the resumable upload URL');
    assert.equal(putCall!.url, uploadUrlSeen);
    assert.equal(putCall!.body.length, videoBytes.length);
    assert.ok(putCall!.body.equals(videoBytes), 'proxied upload bytes must match the rendered file');
    assert.equal(headerValue(putCall!.init, 'Authorization'), 'Bearer http-access-1');
    const initCall = googleCalls.find((c) => c.url.startsWith(`${YOUTUBE_UPLOAD_ENDPOINT}?`));
    const initBody = JSON.parse(initCall!.body.toString('utf8'));
    assert.equal(initBody.status.privacyStatus, 'unlisted');
    assert.equal(initBody.snippet.title, 'Streamed Recap');
    assert.deepEqual(initBody.snippet.tags, ['manhwa', 'recap']);
    assert.equal(headerValue(initCall!.init, 'X-Upload-Content-Length'), String(videoBytes.length));

    // 9. The upload id is one-time.
    res = await fetch(`${base}/api/youtube/upload/${uploadId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'video/mp4' },
      body: videoBytes
    });
    data = await res.json();
    assert.equal(res.status, 404);
    assert.match(data.error, /expired/i);

    // 10. Empty body is rejected without calling Google.
    res = await fetch(`${base}/api/youtube/upload/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Empty' })
    });
    data = await res.json();
    const before = googleCalls.length;
    res = await fetch(`${base}/api/youtube/upload/${data.uploadId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'video/mp4', 'Content-Length': '0' },
      body: ''
    });
    data = await res.json();
    assert.equal(googleCalls.length, before, 'empty upload must not call Google');
    assert.ok([400, 404].includes(res.status));

    // 11. Disconnect clears the local token.
    res = await fetch(`${base}/api/youtube/disconnect`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.equal(readStoredTokens(tokenFile), null);
    res = await fetch(`${base}/api/youtube/status`);
    data = await res.json();
    assert.equal(data.connected, false);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const key of Object.keys(process.env)) {
      if (!(key in prevEnv)) delete process.env[key];
    }
    Object.assign(process.env, prevEnv);
  }
});

await check('unconfigured server: status/init explain what is missing and oauth start returns 400', async () => {
  const prevEnv = { ...process.env };
  delete process.env.YOUTUBE_CLIENT_ID;
  delete process.env.YOUTUBE_CLIENT_SECRET;
  delete process.env.YOUTUBE_REDIRECT_URI;
  delete process.env.YOUTUBE_TOKEN_FILE;
  const app = express();
  app.use(express.json());
  app.get('/api/youtube/status', youtubeStatusHandler);
  app.get('/api/youtube/oauth/start', youtubeOAuthStartHandler);
  app.post('/api/youtube/upload/init', youtubeUploadInitHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    let res = await fetch(`${base}/api/youtube/status`);
    let data: any = await res.json();
    assert.equal(data.configured, false);
    assert.equal(data.connected, false);
    assert.equal(data.redirectUri, DEFAULT_REDIRECT_URI);

    res = await fetch(`${base}/api/youtube/oauth/start`, { redirect: 'manual' });
    data = await res.json();
    assert.equal(res.status, 400);
    assert.match(data.error, /YOUTUBE_CLIENT_ID/);

    res = await fetch(`${base}/api/youtube/upload/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Blocked' })
    });
    data = await res.json();
    assert.equal(res.status, 400);
    assert.match(data.error, /not configured/i);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const key of Object.keys(process.env)) {
      if (!(key in prevEnv)) delete process.env[key];
    }
    Object.assign(process.env, prevEnv);
  }
});

// ---------------------------------------------------------------------------
// Channel Watermark default text
// ---------------------------------------------------------------------------

await check('Channel Watermark default text is Manwah-Recap-Kun in every project factory', () => {
  const root = process.cwd();
  const files = [
    'src/utils/projectStorage.ts',
    'src/utils/sampleProject.ts',
    'src/server/agentValidation.ts'
  ];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(src.includes("'Manwah-Recap-Kun'"), `${rel} must default watermarkText to 'Manwah-Recap-Kun'`);
    assert.ok(!/watermarkText\s*:\s*'MANGA RECAPS'/.test(src), `${rel} still defaults to the old 'MANGA RECAPS'`);
  }
  // Existing projects still on the old shipped default are migrated on load;
  // the on/off toggle remains untouched (watermark stays opt-in).
  const storageSrc = fs.readFileSync(path.join(root, 'src/utils/projectStorage.ts'), 'utf8');
  assert.ok(storageSrc.includes('applyProjectMigrations'));
  assert.match(storageSrc, /watermarkText === LEGACY_WATERMARK_TEXT/);
  assert.match(storageSrc, /watermarkEnabled:\s*false/);
  // Renderer draws the watermark top-right when enabled.
  const rendererSrc = fs.readFileSync(path.join(root, 'src/utils/videoRenderer.ts'), 'utf8');
  assert.match(rendererSrc, /projectSettings\.watermarkEnabled && projectSettings\.watermarkText/);
  assert.match(rendererSrc, /textAlign = 'right'/);
  assert.match(rendererSrc, /fillText\(projectSettings\.watermarkText, canvasWidth - 36, 48\)/);
  // Studio UI exposes the toggle + text field under "Channel Watermark".
  const drawerSrc = fs.readFileSync(path.join(root, 'src/components/GlobalSettingsDrawer.tsx'), 'utf8');
  assert.ok(drawerSrc.includes('Channel Watermark'));
  assert.ok(drawerSrc.includes('Branded text watermark in top corner'));
  assert.ok(drawerSrc.includes('Watermark Text'));
});

await check('Studio upload UI uses the real OAuth pipeline and keeps Unlisted as default', () => {
  const root = process.cwd();
  const step5 = fs.readFileSync(path.join(root, 'src/components/steps/Step5Export.tsx'), 'utf8');
  assert.ok(!step5.includes('demo_token_or_client_session'), 'Step 5 must not send a demo token');
  assert.ok(step5.includes("useState<UploadPrivacy>('unlisted')"));
  assert.ok(step5.includes('/api/youtube/status'));
  assert.ok(step5.includes('/api/youtube/oauth/start'));
  assert.ok(step5.includes('/api/youtube/upload/init'));
  assert.ok(step5.includes('Connect YouTube'));
  assert.ok(step5.includes('Open on YouTube'));
  const packaging = fs.readFileSync(path.join(root, 'src/components/PackagingModal.tsx'), 'utf8');
  assert.ok(!packaging.includes('demo_token_or_client_session'), 'PackagingModal must not send a demo token');
  const router = fs.readFileSync(path.join(root, 'src/server/apiRouter.ts'), 'utf8');
  assert.ok(router.includes("apiRouter.get('/youtube/status'"));
  assert.ok(router.includes("apiRouter.get('/youtube/oauth/start'"));
  assert.ok(router.includes("apiRouter.post('/youtube/upload/init'"));
  assert.ok(router.includes("apiRouter.post('/youtube/upload/:uploadId'"));
  assert.ok(!router.includes("accessToken, title, description"), 'legacy client-supplied accessToken endpoint must be gone');
  const server = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');
  assert.ok(server.includes('youtubeOAuthCallbackHandler'));
  assert.ok(server.includes('oauth2callback'));
});

// ---------------------------------------------------------------------------
// AI YouTube packaging (grounded viral titles / description / tags + thumbnail)
// ---------------------------------------------------------------------------

await check('packaging prompt is grounded in the real script, timeline and rules', () => {
  const input = {
    seriesTitle: 'The Sword King Returns',
    chapterTitle: 'Chapter 47',
    scenesSummary: 'S01: Kang Min-ho wakes in the ruined throne room. S02: The chancellor orders the guards to seize him. ' + 'x'.repeat(7000),
    timeline: [
      { seconds: 0, narration: 'Kang Min-ho wakes in the ruined throne room.' },
      { seconds: 12.4, narration: 'The chancellor orders the guards to seize him.' },
      { seconds: 130, narration: 'The old sword wakes in his hand.' }
    ],
    durationSeconds: 142.6,
    avoidTitles: ['Old Title That Must Not Repeat']
  };
  const prompt = buildPackagingPrompt(input);
  assert.ok(prompt.includes('The Sword King Returns'));
  assert.ok(prompt.includes('Chapter 47'));
  assert.ok(prompt.includes('VIDEO LENGTH: 02:23'), 'video length rounded + formatted as mm:ss');
  assert.ok(prompt.includes('[00:00] Kang Min-ho wakes in the ruined throne room.'));
  assert.ok(prompt.includes('[00:12] The chancellor orders the guards to seize him.'));
  assert.ok(prompt.includes('[02:10] The old sword wakes in his hand.'));
  assert.ok(prompt.includes('Old Title That Must Not Repeat'));
  assert.ok(prompt.includes('no invented anything') || prompt.includes('No invented events'), 'prompt forbids invented events');
  assert.ok(prompt.includes('FIRST 2 LINES'));
  assert.ok(prompt.includes('ONLY timestamps that appear in REAL VIDEO TIMELINE'));
  assert.ok(prompt.includes('hookScore'));
  assert.ok(prompt.length < 12000, 'summary must be capped (6000 chars) so the prompt stays bounded');
  assert.ok(prompt.includes('x'.repeat(5800)) && !prompt.includes('x'.repeat(5950)), 'summary is capped at MAX_SUMMARY_CHARS');

  // Silent opening scene is folded in so the timeline starts at 00:00.
  const latePrompt = buildPackagingPrompt({
    seriesTitle: 'Series',
    scenesSummary: 'Narration.',
    timeline: [{ seconds: 5, narration: 'First spoken line.' }]
  });
  assert.ok(latePrompt.includes('[00:00] First spoken line.'));
  // No timeline: the prompt explicitly says not to invent timestamps.
  const noTimeline = buildPackagingPrompt({ seriesTitle: 'Series', scenesSummary: 'Narration.' });
  assert.match(noTimeline, /no timestamps available/i);
});

await check('buildPackagingTimeline / formatTimestamp / sampleTimeline / sanitizeTimelinePayload', () => {
  const { timeline, durationSeconds } = buildPackagingTimeline([
    { narration: '', duration: 3 },
    { narration: '  First   beat. ', duration: 10 },
    { narration: 'Second beat.', duration: 0.1 },
    { narration: 'Third beat.', duration: 60 }
  ]);
  assert.equal(durationSeconds, 74);
  assert.deepEqual(timeline, [
    { seconds: 3, narration: 'First beat.' },
    { seconds: 13, narration: 'Second beat.' },
    { seconds: 14, narration: 'Third beat.' }
  ]);
  assert.equal(formatTimestamp(0), '00:00');
  assert.equal(formatTimestamp(9), '00:09');
  assert.equal(formatTimestamp(125), '02:05');
  assert.equal(formatTimestamp(3725), '1:02:05');
  assert.equal(formatTimestamp(-5), '00:00');
  assert.equal(formatTimestamp(NaN), '00:00');

  const many = Array.from({ length: 150 }, (_, i) => ({ seconds: i * 2, narration: `Line ${i}` }));
  const sampled = sampleTimeline(many, 60);
  assert.equal(sampled.length, 60);
  assert.equal(sampled[0].seconds, 0);
  assert.equal(sampled[59].seconds, 298);
  for (let i = 1; i < sampled.length; i++) assert.ok(sampled[i].seconds > sampled[i - 1].seconds);

  const sanitized = sanitizeTimelinePayload([
    { seconds: '5', narration: 'ok' },
    { seconds: -1, narration: 'negative' },
    { seconds: 'abc', narration: 'nan' },
    { seconds: 9, narration: '' },
    null
  ]);
  assert.deepEqual(sanitized, [{ seconds: 5, narration: 'ok' }]);
  assert.deepEqual(sanitizeTimelinePayload('nope'), []);
});

await check('normalizePackaging sanitizes AI output and rejects unusable payloads', () => {
  const input = { seriesTitle: 'The Sword King Returns', chapterTitle: 'Chapter 47', scenesSummary: 'Script.' };
  assert.equal(normalizePackaging(null, input), null);
  assert.equal(normalizePackaging({ description: 'x'.repeat(100) }, input), null, 'no titles array');
  assert.equal(normalizePackaging({ titles: ['Short'], description: 'x'.repeat(100) }, input), null, 'title too short');
  assert.equal(normalizePackaging({ titles: [{ title: 'A Real Hook Title', hookScore: 90 }], description: 'too short' }, input), null);

  const normalized = normalizePackaging(
    {
      titles: [
        { title: '  He Woke In A Ruined Throne Room With No Memory — And The Chancellor\'s Guards Were Already Moving To Seize Him  ', hookScore: 140, angle: 'Betrayal & Awakening' },
        { title: 'He Woke In A Ruined Throne Room With No Memory — And The Chancellor\'s Guards Were Already Moving To Seize Him', hookScore: 90, angle: 'dup' },
        'The Chancellor Thought He Was Finished, Then The Old Sword Woke',
        { title: 'x'.repeat(180), hookScore: 'bad' },
        { title: 'Ok', hookScore: 50 },
        { title: 'A Fifth Title That Is Long Enough To Keep Going Here', hookScore: 88, angle: 'Fifth' },
        { title: 'A Sixth Title That Must Be Dropped Over The Limit Here', hookScore: 70 }
      ],
      description: '  First hook line.\r\nSecond line.\r\n' + 'Body '.repeat(1200),
      tags: ['#Manhwa Recap', 'MANHWA RECAP', '  manga   recap ', 'webtoon', 'x'.repeat(41), 'bad#tag', 'anime recap'],
      thumbnailBanners: ['he awakened?!', 'They regret it!', 'he awakened?!']
    },
    input
  );
  assert.ok(normalized);
  assert.equal(normalized!.titles.length, 5, 'max 5 titles, deduped');
  assert.ok(normalized!.titles[0].title.length <= 100, 'title clamped to 100 chars');
  assert.ok(normalized!.titles[0].title.endsWith('…'), 'long title truncated on a word boundary');
  assert.equal(normalized!.titles[0].hookScore, 100, 'score clamped to 100');
  assert.equal(normalized!.titles[0].angle, 'Betrayal & Awakening');
  assert.equal(normalized!.titles[1].title, 'The Chancellor Thought He Was Finished, Then The Old Sword Woke', 'string title accepted');
  assert.equal(normalized!.titles[1].angle, 'Story Hook');
  assert.ok(normalized!.titles.every((t) => t.title.length >= 8 && t.title.length <= 100));
  assert.ok(normalized!.description.startsWith('First hook line.\nSecond line.'));
  assert.ok(normalized!.description.length <= 5000, 'description clamped to 5000 chars');
  assert.deepEqual(normalized!.tags, ['manhwa recap', 'manga recap', 'webtoon', 'bad#tag', 'anime recap']);
  assert.deepEqual(normalized!.thumbnailBanners, ['HE AWAKENED?!', 'THEY REGRET IT!']);

  // Missing tags fall back to grounded series seeds, never an empty list.
  const noTags = normalizePackaging(
    { titles: [{ title: 'Kang Min-ho Draws The Sword His Family Forbade', hookScore: 91, angle: 'Reveal' }], description: 'A grounded description that is definitely long enough to pass.' },
    input
  );
  assert.ok(noTags && noTags.tags.includes('the sword king returns'));
  assert.ok(noTags!.tags.includes('manhwa recap'));
});

await check('packaging fallback is grounded in the real chapter (no stock story)', () => {
  const fallback = buildFallbackPackaging({
    seriesTitle: 'The Sword King Returns',
    chapterTitle: 'Chapter 47',
    scenesSummary: 'Kang Min-ho wakes in the ruined throne room. The chancellor orders the guards to seize him. The old sword wakes in his hand.',
    timeline: [
      { seconds: 0, narration: 'Kang Min-ho wakes in the ruined throne room.' },
      { seconds: 42, narration: 'The old sword wakes in his hand.' }
    ],
    durationSeconds: 142
  });
  const all = JSON.stringify(fallback);
  assert.ok(all.includes('The Sword King Returns'));
  assert.ok(all.includes('Chapter 47'));
  assert.ok(fallback.description.includes('Kang Min-ho wakes in the ruined throne room.'));
  assert.ok(fallback.description.includes('00:00 Kang Min-ho wakes in the ruined'));
  assert.ok(fallback.description.includes('00:42 The old sword wakes in his'));
  assert.ok(fallback.tags.includes('the sword king returns'));
  assert.ok(fallback.titles.length >= 3);
  assert.equal(pickBestTitle(fallback.titles)?.title, fallback.titles[0].title);
  for (const stock of ['He Was Betrayed', 'Infinite Divine System', 'Solo Leveling', 'solo leveling', 'Shadow Army', 'Dungeon Monarch', 'Welcome back to another cinematic']) {
    assert.ok(!all.includes(stock), `fallback must not contain stock story text: ${stock}`);
  }

  // No timeline, no narration: still grounded in the series, and no fake timestamps.
  const bare = buildFallbackPackaging({ seriesTitle: 'Quiet Mountain Tale', scenesSummary: '' });
  assert.ok(bare.description.includes('Quiet Mountain Tale'));
  assert.ok(!/\d\d:\d\d/.test(bare.description), 'no invented timestamps when there is no timeline');
  assert.ok(bare.titles.every((t) => !/He Was Betrayed|S-Rank|Divine System/i.test(t.title)));
  // A silent opening gets an honest 00:00 anchor.
  const late = buildFallbackPackaging({
    seriesTitle: 'Series X',
    scenesSummary: 'Something happens.',
    timeline: [{ seconds: 8, narration: 'The gate opens.' }]
  });
  assert.ok(late.description.includes('00:00 Intro'));
  assert.ok(late.description.includes('00:08 The gate opens'), 'timeline label strips trailing punctuation');
});

await check('pickBestTitle chooses the highest hookScore (ties keep the earliest)', () => {
  assert.equal(pickBestTitle([]), null);
  assert.equal(pickBestTitle(undefined), null);
  const titles = [
    { title: 'A', hookScore: 91, angle: 'a' },
    { title: 'B', hookScore: 97, angle: 'b' },
    { title: 'C', hookScore: 97, angle: 'c' },
    { title: 'D', hookScore: 88, angle: 'd' }
  ];
  assert.equal(pickBestTitle(titles)?.title, 'B');
});

await check('Studio uploads the AI title/description/tags + thumbnail together, with no hardcoded defaults', () => {
  const root = process.cwd();
  const step5 = fs.readFileSync(path.join(root, 'src/components/steps/Step5Export.tsx'), 'utf8');
  assert.ok(!step5.includes('He Was Betrayed'), 'Step 5 must not contain a hardcoded default title');
  assert.ok(!step5.includes('Welcome back to another cinematic manhwa recap'), 'Step 5 must not contain a hardcoded default description');
  assert.ok(!step5.includes('sololeveling'), 'Step 5 must not ship stock fallback tags');
  assert.ok(step5.includes('pickBestTitle(packaging?.titles)'), 'best title picker is used');
  assert.ok(step5.includes('resolveUploadMetadata'), 'upload resolves metadata on demand');
  assert.ok(step5.includes('prepareYouTubeThumbnail(project.thumbnailUrl)'), 'thumbnail is prepared for upload');
  assert.ok(step5.includes('thumbnailDataUrl'), 'thumbnail travels in the upload init body');
  assert.ok(step5.includes('await resolveUploadMetadata()'), 'upload awaits metadata before init');
  assert.match(step5, /onGeneratePackaging\(\)/, 'Step 5 generates missing packaging automatically');
  assert.ok(step5.includes('Regenerate Titles & Description'));
  assert.ok(step5.includes('Best Pick · Auto-Uploaded'));

  const app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  assert.ok(app.includes('youtubePackaging: data'), 'generated packaging is persisted on the project');
  assert.ok(app.includes('buildPackagingTimeline(currentProj.scenes)'), 'timeline sent with packaging request');
  assert.ok(app.includes('chapterTitle: currentProj.chapterTitle'), 'chapter title sent with packaging request');
  assert.ok(app.includes('setPackaging(hydrated.youtubePackaging)'), 'packaging is restored after hydration');
  assert.ok(app.includes('useState<YouTubePackaging | null>(() => project.youtubePackaging ?? null)'));

  const router = fs.readFileSync(path.join(root, 'src/server/apiRouter.ts'), 'utf8');
  assert.ok(router.includes('sanitizeTimelinePayload(timeline)'), 'route sanitizes the timeline');
  assert.ok(router.includes('chapterTitle: typeof chapterTitle'));

  const gemini = fs.readFileSync(path.join(root, 'src/server/geminiService.ts'), 'utf8');
  assert.ok(gemini.includes('buildPackagingPrompt(input)'));
  assert.ok(gemini.includes('normalizePackaging(JSON.parse'));
  assert.ok(gemini.includes('return buildFallbackPackaging(input)'));
  assert.ok(!gemini.includes('He Was Betrayed'), 'server must not keep the stock fallback story');
  assert.ok(!gemini.includes('Today, we dive into the legendary story of'), 'server must not keep the stock fallback description');

  const types = fs.readFileSync(path.join(root, 'src/types/recap.ts'), 'utf8');
  assert.ok(types.includes('youtubePackaging?: YouTubePackaging'));
});

await check('Agent Mode auto-carries viral script craft in the prompt and discoverable agent docs', () => {
  const root = process.cwd();
  const agentCore = fs.readFileSync(path.join(root, 'src/server/agentCore.ts'), 'utf8');
  assert.ok(agentCore.includes('Write it like a viral recap'));
  assert.ok(agentCore.includes('One continuous chain'));
  assert.ok(agentCore.includes('Cold-open hook'));
  assert.ok(agentCore.includes('Open loops, then payoffs'));
  assert.ok(agentCore.includes('Cliffhanger') || agentCore.includes('cliffhanger'));
  assert.ok(agentCore.includes('Viral is not lying'));
  assert.ok(agentCore.includes('Show the drawing, not the balloon'));
  assert.ok(agentCore.includes('Prefer drawn artwork over speech bubbles'));

  const agentMode = fs.readFileSync(path.join(root, 'src/server/agentMode.ts'), 'utf8');
  assert.ok(agentMode.includes('Write it like a viral recap') || agentMode.includes('viral script craft'));
  assert.ok(agentMode.includes('ONE continuous, viral, engaging script'));
  assert.ok(agentMode.includes("flags.push('bubble-only')"));
  assert.ok(agentMode.includes('prefer the adjacent artwork panel') || agentMode.includes('Flag `bubble-only`'));

  const cli = fs.readFileSync(path.join(root, 'scripts/recap-agent.mjs'), 'utf8');
  assert.ok(cli.includes('Next: node scripts/recap-agent.mjs prompt --session'));

  for (const rel of ['AGENTS.md', '.opencode/skills/recap-viral-script/SKILL.md', '.claude/skills/recap-viral-script/SKILL.md']) {
    const full = path.join(root, rel);
    assert.ok(fs.existsSync(full), `${rel} must exist`);
    const src = fs.readFileSync(full, 'utf8');
    assert.ok(src.includes('recap-agent.mjs ingest'), `${rel} tells the agent how to ingest a chapter link`);
    assert.ok(src.includes('--wait'), `${rel} uses --wait`);
    assert.ok(src.includes('sheets'), `${rel} explains reading the contact sheets`);
    assert.ok(/cold-open hook/i.test(src), `${rel} carries the hook craft`);
    assert.ok(/continuous/i.test(src), `${rel} carries continuous-story craft`);
    assert.ok(/cliffhanger/i.test(src), `${rel} carries the cliffhanger rule`);
    assert.ok(/Viral is not lying|never invent/i.test(src), `${rel} forbids invented events`);
    assert.ok(/Load in Studio/.test(src), `${rel} explains how to hand the session back`);
    assert.ok(/bubble-only/i.test(src) && /drawn artwork|artwork panel/i.test(src), `${rel} prefers drawn artwork over bubble-only panels`);
  }
  const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  assert.ok(agents.includes('.opencode/skills/recap-viral-script/SKILL.md'));
  assert.ok(agents.includes('/api/generate-packaging'));
});

// ---------------------------------------------------------------------------
try {
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
} catch {
  // Temp dir cleanup is best-effort on Windows.
}
console.log(`\n${passed} youtube-upload checks passed.`);
