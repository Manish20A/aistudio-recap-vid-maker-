/**
 * Pause-and-resume fetch for long generation calls.
 *
 * A long recap pass (vision, scriptwriting, page text) can take minutes. If the
 * connection drops for a moment, the browser rejects the fetch and the whole
 * run used to fail. This wrapper waits for the browser to report that it is
 * online again (or backs off on a transient network/5xx error) and retries the
 * same request until it succeeds or the caller's abort signal fires.
 *
 * It never retries a request the server rejected as invalid (4xx other than
 * 408/429). Those are real errors, not a lost connection.
 */

export type ResilientFetchOptions = {
  /** Maximum attempts for transient failures. Default 12. */
  maxAttempts?: number;
  /** Base delay in ms before the first retry. Default 1500. */
  baseDelayMs?: number;
  /** Maximum delay between retries. Default 30000. */
  maxDelayMs?: number;
  /** Called when the request pauses/retries or resumes. */
  onStatus?: (message: string, state: 'offline' | 'retrying' | 'resumed') => void;
  /** Optional abort signal (user cancel / component unmount). */
  signal?: AbortSignal;
  /** Override for tests. */
  fetchImpl?: typeof fetch;
  /** Override clock for tests. */
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function waitForOnline(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      resolve();
      return;
    }
    let poll: ReturnType<typeof setInterval> | null = null;
    const onOnline = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const cleanup = () => {
      if (typeof window !== 'undefined') window.removeEventListener('online', onOnline);
      if (poll !== null) clearInterval(poll);
      signal?.removeEventListener('abort', onAbort);
    };
    if (typeof window !== 'undefined') window.addEventListener('online', onOnline, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    // Some browsers do not fire `online` reliably after a brief drop, so also
    // poll the flag while paused. The check is cheap and only runs offline.
    poll = setInterval(() => {
      if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        cleanup();
        resolve();
      }
    }, 400);
  });
}

function isAbortError(err: unknown): boolean {
  return (
    !!err &&
    typeof err === 'object' &&
    (((err as any).name === 'AbortError') || (err as any).code === 20)
  );
}

/** Transient HTTP statuses where retrying is reasonable. */
function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

/** Wait for a 429/5xx response using Retry-After when the server sends it. */
function retryAfterMs(response: Response): number | null {
  const header = response.headers?.get?.('retry-after');
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(60_000, seconds * 1000);
  const at = Date.parse(header);
  if (Number.isFinite(at)) return Math.max(0, Math.min(60_000, at - Date.now()));
  return null;
}

/**
 * Fetch with pause/resume. Returns the first non-retryable Response; throws the
 * last error after maxAttempts, or AbortError if the caller cancels.
 */
export async function resilientFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  options: ResilientFetchOptions = {}
): Promise<Response> {
  const fetchImpl = options.fetchImpl || fetch;
  const sleep = options.sleepImpl || defaultSleep;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 12);
  const baseDelayMs = Math.max(100, options.baseDelayMs ?? 1500);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 30_000);
  const signal = options.signal || init?.signal || undefined;

  let lastError: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    // Pause instead of failing while the browser knows it is offline.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      options.onStatus?.('Connection lost — generation paused. It will resume automatically when you are back online.', 'offline');
      await waitForOnline(signal);
      options.onStatus?.('Connection restored — resuming generation...', 'resumed');
    }

    try {
      const response = await fetchImpl(input, { ...init, signal });
      if (!isRetryableStatus(response.status) || attempt === maxAttempts) {
        return response;
      }
      const wait =
        retryAfterMs(response) ?? Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
      // Drain the body so the connection can be reused and no stream leaks.
      try {
        await response.text();
      } catch {
        // ignore body read errors
      }
      options.onStatus?.(
        `Server is busy (${response.status}) — retrying in ${Math.max(1, Math.round(wait / 1000))}s. The run is still active.`,
        'retrying'
      );
      await sleep(wait + Math.floor(Math.random() * 250), signal);
      continue;
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
      lastError = err;
      if (attempt === maxAttempts) break;
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      if (offline) {
        options.onStatus?.('Connection lost — generation paused. It will resume automatically when you are back online.', 'offline');
        await waitForOnline(signal);
        options.onStatus?.('Connection restored — resuming generation...', 'resumed');
      } else {
        const wait = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
        options.onStatus?.(
          `Connection interrupted — retrying in ${Math.max(1, Math.round(wait / 1000))}s. The run is still active.`,
          'retrying'
        );
        await sleep(wait + Math.floor(Math.random() * 250), signal);
      }
    }
  }
  throw lastError || new Error('Network request failed after retries');
}
