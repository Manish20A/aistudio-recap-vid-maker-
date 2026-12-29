import { GoogleGenAI } from '@google/genai';
import type { LLMChatFn } from './aiCharacterLearner.js';
import {
  ActionRead,
  ChapterStoryArc,
  CharacterBible,
  CharacterReferenceReport,
  CharacterRegistryEntry,
  PageTextPayload,
  ScriptCoverage,
  StoryMemoryState,
  YouTubePackaging
} from '../types/recap.js';
import {
  isScanlationOrPromoText,
  sanitizeOcrText,
  sanitizeRecapNarration,
  isScanlationCreditImage,
  isCardLikeScene,
  stripCardTextFromNarration
} from '../utils/scanlationCleaner.js';
import { isPrintedSetupLine, printedSetupText } from '../utils/printedSetup.js';
import { chooseSmartTransition, isConcreteTransition } from '../utils/transitionDirector.js';
import { cleanPrintedNarration, hasGarbledOcrToken, repeatsNarration } from '../utils/printedVoice.js';
import { isGarbledOcr } from './storyTreatment.js';
import { looksLikePanelDescription } from './storyTreatment.js';
import {
  buildFallbackPackaging,
  buildPackagingPrompt,
  normalizePackaging,
  type PackagingInput,
  type PackagingTimelinePoint
} from '../utils/packaging.js';
import {
  buildCastPromptBlock,
  buildCharacterHandles,
  buildProtagonistHandles,
  enforceCastLabels,
  isEpithetLikeName,
  mergeCastRoster,
  pickProtagonistEntry,
  type CastIdentity
} from './castIdentity.js';
import {
  auditNarrationNames,
  buildToneDirective,
  classifyBeat,
  findRepeatedUnknownNames,
  isCausalSetup,
  isDeadCard,
  isJunkCloseup,
  isStateEffect,
  isTitleCardText,
  editorialRank,
  planStoryBudget,
  polishScript,
  scorePanelValue,
  type ScreenBeat,
  type StoryTone
} from './scriptRules.js';
import {
  buildFallbackHook,
  buildNameRevealMap,
  canonicalizeSideSubject,
  capChapterStockPhrases,
  detectAnalysisVoice,
  detectGrammarIssue,
  findNearDuplicateNarration,
  findPlaceholderReference,
  findVagueNarration,
  hasRawLaughter,
  isBrokenNarration,
  isDescriptiveLine,
  isGenericReportLine,
  isGroundedInPanel,
  isInstructionLine,
  isMetaSynopsisText,
  isNarrationFragment,
  isShoutedTranscript,
  isStagingLine,
  isThemeOnlyLine,
  lintScriptLines,
  normalizePhrase,
  repairCaptionMisread,
  repairInterjectionNoise,
  repairParentheticalAlias,
  rewriteDescriptiveLines,
  rewriteHook,
  scrubCaptionWords,
  stripBridgeEverywhere,
  stripLeadingNoise,
  validateHook
} from './scriptDoctor.js';
import {
  applyNameCadence,
  buildCharacterRegistry,
  protagonistOf,
  renderCharacterRegistry,
  sanitizeCharacterRegistry
} from './characterNames.js';
import { auditCharacterReferences } from './characterReference.js';
import {
  condenseSummary,
  emptyStoryMemory,
  planChapterStory,
  refreshStoryMemory,
  renderStoryMemory,
  updateStoryMemory,
  type MemoryPanel
} from './storyMemory.js';
import {
  describeModelRoute,
  routeModels,
  type LlmStage
} from './modelRouting.js';
import { editChapter, type EditorResult, type PanelUnderstanding } from './storyEditor.js';
import {
  reconstructStory,
  renderReconstructionBlock,
  confirmUnknownClaims,
  type StoryReconstruction,
  type ReconstructedEvent,
  type ClaimConfirmationReport
} from './storyReconstruction.js';
import {
  buildStoryBeats,
  renderBeatBlock,
  auditBeatCoverage,
  type StoryBeatPlan,
  type BeatCoverageReport
} from './storyBeats.js';
import {
  buildCharacterBible,
  renderCharacterBibleBlock,
  summarizeCharacterBible,
  type BiblePanel
} from './characterBible.js';
import { verifyScript, verificationWarnings, type ScriptVerificationReport, type SentencePanelRef } from './scriptVerification.js';
import { auditPacing, formatClock, type PacingReport } from './pacingAudit.js';
import { auditEngagement, type EngagementAuditReport } from './engagementAudit.js';
import { scoreScript, type ScriptBenchmarkReport } from './scriptBenchmark.js';
import { rewriteFlaggedSentences, isScriptRepairEnabled } from './scriptRepair.js';
import {
  reviewNarrationQuality,
  improveNarrationQuality,
  fillSilentNarration,
  hasRawDialogueCopy,
  type QualityScene
} from './narrationQuality.js';
import {
  critiqueScript,
  renderCritiqueWarnings,
  isScriptCriticEnabled,
  type CritiqueResult
} from './scriptCritic.js';
import { normalizeActionRead, resolveActionReads, formatActionEvidence } from './actionReader.js';
import { buildOpenRouterChatFn, resetOpenRouterPool } from './openRouterPool.js';
import { cleanCastAlias, cleanPersonName } from './nameValidity.js';

/**
 * Current Gemini flash line. The 2.x IDs are retired: the API answers 404 and
 * tells the caller to use `gemini-3.8-flash` / `gemini-3.5-flash-lite`, so the
 * old list burned every attempt before falling through to another provider.
 */
export const GEMINI_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite'
];

/**
 * Current OpenRouter free models, best first. The old list (llama 3.3, qwen
 * 2.5, gemma 2, mistral 7b) has largely disappeared from the free tier; a stale
 * slug 404s and the writer silently falls back to raw vision captions.
 *
 * Vision model order: Gemma 4 31B first for quality, its faster 26B A4B
 * variant second, OpenRouter's modality-aware free router third, and the
 * previously flaky NVIDIA Super VL endpoint last.
 */
export const OPENROUTER_FREE_MODELS = [
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'openrouter/free',
  'nvidia/nemotron-3.5-super-vl:free'
];

const modelBackoff: Record<string, number> = {};

export function isModelAvailable(model: string): boolean {
  return Date.now() > (modelBackoff[model] || 0);
}

export function recordModelRateLimit(model: string, cooldownMs = 30000) {
  modelBackoff[model] = Date.now() + cooldownMs;
  console.warn(`[Model RateLimit] ${model} backed off for ${cooldownMs / 1000}s. Trying next model...`);
}

let geminiQuotaExhaustedUntil = 0;

export function isGeminiAvailable(): boolean {
  return Date.now() > geminiQuotaExhaustedUntil;
}

export function tripGeminiCircuitBreaker(cooldownMs = 45000) {
  geminiQuotaExhaustedUntil = Date.now() + cooldownMs;
  console.warn(`[Gemini Circuit Breaker] Tripped! Pausing Gemini calls for ${cooldownMs / 1000}s.`);
}

/**
 * Reads the provider's own retry hint out of an error message:
 * "Please retry in 3h23m0.8s.", `"retryDelay":"123s"`, or a retry-after-like
 * number of seconds. Returns null when the message carries no hint.
 */
function parseRetryDelayMs(msg: string): number | null {
  const clock = msg.match(/retry\s+in\s+(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:([\d.]+)\s*s)?/i);
  if (clock && (clock[1] || clock[2] || clock[3])) {
    const ms =
      (Number(clock[1] || 0) * 3600 + Number(clock[2] || 0) * 60 + Number(clock[3] || 0)) * 1000;
    if (ms > 0) return ms;
  }
  const delay = msg.match(/"?retrydelay"?\s*[:=]\s*"?([\d.]+)s/i);
  if (delay) {
    const ms = Number(delay[1]) * 1000;
    if (ms > 0) return ms;
  }
  return null;
}

function checkAndTripGemini(err: any, model?: string): void {
  const msg = String(err?.message || '').toLowerCase();
  const status = String(err?.status || '').toLowerCase();

  // A 404 means the model id does not exist for this key. Retrying it on every
  // batch is pure latency, so it is parked for the session.
  if (
    model &&
    (msg.includes('404') || msg.includes('not found') || status.includes('404'))
  ) {
    recordModelRateLimit(model, 15 * 60_000);
    return;
  }

  // A daily free-tier cap does not clear in 30 seconds. Park the model for the
  // provider's own retry hint (clamped between 30 minutes and 6 hours) so every
  // later batch skips Gemini immediately and goes to the fallback instead of
  // paying a retry loop per contact sheet.
  const dailyQuota =
    /per\s*day|requests?\s+per\s+day|daily\s+(?:limit|quota)|free\s*tier.*day/i.test(msg);
  if (
    msg.includes('429') ||
    msg.includes('resource_exhausted') ||
    msg.includes('quota exceeded') ||
    status.includes('429') ||
    status.includes('resource_exhausted')
  ) {
    if (model) {
      const hint = parseRetryDelayMs(msg);
      const cooldown = dailyQuota
        ? Math.min(6 * 60 * 60_000, Math.max(30 * 60_000, hint ?? 60 * 60_000))
        : Math.max(60_000, hint ?? 60_000);
      recordModelRateLimit(model, cooldown);
    }
    return;
  }

  // 503 "high demand" is temporary but rarely clears within one batch. A
  // two-minute park lets the remaining sheets return straight to the fallback.
  if (
    msg.includes('503') ||
    msg.includes('unavailable') ||
    status.includes('503') ||
    status.includes('unavailable')
  ) {
    if (model) {
      recordModelRateLimit(model, 120_000);
    }
  }
}

export function getGeminiClients(clientKey?: string): { client: GoogleGenAI; keyName: string; apiKey: string }[] {
  const clients: { client: GoogleGenAI; keyName: string; apiKey: string }[] = [];
  const keys: { key: string; name: string }[] = [];

  if (clientKey && clientKey.trim()) {
    keys.push({ key: clientKey.trim(), name: 'User-Provided Key' });;
  }
  if (process.env.GEMINI_API_KEY && !keys.some(k => k.key === process.env.GEMINI_API_KEY)) {
    keys.push({ key: process.env.GEMINI_API_KEY, name: 'Environment Key' });
  }
  // Note: there used to be a hardcoded "Direct User Key" here. It always came
  // back 401 ACCESS_TOKEN_TYPE_UNSUPPORTED, so every run wasted a request and
  // spammed the console with a failure that looked like a real outage.

  for (const item of keys) {
    try {
      clients.push({
        client: new GoogleGenAI({
          apiKey: item.key,
          httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
        }),
        keyName: item.name,
        apiKey: item.key
      });
    } catch { }
  }
  return clients;
}

// ============================================================================
// LLM chat helper (Gemini -> NVIDIA -> OpenRouter)
//
// Restored from the last working build (dist/server.cjs). apiRouter.ts imports
// buildLlmChatFn from here, but it had gone missing from source, which made the
// whole server fail to boot with "Export named 'buildLlmChatFn' not found".
// ============================================================================
// Credentials must come from local environment configuration. Never embed a
// provider key in source: it can be copied, abused, or accidentally charged.
const DEFAULT_NVIDIA_KEY = process.env.RECAP_NVIDIA_KEY || '';
const NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1';

export const NVIDIA_FREE_MODELS = [
  // Known-good on this account. The reasoning models need reasoning_effort
  // 'none' (set in callNVIDIAChat) or they answer with empty content. The 70B
  // instruct models lead: the small reasoning model writes caption fragments.
  'nvidia/llama-3.3-70b-instruct',
  'qwen/qwen2.5-72b-instruct',
  'nvidia/llama-3.1-70b-instruct',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'mistralai/mistral-7b-instruct',
  'google/gemma-2-9b-it'
];

// Vision-capable NVIDIA endpoints. The whole studio used to depend on Gemini for
// reading contact sheets; when the Gemini key is missing or its quota is spent,
// every panel lost its visualDescription and the narrator had nothing to work
// from. The Llama 3.2 vision endpoints were retired (HTTP 410), so this list is
// built from the models the account can actually reach today.
//   - nano omni: fastest, emits clean JSON (preferred)
//   - super-vl:  larger, slower, sometimes unescapes quotes in JSON
export const NVIDIA_VISION_MODELS = [
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'nvidia/nemotron-3.5-super-vl-120b-a12b'
];

/** Parses JSON even when a model wraps it in prose or code fences. */
export function parseJsonLoose(raw: string): any | null {
  if (!raw) return null;
  const text = raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(text);
  } catch { }
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(text.slice(first, last + 1));
    } catch { }
  }
  return null;
}

/**
 * Normalize the provenance block from the vision pass.
 *
 * The fields are optional: an older provider that does not return them still
 * produces a usable panel, and nothing downstream crashes on a partial answer.
 */
function normalizePanelUnderstanding(item: any): PanelUnderstanding | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const list = (value: unknown, max = 8): string[] => {
    if (Array.isArray(value)) {
      return value
        .map((entry) => (typeof entry === 'string' ? entry.replace(/\s+/g, ' ').trim() : ''))
        .filter(Boolean)
        .slice(0, max);
    }
    if (typeof value === 'string' && value.trim()) return [value.replace(/\s+/g, ' ').trim()];
    return [];
  };
  const observed = list(item.observed);
  const stated = list(item.stated);
  const inferred = list(item.inferred);
  const unknown = list(item.unknown);
  const location = typeof item.location === 'string' ? item.location.trim() : '';
  const storyFunction = typeof (item.storyFunction ?? item.story_function) === 'string'
    ? String(item.storyFunction ?? item.story_function).trim()
    : '';
  const confidenceRaw = typeof item.confidence === 'number' ? item.confidence : Number(item.confidence);
  const confidence = Number.isFinite(confidenceRaw)
    ? Math.min(1, Math.max(0, confidenceRaw))
    : undefined;
  if (
    observed.length === 0 && stated.length === 0 && inferred.length === 0 &&
    unknown.length === 0 && !location && !storyFunction && confidence === undefined
  ) {
    return undefined;
  }
  return {
    observed: observed.length > 0 ? observed : undefined,
    stated: stated.length > 0 ? stated : undefined,
    inferred: inferred.length > 0 ? inferred : undefined,
    unknown: unknown.length > 0 ? unknown : undefined,
    location: location || undefined,
    storyFunction: storyFunction || undefined,
    confidence
  };
}

/**
 * Reads one contact sheet with an NVIDIA vision model and returns raw JSON text.
 * Returns null when no key is configured or every model refuses the request.
 */
async function callNVIDIAVision(
  prompt: string,
  inline:
    | { mimeType: string; data: string }
    | Array<{ mimeType: string; data: string }>,
  userKey?: string,
  options: { tokenBudgets?: number[]; timeoutMs?: number } = {}
): Promise<string | null> {
  // Read the key at call time: when the env is injected after this module is
  // evaluated, a module-level constant is empty and every vision call is
  // silently skipped.
  const apiKey = userKey || process.env.RECAP_NVIDIA_KEY || DEFAULT_NVIDIA_KEY;
  if (!apiKey) {
    console.warn('[NVIDIA Vision] No NVIDIA key configured; cannot read contact sheets.');
    return null;
  }

  const images = Array.isArray(inline) ? inline : [inline];
  const tokenBudgets = options.tokenBudgets ?? [4000, 9000];
  const timeoutMs = options.timeoutMs ?? 240000;

  for (const model of NVIDIA_VISION_MODELS) {
    // A sheet that hits finish_reason "length" is truncated mid-JSON, which
    // silently dropped panels #129–132 on a previous run. Retry once with a
    // larger budget before accepting a partial answer.
    for (const tokenBudget of tokenBudgets) {
      try {
        const startedAt = Date.now();
        const res = await fetch(`${NVIDIA_BASE_URL}/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'User-Agent': 'Manga-Recap-Studio'
          },
          body: JSON.stringify({
            model,
            temperature: 0.2,
            // This is a reasoning model. Left alone it spends the entire token
            // budget thinking (finish_reason "length", empty content, 240s+ per
            // sheet). With reasoning disabled it answers a 4-panel sheet in ~5s.
            reasoning_effort: 'none',
            chat_template_kwargs: { enable_thinking: false },
            max_tokens: tokenBudget,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: prompt },
                  ...images.map((img) => ({
                    type: 'image_url',
                    image_url: { url: `data:${img.mimeType};base64,${img.data}` }
                  }))
                ]
              }
            ]
          }),
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          console.warn(`[NVIDIA Vision] ${model} HTTP ${res.status}:`, errText.slice(0, 160));
          break;
        }
        const data = await res.json();
        const content = data?.choices?.[0]?.message?.content;
        const finish = data?.choices?.[0]?.finish_reason;
        console.log(
          `[NVIDIA Vision] ${model} ${res.status} in ${((Date.now() - startedAt) / 1000).toFixed(1)}s ` +
          `finish=${finish} tokens=${tokenBudget} content=${(content || '').length}b`
        );
        if (content && content.trim()) {
          if (finish === 'length' && tokenBudget < 9000) {
            console.warn('[NVIDIA Vision] Sheet truncated; retrying with a larger token budget.');
            continue;
          }
          if (finish === 'length') {
            console.warn('[NVIDIA Vision] Sheet still truncated at 9000 tokens; panels may be missing.');
          }
          return content.trim();
        }
      } catch (err: any) {
        console.warn(`[NVIDIA Vision] ${model} notice:`, err?.message);
        break;
      }
    }
  }
  return null;
}

/**
 * NVIDIA's chat endpoint used to wait 180s per model, so a dead route could
 * spend eighteen minutes before the fallback ran. A transport failure is common
 * to every model on the account, so two in a row park the provider for a while.
 */
let nvidiaDeadUntil = 0;
let nvidiaNetworkFailures = 0;
let nvidiaConsecutiveFailures = 0;
const nvidiaModelDeadUntil = new Map<string, number>();

async function callNVIDIAChat(
  messages: Array<{ role: string; content: string }>,
  userKey?: string,
  modelOverride?: string,
  modelsOverride?: string[]
): Promise<{ content: string; model: string } | null> {
  if (Date.now() < nvidiaDeadUntil) return null;
  const apiKey = userKey || process.env.RECAP_NVIDIA_KEY || DEFAULT_NVIDIA_KEY;
  if (!apiKey) {
    console.warn('[NVIDIA Chat] No API key available');
    return null;
  }
  const now = Date.now();
  const models = (modelsOverride && modelsOverride.length > 0
    ? modelsOverride
    : modelOverride
      ? [modelOverride]
      : NVIDIA_FREE_MODELS).filter((model) => (nvidiaModelDeadUntil.get(model) || 0) < now);
  if (models.length === 0) return null;
  console.log('[NVIDIA Chat] Trying models:', models);
  let attempted = false;

  for (const model of models) {
    if (Date.now() < nvidiaDeadUntil) break;
    try {
      console.log('[NVIDIA Chat] Trying model:', model);
      attempted = true;
      const res = await fetch(`${NVIDIA_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'User-Agent': 'Manga-Recap-Studio'
        },
        body: JSON.stringify({
          model,
          messages,
          temperature: 0.4,
          // Same fix as the vision path: reasoning models otherwise spend the
          // whole budget thinking and answer with empty content.
          reasoning_effort: 'none',
          chat_template_kwargs: { enable_thinking: false },
          max_tokens: 4000
        }),
        signal: AbortSignal.timeout(45_000)
      });
      // A response, even an error, proves the network path is alive.
      nvidiaNetworkFailures = 0;
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        if (res.status === 401 || res.status === 403) {
          nvidiaDeadUntil = Date.now() + 10 * 60_000;
          console.warn(`[NVIDIA Chat] Credentials rejected (HTTP ${res.status}); NVIDIA paused for 10 min.`);
          break;
        }
        if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
          // Capacity pressure: park this model briefly and move on instead of
          // retrying it on every later pass.
          const retryHeader = res.headers.get('retry-after');
          const retryAfter = retryHeader ? Number(retryHeader) : NaN;
          const cooldownMs = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(10 * 60_000, Math.max(15_000, retryAfter * 1000))
            : 60_000;
          nvidiaModelDeadUntil.set(model, Date.now() + cooldownMs);
          console.warn(`[NVIDIA Chat] ${model} busy (HTTP ${res.status}); cooling down ${Math.round(cooldownMs / 1000)}s.`);
          continue;
        }
        if (res.status === 400 || res.status === 404) {
          nvidiaModelDeadUntil.set(model, Date.now() + 10 * 60_000);
          console.warn(`[NVIDIA Chat] ${model} retired for 10 min (HTTP ${res.status}):`, errText.slice(0, 150));
          continue;
        }
        console.warn(`[NVIDIA Chat] ${model} returned HTTP ${res.status}:`, errText.slice(0, 150));
        continue;
      }
      const data = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      if (content && content.trim()) {
        nvidiaConsecutiveFailures = 0;
        console.log('[NVIDIA Chat] Success with model:', model);
        return { content: content.trim(), model };
      } else {
        console.warn(`[NVIDIA Chat] ${model} returned empty content`);
      }
    } catch (err: any) {
      const message = String(err?.message || err);
      if (err?.name === 'AbortError' || err?.name === 'TimeoutError'
        || /fetch failed|network|ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|socket hang up|aborted/i.test(message)) {
        nvidiaNetworkFailures++;
        if (nvidiaNetworkFailures >= 2) {
          nvidiaDeadUntil = Date.now() + 2 * 60_000;
          console.warn('[NVIDIA Chat] Network unreachable twice — NVIDIA paused for 2 min.');
          break;
        }
      }
      console.warn(`[NVIDIA Chat] ${model} notice:`, message);
    }
  }
  // Two whole passes without an answer park NVIDIA briefly so later stages
  // fail over immediately instead of repeating the same dead model sweep.
  if (attempted && Date.now() >= nvidiaDeadUntil) {
    nvidiaConsecutiveFailures++;
    if (nvidiaConsecutiveFailures >= 2) {
      nvidiaDeadUntil = Date.now() + 3 * 60_000;
      nvidiaConsecutiveFailures = 0;
      console.warn('[NVIDIA Chat] provider paused for 3 min after repeated failures; failing over.');
    }
  }
  return null;
}

/**
 * Builds an LLM chat callback for callers that accept one (e.g. character
 * discovery). The order is controlled by `RECAP_PROVIDER_ORDER`; when it is
 * unset only OpenRouter is tried. A provider that is not configured is skipped,
 * and a provider that fails falls through to the next one in the chain.
 * Returns undefined when no provider is configured.
 */
export type LlmProviderName = 'openrouter' | 'gemini' | 'nvidia' | 'freellm';

/**
 * The provider order for every text pass.
 *
 * OpenRouter is the default primary because it is the only provider with
 * multiple rotating keys on this machine. Set
 * `RECAP_PROVIDER_ORDER=gemini,nvidia,openrouter` to put Gemini back first.
 * Unknown names are ignored; a missing provider is skipped at call time.
 */
const KNOWN_PROVIDERS = new Set<LlmProviderName>(['openrouter', 'gemini', 'nvidia', 'freellm']);

export function providerOrder(): LlmProviderName[] {
  // Respect RECAP_PROVIDER_ORDER (e.g. "openrouter,gemini,nvidia") so a free
  // OpenRouter 503 can fail over to a configured Gemini or NVIDIA key instead
  // of killing the run. Unknown names are ignored. No env -> OpenRouter only,
  // preserving the free-first default.
  const raw = (process.env.RECAP_PROVIDER_ORDER || '').trim();
  const order: LlmProviderName[] = [];
  for (const part of raw.split(/[,\s;]+/)) {
    const name = part.trim().toLowerCase() as LlmProviderName;
    if (!KNOWN_PROVIDERS.has(name) || order.includes(name)) continue;
    order.push(name);
  }
  return order.length > 0 ? order : ['openrouter'];
}

/**
 * Process-wide provider health. Every stage builds its own chat closure, so
 * failure state kept inside the closure was forgotten between passes and the
 * same dead provider was retried over and over. Two failed passes park the
 * provider for five minutes for every stage; a success clears the strikes.
 */
const PROVIDER_FAILURE_THRESHOLD = 2;
const PROVIDER_PAUSE_MS = 5 * 60_000;
const providerFailures = new Map<LlmProviderName, number>();
const providerDeadUntil = new Map<LlmProviderName, number>();

/** Clear shared provider cooldowns (new chapter/link or tests). */
export function resetProviderHealth(): void {
  providerFailures.clear();
  providerDeadUntil.clear();
  nvidiaDeadUntil = 0;
  nvidiaNetworkFailures = 0;
  nvidiaModelDeadUntil.clear();
}

export function buildLlmChatFn(
  userGeminiKey?: string,
  userOpenRouterKey?: string,
  options: { stage?: LlmStage } = {}
): LLMChatFn | undefined {
  const geminiClients = providerOrder().includes('gemini') ? getGeminiClients(userGeminiKey) : [];
  const nvidiaKey = process.env.RECAP_NVIDIA_KEY || DEFAULT_NVIDIA_KEY;
  // Each stage gets its own ordered model lists (planning vs narration) while
  // the provider chain below stays shared, so failover behaviour is unchanged.
  const route = routeModels(options.stage, {
    gemini: GEMINI_MODELS,
    nvidia: NVIDIA_FREE_MODELS,
    openrouter: OPENROUTER_FREE_MODELS
  });
  // The pool rotates every configured key and every live free model. It replaces
  // the old single-key loop, which died the moment one key hit its daily cap.
  const openRouterChat = buildOpenRouterChatFn(userOpenRouterKey, { models: route.openrouter, waitForQuota: false });
  const order = providerOrder();

  if (geminiClients.length === 0 && !nvidiaKey && !openRouterChat) return undefined;
  console.log(`[LLMChatFn] Provider order: ${order.join(' -> ')}`);
  console.log(`[LLMChatFn] Stage route: ${describeModelRoute(route)}`);

  // Fail fast across passes. Once a provider has failed twice in this run, the
  // remaining passes skip it instead of paying its timeout again; the next
  // provider takes over immediately. A success clears the counter.
  const noteProviderFailure = (provider: LlmProviderName, detail: string) => {
    const count = (providerFailures.get(provider) || 0) + 1;
    providerFailures.set(provider, count);
    if (count >= PROVIDER_FAILURE_THRESHOLD) {
      providerDeadUntil.set(provider, Date.now() + PROVIDER_PAUSE_MS);
      providerFailures.set(provider, 0);
      console.warn(
        `[LLMChatFn] ${provider} paused for ${PROVIDER_PAUSE_MS / 60_000} min after ${count} failed passes (${detail}); skipping it.`
      );
    }
  };
  const noteProviderSuccess = (provider: LlmProviderName) => {
    providerFailures.set(provider, 0);
    providerDeadUntil.delete(provider);
  };

  return async (messages) => {
    const systemText = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    // The API needs Content[] with parts[]. Passing {role, content} makes the
    // SDK emit a part with no payload and the request dies with
    // "parts[0].data: required oneof field 'data' must have one initialized field"
    // — which silently disabled character discovery on every run.
    const contents = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }]
      }));

    for (const provider of order) {
      if ((providerDeadUntil.get(provider) || 0) > Date.now()) continue;
      if (provider === 'openrouter') {
        if (!openRouterChat) continue;
        const content = await openRouterChat(messages);
        if (content) {
          noteProviderSuccess('openrouter');
          return content;
        }
        noteProviderFailure('openrouter', 'null/empty content');
        console.warn('[LLMChatFn] OpenRouter returned null/empty content; trying next provider.');
        continue;
      }

      if (provider === 'gemini') {
        if (geminiClients.length === 0) continue;
        for (const { client: ai, keyName } of (providerOrder().includes('gemini') ? geminiClients : [])) {
          for (const model of route.gemini) {
            if (!isModelAvailable(model)) continue;
            try {
              const response = await ai.models.generateContent({
                model,
                contents: contents as any,
                config: {
                  responseMimeType: 'application/json',
                  temperature: 0.4,
                  ...(systemText ? { systemInstruction: systemText } : {})
                }
              });
              const text = response.text || '';
              if (text.trim()) {
                noteProviderSuccess('gemini');
                return text.trim();
              }
            } catch (err: any) {
              checkAndTripGemini(err, model);
              console.warn(`[LLMChatFn] Gemini ${model} (${keyName}) notice:`, err?.message);
            }
          }
        }
        noteProviderFailure('gemini', 'no model returned content');
        continue;
      }

      if (provider === 'nvidia') {
        if (!nvidiaKey) {
          console.warn('[LLMChatFn] No NVIDIA key available');
          continue;
        }
        console.log('[LLMChatFn] Trying NVIDIA...');
        const result = await callNVIDIAChat(messages, nvidiaKey, undefined, route.nvidia);
        if (result?.content) {
          console.log('[LLMChatFn] NVIDIA succeeded with model:', result.model);
          noteProviderSuccess('nvidia');
          return result.content;
        }
        noteProviderFailure('nvidia', 'null/empty content');
        console.warn('[LLMChatFn] NVIDIA returned null/empty content');
      }
    }

    const freeLlmKey = (process.env.FREELLMAPI_KEY || process.env.API_KEY || '').trim();
    if (freeLlmKey) {
      const freeLlmUrl = (process.env.FREELLMAPI_URL || 'http://127.0.0.1:31415/v1/chat/completions').trim();
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 45_000);
        const res = await fetch(freeLlmUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${freeLlmKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model: process.env.FREELLMAPI_MODEL || 'auto',
            messages,
            max_tokens: 16000
          }),
          signal: controller.signal
        });
        clearTimeout(timer);
        if (res.ok) {
          const data = await res.json().catch(() => null);
          const content = data?.choices?.[0]?.message?.content;
          if (typeof content === 'string' && content.trim()) {
            console.log('[LLMChatFn] FreeLLMAPI succeeded via local gateway');
            return content.trim();
          }
        }
      } catch {
        // Local FreeLLMAPI gateway not running
      }
    }

    return null;
  };
}

export interface PanelInput {
  index: number;
  id: string;
  imageUrl: string;
  ocrText?: string;
  visualDescription?: string;
  characters?: string[];
}

export interface SceneVisionData {
  index: number;
  ocrText: string;
  visualDescription: string;
  characters: string[];
  /** Structured physical read; preferred over prose when they disagree. */
  actionRead?: ActionRead;
}

export interface GeneratedSceneScript {
  panelIndex: number;
  narration: string;
  estimatedSeconds: number;
  cameraMotion: 'pan-down' | 'zoom-in' | 'zoom-out' | 'pan-left' | 'drift' | 'static' | 'whip-zoom' | string;
  transition:
    | 'auto'
    | 'cross-fade'
    | 'hard-cut'
    | 'flash-cut'
    | 'dip-to-black'
    | 'whip-zoom'
    | 'whip-left'
    | 'slide-up'
    | 'slide-down'
    | 'zoom-through'
    | 'blur-dissolve'
    | 'slash-wipe'
    | 'glitch-reset'
    | string;
  sfx: 'none' | 'whoosh' | 'dramatic_chord' | 'sword_clash' | 'tension_riser' | string;
  intensity: 'low' | 'medium' | 'high' | 'climax';
  keep?: boolean;
  isDuplicate?: boolean;
  flagReason?: string;
  ocrText?: string;
  visualDescription?: string;
  characters?: string[];
  /** Physical read that produced this line (mechanics, transition). */
  actionRead?: ActionRead;
}

export interface ScriptGenerationResult {
  seriesTitle?: string;
  hook: string;
  scenes: GeneratedSceneScript[];
  purgedSceneIndices?: number[];
  /** Coverage report so the operator can see what was skipped and why. */
  coverage?: ScriptCoverage;
  /** Locked cast for this series (assigned names included). */
  characterRegistry?: CharacterRegistryEntry[];
  /** Story state handed to the next chapter of the same series. */
  storyMemory?: StoryMemoryState;
  /** Name / pronoun audit produced by this script pass. */
  characterReferenceReport?: CharacterReferenceReport;
  /** Stable series identity used to scope the memory. */
  seriesKey?: string;
  /**
   * Chronological event timeline reconstructed from every panel before pruning.
   * Evidence, not narration: each claim is tagged observed/stated/inferred/unknown.
   */
  storyReconstruction?: StoryReconstruction;
  /**
   * Result of the confirmation pass over `unknown` claims. Confirmed claims are
   * promoted to observed/stated; unresolved ones are marked so narration never
   * treats them as facts.
   */
  claimConfirmation?: ClaimConfirmationReport;
  /** Durable character facts (series) plus this chapter's reading. */
  characterBible?: CharacterBible;
  /**
   * Ranked beats derived from the reconstruction. The recap carries every
   * must-include beat; selection protects their panels from the budget trim.
   */
  storyBeats?: StoryBeatPlan;
  /**
   * Deterministic grounding report for the finished narration: temporal
   * leakage, inference narrated as fact, and unsupported numbers.
   */
  verification?: ScriptVerificationReport;
  /**
   * Optional in-place repair of flagged sentences. Only present when
   * ENABLE_SCRIPT_REWRITE is set.
   */
  repair?: {
    /** Flagged sentences offered to the model. */
    requested: number;
    /** Sentences actually rewritten. */
    rewritten: number;
    /** Proposals rejected by validation. */
    rejected: number;
  };
  /**
   * Whether every must-include beat survived to a narrated scene.
   */
  beatCoverage?: BeatCoverageReport;
  /**
   * Projected runtime vs the requested chapter length plus sentence-rhythm
   * findings. Report-only: it never cuts or rewrites a line.
   */
  pacing?: PacingReport;
  /**
   * Deterministic eight-dimension quality score for this chapter. Cheap enough
   * to run on every script and useful for comparing five-chapter benchmark runs.
   */
  benchmark?: ScriptBenchmarkReport;
  /**
   * Optional LLM critique of the finished script. Only present when
   * ENABLE_SCRIPT_CRITIC is set; the default path never calls the model.
   */
  critique?: CritiqueResult;
  providerUsed: string;
  modelUsed: string;
}

/**
 * Converts a base64 data URL or remote/proxy URL into an inlineData part for Gemini Vision
 */
async function fetchImageInlineData(urlOrData: string): Promise<{ mimeType: string; data: string } | null> {
  if (!urlOrData) return null;
  if (urlOrData.startsWith('data:')) {
    const match = urlOrData.match(/^data:([^;]+);base64,(.+)$/);
    if (match) {
      return { mimeType: match[1], data: match[2] };
    }
  }

  try {
    let target = urlOrData;
    if (target.startsWith('/api/proxy-image?url=')) {
      const parsed = new URL(target, 'http://localhost:3000');
      const real = parsed.searchParams.get('url');
      if (real) target = real;
    }

    if (target.startsWith('http://') || target.startsWith('https://')) {
      const res = await fetch(target, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });
      if (res.ok) {
        const ab = await res.arrayBuffer();
        const mimeType = (res.headers.get('content-type') || 'image/jpeg').split(';')[0];
        return {
          mimeType,
          data: Buffer.from(ab).toString('base64')
        };
      }
    }
  } catch (e) {
    console.warn('Could not fetch image for Gemini:', e);
  }
  return null;
}

/**
 * STEP A: PRE-SLICING CHAPTER ANALYSIS
 * Before slicing the vertical strip or comic pages into panels, the AI analyzes
 * all pages/screens to understand the complete story arc, character roster, plot progression,
 * and key emotional beats.
 */
export interface StoryboardInput {
  batchIndex: number;
  sceneIndices: number[];
  compositeImageUrl: string;
  /**
   * Per-panel evidence the client already extracted locally (crop OCR, vision
   * notes when available, cast labels). Used as the fallback when the contact
   * sheet vision pass is unavailable, so a provider outage cannot erase the
   * chapter's evidence.
   */
  scenes?: Array<{
    index: number;
    ocrText?: string;
    visualDescription?: string;
    titleFoldedText?: string;
    charactersPresent?: string[];
    actionRead?: ActionRead;
    /** Pure speech-bubble panel: kept for its OCR, never preferred over artwork. */
    bubbleOnly?: boolean;
  }>;
}

