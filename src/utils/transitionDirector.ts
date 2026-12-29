import type { SceneTransition, SfxType } from '../types/recap';

/**
 * Smart scene-transition direction.
 *
 * Pure, dependency-free module shared by the renderer, the browser preview,
 * camera-motion detection, Agent Mode finalisation, the Gemini/local script
 * paths and the Studio UI. It classifies each scene's story beat (narration +
 * visual/OCR metadata + panel shape + continuity) and picks a tasteful
 * transition while strictly avoiding repetition:
 *
 *   - the same transition never lands on two consecutive scenes, except
 *     `cross-fade` which may repeat once (max 2 in a row) inside a calm beat;
 *   - any transition appears at most twice in any sliding 10-scene window;
 *   - ties are broken deterministically so previews, exports and agent runs
 *     produce the same edit every time.
 */

export type ConcreteTransition = Exclude<SceneTransition, 'auto'>;

export const ALL_TRANSITIONS: ConcreteTransition[] = [
  'cross-fade',
  'hard-cut',
  'flash-cut',
  'dip-to-black',
  'whip-zoom',
  'whip-left',
  'slide-up',
  'slide-down',
  'zoom-through',
  'blur-dissolve',
  'slash-wipe',
  'glitch-reset'
];

export interface TransitionGroup {
  label: string;
  transitions: ConcreteTransition[];
}

/** Dropdown grouping (Impact / Movement / Story-Mood / Time-System). */
export const TRANSITION_GROUPS: TransitionGroup[] = [
  { label: 'Impact', transitions: ['hard-cut', 'flash-cut', 'slash-wipe'] },
  {
    label: 'Movement',
    transitions: ['whip-zoom', 'whip-left', 'slide-up', 'slide-down', 'zoom-through']
  },
  { label: 'Story / Mood', transitions: ['cross-fade', 'blur-dissolve'] },
  { label: 'Time / System', transitions: ['dip-to-black', 'glitch-reset'] }
];

export interface TransitionMeta {
  value: SceneTransition;
  label: string;
  short: string;
  hint: string;
  group: string;
  /** Approximate transition window in seconds at a normal scene length. */
  duration: number;
  /** Suggested optional SFX pairing (never enabled automatically). */
  sfx: SfxType;
}

