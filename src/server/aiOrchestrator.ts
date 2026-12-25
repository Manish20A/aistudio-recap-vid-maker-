/**
 * AI Provider Orchestrator
 *
 * Centralized management for cloud-based AI providers (Gemini, NVIDIA, OpenRouter).
 *
 * REQUIREMENTS:
 * - Use cloud-based AI for script generation and vision tasks only.
 * - Do NOT use Ollama for any script or vision work.
 * - Keep local processing for OCR, image manipulation, panel detection.
 * - Implement intelligent provider fallback with quota tracking.
 * - Never silently use a paid API.
 */

import { GoogleGenAI } from '@google/genai';

// ============================================================================
// Types
// ============================================================================

export type ProviderName = 'gemini' | 'nvidia' | 'openrouter';
export type TaskCategory = 'vision' | 'script' | 'packaging' | 'character';

export interface ChatResult {
  content: string;
  model: string;
  provider: ProviderName;
  accountIndex?: number; // Track which account was used
}

// ============================================================================
// Multi-Account OpenRouter Support
// ============================================================================

/**
 * Account info for multi-API-key rotation
 */
interface OpenRouterAccount {
  apiKey: string;
  index: number;
  lastUsed?: number;
  cooldownActive?: number;
  requestCount: number;
}

/**
 * Per-key state, keyed by the key itself so it survives env reloads.
 */
const openRouterAccountState = new Map<string, OpenRouterAccount>();

/**
 * All OpenRouter keys from the environment, in priority order.
 * Reads at call time: the .env is injected after this module is evaluated, so
 * a module-level snapshot sees nothing and every request falls through.
 */
function loadOpenRouterAccounts(): OpenRouterAccount[] {
  const keys = [
    process.env.RECAP_OPENROUTER_KEY,
    process.env.OPENROUTER_API_KEY,
    process.env.OPENROUTER_API_KEY_2,
    process.env.OPENROUTER_API_KEY_3,
    process.env.OPENROUTER_API_KEY_4,
    process.env.OPENROUTER_API_KEY_5
  ].filter((k): k is string => typeof k === 'string' && k.trim().length > 0);

  const unique = [...new Set(keys)];
  return unique.map((apiKey, i) => {
    let state = openRouterAccountState.get(apiKey);
    if (!state) {
      state = { apiKey, index: i + 1, requestCount: 0 };
      openRouterAccountState.set(apiKey, state);
    }
    return state;
  });
}

let currentAccountIndex = 0;
const ACCOUNT_COOLDOWN_MS = 3_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Next account that is out of cooldown, rotating fairly. When every key is
 * cooling down this actually waits for the soonest one instead of pretending.
 */
async function getNextOpenRouterAccount(): Promise<OpenRouterAccount | null> {
  const accounts = loadOpenRouterAccounts();
  if (accounts.length === 0) return null;

  const now = Date.now();
  for (let i = 0; i < accounts.length; i++) {
    const account = accounts[(currentAccountIndex + i) % accounts.length];
    if (!account.cooldownActive || now - account.cooldownActive > ACCOUNT_COOLDOWN_MS) {
      account.cooldownActive = now;
      account.lastUsed = now;
      account.requestCount = (account.requestCount || 0) + 1;
      currentAccountIndex = (currentAccountIndex + i + 1) % accounts.length;
      return account;
    }
  }

  const soonest = Math.min(
    ...accounts.map((a) => (a.cooldownActive || 0) + ACCOUNT_COOLDOWN_MS)
  );
  await sleep(Math.max(250, Math.min(5_000, soonest - now)));
  const account = accounts[currentAccountIndex % accounts.length];
  currentAccountIndex = (currentAccountIndex + 1) % accounts.length;
  account.cooldownActive = Date.now();
  account.lastUsed = Date.now();
  account.requestCount = (account.requestCount || 0) + 1;
  return account;
}

// ============================================================================
// Provider Health Tracking
// ============================================================================

