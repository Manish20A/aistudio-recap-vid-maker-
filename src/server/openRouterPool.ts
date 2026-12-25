/**
 * Dedicated OpenRouter pool for the script passes.
 *
 * All keys in `.env` are rotated round-robin. A key that returns 429 is parked
 * for a minute, a 402 for ten minutes, a 401 for half an hour. A model that
 * disappears is parked for ten minutes. The writer no longer uses a single key:
 * with free models, one key's daily cap is the difference between a chapter and
 * a fallback caption.
 *
 * Model slugs change often. The list below is the live free tier; a stale slug
 * 404s and the old code silently degraded to the raw vision description.
 */
import type { LLMChatFn } from './aiCharacterLearner.js';

/**
 * Best free models for the beat writer. Prioritize high-context, stable models
 * that handle long sessions well.
 */
export const SCRIPT_MODELS = [
  // Long-context stable options first
  'google/gemma-4-31b-it:free',
  'google/gemma-2-9b-it:free',
  'nvidia/nemotron-3.5-lightning:free',
  'openrouter/qwen2.5-72b-instruct:free',
  'meta-llama/llama-3.1-8b-instruct:free'
];

/** Reasoning-first order for the chapter planner - models with higher context windows. */
export const PLANNER_MODELS = [
  'google/gemma-4-31b-it:free',
  'openrouter/qwen2.5-72b-instruct:free',
  'nvidia/nemotron-3.5-lightning:free',
  'google/gemma-2-9b-it:free'
];

/** Tiny/sturdy models for deterministic repairs. */
export const REPAIR_MODELS = [
  'google/gemma-2-9b-it:free',
  'nvidia/nemotron-3.5-lightning:free'
];

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

/**
 * Process-wide network breaker. When the machine loses DNS/connectivity, every
 * pass used to spend its full timeout budget retrying OpenRouter before the
 * fallback ran. Two consecutive transport failures park OpenRouter for a minute
 * so the next pass fails fast.
 */
let networkDeadUntil = 0;
let consecutiveNetworkFailures = 0;

/**
 * Process-wide provider breaker. When the whole free pool is down (every live
 * model answers 502/503/504 or returns nothing), later passes used to repeat
 * the exact same failing requests for each stage. Two failed passes park the
 * provider for five minutes so the chain fails over to the next provider at
 * once; any successful answer resets the counter.
 */
const PROVIDER_PAUSE_MS = 5 * 60_000;
let providerDeadUntil = 0;
let consecutiveProviderFailures = 0;

/**
 * Models with a request currently in flight. Concurrent batches (vision
 * contact sheets, parallel writer segments) must not all hammer the same
 * model at the same moment: the first call claims it, the rest pick another
 * live model or return null immediately.
 */
const IN_FLIGHT_LEASE_MS = 20_000;
const inFlightModels = new Map<string, number>();

/**
 * Stick to the model that answered last. Rotating to a fresh model on every
 * call means a reasoning model can pay its cold-start cost repeatedly; the
 * model that just worked is the safest first attempt.
 */
let stickyModel = '';
const sharedKeyDeadUntil = new Map<string, number>();
const sharedModelDeadUntil = new Map<string, number>();

/** Reset all OpenRouter cooldowns when a new chapter/link is started. */
export function resetOpenRouterPool(): void {
  sharedKeyDeadUntil.clear();
  sharedModelDeadUntil.clear();
  inFlightModels.clear();
  stickyModel = '';
  networkDeadUntil = 0;
  consecutiveNetworkFailures = 0;
  providerDeadUntil = 0;
  consecutiveProviderFailures = 0;
}

/** True while the whole OpenRouter pool is parked by the provider breaker. */
export function isOpenRouterPaused(): boolean {
  return Date.now() < providerDeadUntil || Date.now() < networkDeadUntil;
}

export interface OpenRouterPoolOptions {
  models?: string[];
  temperature?: number;
  maxTokens?: number;
  /** Abort a single request after this long so one hung call cannot stall a chapter. */
  timeoutMs?: number;
  /** Wait once for a cooling key before giving up. */
  waitForQuota?: boolean;
}