export const TRANSITION_META: Record<SceneTransition, TransitionMeta> = {
  auto: {
    value: 'auto',
    label: 'Auto (Smart Beat)',
    short: 'Auto',
    hint: 'Let the director pick a varied, beat-appropriate transition for this scene.',
    group: 'Auto',
    duration: 0.55,
    sfx: 'none'
  },
  'hard-cut': {
    value: 'hard-cut',
    label: 'Hard Cut — punchline / sudden silence',
    short: 'Hard Cut',
    hint: 'Zero-blend cut for comedic timing, a short punchline or a sharp twist.',
    group: 'Impact',
    duration: 0,
    sfx: 'none'
  },
  'flash-cut': {
    value: 'flash-cut',
    label: 'Flash Cut — impact / clash',
    short: 'Flash Cut',
    hint: 'Peak white flash for a lethal strike, weapon clash or sudden blow.',
    group: 'Impact',
    duration: 0.3,
    sfx: 'sword_clash'
  },
  'slash-wipe': {
    value: 'slash-wipe',
    label: 'Slash Wipe — sword / ambush',
    short: 'Slash Wipe',
    hint: 'Clean diagonal blade wipe for sword fights, ambushes and dramatic reveals.',
    group: 'Impact',
    duration: 0.3,
    sfx: 'sword_clash'
  },
  'whip-zoom': {
    value: 'whip-zoom',
    label: 'Whip Zoom — chase / dodge',
    short: 'Whip Zoom',
    hint: 'Outgoing panel pushed left as the incoming shot whips in from the right.',
    group: 'Movement',
    duration: 0.4,
    sfx: 'whoosh'
  },
  'whip-left': {
    value: 'whip-left',
    label: 'Whip Left — reaction / exchange',
    short: 'Whip Left',
    hint: 'Reverse whip pan for back-and-forth fights and quick reactions.',
    group: 'Movement',
    duration: 0.4,
    sfx: 'whoosh'
  },
  'slide-up': {
    value: 'slide-up',
    label: 'Slide Up — webtoon scroll / reveal',
    short: 'Slide Up',
    hint: 'Vertical webtoon scroll; feels native to tall manhwa strips and establishing drops.',
    group: 'Movement',
    duration: 0.4,
    sfx: 'whoosh'
  },
  'slide-down': {
    value: 'slide-down',
    label: 'Slide Down — flashback drop / falling beat',
    short: 'Slide Down',
    hint: 'Reverse vertical scroll for flashbacks, memories and falling beats.',
    group: 'Movement',
    duration: 0.4,
    sfx: 'whoosh'
  },
  'zoom-through': {
    value: 'zoom-through',
    label: 'Zoom Through — revelation / new setting',
    short: 'Zoom Through',
    hint: 'Push into the outgoing panel while the new scene scales up from slightly wide.',
    group: 'Movement',
    duration: 0.4,
    sfx: 'whoosh'
  },
  'cross-fade': {
    value: 'cross-fade',
    label: 'Cross Fade — calm flow',
    short: 'Cross Fade',
    hint: 'Smooth dissolve for calm emotional and narrative flow.',
    group: 'Story / Mood',
    duration: 0.55,
    sfx: 'none'
  },
  'blur-dissolve': {
    value: 'blur-dissolve',
    label: 'Blur Dissolve — memory / inner thought',
    short: 'Blur Dissolve',
    hint: 'Soft focus-rack blur dissolve for flashbacks, memories and emotional thought.',
    group: 'Story / Mood',
    duration: 0.55,
    sfx: 'none'
  },
  'dip-to-black': {
    value: 'dip-to-black',
    label: 'Dip to Black — time skip / chapter reset',
    short: 'Dip to Black',
    hint: 'Fade through black for time skips, deaths, major location shifts or loop resets.',
    group: 'Time / System',
    duration: 0.8,
    sfx: 'dramatic_chord'
  },
  'glitch-reset': {
    value: 'glitch-reset',
    label: 'Glitch Reset — system / regression',
    short: 'Glitch Reset',
    hint: 'Brief tasteful slice/RGB glitch for system windows, regressions and loop resets.',
    group: 'Time / System',
    duration: 0.3,
    sfx: 'whoosh'
  }
};

/** Transitions that the old director emitted automatically (safe to upgrade). */
export function isLegacyAutoTransition(transition: unknown): boolean {
  return (
    !transition ||
    transition === 'auto' ||
    transition === 'cross-fade' ||
    transition === 'whip-zoom'
  );
}

export function isConcreteTransition(value: unknown): value is ConcreteTransition {
  return typeof value === 'string' && (ALL_TRANSITIONS as string[]).includes(value);
}

/** Optional SFX pairing hint for a transition (UI notes only; never auto-played). */
export function sfxHintForTransition(transition: string | null | undefined): SfxType {
  if (transition === 'auto' || !transition) return 'none';
  const meta = (TRANSITION_META as Record<string, TransitionMeta>)[transition];
  return meta?.sfx || 'none';
}

/** Lightweight shape accepted by the director (RecapScene and agent scenes fit). */
export interface TransitionSceneLike {
  narration?: string;
  visualDescription?: string;
  ocrText?: string;
  aspectRatio?: number;
  width?: number;
  height?: number;
  duration?: number;
  intensity?: string;
  transition?: string;
  transitionManual?: boolean;
  transitionSmart?: boolean;
  actionRead?: {
    action?: string;
    pose?: string;
    contact?: string;
    transition?: string;
    motionCues?: string[];
  } | null;
}

export interface BeatClassification {
  /** Strongest story-beat tags detected for this scene. */
  tags: string[];
  /** 0..1-ish additive weights per concrete transition. */
  weights: Record<ConcreteTransition, number>;
  /** True when the scene reads as calm narrative flow. */
  calm: boolean;
  /** Human-readable summary of the dominant beat. */
  reason: string;
}

// --- Beat detection ---------------------------------------------------------

const RE_SYSTEM = /\b(system|status window|status screen|notification|quest|level(?:ed)?\s*up|level\s+\d+|xp|skill(?:s)? (?:unlocked|acquired|activated)|regress(?:ion|ed|or|es)?|regressed|returned? (?:to|by)|second chance|reincarnat\w*|back in time|turned back time|reset|reload(?:ed)?|save point|checkpoint|awaken(?:ed|ing|s)?|status|prompt|window)\b/i;