const DEFAULT_COOLDOWN = 30_000;
const QUOTA_HOLD = 45_000;

interface ProviderHealth {
  lastFailure?: number;
  rateLimitUntil?: number;
  errorCount: number;
  quotaExhausted?: boolean;
}

const health: Map<ProviderName, ProviderHealth> = new Map();

function recordFailure(p: ProviderName, type: 'rateLimit' | 'error') {
  const now = Date.now();
  const h = health.get(p) || { errorCount: 0 };
  h.lastFailure = now;
  h.errorCount = (h.errorCount || 0) + 1;
  if (type === 'rateLimit') h.rateLimitUntil = now + DEFAULT_COOLDOWN;
  health.set(p, h);
}

function isHealthy(p: ProviderName): boolean {
  const h = health.get(p);
  if (!h) return true;
  const now = Date.now();
  if (h.rateLimitUntil && now < h.rateLimitUntil) return false;
  if (h.lastFailure && now - h.lastFailure < DEFAULT_COOLDOWN) return false;
  if (h.quotaExhausted && h.lastFailure && now - h.lastFailure < QUOTA_HOLD) return false;
  return true;
}

function resetQuota(p: ProviderName) {
  const h = health.get(p);
  if (h) {
    h.quotaExhausted = false;
    health.set(p, h);
  }
}

// ============================================================================
// Provider Configuration
// ============================================================================

interface ProviderConfig {
  name: ProviderName;
  apiKey: string;
  priority: number; // Lower = higher priority
  tokenCapacity: number; // Tokens per 1M requests (higher = more capacity)
  models: string[];
}

interface ModelInfo {
  name: string;
  maxTokens: number;
  contextLength: number;
}

// Model token capacities (approximate) - higher is better for complex manga scripts
const MODEL_TOKEN_CAPACITY: Record<string, ModelInfo> = {
  // Gemini models (2.x is retired and answers 404)
  'gemini-3.8-flash': { name: 'gemini-3.8-flash', maxTokens: 1048576, contextLength: 1048576 }, // 1M tokens
  'gemini-3.5-flash-lite': { name: 'gemini-3.5-flash-lite', maxTokens: 1024000, contextLength: 1024000 },

  // NVIDIA models - High capacity
  'nvidia/llama-3.1-70b-instruct': { name: 'llama-3.1-70b', maxTokens: 1000000, contextLength: 1000000 },
  'nvidia/llama-3.3-70b-instruct': { name: 'llama-3.3-70b', maxTokens: 2000000, contextLength: 2000000 }, // 2M tokens - HIGHEST
  'qwen/qwen2.5-72b-instruct': { name: 'qwen2.5-72b', maxTokens: 1500000, contextLength: 1500000 },
  'nemotron-3-nano-omni-30b-a3b-reasoning': { name: 'nemotron-nano', maxTokens: 2000000, contextLength: 2000000 },

  // OpenRouter/Free models
  'nvidia/nemotron-3.5-lightning:free': { name: 'nemotron-3.5', maxTokens: 500000, contextLength: 500000 },
  'nvidia/nemotron-3.5-super-vl:free': { name: 'nemotron-3.5-super', maxTokens: 500000, contextLength: 500000 },
  'liquid/lfm-2.5-2.6b:free': { name: 'lfm', maxTokens: 400000, contextLength: 400000 },
  'mistralai/mistral-7b-instruct': { name: 'mistral-7b', maxTokens: 500000, contextLength: 500000 },
  'google/gemma-2-9b-it': { name: 'gemma-2-9b', maxTokens: 400000, contextLength: 400000 },
  'meta-llama/llama-3.3-70b-instruct': { name: 'llama-3.3-70b-or', maxTokens: 2000000, contextLength: 2000000 },
  'qwen/qwen-2.5-72b-instruct': { name: 'qwen-2.5-72b-or', maxTokens: 1500000, contextLength: 1500000 },
  'mistralai/mistral-small-24b-instruct-2501': { name: 'mistral-small-24b', maxTokens: 600000, contextLength: 600000 },
};

