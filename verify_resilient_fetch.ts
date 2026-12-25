/**
 * Pause/resume fetch tests.
 *
 * Run: npx tsx verify_resilient_fetch.ts
 */
import assert from 'node:assert/strict';
import { resilientFetch } from './src/utils/resilientFetch.js';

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

function setOnline(value: boolean) {
  const g: any = globalThis;
  if (!g.navigator) {
    Object.defineProperty(g, 'navigator', { value: {}, configurable: true, writable: true });
  }
  Object.defineProperty(g.navigator, 'onLine', { value, configurable: true, writable: true });
}

const okResponse = () => new Response(JSON.stringify({ ok: true }), { status: 200 });

async function run() {
  console.log('resilientFetch');

  await check('retries a dropped connection and returns the eventual success', async () => {
    setOnline(true);
    let attempts = 0;
    const statuses: string[] = [];
    const res = await resilientFetch('/api/x', {}, {
      maxAttempts: 4,
      baseDelayMs: 100,
      sleepImpl: async () => {},
      fetchImpl: (async () => {
        attempts++;
        if (attempts < 3) throw new TypeError('Failed to fetch');
        return okResponse();
      }) as typeof fetch,
      onStatus: (_message, state) => statuses.push(state)
    });
    assert.equal(res.status, 200);
    assert.equal(attempts, 3);
    assert.ok(statuses.includes('retrying'));
    assert.equal(await res.json().then((b: any) => b.ok), true);
  });

  await check('retries transient 503 and respects Retry-After', async () => {
    setOnline(true);
    let attempts = 0;
    const waits: number[] = [];
    const res = await resilientFetch('/api/x', {}, {
      maxAttempts: 3,
      baseDelayMs: 100,
      sleepImpl: async (ms) => { waits.push(ms); },
      fetchImpl: (async () => {
        attempts++;
        if (attempts === 1) {
          return new Response('busy', { status: 503, headers: { 'retry-after': '2' } });
        }
        return okResponse();
      }) as typeof fetch
    });
    assert.equal(res.status, 200);
    assert.equal(attempts, 2);
    assert.equal(waits.length, 1);
    assert.ok(waits[0] >= 2000, `expected >= 2000ms, got ${waits[0]}`);
    assert.ok(waits[0] < 2300, `expected jitter below 2250ms, got ${waits[0]}`);
  });

  await check('retries 429 with Retry-After seconds', async () => {
    setOnline(true);
    let attempts = 0;
    const res = await resilientFetch('/api/x', {}, {
      maxAttempts: 2,
      baseDelayMs: 100,
      sleepImpl: async () => {},
      fetchImpl: (async () => {
        attempts++;
        if (attempts === 1) return new Response('slow down', { status: 429, headers: { 'retry-after': '1' } });
        return okResponse();
      }) as typeof fetch
    });
    assert.equal(res.status, 200);
    assert.equal(attempts, 2);
  });

  await check('does not retry a real client error (400)', async () => {
    setOnline(true);
    let attempts = 0;
    const res = await resilientFetch('/api/x', {}, {
      maxAttempts: 5,
      sleepImpl: async () => {},
      fetchImpl: (async () => {
        attempts++;
        return new Response('bad request', { status: 400 });
      }) as typeof fetch
    });
    assert.equal(res.status, 400);
    assert.equal(attempts, 1);
  });

  await check('throws the last error after maxAttempts', async () => {
    setOnline(true);
    let attempts = 0;
    await assert.rejects(
      resilientFetch('/api/x', {}, {
        maxAttempts: 3,
        baseDelayMs: 100,
        sleepImpl: async () => {},
        fetchImpl: (async () => {
          attempts++;
          throw new TypeError('Failed to fetch');
        }) as typeof fetch
      }),
      /Failed to fetch/
    );
    assert.equal(attempts, 3);
  });

  await check('pauses while offline and resumes automatically when online returns', async () => {
    setOnline(false);
    let fetchCalledWhileOffline = false;
    let resumedBeforeFetch = false;
    let fetched = false;
    const statuses: string[] = [];
    const promise = resilientFetch('/api/long', {}, {
      maxAttempts: 2,
      baseDelayMs: 50,
      sleepImpl: async () => {},
      fetchImpl: (async () => {
        fetched = true;
        fetchCalledWhileOffline = (globalThis as any).navigator.onLine === false;
        return okResponse();
      }) as typeof fetch,
      onStatus: (_message, state) => {
        statuses.push(state);
        if (state === 'resumed' && !fetched) resumedBeforeFetch = true;
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(fetched, false, 'must not call fetch while browser reports offline');
    setOnline(true);
    const res = await promise;
    assert.equal(res.status, 200);
    assert.equal(fetchCalledWhileOffline, false);
    assert.equal(resumedBeforeFetch, true);
    assert.deepEqual(statuses, ['offline', 'resumed']);
  });

  await check('aborting while paused rejects with AbortError', async () => {
    setOnline(false);
    const controller = new AbortController();
    const promise = resilientFetch('/api/long', {}, {
      maxAttempts: 2,
      sleepImpl: async () => {},
      signal: controller.signal,
      fetchImpl: (async () => okResponse()) as typeof fetch
    });
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(promise, (err: any) => err?.name === 'AbortError');
    setOnline(true);
  });

  await check('an already-aborted signal rejects immediately', async () => {
    setOnline(true);
    const controller = new AbortController();
    controller.abort();
    let called = 0;
    await assert.rejects(
      resilientFetch('/api/x', {}, {
        signal: controller.signal,
        fetchImpl: (async () => { called++; return okResponse(); }) as typeof fetch
      }),
      (err: any) => err?.name === 'AbortError'
    );
    assert.equal(called, 0);
  });

  console.log(`\nAll ${passed} resilientFetch checks passed.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