const RE_DEATH = /\b(die[ds]?|dying|death|dead|killed|kills|slain|slay|corpse|grave|murder(?:ed|s|ous)?|assassinat\w*|execut(?:ed|ion)|last breath|perish\w*|loop(?:ed|s|ing)?|regress(?:ion|ed|or)?)\b/i;

const RE_COMBAT = /\b(sword|blade|slash(?:ed|es|ing)?|strike|struck|stab(?:bed|s)?|pierc(?:e|ed|ing)|cut(?:s|ting)? (?:through|down|him|her|them)|clash(?:ed|es|ing)?|ambush(?:ed)?|lethal|kill(?:ed|s)?|attack(?:ed|s)?|punch(?:ed|es)?|kick(?:ed|s)?|smash(?:ed|es)?|shatter(?:ed|s)?|explosion|blast(?:ed)?|impact|duel|parry|parried|thrust|cleav(?:e|ed)|decapitat\w*|fatal|wound(?:ed)?|battle|fight(?:ing)?|fought|weapon|spear|arrow|dagger|axe|hammer|fist|blood)\b/i;

const RE_MEMORY = /\b(memory|memories|remember(?:ed|s|ing)?|flashback|reminisc\w*|thought(?:s)?|regret(?:s|ted)?|dream(?:ed|s|ing)?|recall(?:ed|s)?|reminded|used to|once upon|childhood|in the past|years ago|long ago|wistful|nostalg\w*|imagined?|wondered|wished)\b/i;

const RE_TIMESKIP = /\b(later|afterward|afterwards|days? later|weeks? later|months? later|years? later|hours? later|the next (?:day|morning|night|week|month|year)|meanwhile|soon after|time (?:passed|passes|went by)|time skip|arriv(?:e|ed|es|ing) (?:at|in|on)|enter(?:ed|s|ing)? (?:the|a|an)|returned? to|back at|new (?:city|town|dungeon|land|world|realm|chapter)|chapter\s*\d+|night fell|dawn broke|by morning|by nightfall)\b/i;

const RE_MOTION = /\b(dodge[ds]?|dodging|dash(?:ed|es|ing)?|chase[ds]?|chasing|sprint(?:ed|s|ing)?|flee(?:ing)?|fled|leap(?:ed|s|ing)?|jump(?:ed|s|ing)?|ran|run(?:ning|s)?|rush(?:ed|es|ing)?|evade[ds]?|evading|teleport(?:ed|s)?|blink(?:ed|s|ing)?|vanish(?:ed|es)?|disappear(?:ed|s)?|swift(?:ly)?|reaction|react(?:ed|s)?|exchange[ds]?|back and forth|quicker than|in an instant|instantly|suddenly lunged|spun around|whipped around|zipped|bolted)\b/i;

const RE_REVEAL = /\b(reveal(?:ed|s|ing)?|appear(?:ed|s|ing)?|emerg(?:e|ed|es)|loom(?:ed|s|ing)?|tower(?:ed|s|ing)?|descend(?:ed|s|ing)?|unfold(?:ed|s)?|stood (?:before|above|over)|stood tall|massive|colossal|giant|enormous|vast|monumental|landscape|panorama|domain|realm|dungeon|castle|gate|army|legion|monarch|dragon|awaken(?:ed|s)?|towering|skyline|horizon|above the clouds|stretched (?:out|before))\b/i;

const RE_PUNCH = /\b(silence|silent|silently|suddenly|without warning|out of nowhere|only to|or so (?:he|she|they) thought|twist|punchline|in that moment|just then|wrong|mistake|fool(?:ed|ish)?|joke|absurd|ridiculous|deadpan|dryly|flatly|beat\.|enough|stop(?:ped)? (?:him|her|them) cold|froze|frozen)\b/i;