/**
 * Priority ORDER: Token Capacity > Cost > Speed
 *
 * AUTOMATIC FALLBACK WITH SMART MODEL SELECTION:
 * 1. Uses highest token capacity model first
 * 2. Falls back to next provider only when exhausted
 * 3. No manual intervention needed
 *
 * MULTI-ACCOUNT ROTATION FOR OPENROUTER:
 * - Rotates between multiple OpenRouter API keys
 * - 60s cooldown between requests to same account
 * - Enables 40K tokens/hour per account
 */
function getConfiguredProviders(): ProviderConfig[] {
  const providers: ProviderConfig[] = [];
  const geminiKey = process.env.RECAP_GEMINI_KEY || process.env.GEMINI_API_KEY || '';
  const nvidiaKey = process.env.RECAP_NVIDIA_KEY || '';
  const openRouterKeys = loadOpenRouterAccounts();

  // NVIDIA gets highest priority due to 2M token context
  if (nvidiaKey) {
    providers.push({
      name: 'nvidia',
      apiKey: nvidiaKey,
      priority: 1, // Highest priority - most token capacity
      tokenCapacity: 2000000, // 2M tokens for complex manga scripts
      models: [
        'nvidia/llama-3.3-70b-instruct',  // 2M tokens context - BEST for full chapter analysis
        'nemotron-3-nano-omni-30b-a3b-reasoning', // 2M tokens
        'qwen/qwen2.5-72b-instruct',      // 1.5M tokens
        'nvidia/llama-3.1-70b-instruct',  // 1M tokens
        'google/gemma-2-9b-it',           // 400K tokens fallback
      ],
    });
  }
  if (geminiKey) {
    providers.push({
      name: 'gemini',
      apiKey: geminiKey,
      priority: 2, // Second priority - good balance
      tokenCapacity: 1048576,
      models: [
        'gemini-3.8-flash',  // current flash head
        'gemini-3.5-flash-lite',
      ],
    });
  }

  // OPENROUTER: Add each account as separate entry for rotation
  openRouterKeys.forEach((account, idx) => {
    providers.push({
      name: 'openrouter',
      apiKey: account.apiKey,
      priority: 3, // Third priority - free tier with limits
      tokenCapacity: 500000,
      // Flag in models to identify rotation account
      models: ['openrouter-account-' + account.index],
      accountIndex: account.index,
    } as ProviderConfig & { accountIndex: number });
  });

  // Sort by token capacity (highest first) for optimal manga script generation
  return providers.sort((a, b) => b.tokenCapacity - a.tokenCapacity);
}

function getHealthyProviders(): ProviderConfig[] {
  return getConfiguredProviders().filter(p => isHealthy(p.name));
}

/**
 * OpenRouter free models, best first. Most slugs 404 or 429 on a given day;
 * the dead-model cache stops us from paying that latency on every call.
 */
const OPENROUTER_MODELS = [
  'google/gemma-4-31b-it:free',
  'nvidia/nemotron-3.5-lightning:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free'
];

const deadOpenRouterModels = new Map<string, number>();
const OPENROUTER_MODEL_DEAD_MS = 10 * 60_000;

function markOpenRouterModelDead(model: string): void {
  if (!deadOpenRouterModels.has(model)) {
    console.warn(`[OpenRouter] ${model} marked dead for this session.`);
  }
  deadOpenRouterModels.set(model, Date.now() + OPENROUTER_MODEL_DEAD_MS);
}

function liveOpenRouterModels(): string[] {
  const now = Date.now();
  const live = OPENROUTER_MODELS.filter((m) => (deadOpenRouterModels.get(m) || 0) < now);
  // If every slug is cold, retry the full list rather than never calling out.
  return live.length > 0 ? live : OPENROUTER_MODELS.slice(0, 2);
}

// ============================================================================
// Provider Implementations
// ============================================================================

const NVIDIA_URL = 'https://integrate.api.nvidia.com/v1';

