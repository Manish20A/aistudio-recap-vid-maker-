/**
 * Stage model-routing harness.
 *
 * Proves the Phase 4 model split without a provider call:
 *   1. planning stages prefer the reasoning-first list,
 *   2. narration and repair keep the script list,
 *   3. an unset stage keeps the caller's base lists,
 *   4. global and stage-specific environment overrides win in that order,
 *   5. blank or duplicate slugs never reach a provider,
 *   6. the log line names the stage and the first model per provider.
 *
 * Run with: npx tsx verify_model_routing.ts  (or npm run verify:routing)
 */
import { PLANNER_MODELS, SCRIPT_MODELS, buildOpenRouterChatFn, resetOpenRouterPool } from './src/server/openRouterPool.js';
import { providerOrder, buildLlmChatFn, resetProviderHealth, type LlmProviderName } from './src/server/geminiService.js';
import {
  describeModelRoute,
  isLlmStage,
  parseModelList,
  routeModels,
  type LlmStage,
  type StageModelDefaults
} from './src/server/modelRouting.js';

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` -> got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`}`);
};

const GEMINI = ['gemini-a', 'gemini-b'];
const NVIDIA = ['nvidia-a', 'nvidia-b'];
// The app passes the script list as its base, matching the pre-split pool.
const OPENROUTER = SCRIPT_MODELS;
const defaults: StageModelDefaults = {
  gemini: GEMINI,
  nvidia: NVIDIA,
  openrouter: OPENROUTER
};

// --- 1. Parsing and stage guards ---------------------------------------------
console.log('\n# Parsing');

check('comma list is parsed', parseModelList('a, b ,c'), ['a', 'b', 'c']);
check('newlines and semicolons are parsed', parseModelList('a\nb;c'), ['a', 'b', 'c']);
check('duplicates are removed', parseModelList('a, b, a'), ['a', 'b']);
check('blank entries are dropped', parseModelList(' , a,, b , '), ['a', 'b']);
check('an empty value is empty', parseModelList(''), []);
check('undefined is empty', parseModelList(undefined), []);

check('a known stage is accepted', isLlmStage('critic'), true);
check('an unknown stage is rejected', isLlmStage('packaging'), false);
check('a non-string stage is rejected', isLlmStage(3), false);

// --- 2. Default stage routes -------------------------------------------------
console.log('\n# Defaults');

const plain = routeModels(undefined, defaults, {});
check('no stage keeps the base Gemini list', plain.gemini, GEMINI);
check('no stage keeps the base NVIDIA list', plain.nvidia, NVIDIA);
check('no stage keeps the base OpenRouter list', plain.openrouter, OPENROUTER);
check('no stage reports no environment override', plain.fromEnv, false);

const expectations: Array<[LlmStage, string[]]> = [
  ['reconstruction', PLANNER_MODELS],
  ['treatment', PLANNER_MODELS],
  ['critic', PLANNER_MODELS],
  ['narration', SCRIPT_MODELS],
  ['repair', SCRIPT_MODELS],
  ['vision', SCRIPT_MODELS]
];
for (const [stage, expected] of expectations) {
  const route = routeModels(stage, defaults, {});
  check(`${stage} uses its default OpenRouter list`, route.openrouter, expected);
  check(`${stage} keeps the base Gemini list`, route.gemini, GEMINI);
  check(`${stage} keeps the base NVIDIA list`, route.nvidia, NVIDIA);
  check(`${stage} reports its stage`, route.stage, stage);
}

check('planning does not use the script list', routeModels('critic', defaults, {}).openrouter === SCRIPT_MODELS, false);
check('narration does not use the planner list', routeModels('narration', defaults, {}).openrouter === PLANNER_MODELS, false);

const customBase = routeModels('narration', { ...defaults, openrouter: ['custom-a'] }, {});
check('a non-reasoning stage keeps a custom base list', customBase.openrouter, ['custom-a']);
const customPlannerBase = routeModels('critic', { ...defaults, openrouter: ['custom-a'] }, {});
check('a reasoning stage ignores a custom base list', customPlannerBase.openrouter, PLANNER_MODELS);

// --- 3. Environment overrides ------------------------------------------------
console.log('\n# Environment');

const globalGemini = routeModels('narration', defaults, {
  RECAP_GEMINI_MODELS: 'gemini-env-1, gemini-env-2'
});
check('a global Gemini override wins', globalGemini.gemini, ['gemini-env-1', 'gemini-env-2']);
check('the override is marked as environment', globalGemini.fromEnv, true);
check('the other providers keep their defaults', globalGemini.nvidia, NVIDIA);

const stageGemini = routeModels('critic', defaults, {
  RECAP_GEMINI_MODELS: 'gemini-global',
  RECAP_GEMINI_MODELS_CRITIC: 'gemini-critic'
});
check('a stage Gemini override beats the global one', stageGemini.gemini, ['gemini-critic']);
check('the global value does not leak into other stages', routeModels('narration', defaults, {
  RECAP_GEMINI_MODELS_CRITIC: 'gemini-critic'
}).gemini, GEMINI);

const stageNvidia = routeModels('reconstruction', defaults, {
  RECAP_NVIDIA_MODELS_RECONSTRUCTION: 'nvidia-reasoner'
});
check('a stage NVIDIA override wins', stageNvidia.nvidia, ['nvidia-reasoner']);
check('the stage NVIDIA override does not touch OpenRouter', stageNvidia.openrouter, PLANNER_MODELS);

const stageOpenRouter = routeModels('narration', defaults, {
  RECAP_OPENROUTER_MODELS_NARRATION: 'or-writer-a, or-writer-b'
});
check('a stage OpenRouter override wins', stageOpenRouter.openrouter, ['or-writer-a', 'or-writer-b']);

const blankOverride = routeModels('critic', defaults, {
  RECAP_GEMINI_MODELS_CRITIC: '   ',
  RECAP_GEMINI_MODELS: 'gemini-global'
});
check('a blank stage override falls through to the global one', blankOverride.gemini, ['gemini-global']);

const blankEverything = routeModels('critic', defaults, {
  RECAP_OPENROUTER_MODELS_CRITIC: ',,,'
});
check('a blank override falls through to the stage default', blankEverything.openrouter, PLANNER_MODELS);
check('blank overrides do not mark the route as environmental', blankEverything.fromEnv, false);

const mixed = routeModels('treatment', defaults, {
  RECAP_GEMINI_MODELS_TREATMENT: 'gemini-planner',
  RECAP_NVIDIA_MODELS: 'nvidia-global',
  RECAP_OPENROUTER_MODELS_TREATMENT: 'or-planner'
});
check('each provider resolves independently', mixed, {
  stage: 'treatment',
  gemini: ['gemini-planner'],
  nvidia: ['nvidia-global'],
  openrouter: ['or-planner'],
  fromEnv: true
});

// --- 4. Purity and logging ---------------------------------------------------
console.log('\n# Purity and logging');

const beforeGemini = [...defaults.gemini];
routeModels('narration', defaults, { RECAP_GEMINI_MODELS: 'mutated?' });
check('routing does not mutate the caller defaults', defaults.gemini, beforeGemini);

const described = describeModelRoute(routeModels('critic', defaults, {}));
check('the log line starts with the stage', described.startsWith('critic -> '), true);
check('the log line names the first OpenRouter planner model', described.includes(`openrouter:${PLANNER_MODELS[0]}`), true);
check('the free-only log omits Gemini', described.includes('gemini:'), false);
check('the free-only log omits NVIDIA', described.includes('nvidia:'), false);

// --- 5. Provider failover chain ----------------------------------------------
console.log('\n# Provider order');

const orderFor = (value: string | undefined): LlmProviderName[] => {
  const previous = process.env.RECAP_PROVIDER_ORDER;
  if (value === undefined) delete process.env.RECAP_PROVIDER_ORDER;
  else process.env.RECAP_PROVIDER_ORDER = value;
  const result = providerOrder();
  if (previous === undefined) delete process.env.RECAP_PROVIDER_ORDER;
  else process.env.RECAP_PROVIDER_ORDER = previous;
  return result;
};

check('provider order defaults to OpenRouter only', orderFor(undefined), ['openrouter']);
check('provider order honors the configured chain', orderFor('openrouter,gemini,nvidia'), ['openrouter', 'gemini', 'nvidia']);
check(
  'provider order normalizes separators, case, duplicates and unknown names',
  orderFor(' Gemini ; unknown, OPENROUTER, gemini, nvidia '),
  ['gemini', 'openrouter', 'nvidia']
);
check('provider order falls back when only unknown names are set', orderFor('ollama, local'), ['openrouter']);
check('blank provider order falls back to OpenRouter', orderFor('   '), ['openrouter']);

// --- 6. Transient OpenRouter 503 cooldown ------------------------------------
console.log('\n# Transient 503 cooldown');

const realFetch = globalThis.fetch;
const realNow = Date.now;
const keyNames = [
  'OPENROUTER_API_KEY',
  'RECAP_OPENROUTER_KEY',
  'OPENROUTER_API_KEY_2',
  'OPENROUTER_API_KEY_3',
  'OPENROUTER_API_KEY_4',
  'OPENROUTER_API_KEY_5'
];
const savedKeys = new Map<string, string | undefined>(keyNames.map((name) => [name, process.env[name]]));
try {
  for (const name of keyNames) delete process.env[name];
  resetOpenRouterPool();
  let clock = 2_000_000_000_000;
  Date.now = () => clock;
  const calls: string[] = [];
  (globalThis as any).fetch = async (_url: unknown, init: { body?: string }) => {
    const body = JSON.parse(String(init.body));
    calls.push(body.model);
    return new Response(JSON.stringify({ error: { message: 'busy' } }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' }
    });
  };
  const chat = buildOpenRouterChatFn('test-key', { models: ['model-a', 'model-b'], timeoutMs: 2_000 });
  check('503 harness builds a chat callback', !!chat, true);
  const first = await chat!([{ role: 'user', content: 'hi' }]);
  check('503 on every model returns null', first, null);
  check('503 tries the next free model instead of parking the chapter', calls, ['model-a', 'model-b']);
  const callsAfterFirst = calls.length;
  clock += 59_000;
  const during = await chat!([{ role: 'user', content: 'hi' }]);
  check('cooling models are skipped inside the short cooldown', [during, calls.length], [null, callsAfterFirst]);
  clock += 2_000;
  const after = await chat!([{ role: 'user', content: 'hi' }]);
  check('models retry after ~60s instead of 24h', [after, calls.length > callsAfterFirst], [null, true]);
} finally {
  Date.now = realNow;
  globalThis.fetch = realFetch;
  for (const [name, value] of savedKeys) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetOpenRouterPool();
}

// --- 6b. Provider breaker stops retry storms ---------------------------------
console.log('\n# Provider breaker');

const savedProviderEnv = new Map<string, string | undefined>(
  ['RECAP_PROVIDER_ORDER', 'RECAP_NVIDIA_KEY'].map((name) => [name, process.env[name]])
);
try {
  for (const name of keyNames) delete process.env[name];
  const okResponse = () => new Response(
    JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
  const busyResponse = () => new Response(
    JSON.stringify({ error: { message: 'busy' } }),
    { status: 503, headers: { 'Content-Type': 'application/json' } }
  );

  // (a) Two passes that really try models and get nothing back pause the pool.
  resetOpenRouterPool();
  let clock = 2_000_100_000_000;
  Date.now = () => clock;
  const poolCalls: string[] = [];
  let poolFail = true;
  (globalThis as any).fetch = async (_url: unknown, init: { body?: string }) => {
    const body = JSON.parse(String(init.body));
    poolCalls.push(body.model);
    return poolFail ? busyResponse() : okResponse();
  };
  const poolChat = buildOpenRouterChatFn('test-key', { models: ['model-a', 'model-b'], timeoutMs: 2_000 });
  const fail1 = await poolChat!([{ role: 'user', content: 'one' }]);
  check('first failed pass tries both models', [fail1, poolCalls.length], [null, 2]);
  clock += 61_000;
  const fail2 = await poolChat!([{ role: 'user', content: 'two' }]);
  check('second failed pass tries them again after cooldown', [fail2, poolCalls.length], [null, 4]);
  clock += 61_000; // models cooled down again, but the provider breaker is still on
  const paused = await poolChat!([{ role: 'user', content: 'three' }]);
  check('provider breaker skips the pool without new requests', [paused, poolCalls.length], [null, 4]);
  clock += 4 * 60_000; // past the 5-minute provider pause
  poolFail = false;
  const resumed = await poolChat!([{ role: 'user', content: 'four' }]);
  check('provider resumes when the pause expires', [resumed, poolCalls.length > 4], ['ok', true]);

  // (b) Concurrent calls spread across models instead of hammering the same one.
  resetOpenRouterPool();
  clock = 2_000_150_000_000;
  poolCalls.length = 0;
  poolFail = true;
  const concurrent = await Promise.all([
    poolChat!([{ role: 'user', content: 'a' }]),
    poolChat!([{ role: 'user', content: 'b' }])
  ]);
  check(
    'concurrent calls claim different models once each',
    [concurrent, [...poolCalls].sort()],
    [[null, null], ['model-a', 'model-b']]
  );

  // (c) Provider health is shared across stage closures built by buildLlmChatFn.
  resetOpenRouterPool();
  resetProviderHealth();
  process.env.RECAP_PROVIDER_ORDER = 'openrouter,nvidia';
  process.env.RECAP_NVIDIA_KEY = 'test-nvidia-key';
  clock = 2_000_200_000_000;
  const stageCalls: string[] = [];
  (globalThis as any).fetch = async (_url: unknown, init: { body?: string }) => {
    const body = JSON.parse(String(init.body));
    stageCalls.push(body.model);
    return busyResponse();
  };
  const narrationChat = buildLlmChatFn(undefined, 'test-or-key', { stage: 'narration' });
  const treatmentChat = buildLlmChatFn(undefined, 'test-or-key', { stage: 'treatment' });
  const repairChat = buildLlmChatFn(undefined, 'test-or-key', { stage: 'repair' });
  const stageFail1 = await narrationChat!([{ role: 'user', content: 'one' }]);
  check('first stage pass fails over through the chain', [stageFail1, stageCalls.length > 0], [null, true]);
  const callsAfterFirstStage = stageCalls.length;
  const stageFail2 = await treatmentChat!([{ role: 'user', content: 'two' }]);
  check('second stage pass returns null quickly', stageFail2, null);
  const callsAfterSecondStage = stageCalls.length;
  const stageSkipped = await repairChat!([{ role: 'user', content: 'three' }]);
  check(
    'a fresh stage closure skips parked providers with zero requests',
    [stageSkipped, stageCalls.length],
    [null, callsAfterSecondStage]
  );
  check('the earlier failed pass did make requests', callsAfterSecondStage >= callsAfterFirstStage, true);
  clock += 5 * 60_000 + 1;
  await repairChat!([{ role: 'user', content: 'four' }]);
  check('parked providers are tried again after the pause', stageCalls.length > callsAfterSecondStage, true);
} finally {
  Date.now = realNow;
  globalThis.fetch = realFetch;
  for (const [name, value] of savedKeys) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const [name, value] of savedProviderEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetOpenRouterPool();
  resetProviderHealth();
}

// --- 7. Summary --------------------------------------------------------------
console.log('');
if (failures > 0) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All model-routing checks passed.');