const RE_CALM = /\b(quiet|quietly|calm(?:ly)?|peace(?:ful|fully)?|soft(?:ly)?|gentle|gently|smile[ds]?|smiling|warm(?:th|ly)?|rest(?:ed|s|ing)?|sleep(?:ing|s)?|wait(?:ed|s|ing)?|talk(?:ed|s|ing)?|spoke|speaks|said|says|ask(?:ed|s)?|answer(?:ed|s)?|explain(?:ed|s)?|home|morning|evening|walk(?:ed|s|ing)?|sat|sits|sitting|stood|stands|standing|gaze[ds]?|gazing|look(?:ed|s|ing)?|star(?:ed|es|ing)|nod(?:ded|s)?|sigh(?:ed|s)?|chuckle[ds]?|laugh(?:ed|s|ing)?|friend(?:s|ship)?|family|dinner|tea|meal|together|promise[ds]?|hope[ds]?|trust(?:ed|s)?|kind(?:ness)?|thank(?:ed|s)?|smiled|embrace[ds]?|hug(?:ged|s)?|hand|heart|love[ds]?|comfort(?:ed|s)?|reassur(?:ed|es|ing)?)\b/i;

const RE_ACTION_READ = /(lunge|strike|slash|thrust|kick|punch|dodge|dash|grab|swing|fire|shoot|explode|collapse|fall|turn|block|parry|charge|slam|run|jump|throw)/i;

const RE_ACTION_READ_CALM = /(stand|sit|walk|look|gaze|smile|talk|wait|rest|sleep|kneel|bow|hold|point|reach|turn away)/i;

const NEUTRAL_WEIGHTS: Record<ConcreteTransition, number> = {
  'cross-fade': 0.5,
  'hard-cut': 0.16,
  'flash-cut': 0.18,
  'dip-to-black': 0.24,
  'whip-zoom': 0.24,
  'whip-left': 0.2,
  'slide-up': 0.3,
  'slide-down': 0.22,
  'zoom-through': 0.34,
  'blur-dissolve': 0.26,
  'slash-wipe': 0.16,
  'glitch-reset': 0.14
};

function emptyWeights(): Record<ConcreteTransition, number> {
  return { ...NEUTRAL_WEIGHTS };
}

function addWeights(
  weights: Record<ConcreteTransition, number>,
  entries: Array<[ConcreteTransition, number]>
): void {
  for (const [key, value] of entries) {
    weights[key] += value;
  }
}

function sceneAspect(scene: TransitionSceneLike | null | undefined): number {
  if (!scene) return 1;
  if (typeof scene.aspectRatio === 'number' && scene.aspectRatio > 0) return scene.aspectRatio;
  if (scene.width && scene.height && scene.width > 0 && scene.height > 0) {
    return scene.width / scene.height;
  }
  return 1;
}

function wordCount(text: string): number {
  return text.trim() ? text.trim().split(/\s+/).length : 0;
}

/**
 * Classify a scene into story-beat tags + transition weights.
 * Pure and deterministic: same scene in, same beat out.
 */