async function callGemini(apiKey: string, model: string, prompt: string, systemPrompt?: string, image?: any[]): Promise<string | null> {
  try {
    const ai = new GoogleGenAI({ apiKey });
    const contents: any[] = image ? [...image, { text: prompt }] : [{ text: prompt }];
    // Use higher maxTokens for detailed manga script generation with proper context
    const config: any = {
      responseMimeType: 'application/json',
      temperature: 0.4,
      maxOutputTokens: 200000 // High token limit for detailed manga analysis
    };
    if (systemPrompt) config.systemInstruction = systemPrompt;
    const res = await ai.models.generateContent({ model, contents, config });
    const txt = res.text || '';
    if (txt.trim()) return txt.trim();
  } catch (e: any) {
    console.warn(`[Gemini ${model}] error:`, e?.message);
  }
  return null;
}

async function callNvidia(apiKey: string, model: string, messages: any[]): Promise<string | null> {
  try {
    // Use higher max_tokens for detailed manga script generation
    const modelInfo = MODEL_TOKEN_CAPACITY[model];
    const maxTokens = modelInfo?.maxTokens ? Math.min(modelInfo.maxTokens, 200000) : 100000;

    const res = await fetch(`${NVIDIA_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.4,
        reasoning_effort: 'none',
        chat_template_kwargs: { enable_thinking: false },
        max_tokens: Math.min(maxTokens, 4000),
        top_p: 0.95,
      }),
      signal: AbortSignal.timeout(180000)
    });
    if (!res.ok) return null;
    const data = await res.json() as any;
    const txt = data?.choices?.[0]?.message?.content;
    if (txt) return txt.trim();
  } catch (e: any) {
    console.warn(`[NVIDIA ${model}] error:`, e?.message);
  }
  return null;
}

async function callOpenRouterWithRotation(apiKey: string, messages: any[], image?: any[]): Promise<{ content: string; model: string } | null> {
  const allMsgs = image && image.length > 0
    ? [
        {
          role: 'user',
          content: image.map((part: any) =>
            part?.inlineData
              ? {
                  type: 'image_url',
                  image_url: {
                    url: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}`
                  }
                }
              : { type: 'text', text: part?.text || '' }
          )
        },
        ...messages
      ]
    : messages;

  for (const model of liveOpenRouterModels()) {
    try {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://ai.studio',
          'X-Title': 'Manga Recap Studio',
        },
        body: JSON.stringify({
          model,
          messages: allMsgs,
          temperature: 0.4,
          max_tokens: 4000,
          top_p: 0.95,
        }),
        signal: AbortSignal.timeout(120000)
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        // 404 / 402 mean the slug or the free quota is gone for this key:
        // stop retrying it for a while instead of burning every account.
        if (res.status === 404 || res.status === 402) {
          markOpenRouterModelDead(model);
        }
        console.warn(`[OpenRouter] ${model} HTTP ${res.status}:`, errText.slice(0, 120));
        continue;
      }

      const data = await res.json() as any;
      const txt = data?.choices?.[0]?.message?.content;
      if (txt && txt.trim()) return { content: txt.trim(), model };
    } catch (e: any) {
      console.warn(`[OpenRouter ${model}] error:`, e?.message);
    }
  }
  return null;
}

// ============================================================================
// Public API
// ============================================================================

