/**
 * Stage-specific model routing.
 *
 * The pipeline used one chat chain for every text pass, so the reasoning-heavy
 * planner and the narration writer competed for the same model list. This
 * module gives each stage its own ordered model list while keeping the provider
 * chain (and its failover) unchanged:
 *
 *   reconstruction / treatment / critic - reasoning-first models
 *   narration / repair                  - the proven script writer models
 *   vision                              - the vision endpoint chosen elsewhere
 *
 * Resolution order for each stage and provider:
 *   1. `RECAP_<PROVIDER>_MODELS_<STAGE>` (most specific)
 *   2. `RECAP_<PROVIDER>_MODELS` (global override)
 *   3. the stage default (planner vs script list) or the caller's base list
 *
 * Everything is optional; with no environment set the only difference from the
 * pre-split pipeline is that planning and evaluation passes prefer the
 * reasoning-first OpenRouter list, while narration keeps the script list.
 */
import { PLANNER_MODELS, SCRIPT_MODELS } from './openRouterPool.js';

export type LlmStage =
  | 'vision'
  | 'reconstruction'
  | 'treatment'
  | 'narration'
  | 'critic'
  | 'repair';

export interface StageModelDefaults {
  gemini: string[];
  nvidia: string[];
  openrouter: string[];
}

export interface StageModelRoute {
  /** Undefined when the caller did not ask for a stage. */
  stage?: LlmStage;
  gemini: string[];
  nvidia: string[];
  openrouter: string[];
  /** True when any list came from the environment. */
  fromEnv: boolean;
}

const STAGES: LlmStage[] = [
  'vision',
  'reconstruction',
  'treatment',
  'narration',
  'critic',
  'repair'
];

/**
 * Stages that need to reason about the whole chapter prefer the planner list.
 * Narration and repairs stay on the script list that already writes full
 * sentences. Repair deliberately keeps the pre-split list: a tiny model is a
 * poor default for a sentence-level rewrite, even if one is available.
 */
const REASONING_STAGES = new Set<LlmStage>(['reconstruction', 'treatment', 'critic']);

export function isLlmStage(value: unknown): value is LlmStage {
  return typeof value === 'string' && (STAGES as string[]).includes(value);
}

/** Split a comma/newline list without empty or duplicate slugs. */
export function parseModelList(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const model = part.trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    out.push(model);
  }
  return out;
}

function envKey(provider: 'gemini' | 'nvidia' | 'openrouter', stage?: LlmStage): string {
  const suffix = stage ? `_${stage.toUpperCase()}` : '';
  return `RECAP_${provider.toUpperCase()}_MODELS${suffix}`;
}

function resolveList(
  provider: 'gemini' | 'nvidia' | 'openrouter',
  stage: LlmStage | undefined,
  fallback: string[],
  env: Record<string, string | undefined>
): { models: string[]; fromEnv: boolean } {
  const stageList = stage ? parseModelList(env[envKey(provider, stage)]) : [];
  if (stageList.length > 0) return { models: stageList, fromEnv: true };

  const globalList = parseModelList(env[envKey(provider)]);
  if (globalList.length > 0) return { models: globalList, fromEnv: true };

  return { models: fallback, fromEnv: false };
}

/**
 * Resolve the ordered model lists for a stage.
 *
 * `defaults` are the provider lists the caller already has (the Gemini and
 * NVIDIA constants); the OpenRouter default is chosen by stage unless the
 * caller passed an explicit list.
 */
export function routeModels(
  stage: LlmStage | undefined,
  defaults: StageModelDefaults,
  env: Record<string, string | undefined> = process.env
): StageModelRoute {
  const reasoning = stage ? REASONING_STAGES.has(stage) : false;
  const openRouterDefault = reasoning ? PLANNER_MODELS : (defaults.openrouter.length > 0 ? defaults.openrouter : SCRIPT_MODELS);

  const gemini = resolveList('gemini', stage, defaults.gemini, env);
  const nvidia = resolveList('nvidia', stage, defaults.nvidia, env);
  const openrouter = resolveList('openrouter', stage, openRouterDefault, env);

  return {
    stage,
    gemini: gemini.models,
    nvidia: nvidia.models,
    openrouter: openrouter.models,
    fromEnv: gemini.fromEnv || nvidia.fromEnv || openrouter.fromEnv
  };
}

/**
 * One log line that names the stage and the first model on each provider.
 * Printing every slug on every call made the log unreadable.
 */
export function describeModelRoute(route: StageModelRoute): string {
  const first = (models: string[]) => models[0] || 'none';
  return `${route.stage || 'default'} -> openrouter:${first(route.openrouter)}`;
}