export function classifySceneBeat(
  scene: TransitionSceneLike | null | undefined,
  index: number = 0,
  opts: { prevScene?: TransitionSceneLike | null; nextScene?: TransitionSceneLike | null } = {}
): BeatClassification {
  const safe = scene || {};
  const narration = (safe.narration || '').trim();
  const text = [narration, safe.visualDescription || '', safe.ocrText || '']
    .join(' ')
    .toLowerCase();
  const actionRead = safe.actionRead || undefined;
  const actionText = actionRead
    ? [actionRead.action || '', actionRead.pose || '', actionRead.contact || '', ...(actionRead.motionCues || [])]
        .join(' ')
        .trim()
    : '';
  const combined = `${text} ${actionText.toLowerCase()}`;
  const aspect = sceneAspect(safe);
  const weights = emptyWeights();
  const tags: string[] = [];

  const isSystem = RE_SYSTEM.test(text);
  const isDeath = RE_DEATH.test(combined);
  const isCombat = RE_COMBAT.test(combined);
  const isMemory = RE_MEMORY.test(combined);
  const isTimeSkip = RE_TIMESKIP.test(combined);
  const isMotion = RE_MOTION.test(combined) || (!!actionText && RE_ACTION_READ.test(actionText) && !RE_ACTION_READ_CALM.test(actionText) && isCombat === false && /dodge|dash|lunge|charge|jump|run|slam|swing|grab/i.test(actionText));
  const isReveal = RE_REVEAL.test(combined);
  const isPunchCue = RE_PUNCH.test(combined);
  const isCalmCue = RE_CALM.test(combined);
  const isCombatHeavy = isCombat && !isCalmCue;
  const words = wordCount(narration);

  // --- System / regression / loop / death -----------------------------------
  if (isSystem) {
    tags.push('system');
    addWeights(weights, [
      ['glitch-reset', 4.2],
      ['dip-to-black', 2.2],
      ['zoom-through', 0.8]
    ]);
  }
  if (isDeath) {
    if (!isSystem) tags.push('death');
    addWeights(weights, [
      ['dip-to-black', 4.0],
      ['glitch-reset', 2.6],
      ['flash-cut', 0.8]
    ]);
  }

  // --- Combat / sword / ambush / lethal --------------------------------------
  if (isCombatHeavy) {
    tags.push('combat');
    addWeights(weights, [
      ['slash-wipe', 4.0],
      ['flash-cut', 3.6],
      ['whip-zoom', 1.0],
      ['hard-cut', 0.7]
    ]);
  } else if (isCombat && !isMemory) {
    tags.push('combat');
    addWeights(weights, [
      ['slash-wipe', 2.4],
      ['flash-cut', 2.2],
      ['cross-fade', 0.6]
    ]);
  }

  // --- Memory / flashback / thought / regret / dream -------------------------
  if (isMemory) {
    tags.push('memory');
    addWeights(weights, [
      ['blur-dissolve', 4.0],
      ['slide-down', 3.0],
      ['cross-fade', 0.8]
    ]);
  }

  // --- Time skip / location arrival / chapter shift --------------------------
  if (isTimeSkip) {
    tags.push('timeskip');
    addWeights(weights, [
      ['dip-to-black', 3.8],
      ['zoom-through', 3.2],
      ['slide-up', 0.4]
    ]);
  }

  // --- Rapid movement / dodge / chase / reaction / exchange ------------------
  if (isMotion) {
    tags.push('motion');
    addWeights(weights, [
      ['whip-zoom', 3.6],
      ['whip-left', 3.3],
      ['zoom-through', 1.0],
      ['flash-cut', 0.6]
    ]);
  }

  // --- Tall vertical manhwa strips + tall reveals ----------------------------
  const genuinelyTall = aspect > 0 && aspect <= 0.62;
  const tallReveal = genuinelyTall && (isReveal || tags.length === 0 || isTimeSkip);
  if (genuinelyTall) {
    tags.push('tall');
    addWeights(weights, [
      ['slide-up', tallReveal ? 3.8 : 2.2],
      ['zoom-through', 0.8],
      ['cross-fade', 0.4]
    ]);
  } else if (isReveal && !isCombatHeavy) {
    tags.push('reveal');
    addWeights(weights, [
      ['zoom-through', 3.4],
      ['slide-up', 2.4],
      ['cross-fade', 0.6]
    ]);
  }

  // --- Short punchline / sharp twist / sudden silence ------------------------
  const silentHold = words === 0 && !!scene;
  const shortPunch = words > 0 && (words <= 6 || (words <= 9 && /[!?]/.test(narration) && isPunchCue));
  if (isPunchCue || shortPunch || silentHold) {
    tags.push('punch');
    if (isPunchCue && shortPunch) {
      addWeights(weights, [['hard-cut', 4.4], ['flash-cut', 1.2]]);
    } else if (shortPunch) {
      addWeights(weights, [['hard-cut', 2.8], ['flash-cut', 0.8]]);
    } else if (isPunchCue) {
      addWeights(weights, [['hard-cut', 2.4], ['flash-cut', 0.8]]);
    } else {
      // Silent visual hold: let the artwork breathe, with a punchy cut option.
      addWeights(weights, [['hard-cut', 2.2], ['slide-up', genuinelyTall ? 1.0 : 0.2], ['zoom-through', 0.8]]);
    }
  }

  // --- Calm emotional / narrative flow ---------------------------------------
  const strongAction = tags.some((t) =>
    ['system', 'death', 'combat', 'motion', 'timeskip', 'punch'].includes(t)
  );
  const onlySoftTags: boolean = (tags as string[]).every(
    (t) => t === 'tall' || t === 'reveal' || t === 'memory'
  );
  const calm = !strongAction && (isCalmCue || tags.length === 0 || onlySoftTags);
  if (calm) {
    tags.push('calm');
    addWeights(weights, [
      ['cross-fade', isCalmCue ? 3.8 : 1.8],
      ['blur-dissolve', 1.4],
      ['zoom-through', 0.4],
      ['slide-up', genuinelyTall ? 0.5 : 0.15]
    ]);
  }

  // --- Scene position / continuity nudges ------------------------------------
  if (index === 0) {
    // Opening scene: establish with a reveal-friendly move.
    addWeights(weights, [['zoom-through', 1.4], ['slide-up', 0.8], ['cross-fade', 0.8]]);
  }
  const prev = opts.prevScene;
  const next = opts.nextScene;
  if (prev && typeof prev.intensity === 'string' && /climax|high/.test(prev.intensity)) {
    addWeights(weights, [['flash-cut', 0.6], ['whip-zoom', 0.5], ['slash-wipe', 0.4]]);
  }
  if (next && typeof next.intensity === 'string' && /climax/.test(next.intensity)) {
    addWeights(weights, [['zoom-through', 0.6], ['flash-cut', 0.4], ['whip-zoom', 0.4]]);
  }
  if (safe.intensity === 'climax') {
    addWeights(weights, [['flash-cut', 0.9], ['slash-wipe', 0.7], ['whip-zoom', 0.5]]);
  }
  if (showdown(combined)) {
    addWeights(weights, [['flash-cut', 0.7], ['slash-wipe', 0.6], ['whip-zoom', 0.4]]);
  }

  const reason = tags.length ? tags.join('+') : 'neutral';
  return { tags, weights, calm, reason };
}