function uniqueKeys(userKey?: string): string[] {
  const candidates = [
    userKey,
    process.env.OPENROUTER_API_KEY,
    process.env.RECAP_OPENROUTER_KEY,
    process.env.OPENROUTER_API_KEY_2,
    process.env.OPENROUTER_API_KEY_3,
    process.env.OPENROUTER_API_KEY_4,
    process.env.OPENROUTER_API_KEY_5
  ];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const raw of candidates) {
    const key = (raw || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

/** How many keys this process can rotate through (for logging only). */
export function openRouterKeyCount(userKey?: string): number {
  return uniqueKeys(userKey).length;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function buildOpenRouterChatFn(
  userKey?: string,
  options: OpenRouterPoolOptions = {}
): LLMChatFn | undefined {
  const keys = uniqueKeys(userKey);
  if (keys.length === 0) return undefined;

  const models = options.models && options.models.length > 0 ? options.models : ['openrouter/free', ...SCRIPT_MODELS];
  const temperature = options.temperature ?? 0.55;
  // Reasoning models spend part of the budget on hidden reasoning before they
  // emit the answer. At 8k the chapter treatment still truncated mid-JSON, so
  // the ceiling is raised; the primary free model accepts 16k. Capping hidden
  // reasoning at 2k keeps the model from spending the whole budget thinking
  // and returning empty content, which was the most common provider failure.
  const maxTokens = options.maxTokens ?? 16000;
  const timeoutMs = options.timeoutMs ?? 90_000;

  const keyDeadUntil = sharedKeyDeadUntil;
  const modelDeadUntil = sharedModelDeadUntil;
  let cursor = 0;
  let waitedUntil = 0;

  const callOnce = async (messages: Array<{ role: string; content: string }>): Promise<string | null> => {
    if (Date.now() < networkDeadUntil || Date.now() < providerDeadUntil) return null;
    const now = Date.now();
    const liveKeys = keys.filter((key) => (keyDeadUntil.get(key) || 0) < now);
    if (liveKeys.length === 0) {
      // Retry temporary provider throttles with backoff. A daily account cap
      // will remain blocked for much longer; do not hammer every key/model.
      const nextAvailable = Math.min(...keys.map((key) => keyDeadUntil.get(key) || now + 60_000));
      const delay = Math.max(1_000, Math.min(60_000, nextAvailable - now));
      if (!options.waitForQuota || now >= waitedUntil) {
        if (!options.waitForQuota) return null;
        waitedUntil = now + 60 * 60_000;
      }
      await sleep(delay);
      return callOnce(messages);
    }

    const usableModels = models.filter((model) => (modelDeadUntil.get(model) || 0) < now);
    const baseOrder = usableModels.length > 0 ? usableModels : models;
    const modelOrder = stickyModel && baseOrder.includes(stickyModel)
      ? [stickyModel, ...baseOrder.filter((model) => model !== stickyModel)]
      : baseOrder;

    // Hard ceiling: a dead provider chain must never stall the script pass.
    const maxAttempts = Math.min(8, Math.max(4, liveKeys.length * 2));
    let attempted = false;
    let succeeded = false;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      // The second transport failure trips the breaker; stop spending timeouts
      // inside this pass as well.
      if (Date.now() < networkDeadUntil || Date.now() < providerDeadUntil) break;
      const key = liveKeys[(cursor + attempt) % liveKeys.length];
      const attemptNow = Date.now();
      const liveModels = modelOrder.filter(
        (m) => (modelDeadUntil.get(m) || 0) < attemptNow && (inFlightModels.get(m) || 0) < attemptNow
      );
      if (liveModels.length === 0) break;
      const model = liveModels[attempt % liveModels.length];
      const keyIndex = keys.indexOf(key) + 1;
      const claimUntil = Date.now() + IN_FLIGHT_LEASE_MS;
      inFlightModels.set(model, claimUntil);
      attempted = true;

      try {
      for (const jsonMode of [true, false]) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const body: Record<string, unknown> = {
            model,
            messages,
            temperature,
            max_tokens: maxTokens,
            // A hard cap on hidden reasoning leaves budget for the answer.
            reasoning: { max_tokens: model.includes('lightning') ? 0 : 2000 }
          };
          if (jsonMode) body.response_format = { type: 'json_object' };

          const res = await fetch(ENDPOINT, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${key}`,
              'Content-Type': 'application/json',
              'HTTP-Referer': 'https://ai.studio',
              'X-Title': 'Manga Recap Studio'
            },
            body: JSON.stringify(body),
            signal: controller.signal
          });

          // Any HTTP response means the network itself is alive.
          consecutiveNetworkFailures = 0;

          if (res.ok) {
            const data = await res.json().catch(() => null);
            const content = data?.choices?.[0]?.message?.content;
            if (typeof content === 'string' && content.trim()) {
              cursor = (cursor + attempt + 1) % liveKeys.length;
              stickyModel = model;
              succeeded = true;
              consecutiveProviderFailures = 0;
              console.log(`[OpenRouterPool] ${model} via key #${keyIndex}`);
              return content.trim();
            }
            const finish = data?.choices?.[0]?.finish_reason;
            const reasoningTokens = data?.usage?.completion_tokens_details?.reasoning_tokens || 0;
            console.warn(
              `[OpenRouterPool] ${model} returned empty content (finish=${finish}, reasoning_tokens=${reasoningTokens})`
            );
            // JSON mode can suppress the answer on some models. Try the same
            // model without it before moving on to the next model. A model
            // that returns empty in both modes is burning whole passes, so it
            // is retired like a 404.
            if (jsonMode) continue;
            modelDeadUntil.set(model, Date.now() + 10 * 60_000);
            console.warn(`[OpenRouterPool] ${model} retired for 10 min (empty content in both modes).`);
            break;
          }

          if (res.status === 429) {
            const retryHeader = res.headers.get('retry-after');
            const retryAfter = retryHeader ? Number(retryHeader) : NaN;
            const body = await res.text().catch(() => '');
            const dailyLimit = /per\s*day|daily|requests?\s*(?:limit|quota)/i.test(body);
            const providerCooldown = dailyLimit
              ? 24 * 60 * 60_000
              : Number.isFinite(retryAfter) && retryAfter > 0
                ? Math.min(60 * 60_000, retryAfter * 1000)
                : 60_000;
            keyDeadUntil.set(key, Date.now() + providerCooldown);
            if (dailyLimit) {
              for (const accountKey of keys) keyDeadUntil.set(accountKey, Date.now() + providerCooldown);
              console.warn('[OpenRouterPool] Account daily free quota exhausted; stopping retries for this account.');
              return null;
            }
            if (liveKeys.every((candidate) => candidate === key || (keyDeadUntil.get(candidate) || 0) > Date.now())) {
              return null;
            }
            break;
          }
          if (res.status === 503 || res.status === 502 || res.status === 504) {
            // A 503 is transient capacity pressure, not a dead model for the
            // day. Honor Retry-After when present, otherwise cool down briefly
            // so a later pass/run can use this model again.
            const retryHeader = res.headers.get('retry-after');
            const retryAfter = retryHeader ? Number(retryHeader) : NaN;
            const cooldownMs = Number.isFinite(retryAfter) && retryAfter > 0
              ? Math.min(10 * 60_000, Math.max(15_000, retryAfter * 1000))
              : 60_000;
            modelDeadUntil.set(model, Date.now() + cooldownMs);
            if (stickyModel === model) stickyModel = '';
            console.warn(
              `[OpenRouterPool] ${model} busy (HTTP ${res.status}); cooling down ${Math.round(cooldownMs / 1000)}s and trying the next model.`
            );
            break;
          }
          if (res.status === 402) {
            keyDeadUntil.set(key, Date.now() + 24 * 60 * 60_000);
            break;
          }
          if (res.status === 401 || res.status === 403) {
            keyDeadUntil.set(key, Date.now() + 30 * 60_000);
            break;
          }
          // 400/404 usually means the model rejects response_format or no longer
          // exists. Try the same model without JSON mode, then retire it.
          if (res.status === 400 && jsonMode) continue;
          modelDeadUntil.set(model, Date.now() + 10 * 60_000);
          console.warn(`[OpenRouterPool] ${model} retired for 10 min (HTTP ${res.status})`);
          break;
        } catch (err: any) {
          const message = String(err?.message || err);
          const networkish = err?.name === 'AbortError'
            || /fetch failed|network|ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|socket hang up|aborted/i.test(message);
          if (networkish) {
            consecutiveNetworkFailures++;
            if (consecutiveNetworkFailures >= 2) {
              networkDeadUntil = Date.now() + 60_000;
              console.warn('[OpenRouterPool] Network unreachable twice — OpenRouter paused for 60s.');
            }
          }
          console.warn('[OpenRouterPool] request failed:', message);
          break;
        } finally {
          clearTimeout(timer);
        }
      }
      } finally {
        if (inFlightModels.get(model) === claimUntil) inFlightModels.delete(model);
      }
    }

    if (succeeded) {
      consecutiveProviderFailures = 0;
    } else if (attempted) {
      // A pass that really tried models and got nothing back counts once. After
      // two such passes the whole provider is parked so later stages skip it.
      consecutiveProviderFailures++;
      if (consecutiveProviderFailures >= 2 && Date.now() >= providerDeadUntil) {
        providerDeadUntil = Date.now() + PROVIDER_PAUSE_MS;
        consecutiveProviderFailures = 0;
        console.warn(
          `[OpenRouterPool] provider paused for ${PROVIDER_PAUSE_MS / 60_000} min after repeated failures; failing over to the next provider.`
        );
      }
    }

    return null;
  };

  return callOnce;
}