export async function analyzeChapterStoryArc(
  pages: { index: number; imageUrl: string }[],
  seriesTitle?: string,
  _userOpenRouterKey?: string,
  userGeminiKey?: string
): Promise<ChapterStoryArc> {
  // Filter out any known scanlation credit pages from multimodal sampling
  const candidatePages = pages.filter(p => !isScanlationCreditImage(p.imageUrl));
  const cleanPages = candidatePages.length > 0 ? candidatePages : pages;

  // Sample across the whole chapter, not three hand-picked pages. Three images
  // could miss a cast member or the actual climax entirely. Six evenly spaced
  // samples give the tone, names and arc without pushing one vision call past
  // the endpoint deadline.
  const lastIdx = cleanPages.length - 1;
  const sampleCount = Math.min(6, Math.max(1, cleanPages.length));
  const wantIdx = [...new Set(
    Array.from({ length: sampleCount }, (_, k) =>
      sampleCount === 1 ? 0 : Math.round((k * lastIdx) / (sampleCount - 1))
    )
  )].filter((i) => i >= 0 && i < cleanPages.length);
  const sampledPages = wantIdx.map((i) => cleanPages[i]);

  // Fetch image parts for multimodal inspection
  const imageParts: any[] = [];
  for (const p of sampledPages) {
    try {
      const inline = await fetchImageInlineData(p.imageUrl);
      if (inline && inline.data.length < 2_500_000) {
        imageParts.push({
          inlineData: {
            mimeType: inline.mimeType,
            data: inline.data
          }
        });
      }
    } catch {
      // Continue if an image fails
    }
  }

  const prompt = `
You are the master narrative director for a top-tier YouTube Manga/Manhwa Recap Channel.
Examine this chapter using Computer Vision (Series hint: "${seriesTitle || 'Manhwa Chapter'}").

Perform a detailed PRE-SLICING STORY & CHARACTER ANALYSIS WITH OCR TEXT EXTRACTION:
1. Identify the actual characters shown: names (if visible in dialogue or context), roles, appearance, and actions.
2. EXTRACT SPEECH & DIALOGUE: Transcribe notable speech bubble dialogue, sound effects, or narrator boxes visible in the artwork.
3. Formulate a comprehensive plot synopsis of what takes place in this chapter (beginning setup, conflict escalation, climax clash, and cliffhanger ending).
4. Provide a panel-by-panel breakdown of the sampled screens, describing the visual action and any dialogue.
   For each sampled panel also record its physical mechanics in "actionRead" (action, pose, hands, facing, contact, motionCues, lookTarget, transition, confidence). A still frame cannot show intent: a fist drawn back is a wind-up, not a salute.
5. Establish the tone matching the actual art and story (e.g. Action, Drama, Romance, School, Mystery, Fantasy, Comedy).

CRITICAL RULE: DO NOT extract scanlation team credits, translator notes, discord links, donation requests, or "support the artists" end cards. If any screen is a credit or promo card, IGNORE IT completely. Only extract genuine IN-UNIVERSE manga/manhwa story dialogue.

Output strictly valid JSON conforming to this schema:
{
  "seriesTitle": "Detected or confirmed title",
  "genreTone": "e.g. High-Stakes Action / Urban Drama / Dark Fantasy",
  "synopsis": "A clear 3-4 sentence summary of what happens in this chapter",
  "characters": [
    { "name": "Character Name", "role": "Protagonist / Antagonist / Ally", "appearanceOrPower": "visual appearance and ability description" }
  ],
  "extractedDialogue": [
    "Important quote or dialogue line 1",
    "Important quote or dialogue line 2"
  ],
  "panelSummaries": [
    { "panelIndex": 0, "visualDescription": "What is shown happening visually", "ocrText": "Dialogue found in bubble", "characters": ["Hero"], "actionRead": { "action": "physical verb phrase", "hands": "hand shape and position", "pose": "stance", "motionCues": ["impact burst"], "transition": "what changed since the previous panel" } }
  ],
  "keyMoments": [
    { "beat": "Opening Situation", "description": "Story situation at the beginning of the chapter" },
    { "beat": "Rising Conflict", "description": "How the tension or confrontation escalates" },
    { "beat": "Decisive Clash", "description": "The peak action, turnaround, or revelation" },
    { "beat": "Cliffhanger", "description": "The concluding suspense that leads into the next chapter" }
  ],
  "fullNarrativeFlow": "A chronological narrative walkthrough tracking the events across the chapter"
}
`;

  // Free OpenRouter vision model first; no direct Gemini/NVIDIA provider call
  // is made on the free-only default path.
  const openRouterVision = buildOpenRouterChatFn(_userOpenRouterKey, {
    models: [
      'google/gemma-4-31b-it:free',
      'google/gemma-4-26b-a4b-it:free',
      'openrouter/free',
      'nvidia/nemotron-3.5-super-vl:free'
    ],
    maxTokens: 12000,
    waitForQuota: false
  });
  if (openRouterVision && imageParts.length > 0) {
    const content = [
      ...imageParts.map((part) => ({
        type: 'image_url',
        image_url: { url: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}` }
      })),
      { type: 'text', text: prompt + '\n\nRespond strictly with valid JSON.' }
    ];
    const raw = await openRouterVision([{ role: 'user', content } as any]);
    const parsed = parseJsonLoose(raw || '');
    if (parsed?.synopsis && parsed?.keyMoments) {
      return {
        seriesTitle: parsed.seriesTitle || seriesTitle,
        genreTone: parsed.genreTone || 'Story Arc',
        synopsis: parsed.synopsis,
        characters: Array.isArray(parsed.characters) ? parsed.characters : [],
        extractedDialogue: (parsed.extractedDialogue || []).map((q: string) => sanitizeOcrText(q)).filter(Boolean),
        panelSummaries: (parsed.panelSummaries || []).map((ps: any) => ({
          ...ps,
          ocrText: sanitizeOcrText(ps.ocrText || ''),
          visualDescription: isScanlationOrPromoText(ps.visualDescription) ? 'Dynamic confrontation' : (ps.visualDescription || ''),
          actionRead: normalizeActionRead(ps.actionRead)
        })),
        keyMoments: parsed.keyMoments,
        fullNarrativeFlow: parsed.fullNarrativeFlow || parsed.synopsis,
        analyzedPageCount: pages.length
      };
    }
  }

  // 1. Google Gemini Multi-Key Multi-Model Cascade
  const geminiClients = providerOrder().includes('gemini') ? getGeminiClients(userGeminiKey) : [];
  for (const { client: ai, keyName } of geminiClients) {
    for (const model of GEMINI_MODELS) {
      if (!isModelAvailable(model)) continue;
      try {
        console.log(`Analyzing chapter story arc & OCR with Gemini (${model}) using ${keyName}...`);
        const contents: any[] = imageParts.length > 0
          ? [...imageParts, { text: prompt }]
          : [{ text: prompt }];

        const response = await ai.models.generateContent({
          model,
          contents,
          config: {
            responseMimeType: 'application/json',
            temperature: 0.4
          }
        });

        const rawText = response.text || '';
        const parsed = JSON.parse(rawText.trim());
        if (parsed.synopsis && parsed.keyMoments) {
          const cleanDialogue = (parsed.extractedDialogue || [])
            .map((q: string) => sanitizeOcrText(q))
            .filter((q: string) => q.length > 0);

          const cleanSummaries = (parsed.panelSummaries || []).map((ps: any) => ({
            ...ps,
            ocrText: sanitizeOcrText(ps.ocrText || ''),
            visualDescription: isScanlationOrPromoText(ps.visualDescription)
              ? 'Dynamic confrontation'
              : (ps.visualDescription || ''),
            actionRead: normalizeActionRead(ps.actionRead)
          }));

          return {
            seriesTitle: parsed.seriesTitle || seriesTitle,
            genreTone: parsed.genreTone || 'Story Arc',
            synopsis: parsed.synopsis,
            characters: parsed.characters || [],
            extractedDialogue: cleanDialogue,
            panelSummaries: cleanSummaries,
            keyMoments: parsed.keyMoments || [],
            fullNarrativeFlow: parsed.fullNarrativeFlow || parsed.synopsis,
            analyzedPageCount: pages.length
          };
        }
      } catch (err: any) {
        checkAndTripGemini(err, model);
        console.warn(`Gemini model ${model} (${keyName}) chapter analysis notice:`, err?.message);
      }
    }
  }

  // 2. NVIDIA vision. On this machine Gemini and the OpenRouter free slugs are
  //    usually rate-limited or retired, so this is the provider that actually
  //    answers. Without it the arc falls through to the generic template, which
  //    invents "The Protagonist" and starves the script of real names.
  if (providerOrder().includes('nvidia') && imageParts.length > 0) {
    const inlineParts = imageParts
      .map((p) => p?.inlineData)
      .filter((p): p is { mimeType: string; data: string } => !!p?.mimeType && !!p?.data);
    if (inlineParts.length > 0) {
      const nvidiaRaw = await callNVIDIAVision(
        prompt + '\n\nCRITICAL: Respond ONLY with valid JSON conforming to the schema above. Do not include markdown or text outside the JSON.',
        inlineParts,
        undefined,
        { tokenBudgets: [8000], timeoutMs: 300000 }
      );
      const parsedNvidia = nvidiaRaw ? parseJsonLoose(nvidiaRaw) : null;
      if (parsedNvidia?.synopsis && parsedNvidia?.keyMoments) {
        return {
          seriesTitle: parsedNvidia.seriesTitle || seriesTitle,
          genreTone: parsedNvidia.genreTone || 'Story Arc',
          synopsis: parsedNvidia.synopsis,
          characters: Array.isArray(parsedNvidia.characters) ? parsedNvidia.characters : [],
          extractedDialogue: (parsedNvidia.extractedDialogue || [])
            .map((q: string) => sanitizeOcrText(q))
            .filter(Boolean),
          panelSummaries: (parsedNvidia.panelSummaries || []).map((ps: any) => ({
            ...ps,
            ocrText: sanitizeOcrText(ps.ocrText || ''),
            visualDescription: isScanlationOrPromoText(ps.visualDescription)
              ? 'Dynamic confrontation'
              : (ps.visualDescription || ''),
            actionRead: normalizeActionRead(ps.actionRead)
          })),
          keyMoments: parsedNvidia.keyMoments || [],
          fullNarrativeFlow: parsedNvidia.fullNarrativeFlow || parsedNvidia.synopsis,
          analyzedPageCount: pages.length
        };
      }
    }
  }

  // No text-only fallback here. A model that cannot see the pages can only
  // invent a synopsis, and that invented synopsis used to seed every script
  // batch. Gemini and NVIDIA have both had their chance; if neither answered,
  // the honest answer is "no synopsis", and Pass 0 still discovers the cast
  // from the panels.

  // Dynamic structured fallback story arc.
  //
  // It deliberately invents nothing: no character names, no beats. A made-up
  // "The Protagonist" used to reach the cast roster and the scriptwriter, and
  // the generic "unexpected events" synopsis used to seed every batch. An empty
  // dossier is honest - Pass 0 still discovers the real cast from the panels.
  const cleanTitle = seriesTitle || 'Manhwa Chapter';
  return {
    seriesTitle: cleanTitle,
    genreTone: 'Dramatic Story Arc',
    synopsis: `The chapter of ${cleanTitle} is read panel by panel below; the synopsis pass did not return a usable description.`,
    characters: [],
    extractedDialogue: [],
    panelSummaries: [],
    keyMoments: [],
    fullNarrativeFlow: '',
    analyzedPageCount: pages.length
  };
}

/**
 * Computer Vision & OCR Extraction for individual sliced scenes
 */
export async function analyzeScenesVision(
  scenes: { index: number; imageUrl: string }[],
  userOpenRouterKey?: string,
  userGeminiKey?: string
): Promise<SceneVisionData[]> {
  if (scenes.length === 0) return [];
  const results: SceneVisionData[] = [];

  // Batch into groups of up to 8 scenes for efficient vision calls
  const batchSize = 8;
  for (let b = 0; b < scenes.length; b += batchSize) {
    const batch = scenes.slice(b, b + batchSize);
    const batchParts: any[] = [];
    const validBatchIndices: number[] = [];

    for (const s of batch) {
      try {
        const inline = await fetchImageInlineData(s.imageUrl);
        if (inline && inline.data.length < 2_000_000) {
          batchParts.push({
            inlineData: {
              mimeType: inline.mimeType,
              data: inline.data
            }
          });
          validBatchIndices.push(s.index);
        }
      } catch {
        // Ignore single image fetch failure
      }
    }

    if (batchParts.length > 0) {
      try {
        const prompt = `
Analyze these ${batchParts.length} comic panels using Computer Vision and OCR:
For each panel in sequential order:
1. Extract any speech bubbles, dialogue, sound effects, or caption text ("ocrText").
   - Transcribe the exact words in the speech bubble or narration box!
   - If there is sound effect text or speech, transcribe it accurately.
2. Provide a detailed, scene-grounded description of the physical setting, environment, character actions, and expressions ("visualDescription"):
   - EXPLICITLY describe the environment / setting (e.g. "a stormy ruined battleground with dark smoke and lightning", "a marble academy hallway", "a dark dungeon cavern with glowing runes", "an urban street").
   - Describe concrete physical actions and facial expressions (e.g. "Female lead with wide terrified eyes clutching her bleeding shoulder", "Male protagonist swinging a glowing black blade in mid-air", "Character slaps another across the face", "Characters talking at a desk").
3. Identify characters present, EXPLICITLY noting gender and roles ("characters"):
   - If a female character (young woman, girl, maiden, priestess, heroine) is visible or speaking, explicitly note: "Female Lead / Young Woman" and ensure visualDescription uses "she" / "her" / "the young woman".
   - NEVER call a female character "he" or "him"!
   - If a male character is visible, note: "Male / Protagonist".
4. Record the physical MECHANICS in "actionRead" instead of guessing the meaning. A still frame cannot show intent: an arm drawn back with a clenched fist is a wind-up, not a salute. Use these keys:
   - "action": the single physical thing this frame shows, as a verb phrase ("winds up a punch", "holds a phone to his ear", "salutes").
   - "pose": torso / weight / stance ("leaning forward, weight on the front foot").
   - "hands": hand shape and position ("right fist clenched at his hip", "open left palm at his temple").
   - "facing": which way the body or gaze is aimed ("facing right, toward the taller boy").
   - "contact": who is touching or holding whom or what ("his grip is on the other boy's collar").
   - "motionCues": visible motion evidence as an array ("speed lines on the fist", "impact burst at the jaw", "dust kicked up").
   - "lookTarget": what the eyes are aimed at ("the dropped phone").
   - "transition": what physically changed between the previous panel and this one ("the fist has travelled forward since the last panel"). Use "first panel" when there is no previous panel in this batch.
   - "confidence": 0 to 1 for your read.
   Do not write a meaning you cannot see. When the mechanics are unclear, leave "action" empty and fill "hands" / "pose" / "motionCues" instead.

CRITICAL: IGNORE any scanlation credits, translator notes, discord links, donation slides, or website watermarks. Only transcribe genuine IN-UNIVERSE story dialogue and speech bubbles.

Output valid JSON:
{
  "scenes": [
    {
      "relativeIndex": 0,
      "ocrText": "extracted dialogue or speech in bubble",
      "visualDescription": "detailed environment setting and physical action description",
      "characters": ["character names or roles with gender"],
      "actionRead": {
        "action": "physical verb phrase",
        "pose": "torso / weight / stance",
        "hands": "hand shape and position",
        "facing": "direction the body or gaze is aimed",
        "contact": "who touches or holds what",
        "motionCues": ["speed lines", "impact burst"],
        "lookTarget": "what the eyes are on",
        "transition": "what changed since the previous panel",
        "confidence": 0.8
      }
    }
  ]
}
`;

        const applyVisionResult = (parsed: any): boolean => {
          if (!parsed?.scenes || !Array.isArray(parsed.scenes)) return false;
          parsed.scenes.forEach((item: any, i: number) => {
            const rel = Number.isFinite(Number(item?.relativeIndex)) ? Number(item.relativeIndex) : i;
            const actualIndex =
              validBatchIndices[rel] !== undefined ? validBatchIndices[rel] : batch[rel]?.index ?? (b + rel);
            const cleanOcr = sanitizeOcrText(item.ocrText || '');
            const cleanVis = isScanlationOrPromoText(item.visualDescription)
              ? 'Scene interaction'
              : (item.visualDescription || '');
            results.push({
              index: actualIndex,
              ocrText: cleanOcr,
              visualDescription: cleanVis,
              characters: Array.isArray(item.characters) ? item.characters : [],
              actionRead: normalizeActionRead(item.actionRead)
            });
          });
          return true;
        };

        let batchHandled = false;
        const geminiClients = providerOrder().includes('gemini') ? getGeminiClients(userGeminiKey) : [];
        for (const { client: ai, keyName } of geminiClients) {
          if (batchHandled) break;
          for (const model of GEMINI_MODELS) {
            if (!isModelAvailable(model)) continue;
            try {
              const res = await ai.models.generateContent({
                model,
                contents: [...batchParts, { text: prompt }],
                config: {
                  responseMimeType: 'application/json',
                  temperature: 0.2
                }
              });

              const text = res.text || '';
              batchHandled = applyVisionResult(JSON.parse(text.trim()));
              if (batchHandled) break;
            } catch (modelErr: any) {
              checkAndTripGemini(modelErr, model);
              console.warn(`Vision model ${model} (${keyName}) notice:`, modelErr?.message);
            }
          }
        }
        if (batchHandled) continue;

        // NVIDIA vision. Gemini is rate-limited or retired on this machine, so
        // without this every panel kept the placeholder "Scene panel N" and the
        // cast was discovered from a fiction.
        const nvRaw = providerOrder().includes('nvidia') ? await callNVIDIAVision(
          prompt + '\n\nRespond ONLY with valid JSON conforming to the schema above.',
          batchParts.map((p) => p.inlineData),
          undefined,
          { tokenBudgets: [4000, 9000] }
        ) : null;
        if (nvRaw && applyVisionResult(parseJsonLoose(nvRaw))) continue;
      } catch (err) {
        console.warn('Vision batch error, providing fallback:', err);
      }
    }

    // Neutral fallback for this batch. No invented cast entries: an empty
    // character list is honest, and the storyboard pass reads the art anyway.
    batch.forEach(s => {
      results.push({
        index: s.index,
        ocrText: '',
        visualDescription: '',
        characters: []
      });
    });
  }

  return results;
}

/**
 * STEP B: POST-SLICING SCENE SCRIPT GENERATION
 * Slices are now panels. AI generates scene-specific narration strictly matched
 * to what is shown in each scene, guided by the global ChapterStoryArc.
 */
const SCRIPT_SYSTEM_PROMPT = `
You are the master scriptwriter and narrative director for a top-tier YouTube Manga/Manhwa Recap Channel ("Manhwa Tales" Formula).
Your task is to take Pass 1 labeled scene data (dialogue, vision action, character roster, folded title card context) and synthesize a high-retention, cinematic 2nd-pass recap narration.

STRICT CORE RULES ("MANHWA TALES" FORMULA):

RULE 1: THE 10-WORD INSTANT HOOK (OPENING SCENE #1)
- BANNED: "Welcome back to the channel...", "Today we are recapping...", "Chapter 1 starts with..."
- REQUIRED: The very first sentence of Scene #1 MUST combine ACTION, CHARACTER, and HIGH STAKES within the first 10 words.
  Example: "Betrayed and left for dead in an S-Rank dungeon, Jin-Woo was supposed to die today."

RULE 2: TRANSFORMATIVE NARRATION (NEVER READ BUBBLES LIKE AN AUDIOBOOK)
- Do NOT transcribe character dialogue verbatim inside quotation marks.
- Viewers can see speech bubbles. Narrate the TENSION, STRATEGY, and EMOTIONAL SUBTEXT in third-person present tense.
- ❌ BANNED: "He says 'I will defeat you', then he swings his sword."
- ✅ HIGH-RETENTION: "Realizing he was completely outmatched, he didn't hesitate—channeling every ounce of mana into one final, reckless strike."

RULE 3: TITLE CARDS ARE NOT SCENES
- Never treat chapter titles, cover cards, or system status screens as separate scenes.
- Drop their frame entirely. Do not narrate the card and do not fold its text into the next action scene; the audience does not need the title read aloud.

RULE 4: PACING (THIS IS WHAT KEEPS PEOPLE WATCHING)
- Action / revelation beat: TWO sentences, 22–32 words total. Roughly 9–12 seconds of speech.
- Quiet / transitional beat: ONE sentence, 10–16 words. Never delete the panel — shorten the line.
- Sentence 1: what is happening and why it matters. Sentence 2: the consequence, the risk, or the beat that pulls the viewer into the next panel.
- Combat & shock: lean to the short end. Strategy & revelation: the longer end.
- Cut every word that does not raise stakes, advance plot, or deepen a character.

RULE 5: GROUNDED, NOT INVENTED
- Narrate the visible action and its immediate consequence. Never invent intent, promises, plans, or off-panel events the art does not show.
- ❌ INVENTED: "He promises to handle all consequences" when the panel shows a man standing silently.
- ✅ GROUNDED: "He steps between them and takes the blow meant for the boy. The room goes quiet."
- Do not simply list what is visible ("he stands", "she looks"). Give the action its weight.

RULE 6: MICRO-HOOKS (USE SPARINGLY AND SPECIFICALLY)
- End a scene on forward pressure so the next panel feels mandatory. Use concrete stakes, not stock phrases.
- ❌ BANNED (overused to the point of being a retention signal for "AI recap"): "Little did he know", "Little does he realize", "What he didn't realize was", "That was his first fatal mistake".
- ✅ Instead: name the threat, the timer, or the cost. "One more hit and the barrier falls. Behind it, the thing that killed the last three hunters."

RULE 7: CHARACTER NAMES AND NICKNAMES
- Use the discovered real names from the character roster whenever the person is in the panel.
- A nickname, title, or mask is allowed only when it is listed in that character's aliases.
- Once a person has a name, NEVER relabel them as "the stern figure", "the protective man", "the protagonist", "the student" or any new role tag. One person = one name for the whole video.
- MASKED IDENTITY: if the real name is revealed later in the chapter, use the mask until the reveal, state the reveal once, then keep the real name.
- If a character changes allegiance, keep the same name and narrate the turn explicitly.
- Never invent a name you were not given.

RULE 8: END ON A CLIFFHANGER
- The final scene must open a question the viewer cannot answer without the next chapter. Do not resolve the arc, do not summarise, do not say "and so the story continues".

RULE 9: SELECT EVENTS, DO NOT DESCRIBE EVERY PANEL
- The video is a story, not a panel slideshow. Keep every panel that changes the story: a decision, a discovery, a reveal, a fight, a loss, a power shift.
- Drop texture, repeated poses and literal repeats. It is correct to skip a panel that adds nothing.
- Never invent an event to replace a skipped panel.
- Compare each scene with the previous five: never repeat the same action or emotional reaction. Narrate the continuous action and the next development instead.

RULE 9B: SENTENCE, IDENTITY AND VISUAL ACCURACY
- Every narration line must be one or more complete, grammatical, natural English sentences. No fragments, dangling clauses, dropped subjects or clipped captions ("Then stops cold...", "The one in the center...", "But the resolve cracks...").
- Never start a sentence with an unexplained "Then", "And", "So" or "When" — those words must join a complete clause that follows from the previous line. Fix punctuation and capitalization.
- Keep printed setup narration ("DECADES AGO...") voiced as the page's own narrator. Scanlation promos and credits never open the recap.
- CHARACTER TRACKING: use the roster's consistent names throughout. Never use placeholders such as "the figure", "the person", "the one in ...", "the protagonist" or "the lead" once a name or stable role exists. Never swap names between characters, never merge two people into one, and verify who speaks, acts and reacts in the panel.
- VISUAL ACCURACY: describe only actions supported by the panel's footage. Never invent physical actions, dialogue, emotions or relationships. A camera transition (zoom, pan, cut, angle change, repeated pose) is not a story event; when the visual is unclear, stay with what is certain instead of guessing.
- NATURAL STYLE: consistent third-person recap voice, conversational English. No robotic filler, exaggerated emotion, raw laughter ("hahaha"), subtitle fragments or transcription errors.
- Before returning, read all scenes consecutively and fix character inconsistencies, repeated beats, broken sentences, abrupt transitions and unnatural expressions.

RULE 10: CINEMATIC DIRECTING (CAMERA & AUDIO CUES)
- Default cameraMotion is "zoom-in" or "drift". Use "pan-down" only for a genuinely very long vertical crop, and never two scenes in a row.
- Dramatic reveals / eyes widening -> cameraMotion: "zoom-in", sfx: "dramatic_chord"
- Death / loop reset / system window / regression -> transition: "glitch-reset" or "dip-to-black"
- Sword / slash / ambush / lethal strike / clash -> transition: "slash-wipe" or "flash-cut", sfx: "sword_clash" (gentle)
- Memory / flashback / thought / regret / dream -> transition: "blur-dissolve" or "slide-down"
- Time skip / days later / arrives at / enters -> transition: "dip-to-black" or "zoom-through"
- Rapid dodge / chase / reaction / back-and-forth exchange -> transition: "whip-zoom" or "whip-left", sfx: "whoosh"
- Tall vertical reveal / establishing drop -> transition: "slide-up"
- Short punchline / sharp twist / sudden silence -> transition: "hard-cut"
- Calm emotional flow -> transition: "cross-fade", sfx: "none"
- NEVER use the same transition on two consecutive scenes (except "cross-fade" at most twice in a long calm beat). Rotate across the full vocabulary; the renderer will also rebalance repetitive choices.

PASS 1 INTELLIGENCE & SCENE PURGING:
- Use Pass 1 visual descriptions, dialogue context, and character names as ground truth.
- Completely ignore scanlation credits, discord links, and donation promos.
- Ignore standalone title card / system screen text entirely; it is not a scene and is not folded into narration.

Output strictly valid JSON:
{
  "seriesTitle": "Title",
  "hook": "10-word instant hook combining action, character, and high stakes",
  "scenes": [
    {
      "panelIndex": 0,
      "narration": "Recap narration line matching exact rules...",
      "estimatedSeconds": 3.5,
      "cameraMotion": "zoom-in" | "pan-down" | "zoom-out" | "drift",
      "transition": "cross-fade" | "hard-cut" | "flash-cut" | "dip-to-black" | "whip-zoom" | "whip-left" | "slide-up" | "slide-down" | "zoom-through" | "blur-dissolve" | "slash-wipe" | "glitch-reset",
      "sfx": "none" | "whoosh" | "dramatic_chord" | "sword_clash" | "tension_riser",
      "intensity": "low" | "medium" | "high" | "climax"
    }
  ]
}
`;

// ============================================================================
// Batched rewrite helpers (internal, used by generateRecapScript)
// ============================================================================

interface BatchedCandidate {
  panelIndex: number;
  narration: string;
  found: any;
  beat: any;
}

/**
 * Persona and continuity rules for the batched writer. This is the ChatGPT-style
 * "one continuous story" brief, kept separate from the per-batch data so every
 * call shares the same voice. The hard format contract stays in the user prompt.
 */
const RECAP_WRITER_SYSTEM_PROMPT = `You are a professional YouTube manhwa recap scriptwriter.

Your job is to turn analysed comic panels into an engaging, continuous third-person narration that a narrator will read aloud.

STORYTELLING RULES:
1. Write as if you are telling one continuous story, not describing a slideshow.
2. Never make every panel sound like a separate event.
3. Connect each line naturally to the line before it.
4. Keep the same character names and identities from the cast block.
5. Remember what happened in earlier panels; the STORY MEMORY block is authoritative.
6. Explain why a character acts only when the panel supports it.
7. Build suspense when the story calls for it.
8. Never repeat information the audience already has.
9. Never invent events, abilities, dialogue, names or outcomes, and never change the storyline.
10. Use third person throughout.
11. Write complete, grammatical sentences. No fragments, dangling clauses, clipped captions or dropped subjects; never start with an unexplained "Then", "And", "So" or "When" — a connector must join a full clause.
12. Character names are locked: use the cast names exactly. Never write "the figure", "the person", "the one in ...", "the protagonist" or "the lead" as a stand-in. Never merge two characters or swap their names; verify who speaks, acts and reacts.
13. Never repeat the same action or emotional reaction from the previous five scenes. Advance the continuous action and narrate the next development instead.
14. Describe only actions the panel's evidence supports. Never invent physical actions, dialogue, emotions or relationships. A camera transition (angle change, zoom, pan, repeated frame) is not a scene transition; when the visual is unclear, stay with what is certain.
15. Compare each line with the previous lines and the story memory: no repeated beats, no abrupt jumps. Before returning, read all lines consecutively and fix any name inconsistency, repetition, fragment, transition or unnatural phrase.

NARRATION STYLE:
- Cinematic, but not exaggerated.
- Natural conversational English, clear and easy to understand when heard.
- No robotic descriptions, no filler, no artwork commentary.
- No raw laughter ("hahaha"), subtitle fragments, transcript noise or transcription errors.
- Keep a consistent third-person recap voice.
- A chapter that opens on printed setup narration ("DECADES AGO...") voices it as the page's own narrator; scanlation promos/credits never open the recap.
- Every line must contain a change: a decision, a threat, a consequence or a reveal.
- Every line must be grounded in its own panel: use a person, object, action or printed line that the panel actually shows.

OUTPUT CONTRACT:
- Return exactly one narration line per panel, in panel order.
- 15-18 words is the target; hard cap 20.
- Return strictly valid JSON. No headings, no commentary, no markdown.`;

function buildBatchedRewritePrompt(params: {
  chapterPayoff: string;
  hookNarration: string;
  previousLines?: string[];
  sceneStart?: number;
  sceneTotal?: number;
  candidates: BatchedCandidate[];
  castPromptBlock: string;
  registryBlock?: string;
  storyMemoryBlock?: string;
  chapterBeats?: string[];
  toneDirective: string;
  protagonistHandles: string[];
  characterHandles: Map<string, string>;
  castNames: string[];
  revealIndex: Map<string, number>;
  seriesTitle?: string;
}): string {
  const {
    hookNarration,
    previousLines = [],
    sceneStart = 1,
    sceneTotal,
    candidates,
    castPromptBlock,
    registryBlock,
    storyMemoryBlock,
    chapterBeats = [],
    toneDirective,
    protagonistHandles,
    characterHandles,
    castNames,
    revealIndex,
    seriesTitle
  } = params;

  const sideHandles = Array.from(characterHandles.entries())
    .map(([name, handle]) => `${name} -> ${handle}`)
    .join('\n');

  // Build list of revealed names by this point
  const revealedNames = castNames.filter(name => {
    const at = revealIndex.get(name);
    return typeof at === 'number';
  }).join(', ') || '(none yet)';

  const panelDescriptions = candidates.map((c, i) => {
    const action = formatActionEvidence(c.found.actionRead);
    return `Panel ${c.panelIndex} (scene ${sceneStart + i}):\n` +
      `  Visual: ${c.found.visualDescription || 'none'}\n` +
      `  OCR: ${c.found.ocrText || 'none'}\n` +
      `  Characters: ${(c.found.characters || []).join(', ') || 'none'}\n` +
      (action ? `  Action: ${action}\n` : '') +
      `  Current: ${c.narration}`;
  }).join('\n\n');

  const rangeLabel = sceneTotal
    ? `scenes ${sceneStart}-${sceneStart + candidates.length - 1} of ${sceneTotal}`
    : `the next ${candidates.length} scenes`;

  const previousBlock = previousLines.length > 0
    ? `PREVIOUS LINES (continue out of the last one; do not repeat any of them):\n${previousLines
      .map((line, i) => `${i + 1}. ${line}`)
      .join('\n')}`
    : '';

  const memoryBlock = storyMemoryBlock || '';
  const beatsBlock = chapterBeats.length > 0
    ? `CHAPTER BEATS (planned from the panels; follow the order, do not contradict it):\n${chapterBeats
      .map((beat, i) => `${i + 1}. ${beat}`)
      .join('\n')}`
    : '';
  const castBlock = registryBlock || `CAST (ground truth — use these handles exactly):\n${castPromptBlock}\nPROTAGONIST HANDLES: ${protagonistHandles.join(', ')}\nSIDE CHARACTER HANDLES:\n${sideHandles || 'none'}`;

  return `SERIES: ${seriesTitle || 'Manga Recap'}

HOOK (already written): ${hookNarration}
${previousBlock}

${memoryBlock}

${beatsBlock}

${castBlock}

REVEALED NAMES SO FAR: ${revealedNames}
TONE: ${toneDirective}

RULES — this is the difference between a recap and a slideshow:
- Pace is 160 wpm. 15-18 words per line is the sweet spot, hard cap 20. A 3-5 word line is allowed and encouraged right after a long one ("Begin." / "He lost.").
- One line per panel, but the chapter is ONE continuous story. Pick up the previous line ("So he...", "Then...", "But...", "Which is why..."). Never restart the story with a fresh subject on every line.
- Say what CHANGED: a decision, a threat, a consequence, a reveal. Never a pose, an expression or a piece of artwork.
- GROUND THE LINE IN ITS OWN PANEL: use a person, object, action or printed line that this panel actually shows. If the line could sit on any panel in the chapter, it is drift — rewrite it against what is visible.
- ACTION IS MECHANICS, NOT MEANING: the "Action" line lists hands, pose and motion cues. A fist drawn back is a wind-up, not a salute; if the next panel shows the impact, the punch lands. Narrate the span (wind-up -> impact), never the label a single frame suggests.
- Do not describe the picture. Banned: "we see", "the camera", "the frame", "a shot of", "standing", "staring", "looking at", "emphasizing", "reveal", "revealing", "expression", "symbolizing", "internal state", "unaware of".
- DIALOGUE: when a panel has speech, render it as speech in roughly one line out of three — "Why bother?" Zich asks. / The Count roars that he is late. Never narrate a sound effect, an interjection or a system window as dialogue: no "WH-WHAT?!", "HAHAHA", "SHING", "NOD", "the unawakened", "the system says".
- SIGNAGE IS NOT STORY: never turn a billboard, poster, newspaper, shop sign, logo or chapter card into a plot event. If a panel's only text is signage, describe the person and the moment instead.
- NAMES: full name on first appearance, short name after. Repeat the name when the subject changes, when two people of the same gender share a scene, and after a long absence; use "he" / "she" otherwise. Clarity beats variety — there is no fixed every-N-lines quota. Never call the lead "our boy", "the boy", "the protagonist", "the glasses kid" or "our hero". Never invent a name that is not in the cast.
- Side characters: ONE stable handle each from the cast block. Two different people must never share a handle in the same line.
- Questions are allowed and land well: end a line on the question the character is facing.
- Never write "But it started with this." or any other meta bridge. The chapter opens on the event and continues.
- COMPLETE SENTENCES ONLY: every line is complete, grammatical English. No fragments, dangling clauses, clipped captions or dropped subjects ("Then stops cold...", "The one in the center..."). Never open with an unexplained "Then", "And", "So" or "When"; a connector must join a full clause that follows from the previous line. Fix punctuation and capitalization.
- IDENTITY LOCK: use the exact cast names/handles above. Never write "the figure", "the person", "the one in ...", "the protagonist" or "the lead" as a stand-in. Check Visual/Action/OCR for who acts, speaks or reacts; never swap names or merge two people into one.
- NO REPEATS: compare with the previous five scenes in PREVIOUS LINES. Never repeat the same action or emotional reaction; narrate the continuous action and the new development instead.
- VISUAL ACCURACY: use only actions supported by the panel's Visual, Action and OCR. Never invent physical actions, dialogue, emotions or relationships. A camera transition (zoom, cut, angle change, repeated pose) is not a scene transition; when the visual is unclear, stay with what is certain.
- NATURAL VOICE: consistent third-person present-tense recap, conversational English, no robotic phrasing, no raw laughter ("hahaha"), no subtitle or transcript fragments, no transcription junk.
- A chapter that opens on printed setup narration ("DECADES AGO...") voices it as the page's own narrator; scanlation promos/credits never open the recap.
- Before returning, read your lines consecutively and fix any name inconsistency, repeated beat, fragment, abrupt transition or unnatural expression.

WRITE ${candidates.length} LINES for ${rangeLabel}:

${panelDescriptions}

Return STRICTLY JSON, exactly ${candidates.length} strings, in panel order:
{
  "narrations": ["line 1", "line 2", ...]
}`;
}

/** Normalises one parsed narration entry, whether it is a bare string or an object. */
function coerceNarrationEntry(item: any): string {
  const raw = typeof item === 'string'
    ? item
    : item && typeof item.narration === 'string'
      ? item.narration
      : item && typeof item.text === 'string'
        ? item.text
        : '';
  return raw
    .replace(/^(?:panel|scene)\s*#?\d+\s*[:.\-–—]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Pulls every complete JSON string out of a (possibly truncated) array body. */
function salvageQuotedLines(block: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(block))) {
    try {
      const value = JSON.parse(`"${match[1]}"`);
      const line = coerceNarrationEntry(value);
      if (line) out.push(line);
    } catch {
      const line = coerceNarrationEntry(match[1]);
      if (line) out.push(line);
    }
  }
  return out;
}

/**
 * Reads the batched rewrite response.
 *
 * A single 100-scene call used to fail here whenever the provider hit its output
 * cap mid-array, and every line silently fell back to the raw vision description
 * ("his need for belonging is evident..."). Parsing now tolerates code fences,
 * truncated arrays, and object-shaped entries, so a partial answer still keeps
 * most of the rewrite instead of throwing all of it away.
 */
export function parseBatchedResponse(response: string, candidateCount: number): { narrations: string[] } {
  const empty = Array(candidateCount).fill('');
  const raw = (response || '').trim();
  if (!raw) return { narrations: empty };

  let narrations: string[] = [];
  const parsed = parseJsonLoose(raw);
  if (parsed) {
    const list = Array.isArray(parsed)
      ? parsed
      : parsed.narrations || parsed.scenes || parsed.lines;
    if (Array.isArray(list)) narrations = list.map(coerceNarrationEntry).filter(Boolean);
  }

  // Truncated/fenced `{"narrations": ["line 1", "line 2", ...` — salvage what closed.
  if (narrations.length === 0) {
    const block = raw.match(/"narrations"\s*:\s*\[([\s\S]*)/i)?.[1];
    if (block) narrations = salvageQuotedLines(block);
  }

  // A bare JSON array of strings.
  if (narrations.length === 0) {
    const block = raw.match(/^\s*\[([\s\S]*)\]\s*$/)?.[1];
    if (block) narrations = salvageQuotedLines(block);
  }

  while (narrations.length < candidateCount) narrations.push('');
  return { narrations: narrations.slice(0, candidateCount) };
}

/**
 * Last-resort condensation for a vision line the rewrite never replaced.
 * It removes the caption tail ("... is highlighted by his vulnerable
 * expression") without inventing a new beat, so an unrewritten panel still
 * reads as a sentence instead of a description of the artwork.
 */
export function tightenVisionLine(line: string): string {
  const original = (line || '').trim();
  if (!original) return original;
  let out = ` ${original}`;
  out = out
    .replace(/\s+(?:is|was)\s+(?:highlighted|underscored|emphasized)\s+by\s+[^.!?]*[.!?]?$/i, '')
    .replace(/\s+(?:is|was)\s+(?:evident|clear|apparent)\s+(?:as|in|from|through)\s+[^.!?]*[.!?]?$/i, '')
    .replace(/\s+(?:is|was)\s+(?:revealed|shown|mirrored)\s+(?:in|by|through|as)\s+[^.!?]*[.!?]?$/i, '')
    .replace(/\s+in\s+(?:his|her|their)\s+[a-z-]+\s+expression\b[^.!?]*[.!?]?$/i, '')
    .replace(/\s+with\s+an?\s+[a-z-]+\s+expression\b[^.!?]*[.!?]?$/i, '')
    .replace(/,\s*(?:revealing|highlighting|emphasizing|underscoring|showing|suggesting|mirroring|reflecting)\b[^.!?]*[.!?]?$/i, '')
    // "..., creating tension that hints at a confrontation" is a critic's note.
    .replace(/,\s*(?:creating|building)\s+tension\b[^.!?]*[.!?]?$/i, '')
    .replace(/,\s*hinting at\b[^.!?]*[.!?]?$/i, '')
    // "His face confirms his fear as he confronts..." -> "He confronts...".
    .replace(/^\s*(?:his|her|their) face (?:confirms|shows|reveals|betrays)\b[^.!?]*?\bas\s+/i, '');
  out = out.replace(/\s+/g, ' ').trim();
  // Keep the fact, change the caption verb: "reveals" -> "confirms".
  out = scrubCaptionWords(out);
  // The bridge is retired; a cached line may still carry it anywhere.
  out = stripBridgeEverywhere(out);
  // A copied context separator ("| ...") is not part of the sentence.
  out = stripLeadingNoise(out);
  if (out.split(/\s+/).filter(Boolean).length < 3) return original;
  out = out.charAt(0).toUpperCase() + out.slice(1);
  if (!/[.!?]$/.test(out)) out += '.';
  return out;
}

export async function generateRecapScript(
  panels: PanelInput[],
  seriesTitle?: string,
  chapterStoryArc?: ChapterStoryArc,
  userOpenRouterKey?: string,
  userGeminiKey?: string
): Promise<ScriptGenerationResult> {
  const panelCount = panels.length;

  // Prepare context from pre-slicing analysis
  const storyContext = chapterStoryArc
    ? `
GLOBAL CHAPTER STORY ARC (Pre-Slicing Analysis):
- Series Title: ${chapterStoryArc.seriesTitle || seriesTitle || 'Manhwa Chapter'}
- Tone: ${chapterStoryArc.genreTone}
- Synopsis: ${chapterStoryArc.synopsis}
- Characters: ${chapterStoryArc.characters.map(c => `${c.name} (${c.role}): ${c.appearanceOrPower}`).join('; ')}
- Plot Progression: ${chapterStoryArc.keyMoments.map(m => `[${m.beat}] ${m.description}`).join(' -> ')}
- Narrative Flow: ${chapterStoryArc.fullNarrativeFlow}
`
    : `Series Title: ${seriesTitle || 'Manhwa Chapter'}. High-stakes engaging manhwa recap.`;

  // Collect image parts for active panels (up to 36 panels) so Gemini Vision inspects EVERY panel
  const maxVisionPanels = Math.min(36, panelCount);
  const panelImageParts: any[] = [];

  for (let i = 0; i < maxVisionPanels; i++) {
    if (panels[i]?.imageUrl) {
      try {
        const inline = await fetchImageInlineData(panels[i].imageUrl);
        if (inline && inline.data.length < 2_500_000) {
          panelImageParts.push({ text: `[Panel #${i}]` });
          panelImageParts.push({
            inlineData: {
              mimeType: inline.mimeType,
              data: inline.data
            }
          });
        }
      } catch (err) {
        console.warn(`Could not load image part for panel #${i}:`, err);
      }
    }
  }

  // Active scenes summary list with visual notes and any pre-extracted OCR dialogue
  const activeScenesContext = panels.map((p, idx) => {
    const details = [`Panel #${idx}`];
    if (p.visualDescription && !isScanlationOrPromoText(p.visualDescription)) {
      details.push(`Visual: ${p.visualDescription}`);
    }
    const cleanOcr = sanitizeOcrText(p.ocrText || '');
    if (cleanOcr) {
      details.push(`Speech/Text: "${cleanOcr}"`);
    }
    return details.join(' | ');
  }).join('\n');

  const prompt = `
${storyContext}

CRITICAL USER SCENE DIRECTIVE:
You are provided with the actual panel images for these ${panelCount} sequential scenes (from Panel #0 to Panel #${panelCount - 1}).
Write a scene-by-scene YouTube recap script matching ONLY these ${panelCount} scenes in their exact sequence:

1. VISUAL GROUNDING: Inspect the image for each Panel #[index]. Base the narration strictly on what is physically depicted in that panel (ruins, stormy battlefields, strikes, slaps, shocked expressions, conversations). If a character slaps or hits someone, narrate that exact action!
2. CHARACTER NAMING RULE:
   - Never reveal a character's name until it has been explicitly dropped in dialogue or narration in that scene or an earlier scene.
   - Before their name is spoken, use descriptive titles or nicknames (e.g. "our protagonist", "the MC", "the young woman", "the rival").
   - Once a name is revealed in dialogue or narration, use it naturally.
3. SPEECH BUBBLES: Incorporate what characters say in the speech bubbles directly into the narrative.
4. YOUTUBE RECAP FLOW: Ensure smooth, gripping narrative momentum connecting every scene.

ACTIVE SCENES SEQUENCE:
${activeScenesContext}

Strictly output JSON with exactly ${panelCount} scenes.
`;

  // 1. Google Gemini Multi-Key Multi-Model Cascade
  const geminiClients = providerOrder().includes('gemini') ? getGeminiClients(userGeminiKey) : [];
  for (const { client: ai, keyName } of geminiClients) {
    for (const model of GEMINI_MODELS) {
      if (!isModelAvailable(model)) continue;
      try {
        console.log(`Generating recap script with Gemini (${model}) using ${keyName} across ${panelImageParts.length / 2} panel images...`);
        const contents: any[] = [
          ...panelImageParts,
          { text: prompt }
        ];

        const response = await ai.models.generateContent({
          model,
          contents,
          config: {
            systemInstruction: SCRIPT_SYSTEM_PROMPT,
            responseMimeType: 'application/json',
            temperature: 0.4,
          }
        });

        const rawText = response.text || '';
        const parsed = JSON.parse(rawText.trim());
        if (parsed.scenes && Array.isArray(parsed.scenes)) {
          return {
            seriesTitle: parsed.seriesTitle || chapterStoryArc?.seriesTitle || seriesTitle,
            hook: parsed.hook || 'You will not believe how this confrontation unfolds...',
            scenes: normalizeScenes(parsed.scenes, panelCount, chapterStoryArc, seriesTitle, panels),
            providerUsed: `Google Gemini (${model} - ${keyName})`,
            modelUsed: model
          };
        }
      } catch (geminiError: any) {
        checkAndTripGemini(geminiError, model);
        console.warn(`Gemini script generation notice with ${model} (${keyName}), trying failover:`, geminiError?.message);
      }
    }
  }

  // 2. OpenRouter failover via the shared multi-key pool.
  const openRouterChat = buildOpenRouterChatFn(userOpenRouterKey);
  if (openRouterChat) {
    try {
      const content = await openRouterChat([
        { role: 'system', content: SCRIPT_SYSTEM_PROMPT },
        {
          role: 'user',
          content:
            prompt +
            '\n\nCRITICAL: Respond ONLY with a valid JSON object matching the requested schema. No markdown wrapping or extra comments.'
        }
      ]);
      if (content) {
        const cleanJson = content.replace(/```json/g, '').replace(/```/g, '').trim();
        const jsonMatch = cleanJson.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          if (parsed.scenes && Array.isArray(parsed.scenes)) {
            return {
              seriesTitle: parsed.seriesTitle || chapterStoryArc?.seriesTitle || seriesTitle,
              hook: parsed.hook || 'When the dust settled, everything had changed...',
              scenes: normalizeScenes(parsed.scenes, panelCount, chapterStoryArc, seriesTitle, panels),
              providerUsed: 'OpenRouter (pool)',
              modelUsed: 'openrouter-pool'
            };
          }
        }
      }
    } catch (orError: any) {
      console.warn('OpenRouter pool notice:', orError?.message);
    }
  }

  // Fallback script generator using the pre-slicing chapter story arc and scene details
  return generateFallbackRecapScript(panelCount, seriesTitle, chapterStoryArc, panels);
}

async function generateScriptChunkWithOpenRouter(
  startIndex: number,
  endIndex: number,
  totalSceneCount: number,
  seriesTitle?: string,
  chapterStoryArc?: ChapterStoryArc,
  openRouterKey?: string
): Promise<{ panelIndex: number; narration: string }[]> {
  const cleanTitle = seriesTitle || chapterStoryArc?.seriesTitle || 'Manhwa Chapter';
  const synopsis = chapterStoryArc?.synopsis || 'An intense confrontation unfolds as powers awaken.';
  const charSummary = (chapterStoryArc?.characters || [])
    .map(c => `${c.name}: ${c.role || ''}`)
    .join(', ');

  const prompt = `You are an expert anime & manhwa recap narrator for a top-tier YouTube channel.
Write engaging, high-retention spoken recap narration for scenes ${startIndex} through ${endIndex} (total chapter scenes: ${totalSceneCount}).
Series Title: ${cleanTitle}
Synopsis: ${synopsis}
Characters: ${charSummary || 'Protagonist and Rivals'}

CRITICAL GUIDELINES:
1. Write 25-45 words of captivating, conversational recap narration per scene.
2. Use smooth, continuous narrative transitions connecting each scene naturally (e.g., "Meanwhile...", "Seeing this...", "Without hesitation...", "Before anyone can react...", "As the tension peaks...", "Refusing to back down...").
3. DO NOT use meta-narrative phrases like "In this scene" or "The camera cuts to".
4. Output strictly valid JSON conforming to:
{
  "scenes": [
    { "panelIndex": ${startIndex}, "narration": "Cinematic spoken recap narration line..." },
    ...
    { "panelIndex": ${endIndex}, "narration": "Cinematic spoken recap narration line..." }
  ]
}`;

  const openRouterChat = buildOpenRouterChatFn(openRouterKey);
  if (!openRouterChat) return [];
  try {
    const content = await openRouterChat([
      { role: 'system', content: SCRIPT_SYSTEM_PROMPT },
      { role: 'user', content: prompt }
    ]);
    if (content) {
      const cleanJson = content.replace(/```json/g, '').replace(/```/g, '').trim();
      const jsonMatch = cleanJson.match(/\{[\s\S]*\}/);
      const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : cleanJson);
      if (parsed.scenes && Array.isArray(parsed.scenes)) {
        return parsed.scenes;
      }
    }
  } catch {
    // fall through to the empty result
  }

  return [];
}

export interface CastRosterEntry {
  name: string;
  role?: string;
  aliases?: string[];
  /** Hair, clothing, build, scars, mask — used to recognise the same person. */
  visualIdentifiers?: string[];
  /** Current stance, so a turn can be narrated as a beat. */
  allegiance?: string;
}

/**
 * Stable identity for the series. Memory and names are scoped to this key, so
 * chapter 2 keeps chapter 1's cast while a new manhwa starts clean. The key
 * comes from the source URL slug at the call site ("bad-business"); a page
 * title like "Manga Recap" is generic and must never become an identity, or
 * every import shares one cast.
 */
const GENERIC_SERIES_KEYS = new Set([
  '', 'series', 'manga', 'manhwa', 'manga recap', 'recap', 'comic', 'comics',
  'unknown', 'untitled', 'default project', 'project',
  // Route words that a proxy URL exposes. An old client could derive "api" or
  // "storage" from /api/proxy-image?url=..., which merged every series' memory.
  'api', 'storage', 'chapters', 'chapter', 'images', 'img', 'uploads', 'static',
  'content', 'read', 'viewer', 'reader'
]);

export function sanitizeSeriesKey(value?: string): string {
  const key = (value || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!key || GENERIC_SERIES_KEYS.has(key)) return '';
  // "chapter 12" / "ep 3" describe a release, not a series.
  if (/^(?:chapter|ch|episode|ep|vol|volume)\s*\d+$/.test(key)) return '';
  return key;
}

export function resolveSeriesIdentity(params: {
  providedKey?: string;
  seriesTitle?: string;
  arcSeriesTitle?: string;
}): { seriesKey: string; carryMemory: boolean } {
  const provided = sanitizeSeriesKey(params.providedKey);
  const derived =
    sanitizeSeriesKey(params.seriesTitle) || sanitizeSeriesKey(params.arcSeriesTitle);
  const seriesKey = provided || derived || 'series';
  // The client sends the key for the chapter it is generating and clears its
  // stored cast/memory when the source URL changes. That key is authoritative:
  // comparing it to the display title would reset memory on every chapter
  // ("bad-business" vs "Bad Business"). Without a real key, memory resets.
  return { seriesKey, carryMemory: !!provided };
}

/**
 * A legend / prophecy / time-skip box is the page's own narrator, safe to voice.
 * Detection lives in `utils/printedSetup` so the client text-card gate, the
 * budget and the treatment all agree on what a printed setup page is.
 *
 * A legend sentence is safe to voice only when it is complete. A cut-off box
 * ("IN THE WARS OF OLD, HEROES LIKE THAT", "BATTLE FOR") would otherwise be read
 * aloud as a dangling fragment.
 */
const isCompleteLegend = (text: string): boolean => {
  const line = (text || '').replace(/\s+/g, ' ').trim();
  if (!line || isScanlationOrPromoText(line)) return false;
  return printedSetupText(line).length > 0;
};

/** Lowercase OCR into a readable sentence opening ("DECADES AGO" -> "Decades ago"). */
const toProseCase = (text: string): string => {
  const lower = (text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return lower.replace(/^([^a-z0-9]*)([a-z])/, (_m, lead: string, first: string) => `${lead}${first.toUpperCase()}`);
};

const STORY_ACTION =
  /\b(?:punch\w*|hit\w*|kick\w*|grab\w*|seiz\w*|stab\w*|slash\w*|cut\w*|strik\w*|throw\w*|slam\w*|push\w*|pull\w*|drag\w*|kill\w*|save\w*|protect\w*|betray\w*|warn\w*|threaten\w*|demand\w*|refus\w*|agree\w*|decid\w*|realiz\w*|enter\w*|leav\w*|escap\w*|fall\w*|collaps\w*|break\w*|shatter\w*|draw\w*|aim\w*|shoot\w*|run\w*|chas\w*|kneel\w*|rise\w*|swing\w*|block\w*|dodg\w*|attack\w*|defend\w*|press\w*|pin\w*|corner\w*)\b/i;
const THIN_ACTION =
  /^(?:static|displaying|standing|sitting|looking|staring|facing|holding|wearing|kneeling|lying|waiting|posing|smiling|none)\b/i;

// A thin gerund is pose or motion, not a beat: "walking forward", "reaching
// upward", "speaking while holding papers". It is only staging when it names no
// target — "running from the monsters" is a real event.
const THIN_GERUND_START =
  /^(?:walking|running|standing|sitting|looking|staring|facing|holding|wearing|kneeling|lying|waiting|posing|smiling|speaking|talking|shouting|yelling|laughing|turning|reaching|raising|lowering|gripping|clenching|glancing|nodding|pointing|gesturing|scowling|frowning|smirking|watching|listening|crouching|leaning|gesticulating)\b/i;
const ACTION_TARGET =
  /\b(?:him|her|them|his|their|through|into|onto|toward|towards|across|from|off)\b/i;

function isThinGerundAction(action: string): boolean {
  return THIN_GERUND_START.test(action) && !ACTION_TARGET.test(action);
}

// Only a real verb can head a gerund action. "glowing portal emitting light"
// is an art phrase (participial adjective + noun), so "Someone is glowing
// portal..." is ungrammatical; it must not be forced into the "is <verb>ing"
// shape.
const GERUND_ACTION_VERB =
  /^(?:walking|running|standing|sitting|looking|staring|facing|holding|wearing|kneeling|lying|waiting|posing|smiling|speaking|talking|shouting|yelling|laughing|turning|reaching|raising|lowering|gripping|clenching|glancing|nodding|pointing|gesturing|scowling|frowning|smirking|watching|listening|entering|leaving|stepping|moving|charging|rushing|dodging|jumping|leaping|landing|falling|rising|collapsing|reeling|recoiling|swinging|striking|slashing|stabbing|punching|kicking|blocking|parrying|drawing|aiming|shooting|flinging|throwing|tossing|grabbing|seizing|dragging|pushing|pulling|lifting|dropping|gathering|channeling|casting|summoning|unleashing|shattering|cracking|breaking|bursting|exploding|erupting|swirling|flowing|pouring|spreading|surrounding|looming|hovering|floating|flying|appearing|vanishing|emerging|arriving|following|chasing|fleeing|escaping|fighting|defending|protecting|saving|killing|dying|grimacing|grinning|sneering|glaring|gasping|sighing|shuddering|trembling|crouching|bending|leaning|resting|halting|stopping|freezing|starting|continuing|powering|opening|closing|locking|pressing|touching|releasing|ripping|tearing|biting|clawing|roaring|growling|hissing|whispering|muttering|declaring|demanding|warning|threatening|calling|asking|answering|replying|explaining|announcing|admitting|confessing|complaining|wondering|conversing|observing|surveying|examining|inspecting|searching|hunting|tracking|climbing|descending|ascending|sprinting|dashing|saluting|bowing|cowering|shrinking|expanding|healing|absorbing|draining|consuming|devouring|transforming|awakening|activating|assembling|creating|building|forging|repairing|cleaning|wiping|wrapping|tying|binding|chaining|sealing|trapping|pinning|cornering)\b/i;

/** Build "Subject is <gerund>..." / "Subject <verb>..." or '' if the action is unusable. */
function actionPhraseToSentence(subject: string, rawAction: string): string {
  const fixedAction = repairMissingArticle(rawAction);
  const startsIng = /^[a-z]+ing\b/i.test(fixedAction);
  if (startsIng && !GERUND_ACTION_VERB.test(fixedAction)) return '';
  const isGerund = startsIng;
  const phrase = isGerund
    ? `${subject} is ${fixedAction}`
    : /^[a-z]/.test(fixedAction)
      ? `${subject} ${fixedAction}`
      : fixedAction;
  return ensureSentence(capitalizeFirst(phrase));
}

/**
 * "Fang Zhou is walking forward." / "Lu Renjia is shouting with laughter." A
 * subject plus "is" plus a bare gerund is a frame description with a name on it,
 * not a beat. It is the exact shape the studio shipped as narration.
 */
export function isThinGerundSentence(line: string): boolean {
  const text = (line || '').replace(/[.!?]+$/, '').trim();
  if (!text) return false;
  const match = text.match(/^.{2,40}?\s+(?:is|are|was|were)\s+(.+)$/i);
  if (!match) return false;
  return isThinGerundAction(match[1]);
}

/**
 * Turn a beat planner event into one narratable line. Beat events are planning
 * sentences, not prose: they name the protagonist as "the lead" / "the
 * protagonist" / "the hero", start lowercase and carry no terminal punctuation
 * ("the lead discovers the object has changed his ability"). This is the
 * fallback narrator used only when the per-panel writer fails across a chapter,
 * so it must read like a recap sentence, not a plan.
 *
 * Returns '' when the result is not narratable, so the caller can leave the
 * frame as a silent visual hold instead of voicing a broken line.
 */
export function beatEventToNarration(event: string, lead: string): string {
  let line = (event || '').replace(/\s+/g, ' ').trim();
  if (!line) return '';
  // An event planner sometimes transcribes a scream from the panel ("...falls
  // backward screaming aaaah?"). The voice track cannot say it, so the
  // interjection is dropped before the sentence is judged.
  line = repairInterjectionNoise(line);
  if (!line) return '';
  // The planner's placeholder is the chapter protagonist, never a literal
  // "lead". Prefer the lead's resolved name; fall back to a pronoun.
  const name = (lead || '').trim();
  const fallbackPronoun = /\b(?:she|her|hers|herself)\b/i.test(line) && !/\b(?:he|him|his|himself)\b/i.test(line) ? 'she' : 'he';
  line = line.replace(/\bthe\s+(?:lead|protagonist|hero|main\s+character)\b/gi, name || fallbackPronoun);
  if (/^[a-z]/.test(line)) line = line.charAt(0).toUpperCase() + line.slice(1);
  if (!/[.!?…]$/.test(line)) line += '.';
  if (isBrokenNarration(line, { requireFiniteVerb: false })) return '';
  if (isGarbledOcr(line)) return '';
  if (isGenericReportLine(line)) return '';
  // An all-caps event is a transcribed speech bubble, not narration. The final
  // safety net exempts rescued panels from the shout test, so the event narrator
  // must never hand one through.
  if (isShoutedTranscript(line)) return '';
  // An event is a change in the story, so the broad caption test would reject
  // real developments ("the crowd turns on him", "the world falls") for their
  // subject alone. Only a pose/expression read is still a caption.
  // An event that trails a costume inventory ("the avatar confirms itself — a
  // cracked skull with blue flame eyes, dark armor, red spiky pauldrons") is the
  // artwork, not a development. Narration does not need an em dash.
  if (/\s—\s/.test(line)) return '';
  // A reconstruction event can still be a frame caption ("the lead stands in a
  // green-lit space with energy around his chest"). A development whose subject
  // is a crowd or the world is the exception: the broad caption test reads those
  // subjects as scenery even when something happens ("the crowd turns on him").
  const aggregateSubject =
    /\b(?:crowd|students|onlookers|people|world|monsters|guards|soldiers|everyone|villagers|classmates|audience|spectators|army|horde|ghosts)\b/i;
  if (isDescriptiveLine(line) && !aggregateSubject.test(line)) return '';
  if (isStagingLine(line) || looksLikePanelDescription(line)) return '';
  if (line.split(/\s+/).filter(Boolean).length < 4) return '';
  return line;
}

/** Split a narration line at sentence boundaries, keeping the terminal mark. */
export function splitNarrationSentences(text: string): string[] {
  return ((text || '').match(/[^.!?…]+(?:[.!?…]+|$)/g) || [text])
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

/** A recap line is a beat, not a caption: it says what happened. */
export function isCleanRecapLine(text: string): boolean {
  const line = (text || '').trim();
  if (!line) return false;
  // The chapter's own printed setup is narration even when OCR leaves it in
  // capitals; `isShoutedTranscript` would otherwise count it as a raw bubble.
  if (isPrintedSetupLine(line) && !isBrokenNarration(line)) return true;
  return !isShoutedTranscript(line) &&
    !isDescriptiveLine(line) &&
    !isBrokenNarration(line) &&
    !isNarrationFragment(line) &&
    !isGenericReportLine(line) &&
    !isThinGerundSentence(line) &&
    !looksLikePanelDescription(line);
}

export interface BeatRescueStats {
  /** True when the write was sparse or mostly captions. */
  writeFailed: boolean;
  /** Where the narrated developments came from. */
  unitSource: 'events' | 'beats' | 'none';
  /** Verified developments the rescue tried to narrate. */
  units: number;
  /** Silent panels whose printed setup was restored. */
  setupRestored: number;
  /** Developments told by exactly one narrated line. */
  beatLines: number;
  /** Existing captions replaced by a development line or held silent. */
  beatCleared: number;
  /** Panels the writer voiced before the rescue. */
  written: number;
  /** Voiced panels that were already clean beats. */
  cleanLines: number;
  /** Panels whose line came from the verified timeline or the page's setup. */
  narratedPanels: number[];
  /** Clean lines the write had already produced and the rescue restored. */
  gapFilled: number;
  /** Clean writer lines kept in place inside an event span. */
  keptLines: number;
  total: number;
}

/**
 * Repair a per-panel write that failed. Two symptoms count as failure: the
 * write never reached half the panels, or fewer than 70% of the lines it did
 * write are clean beats. The second test catches a full-length write that only
 * captioned the art ("Person looking upward at a large monster."), which reads
 * as a scene list rather than a recap.
 *
 * The repair keeps the chapter's own printed setup, then tells the verified
 * timeline one development at a time: each confirmed reconstruction event gets
 * one line on its first kept panel and the rest of its span holds the image
 * silent. The planned beats are only a fallback when the reconstruction is
 * missing — a beat can group a dozen panels, which is how a 107-scene chapter
 * ended up told in five sentences. Everything else stays silent so the frame
 * can be watched.
 */
export function rescueNarrationWithBeats<T extends { panelIndex: number; narration: string; ocrText?: string }>(args: {
  scenes: T[];
  groundedByPanel: Map<number, string>;
  /** The printed setup each panel carries, cleaned and voice-ready. */
  setupByPanel?: Map<number, string>;
  silentPanels: Set<number>;
  storyBeats?: StoryBeatPlan;
  events?: ReconstructedEvent[];
  lead: string;
}): BeatRescueStats {
  const { scenes, groundedByPanel, setupByPanel, silentPanels, storyBeats, events, lead } = args;

  // The write is judged on what the writer produced, before any setup line is
  // restored. Counting a restored card as a "clean line" would hide a write that
  // captioned every other panel.
  const writtenCandidates = scenes.filter((candidate) => (candidate.narration || '').trim());
  const written = writtenCandidates.length;
  const coverageRatio = scenes.length > 0 ? written / scenes.length : 1;
  const cleanLines = writtenCandidates.filter((candidate) => isCleanRecapLine(candidate.narration)).length;
  const qualityRatio = written > 0 ? cleanLines / written : 0;
  const writeFailed = coverageRatio < 0.5 || (written > 0 && qualityRatio < 0.7);

  // 1. Printed setup. This is the only grounded line that is the chapter's own
  //    narration, so it is restored even when the writer skipped it or captioned
  //    the card as artwork. The scene's own OCR is accepted too: Stage-1 does
  //    not always carry the legend into its grounded line.
  let setupRestored = 0;
  const narratedPanels = new Set<number>();
  for (const candidate of scenes) {
    // Already the setup (restored on an earlier pass, or the writer kept it).
    if (isPrintedSetupLine(candidate.narration || '')) continue;
    // A real recap beat outranks a card on the same panel.
    if (isCleanRecapLine(candidate.narration)) continue;
    const grounded = groundedByPanel.get(candidate.panelIndex) || '';
    const setup = [
      setupByPanel?.get(candidate.panelIndex) || '',
      printedSetupText(grounded),
      printedSetupText(candidate.ocrText || '')
    ].find((line) => !!line && !isBrokenNarration(line));
    if (!setup) continue;
    candidate.narration = setup;
    silentPanels.delete(candidate.panelIndex);
    narratedPanels.add(candidate.panelIndex);
    setupRestored += 1;
  }

  // 2. Development-level fallback. A planned beat can group a dozen panels and
  //    several events, so telling the plan alone turns a whole chapter into a
  //    handful of sentences. The verified reconstruction timeline is finer: one
  //    event is one change in the story, which is exactly what a recap line
  //    tells. Use the timeline when it is available; only fall back to the
  //    planner's beats when it is missing or too thin.
  let beatLines = 0;
  let beatCleared = 0;
  let gapFilled = 0;
  let keptLines = 0;
  let unitSource: 'events' | 'beats' | 'none' = 'none';
  let narratableUnits = 0;
  if (writeFailed) {
    // A chapter needs narration across its whole timeline, not one line per
    // confirmed development. The verified events land first; the writer's clean
    // rewritten lines fill what is left. Both passes aim at this many narrated
    // panels, and they stop there rather than captioning the rest.
    const TARGET_LINES = 40;
    const candidateByPanel = new Map(scenes.map((candidate) => [candidate.panelIndex, candidate]));
    type Unit = { panels: number[]; event: string; weight: number };
    let units: Unit[] = [];

    if (events && events.length > 0) {
      for (const event of events) {
        // Only a confirmed event is narrated as fact. An event whose claims the
        // panels did not establish stays out, however important it sounds.
        if (event.confirmed !== true) continue;
        const panels: number[] = [];
        for (let panel = event.panelRange[0]; panel <= event.panelRange[1]; panel++) {
          // The printed setup is its own narrated moment. Folding it into the
          // event span made the unit clear it as a caption (or lose the event
          // line to it), so it is excluded here and left standing.
          if (setupByPanel?.has(panel)) continue;
          const candidate = candidateByPanel.get(panel);
          if (!candidate) continue;
          if (isPrintedSetupLine(candidate.narration || '')) continue;
          panels.push(panel);
        }
        if (panels.length === 0) continue;
        units.push({
          panels,
          event: event.event,
          // Prefer a confident event that actually spans several frames when the
          // timeline is denser than the video's speaking budget.
          weight: (event.confidence ?? 0.5) + Math.min(1, panels.length / 6)
        });
      }
      if (units.length > 0) unitSource = 'events';
    }

    if (units.length === 0 && storyBeats && storyBeats.beats.length > 0) {
      for (const beat of storyBeats.beats) {
        if (beat.confirmed === false) continue;
        if (beat.evidence === 'inferred' || beat.evidence === 'unknown') continue;
        const panels = beat.panels.filter((panel) => {
          if (setupByPanel?.has(panel)) return false;
          const candidate = candidateByPanel.get(panel);
          return !!candidate && !isPrintedSetupLine(candidate.narration || '');
        });
        if (panels.length === 0) continue;
        units.push({ panels, event: beat.event, weight: beat.importance / 10 });
      }
      if (units.length > 0) unitSource = 'beats';
    }

    // The planner's beats are coarse, so they never replace the verified
    // timeline. They are appended only for stretches **no confirmed event
    // covers**: ten events over 108 panels still left the video sixteen seconds
    // between lines, which plays as a slideshow. A beat that overlaps any event
    // span is skipped so the same moment is never told twice, and the rescue
    // stops once the target is reachable.
    if (storyBeats && storyBeats.beats.length > 0) {
      const eventSpans = (events || [])
        .filter((event) => event.confirmed === true)
        .map((event) => event.panelRange);
      const room = Math.max(0, TARGET_LINES - units.length - setupRestored);
      if (unitSource === 'events' && room > 0) {
        const uncovered = storyBeats.beats
          .filter((beat) =>
            beat.confirmed !== false &&
            beat.evidence !== 'inferred' &&
            beat.evidence !== 'unknown'
          )
          .filter((beat) =>
            !beat.panels.some((panel) =>
              eventSpans.some(([start, end]) => panel >= start && panel <= end)
            )
          )
          .map((beat, index) => ({ beat, index, weight: beat.importance / 10 }))
          .sort((a, b) => b.weight - a.weight || a.index - b.index)
          .slice(0, room);
        for (const { beat } of uncovered) {
          const panels = beat.panels.filter((panel) => {
            if (setupByPanel?.has(panel)) return false;
            const candidate = candidateByPanel.get(panel);
            return !!candidate && !isPrintedSetupLine(candidate.narration || '');
          });
          if (panels.length === 0) continue;
          units.push({ panels, event: beat.event, weight: beat.importance / 10 });
        }
      }
    }

    // A recap tells one development at a time. When the timeline is denser than
    // 40 developments, keep the strongest spans (confidence + length) in
    // timeline order; never cut the tail, because the ending must survive.
    const MAX_UNITS = 40; if (units.length > MAX_UNITS) {
      units = units
        .map((unit, index) => ({ unit, index }))
        .sort((a, b) => b.unit.weight - a.unit.weight || a.index - b.index)
        .slice(0, MAX_UNITS)
        .sort((a, b) => a.index - b.index)
        .map((entry) => entry.unit);
    }
    narratableUnits = units.length;

    const claimed = new Set<number>();
    // Clean lines displaced by a development are kept as a reserve. When the
    // verified timeline is coarse (12 events over 105 panels), a chapter told
    // only by events plays as a near-silent slideshow; the writer's own grounded
    // lines fill the gaps without inventing anything.
    const displaced: Array<{ panel: number; text: string }> = [];
    for (const unit of units) {
      const unitCandidates = unit.panels
        .map((panel) => candidateByPanel.get(panel))
        .filter((candidate): candidate is T => !!candidate)
        // A panel already given to an earlier development (as its line or as a
        // silent hold) is not narrated twice, even when event spans overlap.
        .filter((candidate) => !claimed.has(candidate.panelIndex));
      if (unitCandidates.length === 0) continue;

      // A printed setup inside the unit is the page's own narration: keep it and
      // hold the rest of the unit silent.
      const setupPanel = unitCandidates.find((candidate) =>
        isPrintedSetupLine(candidate.narration || '')
      );
      if (setupPanel) {
        for (const candidate of unitCandidates) {
          claimed.add(candidate.panelIndex);
          if (candidate === setupPanel) continue;
          const text = (candidate.narration || '').trim();
          if (text) {
            beatCleared += 1;
            if (isCleanRecapLine(text) && text !== (groundedByPanel.get(candidate.panelIndex) || '').trim()) {
              displaced.push({ panel: candidate.panelIndex, text });
            }
          }
          candidate.narration = '';
          silentPanels.add(candidate.panelIndex);
        }
        continue;
      }

      // The verified event is the recap line for the span's first kept panel.
      // A sentence the gate rejects leaves the writer's clean lines standing
      // instead of clearing the span to silence.
      const eventLine = beatEventToNarration(unit.event, lead);
      if (!setupPanel && !eventLine) continue;
      const anchor = setupPanel || unitCandidates[0];

      for (const candidate of unitCandidates) {
        claimed.add(candidate.panelIndex);
        if (candidate === anchor) continue;
        const text = (candidate.narration || '').trim();
        // The writer's own rewritten beats inside the span keep the timeline
        // narrated. They were grounded on this exact panel, so voicing them is
        // not a caption. A verbatim Stage-1 echo is still a caption and is
        // dropped, and a line within one frame of the anchor retells the same
        // moment, so only a rewritten clean line at least two frames away stays.
        const groundedText = (groundedByPanel.get(candidate.panelIndex) || '').trim();
        const keepClean =
          !!text &&
          candidate !== setupPanel &&
          text !== groundedText &&
          Math.abs(candidate.panelIndex - anchor.panelIndex) >= 2 &&
          isCleanRecapLine(text) &&
          !isPrintedSetupLine(text);
        if (keepClean) {
          silentPanels.delete(candidate.panelIndex);
          narratedPanels.add(candidate.panelIndex);
          keptLines += 1;
          continue;
        }
        if (text) {
          beatCleared += 1;
          if (isCleanRecapLine(text) && text !== groundedText) {
            displaced.push({ panel: candidate.panelIndex, text });
          }
        }
        candidate.narration = '';
        silentPanels.add(candidate.panelIndex);
      }

      // A setup card already carries its line; otherwise the event lands.
      if (anchor !== setupPanel && eventLine) {
        anchor.narration = eventLine;
        silentPanels.delete(anchor.panelIndex);
        narratedPanels.add(anchor.panelIndex);
        beatLines += 1;
      }
    }

    // A failed write leaves the Stage-1 vision lines on every panel outside the
    // developments. They read as captions ("Fang Zhou is releasing energy.",
    // "Lu Renjia is screaming.") and were never rewritten, so a line that is
    // still exactly its grounded Stage-1 line is held silent instead of voiced.
    // A line the writer actually rewrote is kept.
    for (const candidate of scenes) {
      if (claimed.has(candidate.panelIndex)) continue;
      const text = (candidate.narration || '').trim();
      if (!text) continue;
      // A restored setup card is grounded by definition; it is not a caption.
      if (isPrintedSetupLine(text)) continue;
      const grounded = (groundedByPanel.get(candidate.panelIndex) || '').trim();
      if (!grounded || grounded !== text) continue;
      candidate.narration = '';
      silentPanels.add(candidate.panelIndex);
    }

    // A chapter needs narration across its whole timeline, not one line per
    // event. Events land first; the clean lines the writer actually rewrote then
    // fill the timeline in order, at least two frames from another narrated
    // panel so the same moment is not told twice. This is a budget, not a floor:
    // a run that only reaches 20 clean lines still voices all 20.
    if (narratedPanels.size < TARGET_LINES) {
      displaced.sort((a, b) => a.panel - b.panel);
      for (const saved of displaced) {
        if (narratedPanels.size >= TARGET_LINES) break;
        const candidate = candidateByPanel.get(saved.panel);
        if (!candidate || (candidate.narration || '').trim()) continue;
        const nearNarrated = scenes.some((other) =>
          Math.abs(other.panelIndex - saved.panel) <= 1 && (other.narration || '').trim()
        );
        if (nearNarrated) continue;
        candidate.narration = saved.text;
        silentPanels.delete(candidate.panelIndex);
        narratedPanels.add(candidate.panelIndex);
        gapFilled += 1;
      }
    }
  }

  return {
    writeFailed,
    unitSource,
    units: narratableUnits,
    setupRestored,
    beatLines,
    beatCleared,
    written,
    cleanLines,
    narratedPanels: Array.from(narratedPanels),
    gapFilled,
    keptLines,
    total: scenes.length
  };
}

function isStoryAction(action: string): boolean {
  if (!action || THIN_ACTION.test(action)) return false;
  if (!STORY_ACTION.test(action)) return false;
  // "kicking and holding beer mug" is a pose list, not a beat. A real action
  // names a target or a direction.
  if (
    /\b(?:and|while)\b/i.test(action) &&
    !/\b(?:him|her|them|his|the|a|an|through|into|onto|toward|across|down|up|back|away|off)\b/i.test(action)
  ) {
    return false;
  }
  return true;
}

export interface GroundedPanelEvidence {
  ocrText?: string;
  visualDescription?: string;
  narration?: string;
  characters?: string[];
  actionRead?: { action?: string };
}

const groundedWordCount = (text: string) => text.split(/\s+/).filter(Boolean).length;

/** Share of the line that is Latin letters; kana / kanji OCR is not English. */
const latinRatio = (text: string) => {
  const letters = (text.match(/[A-Za-z]/g) || []).length;
  const nonSpace = text.replace(/\s+/g, '').length;
  return nonSpace ? letters / nonSpace : 0;
};

const capitalizeFirst = (text: string) =>
  text ? text.charAt(0).toUpperCase() + text.slice(1) : text;

/** Add a final full stop unless the line already ends in punctuation. */
const ensureSentence = (text: string) => {
  const line = text.trim();
  if (!line) return line;
  return /[.!?][""'”’)\]]?$/.test(line) ? line : `${line}.`;
};

/** "entering through door" -> "entering through the door". */
const repairMissingArticle = (text: string) =>
  text.replace(
    /\b(through|into|onto|toward|towards|across|past|behind|inside|outside|under|over)\s+(door|window|room|hall|hallway|gate|street|wall|floor|table|courtyard|gateway)\b/gi,
    '$1 the $2'
  );

/**
 * The deterministic line for a panel when the writer cannot answer. It is built
 * from the page, never from the screenshot: legend text, then a real vision
 * line, then reported dialogue, then a physical action. A panel whose only
 * content is staging returns an empty string instead of describing itself.
 */
export function buildGroundedPanelNarration(
  panel: GroundedPanelEvidence,
  trim: (value: string, max: number) => string
): string {
  const ocr = (panel.ocrText || '').replace(/\s+/g, ' ').trim();
  const cleanOcr = isScanlationOrPromoText(ocr) ? '' : ocr;
  const chars = (panel.characters || [])
    .map((value) => (typeof value === 'string' ? cleanCastAlias(value) : ''))
    .filter(
      (value): value is string =>
        !!value &&
        !/^(?:he|she|they|it|him|her|them|his|hers|theirs)$/i.test(value.trim())
    );
  const action = (panel.actionRead?.action || '').replace(/\s+/g, ' ').trim();
  const visionLine = (panel.narration || '').replace(/\s+/g, ' ').trim();
  const keyOf = (value?: string) =>
    (value || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const subject = chars.length > 0 ? capitalizeFirst(chars[0].trim()) : 'Someone';
  const isVoicable = (line: string): boolean =>
    !!line &&
    !isBrokenNarration(line) &&
    !isNarrationFragment(line) &&
    !hasGarbledOcrToken(line) &&
    !isStagingLine(line) &&
    !looksLikePanelDescription(line) &&
    !isGenericReportLine(line);

  // 1. The chapter's legend / narration box. Only a complete sentence is usable:
  // a cut-off box ("IN THE WARS OF OLD, HEROES LIKE THAT", "BATTLE FOR") would
  // otherwise be read aloud as a dangling fragment.
  if (isCompleteLegend(cleanOcr)) {
    return trim(printedSetupText(cleanOcr), 26);
  }

  // 2. A vision line that says something the picture cannot. Reject a line that
  // is just its own visual description or a staging inventory.
  if (
    visionLine &&
    keyOf(visionLine) !== keyOf(panel.visualDescription) &&
    !isDescriptiveLine(visionLine) &&
    !isStagingLine(visionLine) &&
    !isShoutedTranscript(visionLine) &&
    isVoicable(visionLine)
  ) {
    return trim(visionLine, 26);
  }

  // 3. Printed dialogue is a real beat, even when the panel names no speaker.
  // Report it with the speaker when the panel names one, otherwise as "A voice".
  // The printed line goes through the shared cleaner first so site tags, junk
  // and cut-off reads never reach the voice track.
  if (cleanOcr) {
    const speaker = chars.length > 0 ? capitalizeFirst(chars[0].trim()) : 'A voice';
    // Leave room for the reporting clause so the word cap never slices the
    // closing quote off the bubble.
    const maxPrinted = Math.max(6, 26 - groundedWordCount(speaker) - 1);
    const printed = cleanPrintedNarration(cleanOcr, {
      castNames: chars,
      properNouns: chars,
      maxWords: maxPrinted
    });
    if (
      printed &&
      latinRatio(printed) >= 0.6 &&
      !hasGarbledOcrToken(printed) &&
      !isShoutedTranscript(printed) &&
      !isBrokenNarration(printed) &&
      !isNarrationFragment(printed) &&
      !isDescriptiveLine(printed) &&
      !isStagingLine(printed) &&
      !isGenericReportLine(printed)
    ) {
      const verb = /\?["”]?$/.test(printed) ? 'asks' : 'says';
      return trim(`${speaker} ${verb}, "${printed}"`, 26);
    }
  }

  // 4. A resolved physical action. Gerund actions are joined with "is" so the
  // line is a sentence ("The hooded figure is entering through the door"),
  // never a bare "-ing" phrase. With no named actor the line gets "Someone"
  // rather than losing the only story evidence the panel carries.
  if (action && isStoryAction(action)) {
    const candidate = trim(actionPhraseToSentence(subject, action), 26);
    if (candidate && isVoicable(candidate)) return candidate;
  }

  // 5. Last resort. Stage-1 is evidence-only, so a provider failure must not
  // leave every scene silent: if the frame has a visible actor, voice one
  // concrete physical action from the structured read. A visual description is
  // used only when it already names a person doing something and is not a
  // staging caption. Pure scenery stays silent — there is no one to put in the
  // sentence, and narrating the artwork is worse than holding the frame.
  {
    const visibleAction = (panel.actionRead?.action || '').replace(/\s+/g, ' ').trim();
    if (
      visibleAction &&
      !THIN_ACTION.test(visibleAction) &&
      !isThinGerundAction(visibleAction) &&
      !/^(?:static|displaying|none)\b/i.test(visibleAction) &&
      !hasGarbledOcrToken(visibleAction)
    ) {
      const candidate = trim(actionPhraseToSentence(subject, visibleAction), 26);
      if (candidate && isVoicable(candidate)) return candidate;
    }
    const visibleDescription = (panel.visualDescription || '').replace(/\s+/g, ' ').trim();
    if (
      visibleDescription &&
      !isStagingLine(visibleDescription) &&
      !isDescriptiveLine(visibleDescription) &&
      // A wide establishing caption ("... as the crowd gathers on the field")
      // and a dangling shot fragment are the artwork, not a beat: hold the
      // frame instead of voicing the description.
      !looksLikePanelDescription(visibleDescription) &&
      !hasGarbledOcrToken(visibleDescription) &&
      /\b(?:man|woman|boy|girl|kid|guy|lady|person|figure|student|guard|soldier|father|mother|brother|sister|king|queen|prince|princess)\b/i.test(visibleDescription)
    ) {
      const candidate = trim(ensureSentence(capitalizeFirst(visibleDescription)), 26);
      if (isVoicable(candidate)) return candidate;
    }
  }

  return '';
}

/** Common hard failures shared by every line, printed or original. */
function hasCommonRecapFailure(line: string): boolean {
  const text = (line || '').trim();
  if (!text) return false;
  return (
    isShoutedTranscript(text) ||
    detectAnalysisVoice(text) ||
    isInstructionLine(text) ||
    hasRawLaughter(text) ||
    hasGarbledOcrToken(text) ||
    findPlaceholderReference(text) !== null ||
    findVagueNarration(text) !== null ||
    detectGrammarIssue(text) ||
    isGenericReportLine(text)
  );
}

/**
 * True when a line is safe to voice on the final track. Printed setup and
 * printed dialogue are the page's own words: descriptive and raw-dialogue tests
 * do not apply, and a quoted bubble is judged as one unit so its internal
 * "!"/"?" ("Kill it!") is never mistaken for an instruction or fragment.
 */
export function isCleanRecapLineForGate(line: string, printedVoice: boolean): boolean {
  const text = (line || '').replace(/\s+/g, ' ').trim();
  if (!text) return false;
  if (hasCommonRecapFailure(text)) return false;
  const printed = printedVoice || isPrintedSetupLine(text);
  if (printed) {
    if (isBrokenNarration(text) || isNarrationFragment(text)) return false;
    if (/["“][^"”]+["”]/.test(text)) return true;
    return !splitNarrationSentences(text).some((sentence) => hasCommonRecapFailure(sentence));
  }
  return !(
    isBrokenNarration(text) ||
    isNarrationFragment(text) ||
    isThinGerundSentence(text) ||
    isStagingLine(text) ||
    isDescriptiveLine(text) ||
    looksLikePanelDescription(text) ||
    hasRawDialogueCopy(text)
  );
}

/** A replacement line that reports the page's own printed dialogue. */
export function isQuotedPrintedLine(line: string): boolean {
  return /\b(?:says|asks|replies|answers|shouts|whispers|mutters|yells|declares|adds|warns|calls|tells|demands|admits|explains)\s*,?\s*["“][^"”]+["”]/.test(
    (line || '').trim()
  );
}

export interface PanelCleanupDecision {
  narration: string;
  printedVoice: boolean;
  changed: boolean;
  source: 'kept' | 'salvaged' | 'grounded' | 'silent';
}

/**
 * Deterministic per-panel cleanup used between the model passes and the final
 * gate: keep a clean line, salvage the good sentence of a mixed line, otherwise
 * rebuild from the panel's own evidence (printed setup, cleaned page dialogue,
 * resolved action) and hold the frame silent only when no evidence remains.
 */
export function cleanPanelNarration(args: {
  narration: string;
  printedVoice: boolean;
  pageOcr?: string;
  found: GroundedPanelEvidence;
  recent?: string[];
  trim: (value: string, max: number) => string;
}): PanelCleanupDecision {
  const original = (args.narration || '').replace(/\s+/g, ' ').trim();
  const recent = args.recent || [];
  const isDuplicate = (line: string) =>
    !!line && recent.length > 0 && findNearDuplicateNarration(line, recent, 5) !== null;

  if (original) {
    if (isCleanRecapLineForGate(original, args.printedVoice) && !isDuplicate(original)) {
      return {
        narration: original,
        printedVoice: args.printedVoice,
        changed: false,
        source: 'kept'
      };
    }
    if (!args.printedVoice && !isPrintedSetupLine(original)) {
      const sentences = splitNarrationSentences(original);
      if (sentences.length > 1) {
        const good = sentences.filter((sentence) => isCleanRecapLineForGate(sentence, false));
        const salvaged = good.join(' ').trim();
        if (good.length > 0 && good.length < sentences.length && !isDuplicate(salvaged)) {
          return {
            narration: salvaged,
            printedVoice: false,
            changed: true,
            source: 'salvaged'
          };
        }
      }
    }
  }

  // Rebuild from evidence. The rejected line is never passed back as a vision
  // guess, so a bad "comments on the weapon" cannot survive as its own fallback.
  const evidence: GroundedPanelEvidence = {
    ocrText: args.pageOcr || args.found.ocrText || '',
    visualDescription: args.found.visualDescription || '',
    actionRead: args.found.actionRead,
    characters: args.found.characters || [],
    narration: ''
  };
  const grounded = buildGroundedPanelNarration(evidence, args.trim);
  const groundedPrinted =
    !!grounded && (isPrintedSetupLine(grounded) || isQuotedPrintedLine(grounded));
  if (
    grounded &&
    !isDuplicate(grounded) &&
    isCleanRecapLineForGate(grounded, groundedPrinted)
  ) {
    return {
      narration: grounded,
      printedVoice: groundedPrinted,
      changed: grounded !== original,
      source: 'grounded'
    };
  }

  return {
    narration: '',
    printedVoice: false,
    changed: !!original,
    source: 'silent'
  };
}

/**
 * Pick the hook returned with the script. The opening scene can be held silent
 * by cleanup, so never assume finalScenes[0] has a line; the first narrated
 * scene leads, and the synopsis is used only when it is not pipeline meta text.
 */
export function pickRecapHook(
  scenes: Array<{ narration?: string }>,
  synopsis?: string
): string {
  for (const scene of scenes) {
    const line = (scene.narration || '').trim();
    if (line && !isMetaSynopsisText(line)) return line;
  }
  const fallback = (synopsis || '').trim();
  if (!fallback || isMetaSynopsisText(fallback)) return '';
  return fallback;
}

/**
 * Stage-1 system prompt. This pass reads artwork and returns evidence; it does
 * not write narration. The planner and writer downstream own the story, so a
 * vision line invented here used to leak straight into the voice track when the
 * writer failed. Extraction is now the only contract.
 */
export const VISION_EXTRACTION_SYSTEM_PROMPT = `
You are the vision analyst for a manhwa recap pipeline. You read numbered panels on a contact sheet and return structured evidence for a separate planner and writer. You never write narration, never summarize the chapter, and never explain what a character feels or intends.

For every numbered scene:
- ocrText: the exact words printed in speech bubbles and caption boxes. Never transcribe the red scene badge, a shop sign, a billboard, a poster, a sound effect, or text that is part of the artwork.
- visualDescription: the setting plus the concrete physical action. Note anything that changes from the previous panel. If the panel is a body-part-only closeup, say exactly that.
- actionRead: the physical mechanics of the frame. An arm drawn back with a clenched fist is a wind-up, not a salute. Fill action, pose, hands, facing, contact, motionCues, lookTarget, transition and confidence.
- characters: cast names present, using the exact KNOWN CAST names only when the face, hair and clothes match. A group label is not a person.
- keep: false only for promo/credit cards, title or cover cards, blank gutters, anti-scraper notices, body-part closeups with no face/dialogue/story object, text-only sound effects, signage-only frames, and pixel-identical repeats. Everything else is a real beat, including a silent reaction.
- beat: action, dialogue, reaction or reveal.
- observed, stated, inferred, unknown, location, storyFunction and confidence: provenance for the evidence. Never promote a guess to observed or stated.

- VISUAL ACCURACY: describe only physical actions the frame actually shows. Never invent a physical action, dialogue, emotion, relationship or identity the artwork does not support. If the frame is unclear, say plainly what cannot be read and lower confidence instead of guessing.
- CAMERA IS NOT STORY: a zoom, pan, cut, angle change, repeated pose, speed line or other composition transition is not a new story event. Report only the physical or informational change between panels.
- DIALOGUE ACCURACY: copy only clearly legible printed speech-bubble and caption-box text into ocrText. If the lettering is garbled or unreadable, leave ocrText empty rather than guessing; never paraphrase or invent dialogue here.
- NAMES: never use placeholder labels such as "the figure", "the person", "the protagonist" or "the one in ..." in characters. A cast name belongs to a panel only when face, hair and clothes match; never give one person two names or merge two people into one.

Observed, stated, inferred and unknown entries are short complete statements. Never promote a guess to observed or stated. Return strictly valid JSON only.
`;

/**
 * Storyboard Bulk Vision & Recap Script Generator
 * Inspects composite storyboard contact sheets where each scene is clearly numbered with [SCENE #X].
 * Extracts OCR dialogue and visual evidence in bulk. Narration is written later
 * by the story editor/treatment writer, never by this vision pass.
 */
export async function generateStoryboardRecapScript(
  storyboards: StoryboardInput[],
  seriesTitle?: string,
  chapterStoryArc?: ChapterStoryArc,
  userOpenRouterKey?: string,
  userGeminiKey?: string,
  characterRoster?: CastRosterEntry[],
  storyTone?: StoryTone,
  storyDensity?: number,
  targetMinutes?: number,
  narrationWpm?: number,
  previousState?: {
    seriesKey?: string;
    characterRegistry?: CharacterRegistryEntry[];
    storyMemory?: StoryMemoryState;
    characterBible?: CharacterBible;
  },
  pageText?: PageTextPayload,
  chapterTitle?: string
): Promise<ScriptGenerationResult> {
  // Every Generate click starts with fresh provider health. Within the run the
  // breakers are shared across all stages, so a dead provider is parked once
  // and the remaining passes go straight to the next provider.
  resetOpenRouterPool();
  resetProviderHealth();
  const allSceneIndices = storyboards.flatMap(sb => sb.sceneIndices).sort((a, b) => a - b);
  const totalSceneCount = allSceneIndices.length > 0 ? Math.max(...allSceneIndices) + 1 : 0;
  // Title context for the opening/closing card guards. The autosave chapter
  // title carries a scanlation site suffix ("... | Read Manhwa Online at
  // roliascan.com"); the card matcher strips that and the "Chapter N - "
  // prefix. `seriesTitle` is often just "Manga Recap".
  const cardTitleContext = {
    chapterTitle: chapterTitle || '',
    seriesTitle: seriesTitle || chapterStoryArc?.seriesTitle || ''
  };

  // Stable identity for the series. The client sends the key for the chapter it
  // is generating; a new source URL clears the stored cast/memory on the client,
  // so the provided key is authoritative.
  const { seriesKey, carryMemory } = resolveSeriesIdentity({
    providedKey: previousState?.seriesKey,
    seriesTitle,
    arcSeriesTitle: chapterStoryArc?.seriesTitle
  });

  // Narration pace and runtime target. 160 wpm is the old ~156 wpm default and
  // reads naturally; 200 wpm was too fast for this channel.
  const narrationPace = Math.min(240, Math.max(140, narrationWpm ?? 160));
  const wordsPerSecond = narrationPace / 60;
  // Average shot length. One panel per shot, a little over five seconds, is what
  // makes a 9-minute chapter ~105 panels at 160 wpm.
  const AVG_SHOT_SECONDS = 5.2;
  const targetRuntimeSeconds = Math.max(120, (targetMinutes ?? 9) * 60);
  const desiredSceneCount = Math.round(targetRuntimeSeconds / AVG_SHOT_SECONDS);

  const extractedScenes: {
    panelIndex: number;
    ocrText?: string;
    visualDescription?: string;
    characters?: string[];
    actionRead?: ActionRead;
    understanding?: PanelUnderstanding;
    keep?: boolean;
    beat?: string;
    isDuplicate?: boolean;
    isFiller?: boolean;
    bubbleOnly?: boolean;
    flagReason?: string;
  }[] = [];

  const geminiClients = providerOrder().includes('gemini') ? getGeminiClients(userGeminiKey) : [];

  // Sequential Story Memory across batches
  let runningStorySummary = chapterStoryArc?.synopsis || '';
  // Cast memory: the character dossier discovered in Pass 0 is the ground truth
  // for names. Without it every batch re-invents the cast ("the protagonist",
  // "the masked hunter") and the video renames people mid-chapter.
  //
  // The roster is merged first, so a placeholder like "The Protagonist" and the
  // named lead cannot both reach the scriptwriter.
  //
  // Arc analysis writers like "Protagonist (Anran)" or "Antagonist (Bullying
  // Leader)". The first is a real name wrapped in a role label, the second is
  // not a name at all. Left raw they become cast entries and the narration
  // starts calling people "Protagonist (Anran)".
  // "Blonde Hair", "Glasses Boy", "Man in a Suit", "Strong Hunter" and "YoL"
  // are descriptions or OCR fragments, not names. The shared rules repair
  // "Healer Zaini" to "Zaini" and reject everything that is not a real name.
  const cleanArcCharacterName = (raw?: string): string => {
    const name = (raw || '').trim();
    if (!name) return '';
    const paren = name.match(/[（(]([^)）]{2,40})[)）]\s*$/);
    const base = name.replace(/[（(][^)）]*[)）]\s*$/, '').trim();
    if (paren) {
      const inner = paren[1].trim();
      const cleanBase = cleanPersonName(base);
      if (!cleanBase) {
        const cleanInner = cleanPersonName(inner);
        if (cleanInner) return cleanInner;
      }
    }
    return cleanPersonName(base);
  };

  const rosterSeed: CastIdentity[] = [
    ...(characterRoster || []).map((c) => ({
      name: cleanPersonName(c.name),
      role: c.role,
      aliases: (c.aliases || []).map((alias) => cleanCastAlias(alias)).filter(Boolean),
      visualIdentifiers: c.visualIdentifiers,
      allegiance: c.allegiance
    })),
    ...(chapterStoryArc?.characters || [])
      .map((c) => ({ ...c, name: cleanArcCharacterName(c.name) }))
      .filter((c) => c.name.length > 1)
      .map((c) => ({
        name: c.name,
        role: c.role,
        aliases: [] as string[],
        visualIdentifiers: c.appearanceOrPower ? [c.appearanceOrPower] : []
      }))
  ];
  const { cast: mergedCast } = mergeCastRoster(rosterSeed);
  const castPromptBlock = buildCastPromptBlock(mergedCast);

  // 1. Concurrently inspect ALL storyboards with Gemini Vision (batch size 5 for ultra-fast performance)
  const BATCH_CONCURRENCY = 5;
  for (let b = 0; b < storyboards.length; b += BATCH_CONCURRENCY) {
    const sbBatch = storyboards.slice(b, b + BATCH_CONCURRENCY);

    await Promise.all(sbBatch.map(async (sb) => {
      const alreadyCovered = sb.sceneIndices.every(idx => extractedScenes.some(e => e.panelIndex === idx));
      if (alreadyCovered) return;

      const inline = await fetchImageInlineData(sb.compositeImageUrl);
      if (!inline) return;

      const sceneNumbers = sb.sceneIndices.map(i => `Scene #${i + 1}`).join(', ');
      const prompt = `
You are the recap scriptwriter for a top-tier YouTube manga channel.
Examine this composite contact sheet with scenes stamped with red badges: ${sceneNumbers}.

SERIES: ${seriesTitle || chapterStoryArc?.seriesTitle || 'Manhwa Recap'}
STORY SO FAR: ${runningStorySummary.slice(-300) || 'Opening chapter beats.'}
KNOWN CAST (ground truth — one line per person):
${castPromptBlock}

YOUR JOB
Read each badge as one panel of the chapter. Extract only what is actually there. A separate planner and writer will build the story from your evidence, so do not write narration, do not explain motive or theme, and do not summarize the chapter. A blank field is better than an invented one.

WHAT NEVER BECOMES A SCENE (set "keep": false)
- scanlation / promo cards, "support our website", Discord / Patreon / credit screens
- chapter-title or cover cards (drop them entirely; their text is not a scene and is not folded into the next one)
- blank gutters, all-black or all-white frames, anti-scraper and age-gate notices
- a pure body-part closeup: a bare arm, a clenched fist, a foot, no face, no dialogue, no story object
- a panel whose only text is a sound effect ("SHING", "BANG", "HAHAHA") with no character and no change
- a panel that is only a billboard, shop sign, poster, logo or system window, with no person acting in it
- a panel that is pixel-identical to the one before it
Everything else is a real beat, including a silent reaction shot.
- NEVER drop a setup beat. If a later panel shows the RESULT of an action (someone soaked, bruised, holding a broken object), the panel where that action starts (the throw, the hit, the hand-off) must be kept even if it looks minor. Dropping it makes the next shot unexplainable.

EVIDENCE RULES
1. OCR IS EVIDENCE. Copy exact words from speech bubbles and caption boxes only. Never transcribe the red badge, a shop sign, a billboard, a poster, a logo or a sound effect. If the panel's only text is signage, leave "ocrText" empty.
2. NEVER INVENT A NAME. The KNOWN CAST list is identity only: it is NOT proof the name was said in this chapter. A cast name may be listed only when the face, hair and clothes match that person. If you cannot tell who it is, list no name for them.
3. ONE PERSON = ONE NAME, ONE FACE = ONE PERSON. Never put the lead's name on the person attacking him, and never give two different people the same label.
4. GROUNDED ONLY. No promises, plans, motives, relationships or off-panel consequences that the art does not support. No invented dialogue, emotion or physical action. A guess belongs in "inferred", never in "observed" or "stated".
5. PHYSICAL, NOT THEMATIC. Describe what the body does and what changes. Do not interpret what it means; the writer does that.
6. CAMERA IS NOT STORY. A zoom, pan, cut, angle change, speed-line burst, repeated pose or composition transition is not a new story event. Describe only the physical or informational change between panels.
7. UNCLEAR MEANS UNKNOWN. If a frame is hard to read, say what is unclear in "unknown" and lower "confidence"; never fill a field with guesswork.
8. DIALOGUE ACCURACY. Copy only clearly legible printed bubble/caption text into ocrText. If the lettering is garbled or unreadable, leave ocrText empty rather than guessing.
9. NO PLACEHOLDER NAMES. Never label a character "the figure", "the person", "the protagonist" or "the one in ..." in "characters". Use an exact KNOWN CAST name or leave the list empty; never give one person two names or merge two people into one.

BEAT TYPE (used later to keep the tonal mix): "action", "dialogue", "reaction" or "reveal".

STRUCTURED UNDERSTANDING (provenance — required for every panel)
Before you describe anything else, separate what you know from what you are guessing.
- "observed": what the image explicitly shows (who is present, what their body does, what object or setting is visible). Never copy the dialogue into this list.
- "stated": what a bubble, caption, system window, sign or name tag explicitly says. Paraphrase printed dialogue into English; never invent a line.
- "inferred": what you believe is happening but the frame does not directly prove (intent, off-panel cause, relationship, hidden plan). It is a hypothesis, never a fact.
- "unknown": what cannot be determined from this panel. Prefer this over a confident guess.
- "location": where this panel takes place, in two or three words ("school hallway", "dungeon gate"). Use "" when unknown.
- "storyFunction": one of "setup", "revelation", "escalation", "reaction", "transition", "payoff", "cliffhanger".
- "confidence": 0-1, your certainty in the observed + stated evidence only. Do not raise it because the inference feels obvious.

For EACH numbered scene [ SCENE #X ] in this contact sheet:
1. "sceneNumber": the number in the red [ SCENE #X ] badge.
2. "ocrText": exact words in speech bubbles and caption boxes only. NEVER transcribe the red badge, a shop sign, a billboard, a poster or a sound effect. If the panel's only text is signage, leave "ocrText" empty.
3. "visualDescription": the setting plus concrete physical action; note anything that changes between panels. If the panel is a body-part-only closeup, say exactly that.
3b. "actionRead": the physical MECHANICS of the frame, not its meaning. A still frame cannot show intent — an arm drawn back with a clenched fist is a wind-up, not a salute. Keys: "action" (what the body physically does, as a verb phrase), "pose" (torso / weight / stance), "hands" (hand shape and position), "facing" (which way the body or gaze is aimed), "contact" (who touches or holds what), "motionCues" (array: speed lines, impact burst, dust), "lookTarget" (what the eyes are on), "transition" (what physically changed since the previous panel), "confidence" (0–1). When the mechanics are unclear, leave "action" empty and fill "hands" / "pose" / "motionCues" instead.
4. "characters": cast names present, using the exact KNOWN CAST names when they match.
5. "keep": false only for the seven cases listed above.
6. "beat": "action" | "dialogue" | "reaction" | "reveal".
7. "isFiller": true only for a literal repeat of the previous panel.
8. "observed": array of strings. What the image explicitly shows. Never a copy of the dialogue.
9. "stated": array of strings. What the printed text explicitly says, paraphrased in English.
10. "inferred": array of strings. Labelled hypotheses only.
11. "unknown": array of strings. What cannot be determined.
12. "location": short setting label, or "".
13. "storyFunction": "setup" | "revelation" | "escalation" | "reaction" | "transition" | "payoff" | "cliffhanger".
14. "confidence": number 0-1 for the observed + stated evidence.

Output strictly valid JSON:
{
  "scenes": [
    {
      "sceneNumber": ${sb.sceneIndices[0] + 1},
      "ocrText": "Exact dialogue from bubble",
      "visualDescription": "Environment setting and physical action description",
      "characters": ["Exact cast name"],
      "actionRead": {
        "action": "physical verb phrase",
        "pose": "stance",
        "hands": "hand shape and position",
        "facing": "direction aimed",
        "contact": "who holds what",
        "motionCues": ["impact burst"],
        "lookTarget": "what the eyes are on",
        "transition": "what changed since the previous panel",
        "confidence": 0.8
      },
      "observed": ["what the image explicitly shows"],
      "stated": ["what the printed text explicitly says"],
      "inferred": ["a labelled hypothesis, if any"],
      "unknown": ["what cannot be determined"],
      "location": "school hallway",
      "storyFunction": "escalation",
      "confidence": 0.8,
      "keep": true,
      "beat": "action",
      "isDuplicate": false,
      "isFiller": false,
      "flagReason": ""
    }
  ],
  "batchSummary": "One factual sentence naming the visible events in these panels; no narration voice"
}`;

      const missingSceneIndices = () =>
        sb.sceneIndices.filter((idx) => !extractedScenes.some((e) => e.panelIndex === idx));

      const runExtraction = async (promptText: string): Promise<boolean> => {
        const applyParsed = (parsed: any): boolean => {
          if (!parsed || !Array.isArray(parsed.scenes)) return false;
          parsed.scenes.forEach((item: any, i: number) => {
            let panelIdx: number | undefined = sb.sceneIndices[i];
            if (item.sceneNumber && typeof item.sceneNumber === 'number') {
              const matched = sb.sceneIndices.find(idx => (idx + 1) === item.sceneNumber);
              if (matched !== undefined) panelIdx = matched;
            }

            // Never invent a panel index outside this contact sheet.
            if (panelIdx === undefined || !sb.sceneIndices.includes(panelIdx)) return;
            if (extractedScenes.some(e => e.panelIndex === panelIdx)) return;

            extractedScenes.push({
              panelIndex: panelIdx,
              ocrText: sanitizeOcrText(item.ocrText || ''),
              visualDescription: item.visualDescription || '',
              characters: Array.isArray(item.characters) ? item.characters : [],
              actionRead: normalizeActionRead(item.actionRead),
              understanding: normalizePanelUnderstanding(item),
              keep: item.keep !== false,
              beat: typeof item.beat === 'string' ? item.beat : undefined,
              isDuplicate: !!item.isDuplicate,
              isFiller: !!item.isFiller,
              flagReason: item.flagReason || (item.isDuplicate ? 'Duplicate of previous scene' : undefined)
            });
          });

          if (parsed.batchSummary) {
            runningStorySummary += ' ' + parsed.batchSummary;
          }
          return extractedScenes.some(e => sb.sceneIndices.includes(e.panelIndex));
        };

        const freeVision = buildOpenRouterChatFn(userOpenRouterKey, {
          models: OPENROUTER_FREE_MODELS,
          maxTokens: 9000
        });
        if (freeVision) {
          const imageContent = [{
            type: 'image_url',
            image_url: { url: `data:${inline.mimeType};base64,${inline.data}` }
          }];
          const raw = await freeVision([{
            role: 'user',
            content: [...imageContent, { type: 'text', text: `${VISION_EXTRACTION_SYSTEM_PROMPT}\n${promptText}\nReturn JSON only.` }]
          } as any]);
          if (applyParsed(parseJsonLoose(raw || ''))) return true;
        }

        const freeLlmKey = (process.env.FREELLMAPI_KEY || process.env.API_KEY || '').trim();
        if (freeLlmKey) {
          const freeLlmUrl = (process.env.FREELLMAPI_URL || 'http://127.0.0.1:31415/v1/chat/completions').trim();
          try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 30000);
            const res = await fetch(freeLlmUrl, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${freeLlmKey}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                model: process.env.FREELLMAPI_MODEL || 'auto',
                messages: [{
                  role: 'user',
                  content: [
                    { type: 'image_url', image_url: { url: `data:${inline.mimeType};base64,${inline.data}` } },
                    { type: 'text', text: `${VISION_EXTRACTION_SYSTEM_PROMPT}\n${promptText}\nReturn JSON only.` }
                  ]
                }],
                max_tokens: 9000
              }),
              signal: controller.signal
            });
            clearTimeout(timer);
            if (res.ok) {
              const data = await res.json().catch(() => null);
              const content = data?.choices?.[0]?.message?.content;
              if (typeof content === 'string' && applyParsed(parseJsonLoose(content))) {
                console.log('[FreeLLMAPI Vision] Batch succeeded via local proxy');
                return true;
              }
            }
          } catch {
            // Local FreeLLMAPI proxy not running; continue to next fallback
          }
        }

        for (const { client: ai, keyName } of geminiClients) {
          for (const model of GEMINI_MODELS) {
            if (!isModelAvailable(model)) continue;
            try {
              const response = await ai.models.generateContent({
                model,
                contents: [
                  { inlineData: { mimeType: inline.mimeType, data: inline.data } },
                  { text: promptText }
                ],
                config: {
                  systemInstruction: VISION_EXTRACTION_SYSTEM_PROMPT,
                  responseMimeType: 'application/json',
                  temperature: 0.35
                }
              });

              const rawText = response.text || '';
              if (applyParsed(parseJsonLoose(rawText))) return true;
            } catch (err: any) {
              checkAndTripGemini(err, model);
              console.warn(`Gemini storyboard script notice with model ${model} (${keyName}):`, err?.message);
            }
          }
        }

        // Gemini unavailable (no key / quota / outage): read the sheet with a
        // vision-capable NVIDIA model so panels still get real descriptions
        // instead of falling back to template narration.
        const nvidiaRaw = providerOrder().includes('nvidia') ? await callNVIDIAVision(promptText, inline) : null;
        if (nvidiaRaw) {
          if (applyParsed(parseJsonLoose(nvidiaRaw))) return true;
          console.warn('[NVIDIA Vision] Returned unparseable storyboard JSON for this sheet.');
        }

        return false;
      };

      await runExtraction(prompt);

      // Coverage guard: if the model merged or skipped badges, ask once more for
      // only the missing panels. A short video is no longer an acceptable answer.
      const missing = missingSceneIndices();
      if (missing.length > 0) {
        const retryPrompt = `${prompt}

COVERAGE RETRY: your previous answer omitted scene(s) ${missing.map((i) => `#${i + 1}`).join(', ')}.
Return exactly one object for EVERY badge on this sheet (${sb.sceneIndices.map((i) => `#${i + 1}`).join(', ')}).
Never merge two panels into one scene. A quiet panel still gets one short sentence.`;
        const recovered = await runExtraction(retryPrompt);
        if (recovered) {
          const stillMissing = missingSceneIndices();
          if (stillMissing.length > 0) {
            console.warn(`[RecapScript] Contact sheet still missing scenes: ${stillMissing.map((i) => `#${i + 1}`).join(', ')}`);
          }
        }
      }
    }));
  }

  // Text-only reconstruction fallback. Unseen panels are left for the assembly
  // step to drop with an explicit reason rather than narrated from nothing.
  // (Kept after the evidence fallback below so a total vision outage does not
  // collapse a chapter whose panels carry local OCR / description evidence.)

  // 2b. Reconstruct the chapter's timeline BEFORE any scene is pruned.
  //
  //     The vision pass reads a contact sheet one batch at a time. This stage
  //     reads every extracted panel in reading order and builds the event
  //     timeline: what happened, what caused it, what changed, and how certain
  //     each claim is (observed / stated / inferred / unknown).
  //
  //     It is text-only (no new vision call), consumes ALL extracted panels
  //     rather than the survivors of selection, and is best-effort: a provider
  //     hiccup or a bad answer leaves the normal pipeline untouched.
  let storyReconstruction: StoryReconstruction | undefined;
  let claimConfirmation: ClaimConfirmationReport | undefined;
  let reconstructionBlock = '';
  let storyBeats: StoryBeatPlan | undefined;
  let beatsBlock = '';
  // Full-page text keyed by the batch's panel index. Crop OCR only sees what
  // survived slicing; a caption card that was sliced tight (or read badly) is
  // recovered here. It is built BEFORE the panel read below: reconstruction,
  // beats and the story editor all consume that read, and when they were built
  // from crop OCR alone the opening legend never reached the writer (it invented
  // a lead over a page that has nobody on it).
  /** Text safe to feed the planner/writer: never a garbled OCR slip. */
  const cleanPanelText = (value?: string): string => {
    const text = (value || '').replace(/\s+/g, ' ').trim();
    return text && !isGarbledOcr(text) && !hasGarbledOcrToken(text) ? text : '';
  };
  const pageTextByPanel = new Map<number, string>();
  for (const entry of pageText?.panels || []) {
    // The crop's own page lines first; the gap is a fallback for a crop whose
    // printed line was assigned as neighbour text. Never union them here, or a
    // tight caption card would absorb the next panel's line. Garbled OCR is
    // dropped rather than fed to the planner as dialogue evidence.
    const text = cleanPanelText(entry.text);
    const gap = cleanPanelText(entry.gap);
    const chosen = text || gap;
    if (chosen) pageTextByPanel.set(entry.panelIndex, chosen);
  }
  /** The cropped read unless the page-level read knows better for this panel. */
  const printedOcrFor = (panelIndex: number, cropOcr?: string): string => {
    const crop = cleanPanelText(cropOcr);
    const page = cleanPanelText(pageTextByPanel.get(panelIndex) || '');
    if (!page) return crop;
    // A crop cannot contain the caption above it. When the page read calls this
    // panel a printed setup / legend, the page is the narrator. Hand over the
    // cleaned caption (promo strips and OCR debris already stripped).
    if (isPrintedSetupLine(page) && !isPrintedSetupLine(crop)) {
      return printedSetupText(page) || page;
    }
    if (!crop || isGarbledOcr(crop)) return page;
    return crop;
  };
  // The chapter's own opening caption, scanned in payload order. It is the
  // fallback when the opening panel has no crop OCR of its own. Only the first
  // few panels are considered: a page can open with a promo banner and a site
  // watermark before the real caption box, but a "decades ago" flashback
  // caption mid-chapter must never replace the chapter's actual opening.
  // `printedSetupText` rejects promo-only blocks, so those leading panels are
  // skipped instead of becoming the recap's first line.
  let chapterSetupLine = '';
  for (const [panelIndex, text] of pageTextByPanel.entries()) {
    if (panelIndex > 4) continue;
    const setup = printedSetupText(text);
    if (setup) {
      chapterSetupLine = setup;
      break;
    }
  }
  if (pageTextByPanel.size > 0) {
    const sample = Array.from(pageTextByPanel.entries())
      .slice(0, 3)
      .map(([index, text]) => `#${index} "${text.slice(0, 44)}"`)
      .join(' | ');
    console.log(
      `[RecapScript] Page text: ${pageTextByPanel.size} panel(s) carry a printed line` +
      (chapterSetupLine ? `; chapter setup "${chapterSetupLine.slice(0, 90)}"` : '') +
      ` (first entries: ${sample})`
    );
  }

  // 2c. Evidence fallback for a vision outage. The contact-sheet pass above is
  // the preferred read, but when every vision provider is unavailable (HTTP 503
  // / no key) the panel evidence the client already extracted is still real:
  // crop OCR, local visual notes, cast labels, action reads and full-page
  // printed text. Seed any panel the vision pass missed from that evidence so
  // one provider outage cannot empty the chapter. A panel with no evidence at
  // all stays unread and is dropped below with its own reason.
  {
    const extractedByPanel = new Map(extractedScenes.map((scene) => [scene.panelIndex, scene]));
    let recoveredFromEvidence = 0;
    for (const sb of storyboards) {
      const allowed = new Set(sb.sceneIndices || []);
      for (const source of sb.scenes || []) {
        if (!source || typeof source.index !== 'number') continue;
        const panelIndex = source.index;
        if (!allowed.has(panelIndex) || extractedByPanel.has(panelIndex)) continue;
        const seededOcr = isGarbledOcr(source.ocrText) || hasGarbledOcrToken(source.ocrText)
          ? ''
          : (source.ocrText || '').replace(/\s+/g, ' ').trim();
        const visualDescription = (source.visualDescription || '').trim();
        const rawCharacters = Array.isArray(source.charactersPresent)
          ? source.charactersPresent
          : Array.isArray((source as any).characters)
            ? (source as any).characters
            : [];
        const characters = rawCharacters.filter(
          (name: unknown): name is string => typeof name === 'string' && name.trim().length > 0
        );
        const actionSource = source.actionRead as ActionRead | undefined;
        const hasAction = !!actionSource && typeof actionSource === 'object' && (
          !!(actionSource.action || '').trim() ||
          !!(actionSource.pose || '').trim() ||
          !!(actionSource.hands || '').trim() ||
          !!(actionSource.contact || '').trim() ||
          (Array.isArray(actionSource.motionCues) && actionSource.motionCues.length > 0)
        );
        const actionRead = hasAction ? normalizeActionRead(actionSource) : undefined;
        const hasPageText = pageTextByPanel.has(panelIndex);
        if (!seededOcr && !visualDescription && characters.length === 0 && !actionRead && !hasPageText) continue;
        extractedScenes.push({
          panelIndex,
          ocrText: seededOcr,
          visualDescription,
          characters,
          ...(actionRead ? { actionRead } : {}),
          ...(source.bubbleOnly === true ? { bubbleOnly: true } : {}),
          keep: true
        });
        extractedByPanel.set(panelIndex, extractedScenes[extractedScenes.length - 1]);
        recoveredFromEvidence += 1;
      }
    }
    if (recoveredFromEvidence > 0) {
      console.log(
        `[RecapScript] Evidence fallback: recovered ${recoveredFromEvidence} panel(s) from local panel evidence` +
        ` (crop OCR / description / cast / action / page text) after the vision pass.`
      );
    }
  }
  if (extractedScenes.length === 0) {
    throw new Error(
      'Vision analysis is unavailable: no panel could be read. Configure a Gemini key or the NVIDIA key so the scriptwriter can see the artwork.'
    );
  }

  // The same panel read feeds reconstruction, beats and the character bible.
  // It is built from every extracted panel, before selection prunes anything.
  const storyPanels: BiblePanel[] = extractedScenes
    .slice()
    .sort((a, b) => a.panelIndex - b.panelIndex)
    .map((panel) => ({
      index: panel.panelIndex,
      visual: panel.visualDescription || '',
      ocr: printedOcrFor(panel.panelIndex, panel.ocrText),
      characters: panel.characters || [],
      action: panel.actionRead,
      understanding: panel.understanding
    }));
  {
    // Planning passes reason over the whole timeline, so they use the
    // reasoning-first model route rather than the narration route.
    const reconstructionChat = buildLlmChatFn(userGeminiKey, userOpenRouterKey, {
      stage: 'reconstruction'
    });
    if (reconstructionChat) {
      try {
        const editorPanels = storyPanels;
        storyReconstruction = (await reconstructStory(reconstructionChat, {
          panels: editorPanels,
          pageText,
          seriesTitle: chapterStoryArc?.seriesTitle || seriesTitle,
          chapterTitle: seriesTitle || chapterStoryArc?.seriesTitle
        })) || undefined;

        // 2c. Confirmation pass. An unknown claim is checked against the
        // observed/stated panel evidence before narration: a claim the panels
        // do support is promoted, a claim they do not support is marked
        // unconfirmed so the treatment and the beats never state it as fact.
        if (storyReconstruction) {
          const confirmation = confirmUnknownClaims(storyReconstruction, editorPanels);
          storyReconstruction = confirmation.reconstruction;
          claimConfirmation = confirmation.report;
          if (confirmation.report.checked > 0) {
            console.log(
              `[RecapScript] Claim confirmation: ${confirmation.report.confirmed}/${confirmation.report.checked} ` +
              `unknown claim(s) confirmed, ${confirmation.report.unconfirmed} unresolved.`
            );
          }
        }

        reconstructionBlock = storyReconstruction
          ? renderReconstructionBlock(storyReconstruction)
          : '';
        if (storyReconstruction) {
          console.log(
            `[RecapScript] Story reconstruction: ${storyReconstruction.events.length} events from ` +
            `${storyPanels.length} panels (before pruning).`
          );
          // Phase 2: rank the timeline into beats before selection. The beat
          // planner never sees images; it decides what the recap must carry.
          try {
            storyBeats = (await buildStoryBeats(reconstructionChat, {
              reconstruction: storyReconstruction,
              panels: editorPanels,
              seriesTitle: chapterStoryArc?.seriesTitle || seriesTitle,
              chapterTitle: seriesTitle || chapterStoryArc?.seriesTitle
            })) || undefined;
            beatsBlock = storyBeats ? renderBeatBlock(storyBeats) : '';
            if (storyBeats) {
              console.log(
                `[RecapScript] Story beats: ${storyBeats.beats.length} beats, ` +
                `${storyBeats.mustIncludePanels.length} must-include panels.`
              );
            }
          } catch (beatErr: any) {
            console.warn('[RecapScript] Story beat planning failed (non-fatal):', beatErr?.message || beatErr);
          }
        }
      } catch (err: any) {
        console.warn('[RecapScript] Story reconstruction failed (non-fatal):', err?.message || err);
      }
    }
  }

  // 3. Assemble the final scene list.
  //
  //    Three deterministic passes run before a panel becomes a scene:
  //      a. dead cards (promo / credits / anti-scraper / title / end) are cut;
  //      b. junk closeups (bare arm / fist, no face, no dialogue) are cut,
  //      c. the story budget keeps every plot/character beat and trims only
  //         texture beats down to the density target.
  //    The model's `keep` flag is never trusted for (a) or (b).
  type ExtractedScene = (typeof extractedScenes)[number];
  interface CandidateBeat {
    panelIndex: number;
    found: ExtractedScene;
    narration: string;
    score: number;
    beat: ScreenBeat;
  }

  const candidates: CandidateBeat[] = [];
  const purgedSceneIndices: number[] = [];
  const droppedPanels: Array<{ panelIndex: number; reason: string }> = [];
  const identityWarnings: string[] = [];
  const scriptWarnings: string[] = [];
  // Panels the beat planner says the recap cannot skip. They are protected from
  // the soft filters (junk closeup, repeat, paraphrase dedupe, length budget),
  // but never from the hard card/blank/anti-scraper gates.
  const mustIncludePanelSet = new Set<number>(storyBeats?.mustIncludePanels || []);
  let lastKeptSignature = '';
  let lastKeptOcr = '';

  // Full-page text was resolved above, before the reading order was built.

  // One protagonist, one stable role handle per side character, chosen before
  // the loop so every line can be canonicalised against the panel it belongs to.
  // These are recomputed after the story editor runs, because the editor's cast
  // (not the vision labels) is the one that reaches the final script.
  let heroEntry = pickProtagonistEntry(mergedCast);
  let protagonistNames = heroEntry ? [heroEntry.name] : [];
  let protagonistHandles = buildProtagonistHandles(heroEntry);
  let characterHandles = buildCharacterHandles(mergedCast);
  let protagonistNameKeys = new Set(protagonistNames.map(normalizePhrase));
  const resolvePanelEntry = (raw: string) => {
    const key = normalizePhrase(raw);
    if (!key) return undefined;
    return mergedCast.find((entry) =>
      [entry.name, ...(entry.aliases || [])]
        .map(normalizePhrase)
        .some((k) => k === key || (k.length >= 3 && (key.includes(k) || k.includes(key))))
    );
  };

  const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length;
  const visualSignature = (s?: string) =>
    (s || '')
      .toLowerCase()
      .replace(/[^a-z0-9 ]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const trimToWords = (s: string, max: number) => {
    const words = s.trim().split(/\s+/).filter(Boolean);
    if (words.length <= max) return s.trim();
    return `${words.slice(0, max).join(' ').replace(/[,;:]$/, '')}.`;
  };

  // The first and last analysed frames are the chapter's opening / closing
  // positions. Non-Latin title OCR is only treated as a cover card there (or
  // with an explicit cover/title signal), so untranslated lettering inside a
  // real story panel never deletes the panel.
  const analysedPanelIndices = extractedScenes.map((scene) => scene.panelIndex);
  const firstAnalysedPanelIndex = analysedPanelIndices.length
    ? Math.min(...analysedPanelIndices)
    : -1;
  const lastAnalysedPanelIndex = analysedPanelIndices.length
    ? Math.max(...analysedPanelIndices)
    : -1;
  const cardPositionAt = (panelIndex: number): 'opening' | 'closing' | 'interior' =>
    panelIndex === firstAnalysedPanelIndex
      ? 'opening'
      : panelIndex === lastAnalysedPanelIndex
        ? 'closing'
        : 'interior';

  // Deterministic slicing flags a pure speech-bubble frame (`bubbleOnly`). The
  // vision pass does not see that flag, so carry it from the client's
  // storyboard payload onto the extracted panel before it is scored.
  const storyboardBubbleOnly = new Set<number>();
  for (const sb of storyboards) {
    for (const source of sb.scenes || []) {
      if (source && typeof source.index === 'number' && source.bubbleOnly === true) {
        storyboardBubbleOnly.add(source.index);
      }
    }
  }

  for (let i = 0; i < totalSceneCount; i++) {
    const found = extractedScenes.find(s => s.panelIndex === i);

    // Never analysed -> there is no grounded line to write, so no scene.
    if (!found) {
      purgedSceneIndices.push(i);
      droppedPanels.push({ panelIndex: i, reason: 'panel was not analysed by the vision pass' });
      continue;
    }
    if (storyboardBubbleOnly.has(i)) found.bubbleOnly = true;

    let ocr = cleanPanelText(found.ocrText);
    if (!ocr && (found.ocrText || '').trim()) found.ocrText = '';
    // The crop's own read, unless the full-page read recovered a line the crop
    // missed (a caption above the frame) or corrected a garbled one.
    const printedOcr = cleanPanelText(printedOcrFor(i, ocr));
    if (printedOcr && printedOcr !== ocr) {
      ocr = printedOcr;
      found.ocrText = printedOcr;
    }
    const desc = (found.visualDescription || '').trim();
    const flag = (found.flagReason || '').trim();
    const textToCheck = `${flag} ${ocr} ${desc}`.toLowerCase();
    const promoText = `${flag} ${ocr}`.toLowerCase();

    // A chapter title / cover / end card is removed from the video AND its text
    // is removed from the script. It is never folded into a neighbour: the
    // operator does not want the title/credits text narrated at all. The card
    // check gets the panel's opening/closing position plus the chapter/series
    // title context, so a Korean cover title on panel 0 is caught while
    // untranslated interior lettering stays story content.
    const cardLikePanel = isCardLikeScene(
      { ocrText: ocr, visualDescription: desc, flagReason: flag },
      { ...cardTitleContext, position: cardPositionAt(i) }
    );
    if (
      isTitleCardText(ocr) ||
      cardLikePanel ||
      (found.keep === false && !ocr && /title|cover|system|card/i.test(flag))
    ) {
      purgedSceneIndices.push(i);
      droppedPanels.push({ panelIndex: i, reason: 'title / end / system card removed from video and script' });
      continue;
    }

    const isAntiScraper = /reader\s+(?:that\s+)?does\s+not\s+support|website\s+has\s+been\s+detected|not\s+support\s+our\s+website|stolen\s+from|scraper\s+detected|anti-?(?:bot|scraper|piracy)|not\s+sui?table\s+for\s+(?:any\s+)?age|not\s+sui?table\s+for\s+(?:minors|children)|content\s+warning|viewer\s+discretion|age\s+rating/i.test(textToCheck);
    const isPromo = isDeadCard(promoText) || isDeadCard(desc, { broad: false });
    const isBlank = !found.ocrText &&
      /blank panel|empty panel|blank gutter|black screen|all[- ]black (?:panel|frame)|all[- ]white (?:panel|frame)|no artwork|completely (?:white|black) (?:panel|frame)/i.test(textToCheck);

    // Hard discards: nothing in these panels belongs in the story.
    if (isAntiScraper || isPromo || isBlank) {
      purgedSceneIndices.push(i);
      droppedPanels.push({
        panelIndex: i,
        reason: isAntiScraper ? 'anti-piracy notice' : isPromo ? 'promo / credit card' : 'blank gutter'
      });
      continue;
    }

    // A bare arm / clenched fist with no face, no dialogue and no story object
    // is dead air even when the model insists on keeping it — unless the beat
    // planner marked the panel as a must-include story beat.
    if (isJunkCloseup(found) && !mustIncludePanelSet.has(i)) {
      purgedSceneIndices.push(i);
      droppedPanels.push({ panelIndex: i, reason: 'body-part closeup with no story value' });
      continue;
    }

    const sig = visualSignature(found.visualDescription);
    const ocrNorm = normalizePhrase(found.ocrText);

    // A repeated frame is only a duplicate when it also carries the same
    // dialogue. The previous rule compared pictures alone, so a new line spoken
    // over a repeated angle was discarded as a "duplicate" and its text was
    // lost. New dialogue always keeps the panel.
    const sameText = ocrNorm === lastKeptOcr;
    const isRepeat =
      (found.isDuplicate === true || (sig.length >= 32 && sig === lastKeptSignature)) &&
      sameText;
    if (isRepeat && !mustIncludePanelSet.has(i)) {
      purgedSceneIndices.push(i);
      droppedPanels.push({ panelIndex: i, reason: 'identical frame and identical dialogue to the previous panel' });
      continue;
    }

    // Stage-1 is evidence only, so the panel has no pre-written line. A legend
    // box is the page's own narrator and outranks the deterministic fallback.
    // Only a complete legend sentence is usable; a cut-off box ("IN THE WARS OF
    // OLD, HEROES LIKE THAT") is left for the next panel.
    let narrationText = '';
    const legendOcr = (found.ocrText || '').replace(/\s+/g, ' ').trim();
    if (isCompleteLegend(legendOcr)) {
      narrationText = trimToWords(printedSetupText(legendOcr), 26);
    }
    // A legend line that is only staging is a caption, not narration. Drop it
    // here so the deterministic fallback can find a real action or dialogue.
    if (narrationText && isStagingLine(narrationText)) narrationText = '';
    if (!narrationText) narrationText = buildGroundedPanelNarration(found, trimToWords);
    // Even a grounded line can quote a card that slipped through. Title, end
    // and promo sentences are stripped from the script entirely.
    if (narrationText) narrationText = stripCardTextFromNarration(narrationText);

    // No line is not a reason to delete the panel. The scene still belongs to
    // the video; it simply holds the frame silently until a writer can voice
    // it. Dropping it would change scene selection and framing, which Phase B
    // must not touch.

    // Quiet beats stay, but they stay short: one sentence, never a 30-word
    // paragraph parked on a static panel.
    if (found.isFiller && wordCount(narrationText) > 18) {
      narrationText = trimToWords(narrationText, 18);
    }

    // Identity lock: replace leftover role labels ("the stern figure") with the
    // real cast name when the match is unambiguous, and record it when it is not.
    const enforced = enforceCastLabels(narrationText, found.characters, mergedCast);
    if (enforced.issues.length > 0) {
      for (const issue of enforced.issues) identityWarnings.push(`Panel ${i + 1}: ${issue}`);
    }
    narrationText = enforced.narration;

    // One panel, one side character, one label. The model writes the same man
    // as "Bro", "the suited man" and "the father" a scene apart; when the panel
    // itself names exactly one supporting character, that person's stable
    // handle replaces the drifting descriptor.
    const panelSideHandles = Array.from(new Set(
      (found.characters || [])
        .map(resolvePanelEntry)
        .filter((entry): entry is NonNullable<typeof entry> => !!entry)
        .filter((entry) => !protagonistNameKeys.has(normalizePhrase(entry.name)))
        .map((entry) => characterHandles.get(entry.name))
        .filter((handle): handle is string => !!handle)
    ));
    if (panelSideHandles.length === 1) {
      narrationText = canonicalizeSideSubject(narrationText, panelSideHandles[0]);
    }

    const evidence = { ...found, narration: narrationText, ocrText: ocr, visualDescription: desc };
    const beat: ScreenBeat =
      found.beat === 'action' || found.beat === 'dialogue' || found.beat === 'reaction' || found.beat === 'reveal'
        ? found.beat
        : classifyBeat(evidence);

    candidates.push({
      panelIndex: i,
      found,
      narration: narrationText,
      // The merged cast is passed in so a role label ("Protagonist") cannot be
      // mistaken for an actor and lift a scenery panel into the keep set.
      score: scorePanelValue(evidence, { knownNames: mergedCast.map((c) => c.name) }),
      beat
    });
    if (sig) lastKeptSignature = sig;
    lastKeptOcr = ocrNorm;
  }

  // 3b. Paraphrase dedupe. The vision model often rewrites the same beat twice
  // with different words ("blood-red sky hangs over the city" / "a crimson sky
  // over the city"). The duplicate is a drag, so the lower-value copy leaves the
  // candidate pool. A high-value beat (score 3) is never removed this way, and
  // two panels with different dialogue are never treated as duplicates.
  const evidenceOf = (candidate: any) => ({
    narration: candidate.narration,
    ocrText: candidate.found?.ocrText,
    visualDescription: candidate.found?.visualDescription,
    characters: candidate.found?.characters,
    bubbleOnly: candidate.found?.bubbleOnly === true
  });
  const dedupedCandidates: typeof candidates = [];
  for (const candidate of candidates) {
    const prior = dedupedCandidates[dedupedCandidates.length - 1];
    const storyCritical =
      isCausalSetup(evidenceOf(candidate)) ||
      isStateEffect(evidenceOf(candidate));
    // A drag copy is the SAME beat said twice: the pictures are paraphrased and
    // the printed dialogue is the same (or both silent). The old test required
    // different OCR, which inverted the rule and deleted panels that carried new
    // dialogue whenever the narration sounded similar.
    const isDragCopy = prior &&
      !mustIncludePanelSet.has(candidate.panelIndex) &&
      candidate.score <= 2 &&
      prior.score <= 2 &&
      !storyCritical &&
      normalizePhrase(candidate.found.ocrText) === normalizePhrase(prior.found.ocrText) &&
      narrationJaccard(candidate.narration, prior.narration) >= 0.6;
    if (isDragCopy) {
      purgedSceneIndices.push(candidate.panelIndex);
      droppedPanels.push({ panelIndex: candidate.panelIndex, reason: 'near-duplicate paraphrase' });
      continue;
    }
    dedupedCandidates.push(candidate);
  }
  candidates.length = 0;
  candidates.push(...dedupedCandidates);

  // 3c. Hallucinated-name audit, before the punch-up pass sees the line.
  let castNames = mergedCast.map((c) => c.name);
  // A hallucinated name is replaced with the lead's real name when the cast has
  // one, otherwise a pronoun. "our boy" is never a substitute.
  let leadReference = protagonistNames[0] || 'he';
  let suspectNames = findRepeatedUnknownNames(candidates.map((c) => c.narration), castNames);
  for (const candidate of candidates) {
    const audit = auditNarrationNames(candidate.narration, castNames, leadReference, suspectNames);
    if (audit.warnings.length > 0) {
      candidate.narration = audit.narration;
      for (const warning of audit.warnings) {
        scriptWarnings.push(`Panel ${candidate.panelIndex + 1}: ${warning}`);
      }
    }
  }

  // 3c. Story budget. Every plot / character beat survives; texture beats are
  // allocated up to the density target. This is the only place panels are
  // dropped for length, and it never merges two panels into one scene.
  const budget = planStoryBudget(
    candidates.map((candidate) => ({ item: candidate, score: candidate.score })),
    {
      totalSliced: totalSceneCount,
      // Length is a runtime decision. When a target exists the ratio is derived
      // from it (9 min / 4.5s shots ≈ 120 panels); storyDensity is only the
      // fallback for callers that still pass a bare ratio.
      targetRatio: targetMinutes
        ? Math.min(0.97, Math.max(0.35, desiredSceneCount / Math.max(1, totalSceneCount)))
        : storyDensity,
      // Which character beat survives inside each stretch of the chapter: the one
      // with dialogue, a consequence or an action, not whichever came first.
      rank: (candidate: any) => editorialRank({
        narration: candidate.narration,
        visualDescription: candidate.found?.visualDescription,
        ocrText: candidate.found?.ocrText,
        characters: candidate.found?.characters,
        bubbleOnly: candidate.found?.bubbleOnly === true
      })
    }
  );
  console.log(
    `[RecapScript] Budget: ${candidates.length} candidates from ${totalSceneCount} panels, ` +
    `target ${budget.targetCount} scenes (${AVG_SHOT_SECONDS}s/shot, ${targetMinutes ?? '—'} min), kept ${budget.kept.length}`
  );
  // 3c1. Continuity pass. The budget is a length heuristic, not a story
  // editor: it will happily drop the panel where the bully throws a can and keep
  // the next one where the lead is covered in soda, which reads as a non-sequitur.
  // Any causal setup with its visible effect within three panels is restored as
  // a pair. This only ever adds panels the budget trimmed for length; junk and
  // blank slices were already rejected upstream.
  const effectIndices = candidates
    .filter((candidate) => isStateEffect(evidenceOf(candidate)))
    .map((candidate) => candidate.panelIndex);
  const forcedKeep = new Set<number>();
  for (const candidate of candidates) {
    if (!isCausalSetup(evidenceOf(candidate))) continue;
    const nearEffects = effectIndices.filter(
      (idx) => idx > candidate.panelIndex && idx - candidate.panelIndex <= 3
    );
    if (nearEffects.length === 0) continue;
    forcedKeep.add(candidate.panelIndex);
    for (const idx of nearEffects) forcedKeep.add(idx);
  }

  // 3c2. Beat protection. The budget is a length heuristic; a beat the story
  // cannot skip outranks it. Only panels that already survived the hard filters
  // (promo, junk, duplicate, blank) are protected, so this never resurrects a
  // card or a body-part closeup.
  if (storyBeats && storyBeats.mustIncludePanels.length > 0) {
    const candidateIndices = new Set(candidates.map((candidate) => candidate.panelIndex));
    let protectedCount = 0;
    for (const idx of storyBeats.mustIncludePanels) {
      if (!candidateIndices.has(idx) || forcedKeep.has(idx)) continue;
      forcedKeep.add(idx);
      protectedCount++;
    }
    if (protectedCount > 0) {
      console.log(`[RecapScript] Beat planner protected ${protectedCount} must-include anchor panel(s) from the budget.`);
    }
  }

  // 3c2b. Printed setup protection. A legend, time skip or world caption is the
  // page's own narrator; trimming the only explanation of when and where the
  // chapter is set leaves the opening with nobody and no context. It is
  // protected from the length budget the same way a must-include beat is.
  const setupPanels = new Set<number>();
  for (const candidate of candidates) {
    if (isPrintedSetupLine(candidate.found?.ocrText)) setupPanels.add(candidate.panelIndex);
  }
  let setupProtected = 0;
  for (const idx of setupPanels) {
    if (forcedKeep.has(idx)) continue;
    forcedKeep.add(idx);
    setupProtected++;
  }
  if (setupProtected > 0) {
    console.log(`[RecapScript] Printed setup pass protected ${setupProtected} legend / time-skip panel(s) from the budget.`);
  }

  // 3c3. Budget integrity cap. Restoration is a story-integrity override, not a
  // licence to undo the runtime budget: without a cap a generous beat plan or a
  // long causal chain can restore nearly every trimmed panel and turn a
  // 9-minute target back into the full chapter (118 scenes for a 104 target in
  // the real capture). Allow a small overage, then trim the lowest-ranked
  // restored panel that is not a must-include anchor or a printed setup card.
  const budgetKeptIndices = new Set(budget.kept.map((candidate) => candidate.panelIndex));
  const maxKept = Math.max(budget.kept.length, Math.round(budget.targetCount * 1.05));
  const restoredExtras = [...forcedKeep].filter((idx) => !budgetKeptIndices.has(idx));
  const overBudget = budgetKeptIndices.size + restoredExtras.length - maxKept;
  if (overBudget > 0) {
    const anchors = new Set<number>([
      ...(storyBeats?.mustIncludePanels || []),
      ...setupPanels
    ]);
    const scoreOf = new Map(candidates.map((candidate) => [candidate.panelIndex, candidate.score]));
    const trimmable = restoredExtras
      .filter((idx) => !anchors.has(idx))
      .sort((a, b) => (scoreOf.get(a) ?? 0) - (scoreOf.get(b) ?? 0));
    let trimmed = 0;
    for (const idx of trimmable) {
      if (trimmed >= overBudget) break;
      forcedKeep.delete(idx);
      trimmed++;
    }
    if (trimmed > 0) {
      console.log(`[RecapScript] Budget cap trimmed ${trimmed} restored panel(s) to stay near ${maxKept} scenes.`);
    }
  }

  for (const dropped of budget.dropped) {
    if (forcedKeep.has(dropped.item.panelIndex)) continue;
    purgedSceneIndices.push(dropped.item.panelIndex);
    droppedPanels.push({
      panelIndex: dropped.item.panelIndex,
      reason: dropped.score <= 0 ? 'no story value' : 'texture beat trimmed by the story budget'
    });
  }

  const keptIndices = new Set(budget.kept.map((c) => c.panelIndex));
  for (const idx of forcedKeep) keptIndices.add(idx);
  const keptByIndex = new Map(candidates.map((c) => [c.panelIndex, c]));
  const kept = [...keptIndices]
    .sort((a, b) => a - b)
    .map((idx) => keptByIndex.get(idx))
    .filter((c): c is NonNullable<typeof c> => !!c);

  if (forcedKeep.size > 0) {
    console.log(`[RecapScript] Continuity pass restored ${forcedKeep.size} causal panel(s).`);
  }

  // 3c1a. Endpoint guard. The first and last frames the viewer sees must be
  // story content. A title / credits card at the head of the chapter, or an
  // "end of chapter / see you next time" card at the tail, is not a beat: it is
  // removed from the video and its text is not narrated. Only the endpoints are
  // trimmed here; interior cards were already purged during selection.
  const isEndpointCard = (
    candidate: (typeof kept)[number],
    position: 'opening' | 'closing'
  ): boolean =>
    // A printed setup page is the chapter's own opening narration, not a title
    // card: never trim it from the head of the video because it looks like one.
    !isPrintedSetupLine(candidate.found?.ocrText) &&
    isCardLikeScene(
      {
        ocrText: candidate.found?.ocrText,
        visualDescription: candidate.found?.visualDescription,
        flagReason: candidate.found?.flagReason
      },
      { ...cardTitleContext, position }
    );
  let headTrimmed = 0;
  while (kept.length > 1 && isEndpointCard(kept[0], 'opening')) {
    const removed = kept.shift()!;
    purgedSceneIndices.push(removed.panelIndex);
    droppedPanels.push({
      panelIndex: removed.panelIndex,
      reason: 'opening title / credits card removed from video and script'
    });
    headTrimmed++;
  }
  let tailTrimmed = 0;
  while (kept.length > 1 && isEndpointCard(kept[kept.length - 1], 'closing')) {
    const removed = kept.pop()!;
    purgedSceneIndices.push(removed.panelIndex);
    droppedPanels.push({
      panelIndex: removed.panelIndex,
      reason: 'closing / end card removed from video and script'
    });
    tailTrimmed++;
  }
  if (headTrimmed || tailTrimmed) {
    console.log(
      `[RecapScript] Endpoint guard removed ${headTrimmed} opening and ${tailTrimmed} closing card(s).`
    );
  }

  // 3c1b. Continuity text for frames the budget/duplicate pass removed on the
  // server. The client already sends context for frames dropped before this
  // call; this covers the panels trimmed here so their printed dialogue is used
  // for continuity instead of vanishing with the picture.
  const keptPanelIndexSet = new Set(kept.map((candidate) => candidate.panelIndex));
  const droppedContextLines: string[] = [];
  const droppedSeen = new Set<string>();
  for (const candidate of candidates) {
    if (keptPanelIndexSet.has(candidate.panelIndex)) continue;
    const text = cleanPanelText(candidate.found?.ocrText);
    if (!text) continue;
    const key = normalizePhrase(text);
    if (!key || droppedSeen.has(key)) continue;
    if (
      isCardLikeScene(
        {
          ocrText: text,
          visualDescription: candidate.found?.visualDescription,
          flagReason: candidate.found?.flagReason
        },
        cardTitleContext
      )
    ) {
      continue;
    }
    droppedSeen.add(key);
    droppedContextLines.push(text);
  }
  let pageTextForEditor = pageText;
  if (pageTextForEditor) {
    // The page payload is rendered back into the planner's printed-text block
    // (though that block filters garble again). Sanitise the copy the editor
    // sees so no garbled page line can be paraphrased as story evidence.
    const cleanPanels = (pageTextForEditor.panels || [])
      .map((entry) => ({
        ...entry,
        text: cleanPanelText(entry.text),
        gap: cleanPanelText(entry.gap)
      }))
      .filter((entry) => entry.text || entry.gap);
    pageTextForEditor = { ...pageTextForEditor, panels: cleanPanels };
  }
  if (droppedContextLines.length > 0) {
    const lines: string[] = [];
    let used = 0;
    for (const text of droppedContextLines) {
      const line = `- ${text}`;
      if (used + line.length > 2400) break;
      lines.push(line);
      used += line.length + 1;
    }
    if (lines.length > 0) {
      const block = `CONTEXT FROM FRAMES NOT SHOWN IN THE VIDEO (do not narrate these as their own beat; use them to keep the story, speakers and continuity correct):\n${lines.join('\n')}`;
      pageTextForEditor = {
        ...(pageText || { panels: [], printedNames: [], stats: { lines: 0, orphans: 0, chars: 0, orphanChars: 0 } }),
        context: [(pageText as any)?.context, block].filter(Boolean).join('\n'),
        contextLines: ((pageText as any)?.contextLines || 0) + lines.length
      } as PageTextPayload;
    }
  }

  // 3c1c. Resolve the physical action of each kept panel from its neighbours.
  // A still frame cannot show intent: an arm drawn back with a clenched fist was
  // read as "saluting" when the next panel shows the impact. The cue reader keeps
  // the model's label unless the mechanics contradict it, so a cocked fist can
  // never be narrated as a salute. This runs on the kept order, which is the
  // order the viewer actually sees.
  const resolvedActions = resolveActionReads(kept.map((candidate) => ({
    index: candidate.panelIndex,
    visual: candidate.found.visualDescription || '',
    actionRead: candidate.found.actionRead
  })));
  for (const entry of resolvedActions) {
    const candidate = keptByIndex.get(entry.index);
    if (!candidate) continue;
    candidate.found.actionRead = entry.actionRead;
    if (entry.overridden) {
      console.log(`[RecapScript] Action #${entry.index + 1} resolved: ${entry.note}`);
    }
  }

  // 3c2. Story editor. One call reads the whole chapter and returns the cast and
  // a beat sheet; a second pass writes one narration block per beat. This
  // replaces the one-line-per-panel contract, which could only describe the
  // picture ("He assembles a weapon, preparing for the job ahead.").
  //
  // The editor's cast is authoritative. A vision label such as "Hostile Forces"
  // is a group, not a person, and never becomes a character.
  // The writer keeps the proven script route. The treatment planner gets its
  // own reasoning-first route so a planner model cannot change narration style
  // by accident (and vice versa).
  const chat = buildLlmChatFn(userGeminiKey, userOpenRouterKey, { stage: 'narration' });
  const treatmentChat = buildLlmChatFn(userGeminiKey, userOpenRouterKey, { stage: 'treatment' });
  const doctorChat = buildOpenRouterChatFn(userOpenRouterKey) || chat;

  // The treatment-first writer needs the chapter's promise and the series'
  // prior context. Chapter 1 gets an empty context pack; chapter 2+ starts with
  // the cast, the carried story state and the previous chapter's treatment.
  const toneDirective = buildToneDirective(storyTone, chapterStoryArc?.genreTone, chapterStoryArc?.synopsis);
  const payoffSource = chapterStoryArc?.keyMoments?.length
    ? chapterStoryArc.keyMoments[chapterStoryArc.keyMoments.length - 1]?.description
    : chapterStoryArc?.synopsis;
  const chapterPayoff = (payoffSource || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  const carriedMemoryBlock = carryMemory && previousState?.storyMemory
    ? renderStoryMemory(previousState.storyMemory)
    : '';
  const carriedRegistryBlock = carryMemory && previousState?.characterRegistry
    ? renderCharacterRegistry(sanitizeCharacterRegistry(previousState.characterRegistry))
    : '';
  const carriedBibleBlock = carryMemory && previousState?.characterBible
    ? renderCharacterBibleBlock(previousState.characterBible, {
      includeState: false,
      includeSeriesOnly: true
    })
    : '';
  const previousTreatment = carryMemory ? (previousState?.storyMemory?.treatmentSummary || '') : '';
  // Keep the context blocks distinct: the registry is the series bible, the
  // memory block is the carried state, and the treatment is the prior chapter's
  // story. The treatment writer composes them once instead of repeating them.
  const seriesContext = [carriedRegistryBlock, carriedBibleBlock].filter(Boolean).join('\n\n');

  const editorParams = {
    panels: kept.map((candidate) => ({
      index: candidate.panelIndex,
      visual: candidate.found.visualDescription || '',
      ocr: candidate.found.ocrText || '',
      characters: candidate.found.characters || [],
      action: candidate.found.actionRead,
      understanding: candidate.found.understanding
    })),
    roster: mergedCast,
    chapterTitle: seriesTitle || chapterStoryArc?.seriesTitle,
    seriesTitle: chapterStoryArc?.seriesTitle || seriesTitle,
    synopsis: chapterStoryArc?.synopsis,
    tone: storyTone && storyTone !== 'auto' ? storyTone : chapterStoryArc?.genreTone,
    seriesContext: seriesContext || undefined,
    storyMemoryBlock: carriedMemoryBlock || undefined,
    chapterPayoff: chapterPayoff || undefined,
    toneDirective: toneDirective || undefined,
    previousTreatment: previousTreatment || undefined,
    // Chronological timeline reconstructed from all panels before pruning.
    // Prior knowledge for the treatment; never narration.
    reconstructionBlock: reconstructionBlock || undefined,
    // Ranked beats derived from that timeline. The treatment must carry every
    // must-include beat.
    beatsBlock: beatsBlock || undefined,
    // Printed page text, keyed by the same positional panel index the client
    // used. The editor's panels keep those indices, so the lookup is direct.
    // Server-trimmed frames contribute their dialogue as continuity context.
    pageText: pageTextForEditor
  };

  // A free OpenRouter model can answer HTTP 200 with prose that is not the
  // requested JSON. That is a provider failure, not a story failure, so the
  // editor is retried on the full Gemini -> NVIDIA -> OpenRouter chain before
  // the chapter is allowed to fall back to captions.
  // Treatment goes first so the planner route gets the first attempt; the
  // narration chain is the final retry. Keeping two attempts preserves the
  // pre-split failure latency.
  const editorProviders = ([treatmentChat, chat].filter(Boolean) as Array<NonNullable<typeof doctorChat>>)
    .filter((provider, index, all) => all.indexOf(provider) === index);
  let editorResult: EditorResult | null = null;
  // Give every provider a chance at the treatment path before accepting the
  // older beat writer. A single failed treatment call used to force the whole
  // chapter onto the caption-like fallback even when the next provider could
  // have read it as a story.
  for (const provider of editorProviders) {
    try {
      editorResult = await editChapter(provider, editorParams, { legacyFallback: false });
      if (editorResult) break;
      console.warn('[RecapScript] Treatment pass returned nothing; trying the next provider.');
    } catch (err: any) {
      console.warn('[RecapScript] Story editor failed:', err?.message || err);
    }
  }
  if (!editorResult) {
    // No provider could produce a treatment. The legacy planner is still a
    // valid fallback, so the chapter is never left without narration.
    for (const provider of editorProviders) {
      try {
        editorResult = await editChapter(provider, editorParams, { treatmentFirst: false });
        if (editorResult) break;
        console.warn('[RecapScript] Story editor returned no result; trying the next provider.');
      } catch (err: any) {
        console.warn('[RecapScript] Story editor failed:', err?.message || err);
      }
    }
  }

  const editorApplied =
    !!editorResult && editorResult.beats.some((beat) => (beat.text || '').trim().length > 0);
  // True when the editor returned the treatment-first per-panel narration. That
  // path already writes story paragraphs and distributes them by sentence, so
  // the later sentence-level caption doctor must not chop it back up.
  const treatmentApplied = !!editorResult?.panelNarration?.length;
  const effectiveCast: CastIdentity[] =
    editorApplied && editorResult && editorResult.cast.length > 0
      ? editorResult.cast.map((entry) => {
        // Defense in depth: the editor may still hand back an OCR fragment even
        // after normalisation. Validate once more before any narration is built.
        const safeName = cleanPersonName(entry.name);
        return {
          name: safeName,
          role: entry.role,
          aliases: Array.from(new Set([
            ...(entry.aliases || []).map((alias) => cleanCastAlias(alias)).filter(Boolean),
            ...(entry.epithet ? [entry.epithet] : [])
          ])).filter((alias) => alias && (!safeName || alias.toLowerCase() !== safeName.toLowerCase())),
          visualIdentifiers: entry.visualIdentifiers,
          allegiance: entry.allegiance
        };
      })
      : mergedCast;
  castNames = effectiveCast.map((c) => c.name).filter(Boolean);

  // 3c3. Re-audit AFTER the budget trims the list. The audit is keyed off the
  // full candidate set, so a name that was only flagged because it appeared in
  // a dropped texture beat gets carried into the kept list as a false positive.
  // The replacement for an unknown name follows the panel's actual subject:
  // the lead becomes "our boy", anyone else keeps a stable descriptor.
  suspectNames = findRepeatedUnknownNames(kept.map((c) => c.narration), castNames);
  for (const candidate of kept) {
    const lineCharacters = (candidate.found.characters || []).map(normalizePhrase);
    const lineIsLead = lineCharacters.length === 0
      ? true
      : lineCharacters.some((key) => protagonistNameKeys.has(key));
    const fallback = lineIsLead
      ? protagonistHandles[0]
      : (lineCharacters
        .map((key) => effectiveCast.find((c) => normalizePhrase(c.name) === key))
        .map((entry) => (entry ? characterHandles.get(entry.name) : undefined))
        .find(Boolean) || 'the man');
    const audit = auditNarrationNames(candidate.narration, castNames, fallback, suspectNames);
    if (audit.warnings.length > 0) {
      candidate.narration = audit.narration;
      for (const warning of audit.warnings) {
        scriptWarnings.push(`Panel ${candidate.panelIndex + 1} (post-budget): ${warning}`);
      }
    }
  }

  // 3d. Remaining name-policy inputs.
  const epithetNames = effectiveCast.map((c) => c.name).filter(isEpithetLikeName);
  // Build the reveal map from every analysed panel, not only the ones the
  // budget kept: a name printed on a panel that was trimmed as "texture" still
  // has a reveal point, and a writer must not say it before that point.
  const revealIndex = buildNameRevealMap(
    candidates.map((candidate) => ({ id: candidate.panelIndex, ocr: candidate.found.ocrText })),
    castNames
  );
  const nameLocks = Array.from(revealIndex.entries()).map(([name, fromId]) => ({ name, fromId }));

  // 3e. Sliding-window script writer with running summary.
  // Replaces the old single-batch punch-up pass. `toneDirective` and
  // `chapterPayoff` are computed before the editor so the treatment and the
  // narration plan see the same promise the rewrite path uses.

  // 3f. Locked cast + story memory.
  //
  // The registry assigns one identity per person for the whole series; the
  // memory carries what just happened into each batch. Both are deterministic
  // after the planner: the registry is built from panel facts, and the memory
  // is updated from the lines that were actually written.
  const memoryPanels: MemoryPanel[] = kept.map((candidate) => ({
    index: candidate.panelIndex,
    visual: candidate.found.visualDescription || '',
    ocr: candidate.found.ocrText || '',
    characters: candidate.found.characters || []
  }));
  const characterRegistry = buildCharacterRegistry({
    cast: effectiveCast,
    panels: memoryPanels,
    existing: carryMemory ? previousState?.characterRegistry : undefined,
    protagonistName: effectiveCast.find((c) => c.role === 'protagonist')?.name || heroEntry?.name,
    antagonistName: effectiveCast.find((c) => /antagonist|villain/i.test(c.role || ''))?.name,
    strict: editorApplied
  });
  const registryBlock = renderCharacterRegistry(characterRegistry);
  const leadEntry = protagonistOf(characterRegistry);

  // 3f2. Character bible. The registry answers "who is this"; the bible records
  // what the panels establish about them — abilities, goals, relationships and
  // this chapter's condition/location/last action. It reads every extracted
  // panel (not just the survivors), reuses the reconstruction's provenance, and
  // is deterministic: best-effort, never fatal, and never a source of new facts.
  let characterBible: CharacterBible | undefined;
  let characterBibleBlock = '';
  try {
    characterBible = buildCharacterBible({
      cast: effectiveCast,
      registry: characterRegistry,
      panels: storyPanels,
      reconstruction: storyReconstruction,
      previous: carryMemory ? previousState?.characterBible : undefined
    });
    characterBibleBlock = renderCharacterBibleBlock(characterBible);
    const bibleSummary = summarizeCharacterBible(characterBible);
    if (bibleSummary.characters > 0) {
      console.log(
        `[RecapScript] Character bible: ${bibleSummary.characters} character(s), ` +
        `${bibleSummary.facts} fact(s), ${bibleSummary.state} state note(s); ` +
        `${characterBible.series.length} in series memory.`
      );
    }
  } catch (err: any) {
    console.warn('[RecapScript] Character bible failed (non-fatal):', err?.message || err);
  }

  // The editor's cast replaces the vision labels for every pass after the
  // registry: names, handles, reveal policy and the linter all read from here.
  if (editorApplied) {
    // The editor declares exactly one lead. Use that declaration, not the
    // "only named person" heuristic: a named side character must never become
    // the lead just because the lead's name has not been printed yet.
    const declaredLead = effectiveCast.find((c) => c.role === 'protagonist') || null;
    heroEntry = declaredLead && declaredLead.name ? declaredLead : null;
    protagonistNames = heroEntry ? [heroEntry.name] : [];
    protagonistHandles = buildProtagonistHandles(heroEntry);
    characterHandles = buildCharacterHandles(effectiveCast);
    protagonistNameKeys = new Set(protagonistNames.map(normalizePhrase));
    castNames = effectiveCast.map((c) => c.name).filter(Boolean);
    leadReference = protagonistNames[0] || leadEntry?.name || 'he';
  }

  // Assigned names are studio stand-ins, but they are the names the writer and
  // the linter must both honour. The pre-writer audits already ran against the
  // real roster (so a name printed on the page is still the only name they
  // trust); every pass after the writer uses `scriptCastNames` instead, or it
  // would erase the lead's assigned name as "invented".
  //
  // Only stand-ins get a forced reveal at scene 0. A real printed name keeps
  // the reveal panel the OCR gave it, so the linter can stop a writer from
  // naming David Euro on page one when the page prints his name at panel 103.
  const registryNames = Array.from(new Set(
    characterRegistry
      .flatMap((entry) => [entry.name, entry.shortName])
      .filter(Boolean)
  ));
  const assignedNames = Array.from(new Set(
    characterRegistry
      .filter((entry) => entry.assigned)
      .flatMap((entry) => [entry.name, entry.shortName])
      .filter(Boolean)
  ));
  const scriptCastNames = Array.from(new Set([...castNames, ...registryNames]));
  const scriptProtagonistNames = Array.from(new Set([
    ...protagonistNames,
    ...(leadEntry ? [leadEntry.name, leadEntry.shortName] : [])
  ]));
  const scriptProtagonistHandles = Array.from(new Set([
    ...(leadEntry ? [leadEntry.name, leadEntry.shortName] : []),
    ...protagonistHandles
  ]));
  const scriptRevealIndex = new Map(revealIndex);
  for (const name of assignedNames) scriptRevealIndex.set(name, 0);

  // The registry's epithet is the canonical side handle.
  const scriptCharacterHandles = new Map(characterHandles);
  for (const entry of characterRegistry) {
    if (!entry.epithet) continue;
    scriptCharacterHandles.set(entry.name || entry.epithet, entry.epithet);
    for (const alias of entry.aliases) scriptCharacterHandles.set(alias, entry.epithet);
  }

  // A carried memory keeps the unresolved threads and injuries, but a new
  // chapter starts in a new moment: location, present cast and last action are
  // re-planned from this chapter's panels.
  let storyMemory: StoryMemoryState = carryMemory && previousState?.storyMemory
    ? {
      ...previousState.storyMemory,
      location: '',
      present: [],
      lastAction: '',
      nextMustContinueFrom: '',
      treatmentSummary: previousState.storyMemory.treatmentSummary || ''
    }
    : emptyStoryMemory();
  let chapterBeats: string[] = [];
  // Lines that still share nothing with their own panel after the grounding
  // retry. They are not deleted (the beat still matters) but they are reported.
  const groundingFlags: Array<{ scene: number; detail: string }> = [];

  // Beat narration attaches to the beat's first panel; the rest of the beat is
  // silent on screen for ~2 seconds, so one moment is not narrated twice. The
  // treatment-first path already split its paragraphs into per-panel sentences,
  // so it takes precedence over beat anchoring.
  //
  // Stage-1 already gave every panel a deterministic, guarded line (legend,
  // printed dialogue, or a resolved action). The editor may replace it, but a
  // partial write must not erase it: blanking 80 of 91 panels is how a full
  // chapter collapsed to ten scenes in the studio.
  const groundedByPanel = new Map<number, string>(
    kept.map((candidate) => [candidate.panelIndex, (candidate.narration || '').trim()])
  );
  const silentBeatPanels = new Set<number>();
  // Panels whose line came from the verified timeline (or the page's printed
  // setup). These are already gated by the rescue, so the later safety passes
  // must not mistake an event sentence for an artwork caption.
  const rescuedPanels = new Set<number>();
  // Panels voiced from the page's own printed text after the writer left them
  // silent. They are page text, not a writer caption, so the final gate must
  // not re-clear them as a transcript or a description.
  const printedVoicePanels = new Set<number>();
  if (editorApplied && editorResult) {
    const panelNarration = editorResult.panelNarration || [];
    if (panelNarration.length > 0) {
      const textByPanel = new Map(panelNarration.map((entry) => [entry.panel, entry.text]));
      for (const candidate of kept) {
        if (!textByPanel.has(candidate.panelIndex)) {
          candidate.narration = '';
          silentBeatPanels.add(candidate.panelIndex);
          continue;
        }
        const text = (textByPanel.get(candidate.panelIndex) || '').trim();
        candidate.narration = text;
        if (!text) silentBeatPanels.add(candidate.panelIndex);
      }
    } else {
      const textByPanel = new Map<number, string>();
      const coveredPanels = new Set<number>();
      for (const beat of editorResult.beats) {
        const anchor = beat.panels[0];
        const text = (beat.text || '').trim();
        if (text) textByPanel.set(anchor, text);
        for (const panel of beat.panels) {
          coveredPanels.add(panel);
          if (!textByPanel.has(panel)) textByPanel.set(panel, '');
        }
      }
      for (const candidate of kept) {
        // A panel the editor did not put in any beat is held silent here. When
        // the whole write is this sparse, the coverage rescue below restores
        // its Stage-1 line instead of letting the studio park the frame.
        if (!coveredPanels.has(candidate.panelIndex)) {
          candidate.narration = '';
          silentBeatPanels.add(candidate.panelIndex);
          continue;
        }
        const text = textByPanel.get(candidate.panelIndex);
        if (text !== undefined) candidate.narration = text;
      }
      for (const [panel, text] of textByPanel) {
        if (!text) silentBeatPanels.add(panel);
      }
    }

    const segments = editorResult.segments || [];
    chapterBeats = segments.length > 0
      ? segments.map((segment) => segment.summary)
      : editorResult.beats.map((beat) => beat.event);
    storyMemory = {
      ...storyMemory,
      location: editorResult.location || storyMemory.location,
      lastAction: segments[segments.length - 1]?.summary || storyMemory.lastAction,
      openThreads: Array.from(new Set([...storyMemory.openThreads, ...editorResult.openThreads])).slice(0, 6),
      treatmentSummary: condenseSummary(
        editorResult.treatment?.summary || storyMemory.treatmentSummary || '',
        1200
      )
    };
    console.log(
      `[RecapScript] Story editor wrote ${editorResult.beats.length} beats from ${editorResult.cast.length} cast entries` +
      (segments.length > 0 ? ` (${segments.length} treatment segments, ${panelNarration.filter((entry) => entry.text).length} voiced panels).` : '.')
    );
  }

  // Coverage rescue. A treatment paragraph is spread one sentence at a time, so
  // a beat that spans ten panels can legitimately leave later frames silent.
  // When the per-panel write fails — sparse, or mostly captions — the chapter
  // would be parked/dropped by the studio.
  //
  // The old rescue restored the Stage-1 grounded line for every silent frame.
  // That kept coverage but turned the recap back into per-panel captioning:
  // "Flying monster horde.", "Energy erupting.", OCR junk. Coverage is not the
  // goal; a recap that tells the chapter's developments is. So the shared
  // rescue restores the chapter's own printed setup, then tells each verified
  // beat with one line while every other panel holds its frame silent.
  //
  // Both writers (the treatment/beat editor and the legacy batched writer) can
  // fail the same way, so this runs after whichever one produced the lines.
  const applyBeatRescue = (): void => {
    // The printed setup lives on the panel's OCR, not on the writer's line, so
    // it is collected here and handed to the rescue explicitly.
    const setupByPanel = new Map<number, string>();
    for (const candidate of kept as any[]) {
      const setup = printedSetupText(candidate?.found?.ocrText || candidate?.ocrText || '');
      if (setup && !isBrokenNarration(setup)) setupByPanel.set(candidate.panelIndex, setup);
    }
    const stats = rescueNarrationWithBeats({
      scenes: kept,
      groundedByPanel,
      setupByPanel,
      silentPanels: silentBeatPanels,
      storyBeats,
      events: storyReconstruction?.events,
      lead: leadReference
    });
    for (const panel of stats.narratedPanels) rescuedPanels.add(panel);

    if (stats.setupRestored > 0) {
      scriptWarnings.push(
        `Restored the chapter's printed setup on ${stats.setupRestored} panel(s).`
      );
    }
    if (stats.beatLines > 0) {
      const sourceLabel = stats.unitSource === 'events' ? 'verified development' : 'planned beat';
      scriptWarnings.push(
        `The per-panel writer voiced ${stats.written}/${stats.total} panels (${stats.cleanLines} clean); narrated ${stats.beatLines} ${sourceLabel}(s)` +
        (stats.keptLines > 0 ? `, kept ${stats.keptLines} clean writer line(s)` : '') +
        (stats.beatCleared > 0 ? ` and replaced ${stats.beatCleared} caption(s)` : '') +
        (stats.gapFilled > 0 ? `, and restored ${stats.gapFilled} clean line(s) to fill the timeline` : '') +
        ' instead of describing the remaining frames.'
      );
      console.log(
        `[RecapScript] Write failed (${stats.written}/${stats.total} voiced, ${stats.cleanLines} clean): ` +
        `narrated ${stats.beatLines} ${sourceLabel}(s), kept ${stats.keptLines} clean writer line(s), ` +
        `cleared ${stats.beatCleared} caption(s), filled ${stats.gapFilled} gap(s).`
      );
    } else if (stats.writeFailed) {
      scriptWarnings.push(
        'The per-panel write read as captions, but the timeline had no confirmed event to narrate — the remaining frames are held silent.'
      );
    }
  };
  if (editorApplied && kept.length > 0) {
    applyBeatRescue();
  }

  if (!editorApplied && kept.length > 0 && chat) {
    console.log(`[RecapScript] Batched writer starting with ${kept.length} scenes`);

    // ---- STEP 0: Plan the chapter once, then let the memory update itself ----
    try {
      const plan = await planChapterStory(chat, memoryPanels, registryBlock, chapterPayoff);
      chapterBeats = plan.beats;
      const carriedThreads = carryMemory ? previousState?.storyMemory?.openThreads || [] : [];
      storyMemory = {
        ...plan.memory,
        injuries: Array.from(new Set([...storyMemory.injuries, ...plan.memory.injuries])).slice(0, 4),
        openThreads: Array.from(new Set([...carriedThreads, ...plan.memory.openThreads]))
          .filter(Boolean)
          .slice(0, 6),
        treatmentSummary: storyMemory.treatmentSummary || ''
      };
      if (chapterBeats.length > 0) {
        console.log(`[RecapScript] Story planner produced ${chapterBeats.length} beats`);
      }
    } catch (err: any) {
      console.warn('[RecapScript] Story planner failed:', err?.message || err);
    }

    // ---- STEP 1: Write the hook (scene 0) from the opening story beat ----
    // The first line is the chapter's most concrete inciting event. There is no
    // bridge sentence: the next scene continues straight out of it.
    const openingCandidate = kept[0];
    const heroHandle = leadEntry?.shortName || protagonistHandles[0] || 'He';
    const hookCastNames = scriptCastNames.filter((name) => {
      const at = scriptRevealIndex.get(name);
      return typeof at === 'number' && at <= openingCandidate.panelIndex;
    });
    // An orientation line is a prefix to the events, not a stock mood line.
    const openingVisual = (openingCandidate.found.visualDescription || '').replace(/\s+/g, ' ').trim();
    const openingOcr = (openingCandidate.found.ocrText || '').replace(/\s+/g, ' ').trim();
    const firstPanelContext = [openingVisual, openingOcr].filter(Boolean).join(' | ').slice(0, 300);
    // The hook may only use the opening beat's own evidence plus safe
    // orientation material (premise). It must never borrow the next scenes'
    // narration or the chapter payoff: that is exactly how scene 1 ended up
    // describing a later beat before the viewer reached it.
    const openingAction = (openingCandidate.found.actionRead?.action || '').replace(/\s+/g, ' ').trim();
    const openingOrientation = (editorResult?.treatment?.premise || '').replace(/\s+/g, ' ').trim();
    const hookContext = [
      firstPanelContext,
      openingAction,
      openingOrientation,
      openingCandidate.narration
    ].filter(Boolean).join(' | ').slice(0, 320);
    // Individual evidence fields, not the pipe-joined prompt block. Feeding
    // `hookContext` to the fallback is how " | " and two unrelated facets ended
    // up read aloud in the opening line.
    const hookSources = [
      openingCandidate.narration,
      openingAction,
      openingVisual,
      openingOcr,
      openingOrientation
    ].filter(Boolean);
    // A printed legend / time-skip page has no cast to name and no change to
    // invent: the page is already saying the chapter's opening. Voice it and
    // never send it to the hook writer.
    const openingSetupLine =
      printedSetupText(openingCandidate.found.ocrText || '') ||
      chapterSetupLine;
    let hookNarration: string;
    if (openingSetupLine) {
      openingCandidate.narration = trimToWords(openingSetupLine, 30);
      hookNarration = openingCandidate.narration;
      console.log(`[RecapScript] Opening is the printed setup: "${openingCandidate.narration.slice(0, 80)}"`);
    } else {
      try {
        hookNarration = await rewriteHook(
          openingCandidate.narration,
          hookContext,
          chat,
          { castNames: hookCastNames, heroHandle, extraContext: firstPanelContext }
        );
        if (!validateHook(hookNarration, hookCastNames).ok) {
          hookNarration = buildFallbackHook(hookSources, heroHandle);
        }
      } catch {
        hookNarration = buildFallbackHook(hookSources, heroHandle);
      }
      // A fallback can still land on a weak line; retry from the opening beat only.
      if (!validateHook(hookNarration, hookCastNames).ok) {
        hookNarration = buildFallbackHook([hookContext, openingCandidate.narration], heroHandle);
      }
      // Lint the hook
      const hookLint = lintScriptLines(
        [{ id: openingCandidate.panelIndex, narration: hookNarration, characters: openingCandidate.found.characters }],
        {
          revealIndex: scriptRevealIndex,
          protagonistNames: scriptProtagonistNames,
          protagonistHandles: scriptProtagonistHandles,
          castNames: scriptCastNames,
          epithetNames,
          characterHandles: scriptCharacterHandles
        }
      );
      hookNarration = hookLint.lines[0].narration;
      scriptWarnings.push(...hookLint.warnings);
      openingCandidate.narration = hookNarration;
      console.log(`[RecapScript] Hook written: "${hookNarration.slice(0, 80)}..."`);
    }

    // ---- STEP 2: Batched rewrite for scenes 1..N-1 with full context ----
    // Chunked: one giant call used to hit the provider's output cap and return a
    // truncated JSON array, which silently kept every raw vision description
    // ("his need for belonging is evident as others move past him"). Ten scenes
    // per call stays well inside the cap, and each chunk is told the previous
    // line so the chapter still reads as one continuous chain.
    const remainingCandidates = kept.slice(1);
    if (remainingCandidates.length > 0) {
      const REWRITE_CHUNK_SIZE = 10;
      const chunks: BatchedCandidate[][] = [];
      for (let i = 0; i < remainingCandidates.length; i += REWRITE_CHUNK_SIZE) {
        chunks.push(remainingCandidates.slice(i, i + REWRITE_CHUNK_SIZE));
      }
      console.log(`[RecapScript] Batched rewrite for ${remainingCandidates.length} scenes in ${chunks.length} chunks...`);

      let recentLines: string[] = [hookNarration];
      let sceneStart = 2; // scene 1 is the hook
      let applied = 0;

      const panelOf = (candidate: BatchedCandidate) => ({
        visual: candidate.found.visualDescription || '',
        ocr: candidate.found.ocrText || '',
        characters: candidate.found.characters || []
      });

      for (let c = 0; c < chunks.length; c++) {
        const chunk = chunks[c];
        let parsed: string[] = [];
        const usable = (lines: string[]) => lines.filter((line) => line && line.trim().length >= 8).length;

        const promptFor = (candidates: BatchedCandidate[]) =>
          buildBatchedRewritePrompt({
            chapterPayoff,
            hookNarration,
            previousLines: recentLines.slice(-3),
            sceneStart,
            sceneTotal: kept.length,
            candidates,
            castPromptBlock,
            registryBlock,
            storyMemoryBlock: [renderStoryMemory(storyMemory), characterBibleBlock]
              .filter(Boolean)
              .join('\n\n'),
            chapterBeats,
            toneDirective,
            protagonistHandles: scriptProtagonistHandles,
            characterHandles: scriptCharacterHandles,
            castNames: scriptCastNames,
            revealIndex: scriptRevealIndex,
            seriesTitle: seriesTitle || chapterStoryArc?.seriesTitle
          });

        // Two attempts. A partial answer is still useful, so the retry only runs
        // when fewer than half the lines came back.
        for (let attempt = 0; attempt < 2 && usable(parsed) < Math.ceil(chunk.length / 2); attempt++) {
          try {
            const response = await chat([
              { role: 'system', content: RECAP_WRITER_SYSTEM_PROMPT },
              { role: 'user', content: promptFor(chunk) }
            ]);
            const result = parseBatchedResponse(response || '', chunk.length);
            const got = usable(result.narrations);
            if (got > 0) parsed = result.narrations;
            if (got === chunk.length) break;
            console.warn(
              `[RecapScript] Rewrite chunk ${c + 1}/${chunks.length} returned ${got}/${chunk.length} usable lines (attempt ${attempt + 1}).`
            );
          } catch (err: any) {
            console.warn(`[RecapScript] Rewrite chunk ${c + 1}/${chunks.length} failed:`, err?.message || err);
          }
        }

        // Grounding retry: a line that shares nothing with its own panel is
        // drift ("he faces hostility from the insiders" over a hallway shot).
        // Re-ask once for just those lines, with the panel in front of the model.
        const ungrounded = chunk
          .map((candidate, i) => ({ candidate, i, line: parsed[i] }))
          .filter(({ candidate, line }) =>
            !!line && line.trim().length >= 8 && !isGroundedInPanel(line, panelOf(candidate))
          );
        if (ungrounded.length > 0 && ungrounded.length <= 5) {
          const retryCandidates = ungrounded.map((u) => u.candidate);
          try {
            const retryResponse = await chat([
              { role: 'system', content: RECAP_WRITER_SYSTEM_PROMPT },
              {
                role: 'user',
                content: `${promptFor(retryCandidates)}

GROUNDING RETRY: each CURRENT line above ignored its own panel. Rewrite each one using a person, object, action or printed line that its panel actually shows.`
              }
            ]);
            const retryResult = parseBatchedResponse(retryResponse || '', retryCandidates.length);
            retryCandidates.forEach((candidate, j) => {
              const line = retryResult.narrations[j];
              if (!line || line.trim().length < 8) return;
              if (!isGroundedInPanel(line, panelOf(candidate))) return;
              const target = chunk.indexOf(candidate);
              if (target >= 0) parsed[target] = line;
            });
          } catch (err: any) {
            console.warn(
              `[RecapScript] Grounding retry chunk ${c + 1}/${chunks.length} failed:`,
              err?.message || err
            );
          }
        }

        for (let i = 0; i < chunk.length; i++) {
          const line = parsed[i];
          if (line && line.trim().length >= 8) {
            // A rewrite can still smuggle in "revealing his dominance". The
            // scrub runs on every line, not only on the ones the model missed.
            chunk[i].narration = tightenVisionLine(line.trim());
            applied++;
          } else {
            // Keep the beat, but strip the caption tail so it does not read as
            // a slideshow description when the provider misses a line.
            chunk[i].narration = tightenVisionLine(chunk[i].narration);
          }
          if (
            chunk[i].narration &&
            !isGroundedInPanel(chunk[i].narration, panelOf(chunk[i]), { requireEvidence: true })
          ) {
            groundingFlags.push({
              scene: chunk[i].panelIndex,
              detail: chunk[i].narration.slice(0, 90)
            });
          }
        }

        // Update the memory from what was actually written, in panel order.
        for (const candidate of chunk) {
          storyMemory = updateStoryMemory(storyMemory, {
            line: candidate.narration,
            characters: candidate.found.characters,
            visual: candidate.found.visualDescription,
            ocr: candidate.found.ocrText
          });
          if (candidate.narration) recentLines.push(candidate.narration);
        }

        // One refresh at the middle of a long chapter. Everything else is
        // deterministic, so the memory cannot invent a plot point.
        const refreshAt = Math.floor(chunks.length / 2);
        if (chunks.length >= 4 && c === refreshAt) {
          storyMemory = await refreshStoryMemory(chat, storyMemory, recentLines.slice(-6));
          console.log('[RecapScript] Story memory refreshed mid-chapter.');
        }

        sceneStart += chunk.length;
        console.log(
          `[RecapScript] Rewrite chunk ${c + 1}/${chunks.length} complete ` +
          `(${usable(parsed)}/${chunk.length} rewritten, ${applied} total).`
        );
      }

      if (applied === 0) {
        scriptWarnings.push('Batched rewrite returned no usable lines — keeping the grounded vision lines.');
      } else if (applied < remainingCandidates.length) {
        scriptWarnings.push(
          `Batched rewrite covered ${applied}/${remainingCandidates.length} scenes; the rest keep grounded lines.`
        );
      }

      // Lint all scenes after rewrite
      const linted = lintScriptLines(
        kept.map((c) => ({
          id: c.panelIndex,
          narration: c.narration,
          visual: c.found.visualDescription,
          ocr: c.found.ocrText,
          characters: c.found.characters
        })),
        {
          revealIndex: scriptRevealIndex,
          protagonistNames: scriptProtagonistNames,
          protagonistHandles: scriptProtagonistHandles,
          castNames: scriptCastNames,
          epithetNames,
          characterHandles: scriptCharacterHandles
        }
      );
      const byId = new Map(linted.lines.map((l) => [l.id, l.narration]));
      for (const candidate of kept) {
        const next = byId.get(candidate.panelIndex);
        if (next) candidate.narration = next;
      }
      scriptWarnings.push(...linted.warnings);

      // Deterministic name cadence. The model is asked for this, but the
      // opening and long absences are enforced: a pronoun-led line on the
      // lead's first panel becomes a name.
      const cadence = applyNameCadence(
        kept.map((c) => ({
          narration: c.narration,
          characters: c.found.characters,
          panelIndex: c.panelIndex
        })),
        characterRegistry
      );
      kept.forEach((candidate, index) => {
        if (cadence[index]) candidate.narration = cadence[index];
      });

      console.log(`[RecapScript] Batched rewrite + lint complete for ${kept.length} scenes`);
    }

    // ---- STEP 3: Optional consistency pass (disabled by default for speed) ----
    // The deterministic lint pass already handles most consistency issues.
    // Enable this if quality needs improvement.
    // Uncomment below if consistency pass is desired:
    /*
    try {
      const consistencyPrompt = buildConsistencyPrompt({
        narrations: kept.map(c => c.narration),
        castPromptBlock,
        protagonistHandles,
        characterHandles,
        chapterPayoff
      });
      const response = await chat([{ role: 'user', content: consistencyPrompt }]);
      const parsed = parseConsistencyResponse(response, kept);
      for (let i = 0; i < kept.length; i++) {
        if (parsed.narrations[i] && parsed.narrations[i].trim().length >= 8) {
          kept[i].narration = parsed.narrations[i];
        }
      }
      // Final lint
      const finalLint = lintScriptLines(
        kept.map((c) => ({
          id: c.panelIndex,
          narration: c.narration,
          visual: c.found.visualDescription,
          ocr: c.found.ocrText,
          characters: c.found.characters
        })),
        { revealIndex, protagonistNames, protagonistHandles, castNames, epithetNames, characterHandles }
      );
      const finalById = new Map(finalLint.lines.map((l) => [l.id, l.narration]));
      for (const candidate of kept) {
        const next = finalById.get(candidate.panelIndex);
        if (next) candidate.narration = next;
      }
      scriptWarnings.push(...finalLint.warnings);
      console.log('[RecapScript] Global consistency pass complete');
    } catch (err: any) {
      scriptWarnings.push(`Global consistency pass failed: ${err?.message || 'unknown error'}`);
      console.warn('[RecapScript] Consistency pass failed:', err?.message);
    }
    */

  } else if (!editorApplied && kept.length > 0) {
    scriptWarnings.push('Batched writer skipped: no chat provider available.');
    console.warn('[RecapScript] No chat provider for batched writer');
  } else if (!editorApplied) {
    console.log('[RecapScript] No kept scenes for batched writer');
  }

  // The batched writer can fail the same way the editor can: sparse coverage or
  // a full-length write that only captioned the art. Both paths share the
  // rescue so the printed setup is always restored and a failed write is told
  // through the verified beats instead of the per-panel descriptions.
  if (!editorApplied && kept.length > 0) {
    applyBeatRescue();
  }

  // The editor writes the lines itself, so it never runs the rewrite path's
  // cadence. Enforce the name cadence once here, on the beats it produced.
  if (editorApplied && kept.length > 0) {
    const cadence = applyNameCadence(
      kept.map((candidate) => ({
        narration: candidate.narration,
        characters: candidate.found.characters,
        panelIndex: candidate.panelIndex
      })),
      characterRegistry
    );
    kept.forEach((candidate, index) => {
      if (cadence[index]) candidate.narration = cadence[index];
    });
  }

  // 3d1. Opening caption guard. The hook writer (legacy path) and the treatment
  // editor both open the recap with a line about the first frame, and the hook
  // pass does not run at all on the treatment path. When the chapter's first
  // frame carries a printed setup caption ("DECADES AGO THE WORLD SUDDENLY
  // UNDERWENT A STRANGE TRANSFORMATION"), that caption is the page's own
  // narrator and must open the recap, not a derived lead description. The
  // caption is looked up from the page payload first because the crop OCR of a
  // frame under a caption is empty.
  if (kept.length > 0) {
    const opening = kept[0];
    const openingSetup = printedSetupText(
      pageTextByPanel.get(opening.panelIndex) ||
      opening.found?.ocrText ||
      chapterSetupLine ||
      ''
    );
    if (openingSetup) {
      const setupLine = trimToWords(openingSetup, 30);
      if (opening.narration !== setupLine) {
        opening.narration = setupLine;
        if (!opening.found.ocrText) opening.found.ocrText = openingSetup;
        scriptWarnings.push('Opening is a printed setup page — voiced as the page\'s own narrator.');
        console.log(`[RecapScript] Opening is the printed setup: "${setupLine.slice(0, 80)}"`);
      }
    }
  }

  // 3d2. Printed-text pass. The writer narrates the story, not every bubble, so
  // a panel whose whole content is its printed line used to stay silent even
  // though the page-level read still carried that line. The chapter is meant to
  // voice what it prints: voice the silent panels from their page text in
  // timeline order, capped by the runtime target, never repeating a line that
  // was already told. The cleaner rejects site tags, junk and cut-off lines.
  {
    const voiceTarget = Math.max(
      20,
      Math.min(110, Math.round(targetRuntimeSeconds / AVG_SHOT_SECONDS))
    );
    const spoken = kept
      .map((candidate) => (candidate.narration || '').trim())
      .filter(Boolean);
    let voicedCount = spoken.length;
    let printedVoiced = 0;
    for (const candidate of kept) {
      if (voicedCount >= voiceTarget) break;
      if ((candidate.narration || '').trim()) continue;
      const page = pageTextByPanel.get(candidate.panelIndex) || '';
      const source = page || (candidate.found.ocrText || '');
      if (!source) continue;
      const line = cleanPrintedNarration(source, { castNames: scriptCastNames });
      if (!line) continue;
      // A page line the writer already covered is not repeated on a silent
      // frame; the frame holds the art instead.
      if (repeatsNarration(line, spoken)) continue;
      candidate.narration = line;
      printedVoicePanels.add(candidate.panelIndex);
      silentBeatPanels.delete(candidate.panelIndex);
      spoken.push(line);
      voicedCount += 1;
      printedVoiced += 1;
    }
    if (printedVoiced > 0) {
      scriptWarnings.push(
        `Voiced ${printedVoiced} silent panel(s) from the chapter's printed text (page OCR); review them with the Page Text Audit.`
      );
      console.log(
        `[RecapScript] Printed-text pass voiced ${printedVoiced} silent panel(s) (${voicedCount}/${kept.length} voiced).`
      );
    }
  }

  // 3d3. Narration quality pass. The writer is allowed to leave a frame silent
  // as a visual hold, but a whole gap of silent frames reads as a broken video.
  // Fill silent frames that carry story evidence from their own panel evidence
  // and neighbours, then review the whole script for narration quality
  // (repetition, image description, copied dialogue, broken lines, stock
  // filler, repeated openings) and rewrite only the flagged lines. Every model
  // proposal is validated; rejected lines keep their original wording.
  if (kept.length > 0) {
    const qualityContext = [
      seriesTitle || chapterStoryArc?.seriesTitle || '',
      chapterStoryArc?.synopsis || '',
      editorResult?.treatment?.premise || '',
      editorResult?.treatment?.setting || ''
    ]
      .filter(Boolean)
      .join('\n')
      .slice(0, 1500);
    const qualityProtagonistName = scriptProtagonistNames[0] || leadReference || undefined;
    const qualityReviewOptions = {
      protagonistName: qualityProtagonistName,
      castNames: scriptCastNames
    };
    const buildQualityScenes = (): QualityScene[] =>
      kept.map((candidate) => ({
        panelIndex: candidate.panelIndex,
        narration: candidate.narration || '',
        ocrText: cleanPanelText(pageTextByPanel.get(candidate.panelIndex) || candidate.found?.ocrText || ''),
        visualDescription: candidate.found?.visualDescription || '',
        action: candidate.found?.actionRead?.action || '',
        characters: candidate.found?.characters || [],
        printed:
          printedVoicePanels.has(candidate.panelIndex) ||
          isPrintedSetupLine(candidate.narration || '')
      }));
    const beforeReview = reviewNarrationQuality(buildQualityScenes(), qualityReviewOptions);
    let filledCount = 0;
    let fillRequested = 0;
    let fillRejected = 0;
    let fillReasons: Record<string, number> = {};
    let rewriteResult: Awaited<ReturnType<typeof improveNarrationQuality>> | null = null;
    if (chat) {
      try {
        const fill = await fillSilentNarration({
          scenes: buildQualityScenes(),
          chat,
          castNames: scriptCastNames,
          protagonistName: qualityProtagonistName,
          chapterContext: qualityContext,
          // Process every silent panel carrying evidence; a fixed 24-line cap
          // made long chapters silently retain dozens of blanks.
          maxLines: kept.length,
          batchSize: 8
        });
        fillRequested = fill.requested;
        filledCount = fill.filled;
        fillRejected = fill.rejected;
        fillReasons = fill.rejectionReasons;
        if (fill.filled > 0) {
          const byPanel = new Map(kept.map((candidate) => [candidate.panelIndex, candidate]));
          for (const panelIndex of fill.filledPanels) {
            const target = byPanel.get(panelIndex);
            const updated = fill.scenes.find((scene) => scene.panelIndex === panelIndex);
            if (target && updated && updated.narration.trim()) {
              target.narration = updated.narration.trim();
              silentBeatPanels.delete(panelIndex);
            }
          }
        }
      } catch (fillErr: any) {
        console.warn('[RecapScript] Silent-panel fill failed (non-fatal):', fillErr?.message || fillErr);
      }
      try {
        rewriteResult = await improveNarrationQuality({
          scenes: buildQualityScenes(),
          chat,
          castNames: scriptCastNames,
          protagonistName: qualityProtagonistName,
          chapterContext: qualityContext,
          maxTargets: 24,
          batchSize: 8
        });
        if (rewriteResult.rewritten > 0) {
          const byPanel = new Map(kept.map((candidate) => [candidate.panelIndex, candidate]));
          for (const panelIndex of rewriteResult.changedPanels) {
            const target = byPanel.get(panelIndex);
            const updated = rewriteResult.scenes.find((scene) => scene.panelIndex === panelIndex);
            if (target && updated && updated.narration.trim()) {
              target.narration = updated.narration.trim();
            }
          }
        }
      } catch (qualityErr: any) {
        console.warn('[RecapScript] Narration quality rewrite failed (non-fatal):', qualityErr?.message || qualityErr);
      }
    }
    const afterReview = reviewNarrationQuality(buildQualityScenes(), qualityReviewOptions);
    if (filledCount > 0) {
      scriptWarnings.push(`Filled ${filledCount} silent panel(s) with grounded story narration.`);
    }
    if (rewriteResult && rewriteResult.rewritten > 0) {
      scriptWarnings.push(
        `Rewrote ${rewriteResult.rewritten} narration line(s) to improve naturalness and storytelling.`
      );
    }
    const formatReasons = (reasons: Record<string, number> | undefined): string => {
      const entries = Object.entries(reasons || {}).sort((a, b) => b[1] - a[1]);
      return entries.length
        ? ' [' + entries.map(([reason, count]) => `${reason} ${count}`).join(', ') + ']'
        : '';
    };
    if (filledCount > 0 || fillRejected > 0 || (rewriteResult && rewriteResult.rewritten > 0) || beforeReview.issues.length > 0) {
      console.log(
        `[RecapScript] Narration quality: ${beforeReview.score} -> ${afterReview.score}/100 ` +
        `(rewrote ${rewriteResult?.rewritten ?? 0}/${rewriteResult?.requested ?? 0}, ` +
        `rejected ${rewriteResult?.rejected ?? 0}${formatReasons(rewriteResult?.rejectionReasons)}; ` +
        `filled ${filledCount}/${fillRequested} silent, rejected ${fillRejected}${formatReasons(fillReasons)}; ` +
        `${beforeReview.issues.length} -> ${afterReview.issues.length} issue(s)).`
      );
    }
  }

  // 3e. Re-audit after the rewrite: the punch-up pass must not smuggle a name in.
  // The audit runs against `scriptCastNames`, not the real roster: the locked
  // cast's assigned names are legal identities, and treating them as invented
  // would erase the lead's name on the very line the cadence just named him.
  suspectNames = findRepeatedUnknownNames(kept.map((c) => c.narration), scriptCastNames);
  for (const candidate of kept) {
    const audit = auditNarrationNames(candidate.narration, scriptCastNames, leadReference, suspectNames);
    if (audit.warnings.length > 0) {
      candidate.narration = audit.narration;
      for (const warning of audit.warnings) {
        scriptWarnings.push(`Panel ${candidate.panelIndex + 1} (after sliding-window): ${warning}`);
      }
    }
  }

  // 3f. Description rewrite. The punch-up can still return a line that only
  // restates the art. Those lines go to the script doctor for one focused
  // rewrite; anything the doctor cannot improve keeps its original wording.
  if (!treatmentApplied && kept.length > 0 && doctorChat) {
    const descriptive = kept
      .filter((candidate) =>
        !printedVoicePanels.has(candidate.panelIndex) &&
        (isDescriptiveLine(candidate.narration) ||
          isThinGerundSentence(candidate.narration) ||
          isBrokenNarration(candidate.narration))
      )
      .slice(0, 24)
      .map((candidate) => ({
        id: candidate.panelIndex,
        narration: candidate.narration,
        visual: candidate.found.visualDescription,
        ocr: candidate.found.ocrText,
        characters: candidate.found.characters
      }));
    if (descriptive.length > 0) {
      try {
        const rewritten = await rewriteDescriptiveLines(descriptive, doctorChat, {
          castNames: scriptCastNames.filter((name) => {
            const at = scriptRevealIndex.get(name);
            return typeof at === 'number';
          }),
          protagonistHandle: scriptProtagonistHandles[0]
        });
        for (const candidate of kept) {
          const next = rewritten.narrations.get(candidate.panelIndex);
          if (next) candidate.narration = next;
        }
        scriptWarnings.push(...rewritten.warnings);
        console.log(`[RecapScript] Script doctor rewrote ${rewritten.narrations.size}/${descriptive.length} description lines.`);
      } catch (err: any) {
        scriptWarnings.push(`Description rewrite skipped: ${err?.message || 'unknown error'}`);
      }
    }
  }

  // 3f2. Deterministic cleanup. The model passes above are advisory; this gate
  // is the law and runs even when the treatment path skipped 3f / 3g1. Every
  // kept panel is judged by the same rules as the final gate: a broken clause,
  // a raw bubble, a pose inventory or a generic "comments on X" line is rebuilt
  // from the panel's own evidence (printed setup, cleaned page dialogue, or a
  // resolved action), and a silent panel carrying evidence is voiced. Silence
  // is reserved for frames with no usable story evidence.
  let cleanupReplaced = 0;
  let cleanupFilled = 0;
  let cleanupSalvaged = 0;
  let cleanupSilenced = 0;
  if (kept.length > 0) {
    const cleanupRecent: string[] = [];
    for (const candidate of kept) {
      const before = (candidate.narration || '').trim();
      const decision = cleanPanelNarration({
        narration: before,
        printedVoice: printedVoicePanels.has(candidate.panelIndex),
        pageOcr: pageTextByPanel.get(candidate.panelIndex) || '',
        found: candidate.found,
        recent: cleanupRecent,
        trim: trimToWords
      });
      if (!before && decision.narration) {
        cleanupFilled += 1;
      } else if (decision.source === 'salvaged') {
        cleanupSalvaged += 1;
      } else if (decision.source === 'grounded' && before && decision.changed) {
        cleanupReplaced += 1;
      } else if (decision.source === 'silent' && before) {
        cleanupSilenced += 1;
      }
      candidate.narration = decision.narration;
      if (decision.printedVoice) {
        printedVoicePanels.add(candidate.panelIndex);
      } else {
        printedVoicePanels.delete(candidate.panelIndex);
      }
      if (decision.narration) {
        silentBeatPanels.delete(candidate.panelIndex);
        cleanupRecent.push(decision.narration);
      } else {
        silentBeatPanels.add(candidate.panelIndex);
      }
    }
    if (cleanupReplaced + cleanupFilled + cleanupSalvaged + cleanupSilenced > 0) {
      const summary = [
        cleanupReplaced > 0 ? `rebuilt ${cleanupReplaced} bad line(s)` : '',
        cleanupFilled > 0 ? `voiced ${cleanupFilled} evidence-backed silent panel(s)` : '',
        cleanupSalvaged > 0 ? `salvaged ${cleanupSalvaged} mixed line(s)` : '',
        cleanupSilenced > 0 ? `held ${cleanupSilenced} line(s) silent with no usable evidence` : ''
      ].filter(Boolean).join(', ');
      scriptWarnings.push(`Deterministic cleanup ${summary}.`);
      console.log(`[RecapScript] Cleanup: ${summary}.`);
    }
  }

  // 3g. Deterministic lint. The prompt is a request; this is the law: case,
  // on-page name reveal, epithets, subject persistence, line length.
  if (kept.length > 0) {
    const linted = lintScriptLines(
      kept.map((candidate) => ({
        id: candidate.panelIndex,
        narration: candidate.narration,
        visual: candidate.found.visualDescription,
        ocr: candidate.found.ocrText,
        characters: candidate.found.characters
      })),
      {
        revealIndex: scriptRevealIndex,
        protagonistNames: scriptProtagonistNames,
        protagonistHandles: scriptProtagonistHandles,
        castNames: scriptCastNames,
        epithetNames,
        characterHandles: scriptCharacterHandles
      }
    );
    const byId = new Map(linted.lines.map((line) => [line.id, line.narration]));
    for (const candidate of kept) {
      const next = byId.get(candidate.panelIndex);
      if (next) candidate.narration = next;
    }
    scriptWarnings.push(...linted.warnings);
  }

  // 3g1. A scene that is still pure description, a fragment or a broken clause
  // after the doctor pass is not voiced. The frame is kept as a silent visual
  // hold instead of being dropped: the chapter's coverage matters, and a held
  // panel reads better than a caption ("Close-up of young man with glasses...",
  // "Airborne and tumbling backward."). A forced-keep causal pair keeps its line.
  if (!treatmentApplied && kept.length > 0) {
    const forcedKeepSet = new Set<number>();
    // Recompute forced-keep from the current kept set (indices are panelIndex).
    const effectIndices = kept
      .filter((candidate) => isStateEffect(evidenceOf(candidate)))
      .map((candidate) => candidate.panelIndex);
    for (const candidate of kept) {
      if (!isCausalSetup(evidenceOf(candidate))) continue;
      const nearEffects = effectIndices.filter(
        (idx) => idx > candidate.panelIndex && idx - candidate.panelIndex <= 3
      );
      if (nearEffects.length > 0) {
        forcedKeepSet.add(candidate.panelIndex);
        for (const idx of nearEffects) forcedKeepSet.add(idx);
      }
    }
    let stripped = 0;
    for (const candidate of kept) {
      // A silent panel inside a beat is intentional: the beat's line sits on
      // its first panel and the following panels hold the image for ~2s.
      if (silentBeatPanels.has(candidate.panelIndex)) continue;
      // A stripped bridge can leave nothing behind; a truncated provider line
      // can leave "Then." or a theme sentence. Neither is a beat to voice.
      if (!(candidate.narration || '').trim()) {
        silentBeatPanels.add(candidate.panelIndex);
        continue;
      }
      if (forcedKeepSet.has(candidate.panelIndex)) continue;
      // A line the rescue wrote from the verified timeline is not a caption,
      // even when its subject is a crowd or the world. A line voiced from the
      // page's printed text is the page talking, not a description.
      if (rescuedPanels.has(candidate.panelIndex)) continue;
      if (printedVoicePanels.has(candidate.panelIndex)) continue;
      // The page's own printed setup is narration even when OCR leaves it in
      // capitals; never strip it as a shouted bubble or a caption.
      if (isPrintedSetupLine(candidate.narration) && !isBrokenNarration(candidate.narration)) {
        continue;
      }
      if (
        isNarrationFragment(candidate.narration) ||
        isThemeOnlyLine(candidate.narration) ||
        isDescriptiveLine(candidate.narration) ||
        isBrokenNarration(candidate.narration)
      ) {
        candidate.narration = '';
        silentBeatPanels.add(candidate.panelIndex);
        stripped += 1;
      }
    }
    if (stripped > 0) {
      scriptWarnings.push(
        `Held ${stripped} description-only scene(s) silent so the frames stay in the timeline.`
      );
    }
  }

  // 3h. Hook check. The hook is the chapter's most concrete inciting event in
  // twelve words or fewer. The bridge is retired: no line carries it.
  if (kept.length > 0) {
    const opening = kept[0];
    const heroHandle = leadEntry?.shortName || protagonistHandles[0] || 'He';
    // The hook may only name someone the chapter has already introduced by the
    // time the video opens, otherwise the cold open spoils a name reveal.
    const hookCastNames = scriptCastNames.filter((name) => {
      const at = scriptRevealIndex.get(name);
      return typeof at === 'number' && at <= opening.panelIndex;
    });
    // Context for the rewrite is the opening panel itself. It must not reach
    // into later scenes or the chapter ending: a hook that describes a beat the
    // viewer has not seen is the forward-leak failure.
    const openingVisual = (opening.found.visualDescription || '').replace(/\s+/g, ' ').trim();
    const openingOcr = (opening.found.ocrText || '').replace(/\s+/g, ' ').trim();
    const openingAction = (opening.found.actionRead?.action || '').replace(/\s+/g, ' ').trim();
    const openingContext = [
      openingVisual,
      openingOcr,
      openingAction
    ].filter(Boolean).join(' | ').slice(0, 320);
    const openingOrientation = (editorResult?.treatment?.premise || '').replace(/\s+/g, ' ').trim();
    const hookContext = [
      openingContext,
      openingOrientation,
      opening.narration
    ].filter(Boolean).join(' | ').slice(0, 320);
    // Individual fields only. Passing the joined context into the deterministic
    // fallback put pipe separators and mixed evidence fragments into the hook.
    const hookSources = [
      opening.narration,
      openingAction,
      openingVisual,
      openingOcr,
      openingOrientation
    ].filter(Boolean);

    // A chapter that opens on a printed legend / time-skip / world-setup card is
    // voiced by the page's own narrator. The hook rules (a name plus a change)
    // do not apply to a page with nobody on it, and rewriting the card is how
    // "DECADES AGO THE WORLD SUDDENLY UNDERWENT A STRANGE TRANSFORMATION"
    // disappeared from the recap's first line. `chapterSetupLine` is the
    // fallback for a run where the opening panel's own OCR stayed empty.
    const printedOpening =
      printedSetupText(opening.found.ocrText || '') ||
      chapterSetupLine;
    if (!printedOpening && !(opening.narration || '').trim()) {
      // Cleanup held the opening frame silent because its only evidence was a
      // broken caption or an art inventory. Do not rewrite that void into a
      // stock hook; the first narrated scene supplies the recap hook instead.
      scriptWarnings.push(
        'Opening frame has no narratable evidence — holding it silent and taking the hook from the first narrated scene.'
      );
    } else if (printedOpening) {
      const setupLine = trimToWords(printedOpening, 30);
      if (opening.narration !== setupLine) {
        scriptWarnings.push('Opening is a printed setup page — voiced as the page\'s own narrator.');
      }
      opening.narration = setupLine;
      opening.found.ocrText = opening.found.ocrText || printedOpening;
    } else {
      opening.narration = stripBridgeEverywhere(opening.narration) || opening.narration;
      const hookCheck = validateHook(opening.narration, hookCastNames);
      if (!hookCheck.ok) {
        if (hookCheck.reason) {
          scriptWarnings.push(`Opening hook rejected (${hookCheck.reason}) — rewriting.`);
        }
        try {
          opening.narration = doctorChat || chat
            ? await rewriteHook(opening.narration, hookContext, (doctorChat || chat)!, {
              castNames: hookCastNames,
              heroHandle,
              extraContext: openingContext
            })
            : buildFallbackHook(hookSources, heroHandle);
        } catch (err: any) {
          opening.narration = buildFallbackHook(hookSources, heroHandle);
          scriptWarnings.push(`Hook rewrite failed: ${err?.message || 'unknown error'}`);
        }
      }

      // The rewrite happens after the lint, so lint the new hook too. Otherwise a
      // fallback that echoes the payoff can reintroduce a name the page has not
      // printed yet, or an ALL-CAPS token the clone would spell out.
      const hookLint = lintScriptLines(
        [{ id: opening.panelIndex, narration: opening.narration, characters: opening.found.characters }],
        {
          revealIndex: scriptRevealIndex,
          protagonistNames: scriptProtagonistNames,
          protagonistHandles: scriptProtagonistHandles,
          castNames: scriptCastNames,
          epithetNames,
          characterHandles: scriptCharacterHandles
        }
      );
      opening.narration = hookLint.lines[0].narration;
      scriptWarnings.push(...hookLint.warnings);

      // Last line of defence: a hook that collapsed to a fragment is rebuilt from
      // the opening panel (or the next beat), never from a stock sentence.
      const premise = stripBridgeEverywhere(opening.narration).trim();
      if (wordCount(premise) < 4) {
        const rebuildSources = [...hookSources, opening.narration].filter(Boolean);
        let rebuilt = '';
        for (const source of rebuildSources) {
          const candidate = buildFallbackHook([source], heroHandle);
          if (wordCount(stripBridgeEverywhere(candidate)) >= 4) {
            rebuilt = candidate;
            break;
          }
        }
        opening.narration = rebuilt;
        scriptWarnings.push(
          rebuilt
            ? 'Opening hook had no premise — rebuilt from the opening panel.'
            : 'Opening hook had no grounded premise — holding the first frame silent instead of a stock line.'
        );
      }
    }
  }

  // 3i. Character reference audit. Counts are exact string matches; the flags
  // are a smoke detector, not proof of correct coreference. They are shown in
  // the studio before voicing, and hard issues are warnings, not silent rewrites.
  const characterReferenceReport = auditCharacterReferences(
    kept.map((candidate) => {
      const understanding = candidate.found.understanding;
      const understandingText = understanding
        ? [
            ...(understanding.observed || []),
            ...(understanding.stated || []),
            ...(understanding.inferred || []),
            ...(understanding.unknown || [])
          ].join(' ')
        : '';
      const evidence = [
        candidate.found.visualDescription || '',
        candidate.found.actionRead?.action || '',
        understandingText
      ]
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      return {
        narration: candidate.narration,
        characters: candidate.found.characters,
        action: candidate.found.actionRead,
        visual: candidate.found.visualDescription,
        // The audit uses the panel's printed line and combined evidence to
        // tell an identity swap from a legitimate mention.
        ocrText: candidate.found.ocrText || '',
        evidence: evidence || undefined,
        // Real scene/panel number, not the index into this filtered array. Silent
        // beat panels are passed too, and the audit skips empty lines itself, so a
        // flag points at the scene the studio actually shows.
        scene: candidate.panelIndex
      };
    }),
    characterRegistry
  );
  for (const flag of groundingFlags) {
    characterReferenceReport.flags.push({
      scene: flag.scene,
      kind: 'ungrounded',
      detail: `Line shares nothing visible with its panel: "${flag.detail}"`
    });
  }
  characterReferenceReport.flags = characterReferenceReport.flags.slice(0, 60);
  if (characterReferenceReport.flags.length > 0) {
    scriptWarnings.push(
      `Character audit: ${characterReferenceReport.flags.length} reference issue(s) — see the report before voicing.`
    );
  }

  // 4. Turn the kept beats into scenes with camera / transition / sfx direction.
  let safetyNetReplaced = 0;
  let safetyNetSilenced = 0;
  let safetyNetSalvaged = 0;
  // Lines already cleared by the safety net, in scene order. Replacements are
  // checked against the previous five so a fallback action/dialogue line never
  // restates a beat the audience just heard.
  const safetyNetRecent: string[] = [];
  // Transitions already chosen for earlier scenes in this pass (oldest →
  // newest), fed to the shared anti-repetition director.
  const chosenTransitions: string[] = [];
  const finalScenes: GeneratedSceneScript[] = kept.map(({ panelIndex, found, narration: rawNarration }, i) => {
    // Repair a caption the writer paraphrased into a false name claim before the
    // line is scored, voiced or audited.
    const narration = repairCaptionMisread(rawNarration, found.ocrText);
    const words = wordCount(narration);
    // 160 wpm by default. Clamped so a one-word line is not a 0.3s flash and a
    // long run-on still gets a readable frame.
    const estSeconds = Math.max(2.2, Math.min(9.0, Math.round((words / wordsPerSecond) * 10) / 10));
    // The legacy cleaner can refuse a line outright (stock-template and fantasy
    // trope rejections). A refusal must not leave a silent scene: the punch-up
    // line stands instead.
    const sanitized = sanitizeRecapNarration(narration, panelIndex, totalSceneCount, {
      title: seriesTitle || chapterStoryArc?.seriesTitle
    });
    // A silent beat panel stays silent. The legacy cleaner returns a stock
    // template line for empty input, which would put a caption back on every
    // panel the beat deliberately holds without narration.
    let finalNarration = !narration.trim()
      ? ''
      : sanitized && sanitized.trim().length >= 8
        ? sanitized
        : narration;

    // Do not force a full stop at a panel boundary. The cleaner always adds one
    // to a fragment, but when the writer's own line was left open — a clause
    // that carries into the next panel — a period makes every scene sound
    // finished. Only the writer's own sentence-ending punctuation stands.
    if (finalNarration && /\.$/.test(finalNarration) && !/[.!?…]$/.test((narration || '').trim())) {
      finalNarration = finalNarration.slice(0, -1);
    }

    // Final safety net: a screenshot description or a raw speech bubble that
    // survived every rewrite must not be voiced. Prefer the panel's resolved
    // physical action; use its dialogue only when the dialogue is prose, not a
    // transcript. Otherwise hold the frame silently.
    let voicedNarration = finalNarration;
    // The chapter's own printed setup is the page's narrator. OCR leaves it in
    // capitals, so the shout/description gates below must not erase it; the
    // cleaned setup text (sentence case, no decorative brackets) is voiced.
    const printedSetup = finalNarration && isPrintedSetupLine(finalNarration)
      ? printedSetupText(finalNarration)
      : '';
    // The rescue already gated its lines against the timeline and the page's
    // setup. Re-running the caption gate here silenced verified developments
    // whose subject was a crowd or the world, so a rescued line is kept.
    const rescued = rescuedPanels.has(panelIndex);
    // The printed-text pass already cleaned and de-duplicated this page line.
    // It is the page's own words, so the caption/transcript gates below are
    // not the right test for it.
    const printedVoice = printedVoicePanels.has(panelIndex);
    // Hard narration failures only. The broad pose/emotion test in
    // `isDescriptiveLine` treats a complete character reaction ("Fang Zhou
    // stares at the notice in disbelief.") as a panel caption, and running it
    // here silently erased about a fifth of the writer's lines after the
    // printed pass. Soft posture wording is the quality pass's job to rewrite,
    // not a reason to mute a story beat.
    const netFails = (line: string): boolean => {
      const text = (line || '').trim();
      if (!text) return false;
      return (
        isBrokenNarration(text) ||
        isShoutedTranscript(text) ||
        isNarrationFragment(text) ||
        isThinGerundSentence(text) ||
        isStagingLine(text) ||
        looksLikePanelDescription(text) ||
        detectAnalysisVoice(text) ||
        isInstructionLine(text) ||
        hasRawLaughter(text) ||
        hasGarbledOcrToken(text) ||
        hasRawDialogueCopy(text) ||
        isGenericReportLine(text) ||
        findPlaceholderReference(text) !== null ||
        findVagueNarration(text) !== null ||
        detectGrammarIssue(text)
      );
    };
    const repeatsRecentNarration = (line: string): boolean =>
      findNearDuplicateNarration(line, safetyNetRecent, 5) !== null;
    if (printedVoice && voicedNarration) {
      // The cleaner already rejects garbled lettering; keep the guard here so a
      // slip can never be voiced raw by the printed pass.
      voicedNarration = hasGarbledOcrToken(finalNarration) ? '' : finalNarration;
    } else if (printedSetup && !isBrokenNarration(printedSetup) && !hasGarbledOcrToken(printedSetup)) {
      voicedNarration = printedSetup;
    } else if (voicedNarration && !rescued && netFails(voicedNarration)) {
      // Judge each sentence separately first: a line can carry one good
      // sentence and one clipped caption. Only the failing sentence is dropped.
      const sentences = splitNarrationSentences(voicedNarration);
      const goodSentences = sentences.filter((sentence) => sentence.trim() && !netFails(sentence));
      if (sentences.length > 1 && goodSentences.length > 0) {
        voicedNarration = goodSentences.join(' ');
        safetyNetSalvaged += 1;
      } else {
        const dialogue = (found.ocrText || '').replace(/\s+/g, ' ').trim();
        const action = (found.actionRead?.action || '').replace(/\s+/g, ' ').trim();
        let replacement = '';
        if (action && !isThinGerundAction(action)) {
          const subject = (found.characters || [])[0];
          // actionRead.action is a lowercase verb phrase ("presses her into the
          // wall"); give it the visible subject when the panel has one.
          const withSubject = subject && /^[a-z]/.test(action) ? `${subject} ${action}` : action;
          const sentence = /[.!?]$/.test(withSubject) ? withSubject : `${withSubject}.`;
          replacement = sentence.charAt(0).toUpperCase() + sentence.slice(1);
        }
        if (!replacement && dialogue && dialogue.split(/\s+/).filter(Boolean).length >= 3 && !isScanlationOrPromoText(dialogue)) {
          replacement = sanitizeRecapNarration(dialogue, panelIndex, totalSceneCount, {
            title: seriesTitle || chapterStoryArc?.seriesTitle,
            ocrText: dialogue
          });
        }
        // The replacement is a real line even when short ("Get up!", "Jay
        // punches."), so only a description, a broken/vague/placeholder line or
        // a repeat of a recent beat is rejected here. A vision action is often
        // just the artwork ("looming over the landscape", "resting or lying
        // down"); voicing it is a caption.
        if (
          replacement &&
          (isDescriptiveLine(replacement) ||
            netFails(replacement) ||
            looksLikePanelDescription(replacement) ||
            isStagingLine(replacement) ||
            repeatsRecentNarration(replacement))
        ) {
          replacement = '';
        }
        if (replacement) safetyNetReplaced += 1;
        else safetyNetSilenced += 1;
        voicedNarration = replacement;
      }
    }
    if (voicedNarration) safetyNetRecent.push(voicedNarration);

    const visLower = `${found.visualDescription || ''} ${narration}`.toLowerCase();
    let cameraMotion = (found as any).cameraMotion || (i % 3 === 0 ? 'zoom-in' : (i % 3 === 1 ? 'drift' : 'zoom-in'));
    let sfx = (found as any).sfx || 'none';

    if (visLower.includes('strike') || visLower.includes('slash') || visLower.includes('sword') || visLower.includes('clash') || visLower.includes('blade')) {
      sfx = 'sword_clash';
      cameraMotion = 'zoom-in';
    } else if (visLower.includes('reveal') || visLower.includes('shock') || visLower.includes('eyes widen') || visLower.includes('glow') || visLower.includes('aura')) {
      cameraMotion = 'zoom-in';
      sfx = 'dramatic_chord';
    } else if (visLower.includes('dodge') || visLower.includes('teleport') || visLower.includes('dash') || visLower.includes('fast') || visLower.includes('disappear')) {
      sfx = 'whoosh';
    } else if (visLower.includes('trap') || visLower.includes('ominous') || visLower.includes('countdown') || visLower.includes('danger')) {
      sfx = 'tension_riser';
    }

    // Smart, anti-repetition transition. A concrete model choice is honoured
    // unless it would repeat the previous scene's move (or overuse the same
    // move); otherwise the shared director picks from narration, OCR/visual
    // cues, aspect and history.
    const prevChosen = chosenTransitions.length
      ? chosenTransitions[chosenTransitions.length - 1]
      : undefined;
    const cueChoice = (found as any).transition;
    const cueIsConcrete = typeof cueChoice === 'string' && cueChoice !== 'auto' && isConcreteTransition(cueChoice);
    const beatScene = {
      narration: voicedNarration,
      visualDescription: found.visualDescription || '',
      ocrText: found.ocrText || '',
      aspectRatio: typeof (found as any).aspectRatio === 'number' ? (found as any).aspectRatio : undefined,
      actionRead: found.actionRead
    };
    const recentCount = (t: string) =>
      chosenTransitions.slice(-9).filter((entry) => entry === t).length;
    let transition: string;
    if (cueIsConcrete && cueChoice !== prevChosen && recentCount(cueChoice) < 2) {
      transition = cueChoice;
    } else {
      transition = chooseSmartTransition(
        beatScene,
        null,
        null,
        i,
        prevChosen,
        chosenTransitions
      );
    }
    chosenTransitions.push(transition);

    return {
      panelIndex,
      narration: voicedNarration,
      estimatedSeconds: estSeconds,
      cameraMotion: cameraMotion as any,
      transition: transition as any,
      sfx: sfx as any,
      intensity: (sfx === 'sword_clash' || sfx === 'dramatic_chord') ? 'high' : 'medium',
      keep: true,
      isDuplicate: false,
      ocrText: found.ocrText,
      visualDescription: found.visualDescription,
      characters: found.characters,
      actionRead: found.actionRead
    } as GeneratedSceneScript;
  });

  if (safetyNetSalvaged > 0 || safetyNetReplaced > 0 || safetyNetSilenced > 0) {
    console.log(
      `[RecapScript] Safety net: kept ${safetyNetSalvaged} line(s) by dropping a bad sentence, ` +
      `replaced ${safetyNetReplaced}, held ${safetyNetSilenced} silent.`
    );
  }

  // 4b. Cross-scene repeat guard. The writer can restate the same beat a few
  // scenes apart ("He reminds her she once wanted to thank him" twice, the wall
  // pin described again from a new angle). The repeated scene keeps its frame
  // but loses the duplicate line. Uses the shared near-duplicate standard over
  // the previous five scenes, so this guard and the final gate agree on what a
  // repeat is and a new beat that merely shares names is not dropped.
  for (let i = 1; i < finalScenes.length; i++) {
    const text = (finalScenes[i].narration || '').trim();
    if (!text) continue;
    const duplicate = findNearDuplicateNarration(
      text,
      finalScenes.slice(0, i).map((scene) => scene.narration || ''),
      5
    );
    if (duplicate) {
      scriptWarnings.push(
        `Scene ${i + 1} repeated scene ${duplicate.index + 1}; the frame is kept, the duplicate line is dropped.`
      );
      finalScenes[i].narration = '';
    }
  }

  // 4c. Stock-phrase cap. A prompt can ask for restraint, but a weaker model
  // still leans on the same bridge in every scene ("Suddenly", "At that
  // moment", "Little did he know"). Allow one use per phrase in the chapter and
  // cut the rest, repairing the sentence so the beat keeps its event.
  const cappedNarration = capChapterStockPhrases(
    finalScenes.map((scene) => scene.narration || ''),
    (_index, label) => {
      scriptWarnings.push(
        `Capped a repeated stock phrase ("${label}") so the chapter does not sound machine-written.`
      );
    }
  );
  cappedNarration.forEach((text, i) => {
    finalScenes[i].narration = text;
  });

  // A scene that runs into the next one — which opens with "And", "But",
  // "While" or "Then" — should not close with a full stop. The period at every
  // boundary is what makes the timeline read like a list of separate captions
  // instead of one continuous story.
  for (let i = 0; i < finalScenes.length - 1; i++) {
    const next = (finalScenes[i + 1].narration || '').trim();
    if (/^(?:and|but|while|then|so|yet|because|as)\b/i.test(next) && /\.$/.test(finalScenes[i].narration || '')) {
      finalScenes[i].narration = finalScenes[i].narration.replace(/\.$/, '');
    }
  }

  // 4d. Grounding check. Deterministic and cheap, so it runs on every script:
  // each sentence is compared against the reconstructed timeline for temporal
  // leakage, an inference narrated as fact, and unsupported numbers. It is
  // report-only, except that a sentence which clearly narrates a later event is
  // removed so the recap does not spoil itself.
  //
  // When ENABLE_SCRIPT_REWRITE is set, a model first tries to repair each
  // flagged sentence in place. The deterministic removal still runs afterwards,
  // so a spoiler the rewrite could not fix is removed rather than shipped.
  // Never fatal.
  let verification: ScriptVerificationReport | undefined;
  let repair: { requested: number; rewritten: number; rejected: number } | undefined;
  if (finalScenes.length > 0) {
    try {
      const foundByPanel = new Map(kept.map((item) => [item.panelIndex, item.found]));

      // The writer is given the beat, not just the scene's own frame, so a
      // legitimate summary can name evidence from elsewhere in that beat. Pass
      // the beat span as panelRefs: it widens the verifier's temporal frontier
      // and bounds which reconstruction units may vouch for a number. The
      // tightest containing beat wins so overlapping beats cannot chain into
      // the next development. When there is no beat, the scene panel is used.
      const beatRefsByPanel = new Map<number, number[]>();
      if (storyBeats) {
        for (const scene of finalScenes) {
          if (beatRefsByPanel.has(scene.panelIndex)) continue;
          const containing = storyBeats.beats
            .filter((beat) =>
              beat.panels.length > 0 &&
              scene.panelIndex >= Math.min(...beat.panels) &&
              scene.panelIndex <= Math.max(...beat.panels)
            )
            .sort((a, b) =>
              (Math.max(...a.panels) - Math.min(...a.panels)) -
              (Math.max(...b.panels) - Math.min(...b.panels))
            );
          if (containing.length > 0) {
            beatRefsByPanel.set(
              scene.panelIndex,
              Array.from(new Set(containing[0].panels)).sort((a, b) => a - b)
            );
          }
        }
      }

      // Per-sentence anchors from the treatment writer. A sentence is only
      // allowed to cite the panel it is voiced on (or earlier); the verifier
      // caps the writer's anchor at the panel and falls back to the scene/beat
      // span when a sentence has no ref or was rewritten by cleanup/repair.
      const sentenceRefsByPanel = new Map<number, SentencePanelRef[]>();
      for (const entry of editorResult?.panelNarration || []) {
        if (entry.sentenceRefs && entry.sentenceRefs.length > 0) {
          sentenceRefsByPanel.set(entry.panel, entry.sentenceRefs);
        }
      }

      const verifyParams = {
        scenes: finalScenes.map((scene) => {
          const found = foundByPanel.get(scene.panelIndex);
          return {
            panelIndex: scene.panelIndex,
            panelRefs: beatRefsByPanel.get(scene.panelIndex),
            sentenceRefs: sentenceRefsByPanel.get(scene.panelIndex),
            narration: scene.narration,
            ocrText: found?.ocrText || '',
            visualDescription: found?.visualDescription || '',
            characters: found?.characters || []
          };
        }),
        reconstruction: storyReconstruction,
        knownNames: castNames
      };

      let verifyResult;
      if (isScriptRepairEnabled() && chat) {
        const audit = verifyScript(verifyParams, { repairTemporal: false });
        if (audit.report.flagged === 0) {
          verifyResult = audit;
        } else {
          let rewrittenScenes = audit.scenes;
          try {
            // Repairs are sentence-local; keep the narration route as the
            // fallback when no repair-specific route is configured.
            const repairChat = buildLlmChatFn(userGeminiKey, userOpenRouterKey, { stage: 'repair' }) || chat;
            const repaired = await rewriteFlaggedSentences(repairChat, {
              scenes: audit.scenes,
              report: audit.report,
              reconstruction: storyReconstruction,
              seriesTitle: chapterStoryArc?.seriesTitle || seriesTitle,
              chapterTitle: seriesTitle || chapterStoryArc?.seriesTitle
            });
            if (repaired) {
              repair = {
                requested: repaired.requested,
                rewritten: repaired.suggestions.length,
                rejected: repaired.rejected
              };
              rewrittenScenes = repaired.scenes;
              if (repaired.changed) {
                scriptWarnings.push(
                  `Grounding repair rewrote ${repaired.suggestions.length} flagged sentence(s) in place.`
                );
              }
              console.log(
                `[RecapScript] Grounding repair: ${repaired.suggestions.length}/${repaired.requested} ` +
                `sentence(s) rewritten, ${repaired.rejected} proposal(s) rejected.`
              );
            }
          } catch (err: any) {
            console.warn('[RecapScript] Grounding repair failed (non-fatal):', err?.message || err);
          }
          verifyResult = verifyScript(
            { ...verifyParams, scenes: rewrittenScenes },
            { repairTemporal: true }
          );
        }
      } else {
        verifyResult = verifyScript(verifyParams, { repairTemporal: true });
      }

      verification = verifyResult.report;
      if (verifyResult.changed) {
        verifyResult.scenes.forEach((scene, i) => {
          if (finalScenes[i]) finalScenes[i].narration = scene.narration;
        });
        scriptWarnings.push(
          `Grounding check removed ${verifyResult.report.repaired} sentence(s) that narrated a later event too early.`
        );
      }
      console.log(
        `[RecapScript] Grounding: ${verification.groundingScore}% grounded ` +
        `(${verification.supported}/${verification.kept} kept sentence(s)); ` +
        `${verification.flagged} flagged (${verification.temporalLeaks} temporal, ` +
        `${verification.inferenceAsFact} inference, ${verification.unsupportedNumbers} number), ` +
        `${verification.repaired} repaired.`
      );
      if (verification.flagged > 0) {
        // Put the surviving flags where the operator already looks: Step 4's
        // warnings list. Repaired sentences are gone, so only still-present
        // sentences are listed.
        for (const warning of verificationWarnings(verifyResult)) {
          scriptWarnings.push(warning);
        }
      }
    } catch (err: any) {
      console.warn('[RecapScript] Grounding check failed (non-fatal):', err?.message || err);
    }
  }

  // 4e. Beat coverage. The budget protects must-include panels, but a later
  // stage can still leave a must-include beat without a voiced panel. This
  // audit makes that visible rather than silent. Never fatal.
  let beatCoverage: BeatCoverageReport | undefined;
  if (storyBeats) {
    try {
      const narratedPanels = finalScenes
        .filter((scene) => (scene.narration || '').trim().length > 0)
        .map((scene) => scene.panelIndex);
      beatCoverage = auditBeatCoverage(storyBeats, narratedPanels);
      if (beatCoverage.missingBeatIds.length > 0) {
        const byId = new Map(storyBeats.beats.map((beat) => [beat.beatId, beat]));
        for (const beatId of beatCoverage.missingBeatIds) {
          const beat = byId.get(beatId);
          const label = beat?.event ? ` (${beat.event.slice(0, 80)})` : '';
          scriptWarnings.push(
            `Story beat ${beatId}${label} is must-include but has no narrated panel in the final script.`
          );
        }
        console.log(
          `[RecapScript] Beat coverage: ${beatCoverage.coveredBeats}/${beatCoverage.mustIncludeBeats} ` +
          `must-include beats voiced; missing ${beatCoverage.missingBeatIds.join(', ')}.`
        );
      }
    } catch (err: any) {
      console.warn('[RecapScript] Beat coverage check failed (non-fatal):', err?.message || err);
    }
  }

  // 4e2. Pacing audit. The writer controls words, not the clock. Recompute each
  // scene's runtime from the final narration (the grounding pass may have removed
  // a sentence) and compare the sum with the requested chapter length. Also
  // report sentence rhythm: consecutive same openings and lines past the writer's
  // hard cap. Report-only: no line is cut or rewritten here. Never fatal.
  let pacing: PacingReport | undefined;
  if (finalScenes.length > 0) {
    try {
      for (const scene of finalScenes) {
        const words = wordCount(scene.narration || '');
        scene.estimatedSeconds = Math.max(
          2.2,
          Math.min(9.0, Math.round((words / wordsPerSecond) * 10) / 10)
        );
      }
      pacing = auditPacing({
        // A silent beat panel is parked before render, so only narrated scenes
        // count toward the chapter runtime.
        scenes: finalScenes
          .filter((scene) => (scene.narration || '').trim().length > 0)
          .map((scene) => ({
            narration: scene.narration || '',
            estimatedSeconds: scene.estimatedSeconds
          })),
        wordsPerSecond,
        targetSeconds: targetRuntimeSeconds
      });
      for (const warning of pacing.warnings) scriptWarnings.push(warning);
      console.log(
        `[RecapScript] Pacing: ${pacing.status} — projected ${formatClock(pacing.projectedSeconds)} ` +
        `vs target ${formatClock(pacing.targetSeconds)} ` +
        `(${pacing.driftPercent >= 0 ? '+' : ''}${pacing.driftPercent}%), ` +
        `${pacing.sentences} sentence(s), longest same-opening run ${pacing.longestOpeningRun}.`
      );
    } catch (err: any) {
      console.warn('[RecapScript] Pacing audit failed (non-fatal):', err?.message || err);
    }
  }

  // 4e2b. Story-arc and engagement audit. Measures what a single-segment writer
  // cannot see: does the plan rise from hook to payoff/cliffhanger, is every
  // curiosity gap closed, and does the finished script avoid stalls (silent
  // runs, choppy captions, quote stuffing, reset transitions)? Report-only:
  // warnings go to Step 4; no line is cut or rewritten here. Never fatal.
  let engagement: EngagementAuditReport | undefined;
  if (finalScenes.length > 0) {
    try {
      engagement = auditEngagement({
        segments: editorResult?.segments,
        scenes: finalScenes.map((scene) => ({ narration: scene.narration || '' }))
      });
      for (const warning of engagement.warnings) scriptWarnings.push(warning);
      console.log(
        `[RecapScript] Engagement: ${engagement.status} — ${engagement.segments} segment(s), ` +
        `jobs ${engagement.jobSequence.join(' > ') || 'none'}, ` +
        `${engagement.danglingQuestions} dangling question(s), ` +
        `${engagement.silentPercent}% silent scenes, ${engagement.shortSentencePercent}% short sentences, ` +
        `${engagement.heavyQuoteSegments} quote-heavy paragraph(s), ${engagement.resetOpeners} reset opener(s).`
      );
    } catch (err: any) {
      console.warn('[RecapScript] Engagement audit failed (non-fatal):', err?.message || err);
    }
  }

  // 4e3. Quality benchmark. The same finished artifacts (grounding, coverage,
  // pacing, character flags) already answer most quality questions, so score the
  // chapter on the eight benchmark dimensions. It is deterministic and cheap;
  // the per-chapter number is what makes a five-chapter comparison possible.
  // Non-fatal and never edits the script.
  let benchmark: ScriptBenchmarkReport | undefined;
  if (finalScenes.length > 0) {
    try {
      benchmark = scoreScript({
        genre: storyTone && storyTone !== 'auto' ? storyTone : undefined,
        scenes: finalScenes.map((scene) => ({
          panelIndex: scene.panelIndex,
          narration: scene.narration || '',
          visualDescription: scene.visualDescription,
          ocrText: scene.ocrText,
          characters: scene.characters
        })),
        reconstruction: storyReconstruction,
        storyBeats,
        verification,
        beatCoverage,
        characterReferenceReport,
        pacing,
        coverage: {
          panels: totalSceneCount,
          budgetTarget: budget.targetCount,
          scriptWarnings
        }
      });
      const weakest = (Object.entries(benchmark.scores) as Array<[string, { score: number }]>)
        .sort((a, b) => a[1].score - b[1].score)
        .slice(0, 2)
        .map(([name, score]) => `${name} ${score.score}`)
        .join(', ');
      console.log(
        `[RecapScript] Benchmark: ${benchmark.overall}/100 (${benchmark.grade}) — ` +
        `weakest: ${weakest}.`
      );
      if (benchmark.overall < 70) {
        scriptWarnings.push(
          `Quality benchmark: ${benchmark.overall}/100 (${benchmark.grade}); weakest ${weakest}. ` +
          `See the per-dimension report before voicing.`
        );
      }
    } catch (err: any) {
      console.warn('[RecapScript] Benchmark failed (non-fatal):', err?.message || err);
    }
  }

  // 4f. Optional critic. Off by default because it costs a provider call; set
  // ENABLE_SCRIPT_CRITIC=1 to add it after the deterministic pass. It reads the
  // finished narration against the same timeline and only produces warnings.
  let critique: CritiqueResult | undefined;
  if (isScriptCriticEnabled() && chat && finalScenes.length > 0) {
    try {
      const foundByPanel = new Map(kept.map((item) => [item.panelIndex, item.found]));
      // Evaluation is a reasoning pass; do not reuse the narration route.
      const criticChat = buildLlmChatFn(userGeminiKey, userOpenRouterKey, { stage: 'critic' }) || chat;
      critique = (await critiqueScript(criticChat, {
        scenes: finalScenes.map((scene) => {
          const found = foundByPanel.get(scene.panelIndex);
          return {
            panelIndex: scene.panelIndex,
            narration: scene.narration,
            visualDescription: found?.visualDescription || '',
            ocrText: found?.ocrText || ''
          };
        }),
        reconstruction: storyReconstruction,
        seriesTitle: chapterStoryArc?.seriesTitle || seriesTitle,
        chapterTitle: seriesTitle || chapterStoryArc?.seriesTitle
      })) || undefined;
      if (critique) {
        for (const warning of renderCritiqueWarnings(critique)) scriptWarnings.push(warning);
        console.log(
          `[RecapScript] Critic: ${critique.findings.length} finding(s) ` +
          `(${critique.findings.filter((f) => f.severity === 'high').length} high).`
        );
      }
    } catch (err: any) {
      console.warn('[RecapScript] Script critic failed (non-fatal):', err?.message || err);
    }
  }

  // 4g. Last gate. The grounding repair and the critic run after the safety net
  // and can put a fragment or a quoted bubble back on the voice track: a repair
  // proposal may answer a flagged sentence with the panel's lettering
  // ("EIGHTEEN YEARS FOR THIS SYSTEM, HOW COULD I WASTE SUCH A GREAT
  // OPPORTUNITY TO GET STRONGER!") or with a clipped phrase ("Then holds up a
  // glowing rectangle."). The net already judged the writer's own lines; this
  // applies the same grammar and shout tests to whatever replaced them, so a
  // post-net rewrite can never ship a broken line. The chapter's printed setup
  // stays voiced in its cleaned sentence case.
  //
  // A repair can also smuggle a name the cast does not own: one live run shipped
  // "for freshman students like Tang Zhou" after a repair rewrote the sentence,
  // because the name audit had already run. The audit is repeated here, and a
  // bracketed alias ("the blond figure (the blonde student)") is unwrapped.
  let postGateSilenced = 0;
  let postGateRenamed = 0;
  const finalSuspects = findRepeatedUnknownNames(
    finalScenes.map((scene) => scene.narration || ''),
    scriptCastNames
  );
  for (const scene of finalScenes) {
    let text = (scene.narration || '').trim();
    if (!text) continue;
    if (isPrintedSetupLine(text)) {
      // A setup card is voiced, but a line that says "an exposition introduces
      // the invasion" is the script talking about itself, not the chapter's own
      // narrator. The setup exemption must not launder that analysis voice.
      // The same goes for a printed instruction: a quest line can carry enough
      // world words to read as a setup caption ("Fight against malicious ghosts
      // and monsters on blue star…"), but nobody in the story says it. A
      // garbled OCR line in setup clothing is not the page's narrator either.
      if (
        detectAnalysisVoice(text) ||
        isInstructionLine(text) ||
        hasGarbledOcrToken(text) ||
        isGenericReportLine(text)
      ) {
        scene.narration = '';
        postGateSilenced += 1;
        continue;
      }
      const cleaned = printedSetupText(text);
      if (cleaned && hasGarbledOcrToken(cleaned)) {
        scene.narration = '';
        postGateSilenced += 1;
        continue;
      }
      if (cleaned && !isBrokenNarration(cleaned)) scene.narration = cleaned;
      continue;
    }
    // Lines voiced from the page's own printed text are exempt from the raw
    // dialogue-copy test (they intentionally quote the page's line in cleaned
    // sentence case); they are still rejected when the lettering is garbled.
    const scenePrintedVoice = printedVoicePanels.has(scene.panelIndex);
    const repaired = repairParentheticalAlias(text);
    if (repaired && repaired !== text) {
      scene.narration = repaired;
      text = repaired;
    }
    const audit = auditNarrationNames(text, scriptCastNames, leadReference, finalSuspects);
    if (audit.warnings.length > 0) {
      scene.narration = audit.narration;
      text = audit.narration.trim();
      postGateRenamed += 1;
      for (const warning of audit.warnings) {
        scriptWarnings.push(`Final name audit: ${warning}`);
      }
    }
    // A line can carry two sentences, and the second is where a clipped caption
    // hides ("The figure is blown backward… Catching an arm with a bare hand
    // upright torso."). Each sentence is judged on its own and a broken one is
    // dropped, so the good half of the line is still narrated.
    //
    // A line voiced from the page's printed text is one utterance: splitting a
    // quoted bubble on its internal "!" / "?" would tear the closing quote into
    // a fragment and misread "Kill it!" as an instruction. Judge it as a whole.
    const sentences = scenePrintedVoice ? [text] : splitNarrationSentences(text);
    const keptSentences = sentences.filter(
      (sentence) =>
        !(
          isShoutedTranscript(sentence) ||
          detectAnalysisVoice(sentence) ||
          isInstructionLine(sentence) ||
          hasRawLaughter(sentence) ||
          hasGarbledOcrToken(sentence) ||
          isGenericReportLine(sentence) ||
          (!scenePrintedVoice &&
            (isBrokenNarration(sentence) ||
              isNarrationFragment(sentence) ||
              hasRawDialogueCopy(sentence))) ||
          findPlaceholderReference(sentence) !== null ||
          findVagueNarration(sentence) !== null ||
          detectGrammarIssue(sentence)
        )
    );
    if (keptSentences.length === 0) {
      scene.narration = '';
      postGateSilenced += 1;
      continue;
    }
    if (keptSentences.length < sentences.length) {
      text = keptSentences.join(' ');
      scene.narration = text;
    }
    if (
      isShoutedTranscript(text) ||
      isBrokenNarration(text) ||
      isNarrationFragment(text) ||
      detectAnalysisVoice(text) ||
      isInstructionLine(text) ||
      hasRawLaughter(text) ||
      hasGarbledOcrToken(text) ||
      isGenericReportLine(text) ||
      (!scenePrintedVoice && hasRawDialogueCopy(text)) ||
      findPlaceholderReference(text) !== null ||
      findVagueNarration(text) !== null ||
      detectGrammarIssue(text)
    ) {
      scene.narration = '';
      postGateSilenced += 1;
    }
  }
  // A recap says each turn once. The writer sometimes voices one splash through
  // two scenes: the chapter's printed setup ("Malicious ghosts invade the world
  // and humanity enters the mythical era.") lands on the world card, and the
  // same sentence comes back two frames later as a rewrite. Hearing it twice
  // reads as a stutter, so the later line is held silent. Uses the shared
  // near-duplicate check over the previous five scenes, so only a reworded
  // repeat of one beat is dropped; a new development that merely shares the
  // cast's names is kept.
  let postGateDeduped = 0;
  for (let i = 1; i < finalScenes.length; i++) {
    const text = (finalScenes[i].narration || '').trim();
    if (!text) continue;
    const duplicate = findNearDuplicateNarration(
      text,
      finalScenes.slice(0, i).map((scene) => scene.narration || ''),
      5
    );
    if (duplicate) {
      finalScenes[i].narration = '';
      postGateDeduped += 1;
    }
  }
  if (postGateDeduped > 0) {
    console.log(`[RecapScript] Held ${postGateDeduped} repeated line(s) silent.`);
  }
  if (postGateSilenced > 0) {
    scriptWarnings.push(
      `Held ${postGateSilenced} scene(s) silent after the repair pass turned them back into fragments or quoted lettering.`
    );
    console.log(`[RecapScript] Last gate silenced ${postGateSilenced} post-repair line(s).`);
  }
  if (postGateRenamed > 0) {
    console.log(`[RecapScript] Last gate re-audited ${postGateRenamed} post-repair line(s).`);
  }

  const coverage: ScriptCoverage = {
    panels: totalSceneCount,
    scenes: finalScenes.length,
    dropped: droppedPanels,
    identityWarnings: Array.from(new Set(identityWarnings)),
    budgetTarget: budget.targetCount,
    budgetDropped: budget.dropped.length,
    toneApplied: storyTone && storyTone !== 'auto' ? storyTone : 'auto',
    scriptWarnings: Array.from(new Set(scriptWarnings)),
    characterBible: characterBible ? summarizeCharacterBible(characterBible) : undefined
  };

  console.log(
    `[RecapScript] ${totalSceneCount} panels -> ${finalScenes.length} scenes, ` +
    `${droppedPanels.length} dropped (${droppedPanels.slice(0, 4).map(d => `#${d.panelIndex + 1}: ${d.reason}`).join('; ') || 'none'}). ` +
    `Budget target ${budget.targetCount}.` +
    (coverage.identityWarnings?.length ? ` Identity warnings: ${coverage.identityWarnings.length}.` : '') +
    (scriptWarnings.length ? ` Script warnings: ${scriptWarnings.length}.` : '')
  );

  return {
    seriesTitle: chapterStoryArc?.seriesTitle || seriesTitle || 'Comic Recap',
    hook: pickRecapHook(finalScenes, chapterStoryArc?.synopsis),
    scenes: finalScenes,
    purgedSceneIndices,
    coverage,
    characterRegistry,
    storyMemory,
    characterReferenceReport,
    seriesKey,
    storyReconstruction,
    claimConfirmation,
    characterBible,
    storyBeats,
    verification,
    repair,
    beatCoverage,
    pacing,
    benchmark,
    critique,
    providerUsed: extractedScenes.length > 0 ? 'Storyboard Vision + Memory Engine' : 'Chapter Story Arc Engine',
    modelUsed: 'Gemini 2.5 Flash Multimodal Vision'
  };
}
// ============================================================================
// Helper functions for script generation
// ============================================================================

/**
 * Normalize and validate scenes array, ensuring all required fields
 */
function normalizeScenes(
  scenes: any[],
  panelCount: number,
  chapterStoryArc?: ChapterStoryArc,
  seriesTitle?: string,
  panels?: PanelInput[]
): any[] {
  const result: any[] = [];
  for (let i = 0; i < scenes.length; i++) {
    const s = scenes[i];
    if (!s || typeof s.narration !== 'string' || s.narration.trim().length === 0) continue;
    const panelIndex = typeof s.panelIndex === 'number' ? s.panelIndex : i;
    result.push({
      panelIndex,
      narration: s.narration.trim(),
      estimatedSeconds: typeof s.estimatedSeconds === 'number' ? s.estimatedSeconds : (s.narration.trim().length > 0 ? 3.5 : 1.8),
      cameraMotion: s.cameraMotion || 'zoom-in',
      transition: s.transition || 'hard-cut',
      sfx: s.sfx || 'none',
      intensity: s.intensity || 'medium'
    });
  }
  return result;
}

/**
 * Fallback script generator when all AI providers fail
 */
export function generateFallbackRecapScript(
  panelCount: number,
  seriesTitle?: string,
  chapterStoryArc?: ChapterStoryArc,
  panels?: PanelInput[]
): ScriptGenerationResult {
  const scenes: any[] = [];
  for (let i = 0; i < panelCount; i++) {
    scenes.push({
      panelIndex: i,
      narration: `Scene ${i + 1}: The story continues with intense action and dramatic developments.`,
      estimatedSeconds: 3.5,
      cameraMotion: 'zoom-in',
      transition: 'hard-cut',
      sfx: 'none',
      intensity: 'medium'
    });
  }
  return {
    seriesTitle: chapterStoryArc?.seriesTitle || seriesTitle || 'Manhwa Recap',
    hook: 'An epic confrontation unfolds as powers awaken...',
    scenes,
    purgedSceneIndices: [],
    coverage: { panels: panelCount, scenes: panelCount, dropped: [], identityWarnings: [], scriptWarnings: [] },
    providerUsed: 'Fallback Generator',
    modelUsed: 'fallback'
  };
}

/**
 * Token overlap between two narration lines. 0 = unrelated, 1 = identical.
 * Used only to spot a re-worded repeat of the same beat, never to merge panels.
 */
function narrationJaccard(a: string, b: string): number {
  const sa = new Set(a.toLowerCase().match(/\b\w+\b/g) || []);
  const sb = new Set(b.toLowerCase().match(/\b\w+\b/g) || []);
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * Deterministic pick from array based on index and total
 */
function hashPick<T>(arr: T[], index: number, total: number): T {
  return arr[(index * 1315423911 + total * 2654435761) % arr.length];
}

/**
 * Generate dynamic panel narration based on visual and OCR data
 */
function generateDynamicPanelNarration(
  panel: PanelInput,
  index: number,
  seriesTitle: string
): string {
  const ocr = panel.ocrText ? sanitizeOcrText(panel.ocrText).replace(/\s+/g, ' ').trim() : '';
  const vis = (panel.visualDescription || '').replace(/\s+/g, ' ').trim();
  const chars = (panel.characters || []).join(', ');

  // Dialogue is the strongest evidence the fallback has: it is a spoken beat,
  // not a reading of the artwork.
  if (ocr && !isScanlationOrPromoText(ocr)) {
    return chars ? `${chars} says: ${ocr}` : ocr;
  }

  // A staging note ("a dialogue box floats over a dark background") is not
  // narration. Use the visual only when it describes a concrete beat, and hold
  // the frame silently otherwise instead of describing the screenshot.
  if (vis && !isDescriptiveLine(vis)) {
    return chars ? `${chars} ${vis}` : vis;
  }

  return '';
}

/**
 * Build window prompt for batched script generation
 */
interface WindowCandidate {
  panelIndex: number;
  narration: string;
  found: any;
  beat: any;
}

function buildWindowPrompt(params: {
  windowIndex: number;
  totalWindows: number;
  candidates: WindowCandidate[];
  castPromptBlock: string;
  protagonistHandles: string[];
  characterHandles: Map<string, string>;
  toneDirective: string;
  chapterPayoff: string;
  windowSummary: string;
  contextLines: string;
}): string {
  const { windowIndex, totalWindows, candidates, castPromptBlock, protagonistHandles, characterHandles, toneDirective, windowSummary, contextLines } = params;

  const sideHandles = Array.from(characterHandles.entries())
    .map(([name, handle]) => `${name} -> ${handle}`)
    .join('\n');

  const panelDescriptions = candidates.map((c, i) =>
    `Panel ${c.panelIndex} (scene ${i + 1}):\n` +
    `  Visual: ${c.found.visualDescription || 'none'}\n` +
    `  OCR: ${c.found.ocrText || 'none'}\n` +
    `  Characters: ${(c.found.characters || []).join(', ') || 'none'}\n` +
    `  Current: ${c.narration}`
  ).join('\n\n');

  return `You are the recap scriptwriter for a top-tier YouTube manga channel.
Continue the recap from the hook and previous scenes.

HOOK (already written): [previous scenes covered]
STORY SO FAR: ${windowSummary}
PREVIOUS LINES: ${contextLines || 'none'}

CAST (ground truth — use these handles exactly):
${castPromptBlock}
PROTAGONIST HANDLES: ${protagonistHandles.join(', ')}
SIDE CHARACTER HANDLES:
${sideHandles || 'none'}

TONE: ${toneDirective}

RULES:
- One narration line per panel. 15-18 words is the sweet spot, hard cap 20.
- State a decision, consequence, turn, or threat. Never a pose, expression, or artwork description.
- Never use: "stands", "stares", "surveys", "we see", "reveal", "revealing", "expression", "internal state", "emphasizing", "highlighting", "symbolizing".
- Protagonist = "${protagonistHandles[0]}". Full name on first appearance, short name when the subject changes or two same-gender people share a scene, "he" in between. Never "our boy", "bro" or "my guy".
- Side characters: ONE stable handle each (from the list above). Never "bro" for side characters.
- Texture, not jokes. One deadpan observation every 2-3 scenes max.
- Continue naturally from PREVIOUS LINES. No repeated subjects ("Our boy... Our boy..." -> "He...").
- Never write "But it started with this." or any other meta bridge.
- COMPLETE SENTENCES ONLY: complete, grammatical English; no fragments, dangling clauses, clipped captions or dropped subjects. Never open with an unexplained "Then", "And", "So" or "When"; a connector must join a full clause that follows from the previous line.
- IDENTITY LOCK: use the exact cast names/handles. Never write "the figure", "the person", "the one in ...", "the protagonist" or "the lead" as a stand-in. Never merge or swap two people; check who acts, speaks and reacts.
- NO REPEATS: compare with the previous five scenes in PREVIOUS LINES. Never repeat the same action or emotional reaction; narrate the continuous action and the new development.
- VISUAL ACCURACY: only actions supported by the panel's Visual, OCR, Characters and Action. Never invent physical actions, dialogue, emotion or relationships. A camera transition (zoom, cut, angle change, repeated pose) is not a scene event; stay with what is certain when the visual is unclear.
- NATURAL VOICE: consistent third-person present-tense recap; no raw laughter ("hahaha"), subtitle or transcript fragments, transcription noise, or exaggerated drama.
- Read your lines consecutively before returning; fix any name inconsistency, repetition, fragment, abrupt transition or unnatural expression.

WRITE ${candidates.length} LINES for these panels:

${panelDescriptions}

Return STRICTLY JSON:
{
  "narrations": ["line 1", "line 2", ...],
  "updatedSummary": "2-sentence summary of what happened in this window"
}`;
}

/**
 * Parse window response from AI
 */
function parseWindowResponse(response: string, candidates: WindowCandidate[]): { narrations: string[]; updatedSummary: string } {
  try {
    const json = JSON.parse(response);
    const narrations = Array.isArray(json.narrations) ? json.narrations : [];
    const updatedSummary = typeof json.updatedSummary === 'string' ? json.updatedSummary : '';
    while (narrations.length < candidates.length) narrations.push('');
    return { narrations: narrations.slice(0, candidates.length), updatedSummary };
  } catch {
    return { narrations: Array(candidates.length).fill(''), updatedSummary: '' };
  }
}

/**
 * Update running story summary
 */
async function updateRunningSummary(
  currentSummary: string,
  newNarrations: string[],
  _chapterPayoff: string,
  chat: any
): Promise<string> {
  try {
    const prompt = `Current story summary: ${currentSummary}
New scenes: ${newNarrations.join(' | ')}

Update the summary in 2 sentences max. Focus on: what changed, where the protagonist stands, what the immediate threat is.`;
    const response = await chat(prompt, { temperature: 0.2, maxTokens: 100 });
    const updated = response.trim().replace(/^["']|["']$/g, '');
    return updated || currentSummary;
  } catch {
    return currentSummary;
  }
}

/**
 * Build consistency prompt for script cleanup
 */
function buildConsistencyPrompt(params: {
  narrations: string[];
  castPromptBlock: string;
  protagonistHandles: string[];
  characterHandles: Map<string, string>;
  chapterPayoff: string;
}): string {
  const { narrations, castPromptBlock, protagonistHandles, characterHandles } = params;

  const sideHandles = Array.from(characterHandles.entries())
    .map(([name, handle]) => `${name} -> ${handle}`)
    .join('\n');

  const fullScript = narrations.map((n, i) => `${i + 1}. ${n}`).join('\n');

  return `You are the script editor for a YouTube manga recap. Fix consistency issues in the final script.

CAST:
${castPromptBlock}
PROTAGONIST HANDLES: ${protagonistHandles.join(', ')}
SIDE HANDLES:
${sideHandles || 'none'}

FULL SCRIPT:
${fullScript}

FIX THESE ISSUES ONLY (do not rewrite style):
1. Handle drift: same person called different labels -> use ONE handle from the cast list
2. Repeated info: same fact stated 2+ times -> keep first, cut rest
3. Subject repetition: "Our boy... Our boy..." -> "He..." for consecutive scenes
4. Protagonist name before page reveal -> replace with handle
5. Side character called "bro" -> replace with their handle
6. "The our boy" / "The the bully" article doubles -> clean to "Our boy" / "The bully"
7. Fragment, dangling clause or unexplained "Then/And/So/When" opener -> rewrite as a complete grammatical sentence with punctuation and capitalization fixed
8. Placeholder reference ("the figure", "the person", "the one in ...", "the protagonist") -> use the established name or stable cast handle; never merge or swap two people
9. Same action or emotional reaction repeated within the previous five scenes -> keep the first telling, make the later line state only the new development (or leave it silent if it adds nothing)
10. Invented physical action, dialogue, emotion or a camera transition narrated as a story event -> replace with what the panel evidence supports
11. Raw laughter, subtitle/transcript fragments or transcription noise -> convert to clean third-person narration
12. Missing punctuation or capitalization, or broken grammar -> fix while keeping the sentence complete and natural

Return STRICTLY JSON:
{
  "narrations": ["fixed line 1", "fixed line 2", ...]
}`;
}

/**
 * Parse consistency response
 */
function parseConsistencyResponse(response: string, candidates: WindowCandidate[]): { narrations: string[] } {
  try {
    const json = JSON.parse(response);
    const narrations = Array.isArray(json.narrations) ? json.narrations : [];
    while (narrations.length < candidates.length) narrations.push('');
    return { narrations: narrations.slice(0, candidates.length) };
  } catch {
    return { narrations: Array(candidates.length).fill('') };
  }
}

/**
 * Generate YouTube packaging (viral titles, description, tags, thumbnail text).
 *
 * Grounded in the chapter's own script timeline: titles/description are written
 * from the real narration, timestamps only come from the real timeline, and the
 * non-AI fallback is built from the real series/chapter/script instead of an
 * unrelated stock story. Output is validated/normalized by `normalizePackaging`.
 */
export interface PackagingOptions {
  chapterTitle?: string;
  timeline?: PackagingTimelinePoint[];
  durationSeconds?: number;
  /** Titles from a previous run to avoid when regenerating. */
  avoidTitles?: string[];
}

export async function generateYouTubePackaging(
  seriesTitle: string,
  scenesSummary: string,
  userOpenRouterKey?: string,
  opts: PackagingOptions = {}
): Promise<YouTubePackaging> {
  const input: PackagingInput = {
    seriesTitle,
    chapterTitle: opts.chapterTitle,
    scenesSummary,
    timeline: opts.timeline,
    durationSeconds: opts.durationSeconds,
    avoidTitles: opts.avoidTitles
  };
  const prompt = buildPackagingPrompt(input);

  const parsePackaging = (raw: string | null | undefined) => {
    if (!raw) return null;
    const clean = raw.replace(/```json/gi, '').replace(/```/g, '').trim();
    const match = clean.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return normalizePackaging(JSON.parse(match[0]), input);
    } catch {
      return null;
    }
  };

  // Every provider is tried in `RECAP_PROVIDER_ORDER` (OpenRouter first by
  // default). A provider that is unconfigured or fails falls through to the
  // next one, and the hardcoded defaults are only used when all of them fail.
  const openRouterChat = buildOpenRouterChatFn(userOpenRouterKey);
  for (const provider of providerOrder()) {
    if (provider === 'openrouter') {
      if (!openRouterChat) continue;
      try {
        const content = await openRouterChat([
          { role: 'user', content: prompt + '\n\nRespond strictly with valid JSON.' }
        ]);
        const parsed = parsePackaging(content);
        if (parsed) return parsed;
      } catch (err) {
        console.warn('OpenRouter packaging notice, trying next:', err);
      }
      continue;
    }

    if (provider === 'gemini') {
      if (!process.env.GEMINI_API_KEY) continue;
      try {
        const { GoogleGenAI } = await import('@google/genai');
        const ai = new GoogleGenAI({
          apiKey: process.env.GEMINI_API_KEY,
          httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
        });
        for (const model of GEMINI_MODELS) {
          if (!isModelAvailable(model)) continue;
          try {
            const res = await ai.models.generateContent({
              model,
              contents: prompt,
              config: { responseMimeType: 'application/json' }
            });
            const parsed = parsePackaging(res.text);
            if (parsed) return parsed;
          } catch (err) {
            checkAndTripGemini(err as any, model);
            console.warn(`Gemini packaging notice with ${model}, trying next:`, err);
          }
        }
      } catch (err) {
        console.warn('Gemini packaging unavailable, trying next:', err);
      }
      continue;
    }

    if (provider === 'nvidia') {
      const nvidiaKey = process.env.RECAP_NVIDIA_KEY || DEFAULT_NVIDIA_KEY;
      if (!nvidiaKey) continue;
      try {
        const result = await callNVIDIAChat(
          [{ role: 'user', content: prompt + '\n\nRespond strictly with valid JSON.' }],
          nvidiaKey
        );
        const parsed = parsePackaging(result?.content);
        if (parsed) return parsed;
      } catch (err) {
        console.warn('NVIDIA packaging notice, trying next:', err);
      }
    }
  }

  // Every AI provider failed: build packaging from the real series, chapter,
  // script and timeline. Never return an unrelated stock story.
  console.warn('Packaging: all AI providers failed; using grounded fallback packaging.');
  return buildFallbackPackaging(input);
}