function showdown(text: string): boolean {
  return /\b(final blow|last strike|decisive|finishing move|one hit|single slash|in one blow|clash(?:ed)? (?:of|against)|face to face|standoff)\b/i.test(
    text
  );
}

// --- Anti-repetition selection ----------------------------------------------

function hashRand(a: number, b: number, c: number): number {
  let x =
    Math.imul(a + 374761393, 668265263) ^
    Math.imul(b + 2246822519, 3266489917) ^
    Math.imul(c + 668265263, 374761393);
  x = Math.imul(x ^ (x >>> 13), 1274126177);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

function hashTransition(t: string): number {
  let h = 2166136261;
  for (let i = 0; i < t.length; i++) {
    h ^= t.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function normalizePriorHistory(
  prevTransition: SceneTransition | string | null | undefined,
  history: ReadonlyArray<string | null | undefined> | undefined
): string[] {
  const prior = (history || []).filter((t): t is string => isConcreteTransition(t));
  const prev = isConcreteTransition(prevTransition) ? prevTransition : undefined;
  if (prev) {
    if (prior.length === 0 || prior[prior.length - 1] !== prev) prior.push(prev);
  }
  return prior;
}

function trailingCount(prior: string[], transition: string): number {
  let n = 0;
  for (let i = prior.length - 1; i >= 0; i--) {
    if (prior[i] !== transition) break;
    n++;
  }
  return n;
}

export interface TransitionChoice {
  transition: ConcreteTransition;
  beat: BeatClassification;
  reason: string;
}

/**
 * Choose the best transition for `scene`, which owns the cut from itself to
 * `nextScene` (matching how the renderer reads `scene.transition`).
 *
 * @param prevTransition transition chosen for the previous scene (index - 1)
 * @param transitionHistory optional full history of earlier scenes (oldest → newest)
 */
export function chooseSmartTransition(
  scene: TransitionSceneLike | null | undefined,
  prevScene: TransitionSceneLike | null | undefined,
  nextScene: TransitionSceneLike | null | undefined,
  index: number,
  prevTransition?: SceneTransition | string | null,
  transitionHistory?: ReadonlyArray<string | null | undefined>
): ConcreteTransition {
  return chooseSmartTransitionDetailed(
    scene,
    prevScene,
    nextScene,
    index,
    prevTransition,
    transitionHistory
  ).transition;
}

export function chooseSmartTransitionDetailed(
  scene: TransitionSceneLike | null | undefined,
  prevScene: TransitionSceneLike | null | undefined,
  nextScene: TransitionSceneLike | null | undefined,
  index: number,
  prevTransition?: SceneTransition | string | null,
  transitionHistory?: ReadonlyArray<string | null | undefined>
): TransitionChoice {
  const beat = classifySceneBeat(scene, index, { prevScene, nextScene });
  const prior = normalizePriorHistory(prevTransition, transitionHistory);
  const recent = prior.slice(-9); // current pick + last 9 = 10-scene window
  const prev = prior.length ? prior[prior.length - 1] : undefined;

  // Counts inside the 10-scene window.
  const counts: Record<string, number> = {};
  for (const t of recent) counts[t] = (counts[t] || 0) + 1;

  let best: ConcreteTransition | null = null;
  let bestScore = -Infinity;
  let bestReason = beat.reason;

  for (const candidate of ALL_TRANSITIONS) {
    let score = beat.weights[candidate];

    // 1. Consecutive repetition is forbidden, except cross-fade (max 2 in
    //    a row) inside a calm beat.
    if (prev === candidate) {
      const allowedCrossFade =
        candidate === 'cross-fade' && beat.calm && trailingCount(prior, 'cross-fade') < 2;
      if (!allowedCrossFade) continue;
      score -= 1.1; // prefer a fresh transition even when a 2nd fade is legal
    }

    // 2. Balanced variety across every 10-scene window: at most twice per
    //    window (the third occurrence inside 10 scenes is effectively banned).
    const used = counts[candidate] || 0;
    if (used >= 2) continue;
    if (used === 1) score -= 1.15;
    if (used === 0) score += 0.35;

    // 3. Small deterministic tie-breaker so the edit is reproducible.
    score += (hashRand(index, hashTransition(candidate), prior.length) - 0.5) * 0.12;

    if (score > bestScore) {
      bestScore = score;
      best = candidate;
      bestReason = beat.reason;
    }
  }

  // Fallback (should be unreachable with 12 transitions and max 2/window):
  // pick the least-used transition that differs from the previous one.
  if (!best) {
    let fallback: ConcreteTransition = 'cross-fade';
    let fallbackCount = Infinity;
    for (const candidate of ALL_TRANSITIONS) {
      if (candidate === prev && !(candidate === 'cross-fade' && beat.calm)) continue;
      const used = counts[candidate] || 0;
      if (used < fallbackCount) {
        fallbackCount = used;
        fallback = candidate;
      }
    }
    best = fallback;
  }

  return { transition: best, beat, reason: bestReason };
}

/**
 * Assign smart transitions over a whole scene list (sequential, history-aware).
 * Every scene's transition is chosen against the already-assigned previous one.
 */
export function assignSmartTransitions<T extends TransitionSceneLike>(scenes: T[]): T[] {
  const history: string[] = [];
  return scenes.map((scene, i) => {
    const prevTransition = i > 0 ? history[i - 1] : undefined;
    const transition = chooseSmartTransition(
      scene,
      i > 0 ? scenes[i - 1] : null,
      i + 1 < scenes.length ? scenes[i + 1] : null,
      i,
      prevTransition,
      history
    );
    history.push(transition);
    return { ...scene, transition };
  });
}

export interface UpgradeTransitionsResult<T extends TransitionSceneLike> {
  scenes: T[];
  changed: number;
}

/** True when this scene still carries an un-upgraded legacy auto transition. */
export function sceneNeedsTransitionUpgrade(scene: TransitionSceneLike | null | undefined): boolean {
  if (!scene) return false;
  if (scene.transitionManual === true || scene.transitionSmart === true) return false;
  return isLegacyAutoTransition(scene.transition);
}

/**
 * Upgrade only "legacy auto" transitions (`auto`, `cross-fade`, `whip-zoom`,
 * empty) to smart, varied ones. Explicit manual picks and already-rich
 * transitions (`hard-cut`, `flash-cut`, `dip-to-black`, ...) are preserved and
 * still participate in anti-repetition history.
 *
 * Idempotent: the smart director's own picks (even when they happen to be
 * `cross-fade` or `whip-zoom`) are tagged `transitionSmart` and never
 * re-upgraded, so running it twice changes nothing the second time.
 */
export function upgradeLegacyTransitions<T extends TransitionSceneLike>(
  scenes: T[]
): UpgradeTransitionsResult<T> {
  const history: string[] = [];
  let changed = 0;
  const out = scenes.map((scene, i) => {
    const current = scene.transition;
    const keep = !sceneNeedsTransitionUpgrade(scene);
    if (keep) {
      if (isConcreteTransition(current)) history.push(current);
      return scene;
    }
    const prevTransition = i > 0 ? history[i - 1] : undefined;
    const transition = chooseSmartTransition(
      scene,
      i > 0 ? scenes[i - 1] : null,
      i + 1 < scenes.length ? scenes[i + 1] : null,
      i,
      prevTransition,
      history
    );
    history.push(transition);
    changed++;
    return { ...scene, transition, transitionSmart: true } as T;
  });
  return { scenes: out, changed };
}

/** Resolve a scene's transition for rendering (auto → smart beat choice). */
export function resolveSceneTransition(
  scene: TransitionSceneLike | null | undefined,
  index: number = 0,
  prevTransition?: string | null
): ConcreteTransition {
  const t = scene?.transition;
  if (isConcreteTransition(t)) return t;
  return chooseSmartTransition(scene, null, null, index, prevTransition);
}

// --- Diagnostics ------------------------------------------------------------

export interface TransitionDistribution {
  total: number;
  counts: Record<string, number>;
  shares: Record<string, number>;
  /** 1-based scene numbers where the same transition repeats back-to-back. */
  backToBackRepeats: number[];
  /** Longest run of identical consecutive transitions. */
  longestRun: number;
  /** Maximum uses of any single transition inside any 10-scene window. */
  maxPer10Window: number;
  /** Minimum distinct transitions inside any full 10-scene window. */
  minDistinctPer10Window: number;
  /** True when no rule was violated. */
  healthy: boolean;
}

export function analyzeTransitionSequence(
  transitions: ReadonlyArray<string | null | undefined>
): TransitionDistribution {
  const counts: Record<string, number> = {};
  for (const t of transitions) {
    const key = t || 'auto';
    counts[key] = (counts[key] || 0) + 1;
  }
  const total = transitions.length;
  const shares: Record<string, number> = {};
  for (const key of Object.keys(counts)) {
    shares[key] = total ? Math.round((counts[key] / total) * 1000) / 10 : 0;
  }

  const backToBackRepeats: number[] = [];
  let longestRun = total > 0 ? 1 : 0;
  let run = 1;
  for (let i = 0; i < total; i++) {
    const same = i > 0 && transitions[i] === transitions[i - 1];
    if (same) {
      backToBackRepeats.push(i + 1);
      run++;
      if (run > longestRun) longestRun = run;
    } else {
      run = 1;
    }
  }

  let maxPer10Window = 0;
  let minDistinctPer10Window = 10;
  const windowSize = Math.min(10, total);
  if (windowSize > 0) {
    for (let start = 0; start + windowSize <= total; start++) {
      const winCounts: Record<string, number> = {};
      for (let j = start; j < start + windowSize; j++) {
        const key = transitions[j] || 'auto';
        winCounts[key] = (winCounts[key] || 0) + 1;
        if (winCounts[key] > maxPer10Window) maxPer10Window = winCounts[key];
      }
      const distinct = Object.keys(winCounts).length;
      if (distinct < minDistinctPer10Window) minDistinctPer10Window = distinct;
    }
  } else {
    minDistinctPer10Window = 0;
  }

  const onlyAllowedFadeRepeat = backToBackRepeats.every((sceneNo) => {
    const idx = sceneNo - 1;
    return transitions[idx] === 'cross-fade' && transitions[idx - 1] === 'cross-fade';
  });
  const healthy =
    backToBackRepeats.length === 0 ||
    (onlyAllowedFadeRepeat && longestRun <= 2 && maxPer10Window <= 2);
  // Cross-fade pairs are legal only when the window rule still holds.
  const finalHealthy = healthy && maxPer10Window <= 2;

  return {
    total,
    counts,
    shares,
    backToBackRepeats,
    longestRun,
    maxPer10Window,
    minDistinctPer10Window,
    healthy: finalHealthy
  };
}