export async function orchestratedChat(
  prompt: string,
  options?: { systemPrompt?: string; imageB64?: any[] }
): Promise<ChatResult | null> {
  const messages = options?.systemPrompt
    ? [{ role: 'system', content: options.systemPrompt }, { role: 'user', content: prompt }]
    : [{ role: 'user', content: prompt }];

  // FIRST: OpenRouter with account rotation.
  const openRouterKeys = loadOpenRouterAccounts();
  for (let i = 0; i < openRouterKeys.length; i++) {
    const account = await getNextOpenRouterAccount();
    if (!account) break;
    const result = await callOpenRouterWithRotation(account.apiKey, messages, options?.imageB64);
    if (result) {
      return { content: result.content, model: result.model, provider: 'openrouter', accountIndex: account.index };
    }
  }

  // SECOND: NVIDIA. This is the provider that actually answers on this machine,
  // so it must not be starved by OpenRouter slugs that 404 every time.
  const nvidiaKey = process.env.RECAP_NVIDIA_KEY || '';
  if (nvidiaKey) {
    const nvidiaModels = [
      'nvidia/llama-3.3-70b-instruct',
      'qwen/qwen2.5-72b-instruct',
      'nvidia/llama-3.1-70b-instruct',
      'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'
    ];
    for (const m of nvidiaModels) {
      const result = await callNvidia(nvidiaKey, m, messages);
      if (result) {
        resetQuota('nvidia');
        return { content: result, model: m, provider: 'nvidia' };
      }
    }
    recordFailure('nvidia', 'error');
  }

  // THIRD: Gemini as final fallback.
  const geminiKey = process.env.RECAP_GEMINI_KEY || process.env.GEMINI_API_KEY || '';
  if (geminiKey) {
    for (const m of ['gemini-3.8-flash', 'gemini-3.5-flash-lite']) {
      const result = await callGemini(geminiKey, m, prompt, options?.systemPrompt, options?.imageB64);
      if (result) {
        resetQuota('gemini');
        return { content: result, model: m, provider: 'gemini' };
      }
    }
    recordFailure('gemini', 'error');
  }

  console.warn('[AIOrchestrator] All providers exhausted for chat');
  return null;
}

export function hasAvailableProvider(): boolean {
  // OPENROUTER FIRST (as per user priority)
  if (loadOpenRouterAccounts().length > 0) return true;
  // Second: NVIDIA
  const nvidiaKey = process.env.RECAP_NVIDIA_KEY || '';
  if (nvidiaKey && isHealthy('nvidia')) return true;
  // Third: Gemini fallback
  const geminiKey = process.env.RECAP_GEMINI_KEY || process.env.GEMINI_API_KEY || '';
  if (geminiKey && isHealthy('gemini')) return true;
  return false;
}

export function getProviderStatus(): any[] {
  const nvidiaKey = process.env.RECAP_NVIDIA_KEY || '';
  const geminiKey = process.env.RECAP_GEMINI_KEY || process.env.GEMINI_API_KEY || '';

  // Build status in user-prioritized order: OpenRouter -> NVIDIA -> Gemini
  const results: any[] = [];

  // FIRST: OpenRouter accounts (highest priority per user request)
  loadOpenRouterAccounts().forEach(acc => {
    results.push({
      name: 'openrouter',
      healthy: acc.apiKey ? true : false,
      configured: true,
      priority: '1', // First priority
      account: `account-${acc.index}`,
      requestCount: acc.requestCount,
      cooldownActive: acc.cooldownActive ? (Date.now() - acc.cooldownActive) < ACCOUNT_COOLDOWN_MS : false,
      errorCount: 0,
    });
  });

  // SECOND: NVIDIA
  if (nvidiaKey) {
    const nvidias = getConfiguredProviders().filter(p => p.name === 'nvidia');
    nvidias.forEach(p => {
      results.push({
        name: p.name,
        healthy: isHealthy(p.name),
        configured: !!(p.apiKey),
        priority: '2', // Second priority
        account: 'primary',
        errorCount: health.get(p.name)?.errorCount || 0,
      });
    });
  }

  // THIRD: Gemini fallback
  if (geminiKey) {
    const geminis = getConfiguredProviders().filter(p => p.name === 'gemini');
    geminis.forEach(p => {
      results.push({
        name: p.name,
        healthy: isHealthy(p.name),
        configured: !!(p.apiKey),
        priority: '3', // Third priority
        account: 'primary',
        errorCount: health.get(p.name)?.errorCount || 0,
      });
    });
  }

  return results;
}

export function resetAllHealth() {
  health.clear();
}
