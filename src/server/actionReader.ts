/**
 * Action reader.
 *
 * The vision model used to return one prose caption per panel. A prose caption
 * is an interpretation, and on a still frame it is often wrong: an arm drawn
 * back with a clenched fist was read as "saluting" when the next panel shows the
 * impact of a punch. This module does three things:
 *
 *  1. Normalises the structured `actionRead` the vision pass now returns
 *     (pose, hands, facing, contact, motion cues, transition).
 *  2. Resolves an ambiguous read from the panel trio (previous / current / next).
 *     A wind-up only becomes a punch when the following panel shows the result;
 *     an open palm at the temple with no impact is a salute. The cue reader
 *     overrides a model label that the mechanics contradict.
 *  3. Checks narration for an action verb that the panel's own evidence does not
 *     support, so the audit can flag "he salutes" over a cocked fist.
 *
 * Everything here is pure and deterministic. It never calls a model.
 */
import type { ActionRead } from '../types/recap.js';

/** Canonical action roots. Two actions with the same root are compatible. */
export type ActionRoot =
  | 'punch'
  | 'salute'
  | 'throw'
  | 'grab'
  | 'block'
  | 'point'
  | 'kick'
  | 'kneel'
  | 'collapse'
  | 'impact'
  | 'unknown';

const ROOT_PATTERNS: Array<[RegExp, ActionRoot]> = [
  [/\b(?:punch(?:es|ed|ing)?|jab(?:s|bed)?|strik(?:e|es|ing|uck)|hit(?:s|ting)?|blow|cross(?:es)?|hook|haymaker|smash(?:es|ed)?)\b/i, 'punch'],
  [/\bsalut(?:e|es|ed|ing)\b/i, 'salute'],
  [/\b(?:throw(?:s|ing|n)?|hurl(?:s|ed|ing)?|toss(?:es|ed|ing)?|lob(?:s|bed)?|pitch(?:es|ed)?)\b/i, 'throw'],
  [/\b(?:grab(?:s|bed|bing)?|grip(?:s|ped|ping)?|seiz(?:e|es|ed|ing)|clutch(?:es|ed|ing)?|choke(?:s|d)?|strangle)\b/i, 'grab'],
  [/\b(?:block(?:s|ed|ing)?|parr(?:y|ies|ied)|guard(?:s|ed|ing)?|shield(?:s|ed|ing)?|deflect(?:s|ed|ing)?)\b/i, 'block'],
  [/\b(?:point(?:s|ed|ing)?|aim(?:s|ed|ing)?)\b/i, 'point'],
  [/\b(?:kick(?:s|ed|ing)?|stomp(?:s|ed)?)\b/i, 'kick'],
  [/\bkneel(?:s|ed|ing)?\b|\bon (?:his|her|their) knees\b|\bdrops? to (?:his|her|their) knees\b/i, 'kneel'],
  [/\b(?:collaps(?:e|es|ed|ing)|crumpl(?:e|es|ed|ing)|fall(?:s|en)? (?:to|onto) (?:the )?(?:floor|ground)|unconscious|limp)\b/i, 'collapse'],
  [/\b(?:impact|collision|struck|connects?|knocked (?:back|down)|snapped back)\b/i, 'impact']
];

export function actionRoot(value?: string): ActionRoot | 'unknown' {
  const text = (value || '').trim();
  if (!text) return 'unknown';
  for (const [test, root] of ROOT_PATTERNS) {
    if (test.test(text)) return root;
  }
  return 'unknown';
}

// ---------------------------------------------------------------------------
// Cue language
// ---------------------------------------------------------------------------

const FIST = /\bfist(?:s|ed)?\b|\bknuckles?\b|\bclench(?:ed|es|ing)?\b|\bclenched hand\b/i;
const OPEN_PALM = /\bopen (?:hand|palm)\b|\bpalms? (?:open|flat|out|forward|up)\b|\bflat palm\b|\bpalm (?:out|forward|up|open)\b/i;
const ARM_DRAWN = /\b(?:arm|hand|fist|elbow)\b[^.]{0,32}\b(?:drawn back|cocked|pulled back|wound back|coiled|chambered|ready to (?:strike|throw|swing)|at (?:the|his|her) (?:hip|shoulder|ear))\b|\b(?:drawn back|cocked|pulled back|wound back|chambered)\b/i;
const ARM_EXTENDED = /\b(?:arm|fist|hand)\b[^.]{0,24}\b(?:extended|thrust out|thrust forward|out|forward|swinging|swung|launched)\b|\bextended (?:arm|fist)\b|\bfist (?:flies|snaps)\b/i;
const HEAD_AREA = /\b(?:temple|forehead|brow|head|brim|cap|hat)\b/i;
const IMPACT = /\bimpact|contact|snapped|knocked (?:back|aside|down)|stagger|recoil|struck|strikes|collides?|connects?|crash(?:es|ed)?|burst|shockwave|explosion of (?:dust|splinters)\b/i;
const AIRBORNE = /\b(?:airborne|in the air|flies|flying|soars?|tossed|hurled|arc(?:s|ing)? through|mid-air)\b/i;
const GRIP = /\b(?:grip(?:s|ped|ping)?|clutch(?:es|ed|ing)?|grabb(?:ed|ing|s)?|seiz(?:e|es|ed|ing)|collar|lapel|wrist|throat|fistful of)\b/i;
const GUARD = /\b(?:guard(?:s|ed|ing)?|block(?:s|ed|ing)?|shield(?:s|ed|ing)?|forearm (?:raised|crossed)|parr(?:y|ies|ied))\b/i;
const POINT = /\b(?:point(?:s|ed|ing)?|index finger|aim(?:s|ed|ing)?)\b/i;
const KICK = /\b(?:kick(?:s|ed|ing)?|(?:leg|boot|foot) (?:extended|swings?|snaps?|flies|connects)|boot connects)\b/i;
const KNEEL = /\b(?:kneel(?:s|ed|ing)?|kneeling|on (?:his|her|their) knees|knees? (?:on the (?:ground|floor)|hit|touch|drop))\b/i;
const COLLAPSE = /\b(?:collaps(?:e|es|ed|ing)|crumpl(?:e|es|ed|ing)|falls? (?:to|onto) (?:the )?(?:floor|ground)|unconscious|limp body|passes out)\b/i;
const SALUTE_WORD = /\bsalut(?:e|es|ed|ing)\b/i;

/** Flatten an ActionRead plus its prose description into one cue string. */
export function actionCueText(action?: ActionRead, visual?: string): string {
  if (!action && !visual) return '';
  return [
    action?.action,
    action?.pose,
    action?.hands,
    action?.facing,
    action?.contact,
    action?.lookTarget,
    ...(action?.motionCues || []),
    action?.transition,
    visual
  ]
    .filter(Boolean)
    .join(' ');
}

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

function cleanText(value: unknown, max = 220): string {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().slice(0, max)
    : '';
}

function cleanList(value: unknown, max = 6): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => cleanText(item, 60))
      .filter(Boolean)
      .slice(0, max);
  }
  const single = cleanText(value, 120);
  return single ? [single] : [];
}

/** Safely normalise the raw `actionRead` object a model returned. */
export function normalizeActionRead(raw: unknown): ActionRead | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const item = raw as Record<string, unknown>;
  const action = cleanText(item.action, 90);
  const pose = cleanText(item.pose, 120);
  const hands = cleanText(item.hands, 120);
  const facing = cleanText(item.facing, 90);
  const contact = cleanText(item.contact, 90);
  const lookTarget = cleanText(item.lookTarget, 90);
  const motionCues = cleanList(item.motionCues);
  const transition = cleanText(item.transition || item.changedFromPrevious, 180);
  const confidenceRaw = Number(item.confidence);
  const confidence = Number.isFinite(confidenceRaw)
    ? Math.max(0, Math.min(1, confidenceRaw > 1 ? confidenceRaw / 100 : confidenceRaw))
    : undefined;

  if (!action && !pose && !hands && !facing && !contact && motionCues.length === 0 && !transition) {
    return undefined;
  }
  return {
    action: action || undefined,
    pose: pose || undefined,
    hands: hands || undefined,
    facing: facing || undefined,
    contact: contact || undefined,
    motionCues: motionCues.length > 0 ? motionCues : undefined,
    lookTarget: lookTarget || undefined,
    transition: transition || undefined,
    confidence,
    source: 'vision'
  };
}

/** Human-readable evidence block for the editor / writer / director prompts. */
export function formatActionEvidence(action?: ActionRead): string {
  if (!action) return '';
  const bits: string[] = [];
  if (action.action) bits.push(`action: ${action.action}`);
  if (action.pose) bits.push(`pose: ${action.pose}`);
  if (action.hands) bits.push(`hands: ${action.hands}`);
  if (action.facing) bits.push(`facing: ${action.facing}`);
  if (action.contact) bits.push(`contact: ${action.contact}`);
  if (action.lookTarget) bits.push(`looking at: ${action.lookTarget}`);
  if (action.motionCues?.length) bits.push(`motion: ${action.motionCues.join(', ')}`);
  if (action.transition) bits.push(`changed from previous: ${action.transition}`);
  return bits.join(' | ');
}

// ---------------------------------------------------------------------------
// Trio inference
// ---------------------------------------------------------------------------

export interface InferredAction {
  action: string;
  root: ActionRoot;
  confidence: number;
  /** Which cues decided it, for the log and the eval harness. */
  reason: string;
}

/**
 * Resolves the physical action of the current panel using the panels around it.
 *
 * A wind-up is not a punch until the following panel shows the impact. An open
 * palm at the temple with no impact in the next panel is a salute. When the
 * evidence is split, the safer read is the one the *result* frame supports.
 */
export function inferActionFromTrio(
  prev?: { actionRead?: ActionRead; visual?: string },
  curr?: { actionRead?: ActionRead; visual?: string },
  next?: { actionRead?: ActionRead; visual?: string }
): InferredAction | null {
  if (!curr) return null;
  const currCue = actionCueText(curr.actionRead, curr.visual);
  if (!currCue) return null;
  const nextCue = actionCueText(next?.actionRead, next?.visual);
  const prevCue = actionCueText(prev?.actionRead, prev?.visual);

  const fist = FIST.test(currCue);
  const openPalm = OPEN_PALM.test(currCue);
  const drawn = ARM_DRAWN.test(currCue);
  const extended = ARM_EXTENDED.test(currCue);
  const headArea = HEAD_AREA.test(currCue);
  const nextImpact = IMPACT.test(nextCue);
  const nextAirborne = AIRBORNE.test(nextCue);
  const nextExtended = ARM_EXTENDED.test(nextCue);
  const grip = GRIP.test(currCue);
  const guard = GUARD.test(currCue);
  const point = POINT.test(currCue);
  const kick = KICK.test(currCue);
  const kneel = KNEEL.test(currCue);
  const collapse = COLLAPSE.test(currCue);

  // The result frame decides a wind-up. Fist pulled back + impact/extended arm
  // in the next panel is a punch, never a salute.
  if (fist && drawn && (nextImpact || nextExtended)) {
    return {
      action: nextAirborne ? 'throws something' : 'throws a punch',
      root: nextAirborne ? 'throw' : 'punch',
      confidence: nextAirborne ? 0.78 : 0.9,
      reason: 'fist drawn back with an impact/extension in the next panel'
    };
  }
  // A fist pulled back with no result frame yet is still a wind-up.
  if (fist && drawn) {
    return {
      action: 'winds up a punch',
      root: 'punch',
      confidence: 0.72,
      reason: 'clenched fist drawn back'
    };
  }
  // Open palm at the head with no impact: a salute. This is the one case where
  // the literal reading is right, and it is deliberately narrow.
  if (openPalm && headArea && !fist && !nextImpact) {
    return {
      action: 'salutes',
      root: 'salute',
      confidence: 0.8,
      reason: 'open palm at the head with no impact in the next panel'
    };
  }
  if (fist && (nextAirborne || (extended && nextExtendlessFlight(nextCue)))) {
    return {
      action: 'throws something',
      root: 'throw',
      confidence: 0.74,
      reason: 'fist release into an airborne object'
    };
  }
  if (grip) {
    return {
      action: 'grabs him',
      root: 'grab',
      confidence: 0.72,
      reason: 'hand closed on clothing or a body part'
    };
  }
  if (guard) {
    return {
      action: 'blocks',
      root: 'block',
      confidence: 0.75,
      reason: 'raised forearm / guard stance'
    };
  }
  if (point && (extended || /finger/i.test(currCue))) {
    return {
      action: 'points',
      root: 'point',
      confidence: 0.7,
      reason: 'extended arm with a pointing finger'
    };
  }
  if (kick) {
    return {
      action: 'kicks',
      root: 'kick',
      confidence: 0.8,
      reason: 'extended leg'
    };
  }
  if (kneel) {
    return {
      action: 'drops to his knees',
      root: 'kneel',
      confidence: 0.75,
      reason: 'knees on the ground'
    };
  }
  if (collapse) {
    return {
      action: 'collapses',
      root: 'collapse',
      confidence: 0.8,
      reason: 'limb body / falling to the ground'
    };
  }
  // Falling body already on the ground in the previous frame resolves a single
  // frame of impact with no visible actor.
  if (fist && IMPACT.test(currCue) && prevCue && IMPACT.test(prevCue)) {
    return {
      action: 'lands a punch',
      root: 'punch',
      confidence: 0.66,
      reason: 'fist with sustained impact'
    };
  }
  return null;
}

/** True when the next cue mentions something flying after a fist release. */
function nextExtendlessFlight(nextCue: string): boolean {
  return AIRBORNE.test(nextCue) || /\b(?:object|can|bottle|ball|knife|stone|chair|desk)\b[^.]{0,24}\b(?:air|flies|spins)\b/i.test(nextCue);
}

export interface ResolvedPanelAction {
  index: number;
  actionRead: ActionRead;
  inferred: InferredAction | null;
  /** True when the cue reader overruled a model label. */
  overridden: boolean;
  note?: string;
}

/**
 * Resolves the action of every panel in reading order and fills a missing
 * `transition`. A model label is kept unless the mechanics contradict it: the
 * narrative must not call a cocked fist a salute.
 */
export function resolveActionReads(
  panels: Array<{ index: number; visual?: string; actionRead?: ActionRead }>
): ResolvedPanelAction[] {
  const out: ResolvedPanelAction[] = [];
  for (let i = 0; i < panels.length; i++) {
    const curr = panels[i];
    const prev = i > 0 ? panels[i - 1] : undefined;
    const next = i < panels.length - 1 ? panels[i + 1] : undefined;
    const inferred = inferActionFromTrio(prev, curr, next);
    const prior = curr.actionRead || {};
    const priorRoot = actionRoot(prior.action);
    const overridden = !!inferred &&
      inferred.confidence >= 0.7 &&
      priorRoot !== 'unknown' &&
      priorRoot !== inferred.root;

    let actionRead: ActionRead = { ...prior };
    if (inferred && (overridden || !prior.action)) {
      actionRead.action = inferred.action;
      actionRead.source = 'cue';
      actionRead.confidence = inferred.confidence;
    } else if (actionRead.action) {
      actionRead.source = actionRead.source || 'vision';
    }
    if (!actionRead.transition) {
      if (inferred) {
        actionRead.transition = inferred.action;
      } else if (prev) {
        const prevCue = actionCueText(prev.actionRead, prev.visual);
        const currCue = actionCueText(curr.actionRead, curr.visual);
        if (prevCue && currCue && prevCue === currCue) {
          actionRead.transition = 'holds the same position';
        }
      }
    }
    const hasAny = Object.values(actionRead).some((value) =>
      Array.isArray(value) ? value.length > 0 : !!value
    );
    if (hasAny) {
      out.push({
        index: curr.index,
        actionRead,
        inferred,
        overridden,
        note: overridden
          ? `cue reader overruled "${prior.action}" with "${inferred!.action}"`
          : undefined
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Narration evidence check
// ---------------------------------------------------------------------------

export interface ActionEvidenceResult {
  ok: boolean;
  verb?: string;
  root?: ActionRoot;
  reason?: string;
}

const NARRATION_ACTION_VERBS: Array<[RegExp, ActionRoot]> = [
  [/\bsalut(?:e|es|ed|ing)\b/i, 'salute'],
  [/\b(?:punch(?:es|ed|ing)?|jab(?:s|bed)?|haymaker|uppercut)\b/i, 'punch'],
  [/\b(?:throw(?:s|ing|n)?|hurl(?:s|ed|ing)?|toss(?:es|ed|ing)?)\b/i, 'throw'],
  [/\b(?:grab(?:s|bed|bing)?|seiz(?:e|es|ed|ing)|choke(?:s|d)?)\b/i, 'grab'],
  [/\b(?:block(?:s|ed|ing)?|parr(?:y|ies|ied)|deflect(?:s|ed|ing)?)\b/i, 'block'],
  [/\bpoints?\b|\baim(?:s|ed|ing)?\b/i, 'point'],
  [/\bkick(?:s|ed|ing)?\b/i, 'kick'],
  [/\bkneel(?:s|ed|ing)?\b|\bdrops? to (?:his|her|their) knees\b/i, 'kneel'],
  [/\bcollaps(?:e|es|ed|ing)\b|\bpasses out\b/i, 'collapse']
];

/**
 * True when the narration's action verb is backed by the panel's own mechanics.
 *
 * A panel with no structured read and no description passes: with no evidence
 * there is nothing to judge, matching the grounding rule. The audit is where
 * this is reported; it never blocks a line.
 */
export function evaluateActionEvidence(
  narration: string,
  action?: ActionRead,
  visual?: string
): ActionEvidenceResult {
  const text = (narration || '').trim();
  if (!text) return { ok: true };
  const cue = actionCueText(action, visual);
  if (!cue) return { ok: true };

  const hit = NARRATION_ACTION_VERBS.find(([test]) => test.test(text));
  if (!hit) return { ok: true };
  const [, root] = hit;
  const verb = (text.match(hit[0]) || [root])[0];

  // A metaphor is not a physical action. "throws open the door", "grabs
  // attention", "points out" and "blocks the way" must not be checked against a
  // panel's hand mechanics.
  const METAPHOR = /\b(?:throws? (?:open|a glance|a look|a smile|out|away|back|up)|grabs? (?:attention|the spotlight|a seat)|blocks? (?:the (?:path|way|door|entrance))|points? out|kicks? off|kicks? back)\b/i;
  if (METAPHOR.test(text)) return { ok: true, verb, root };

  const fist = FIST.test(cue);
  const openPalm = OPEN_PALM.test(cue);
  const drawn = ARM_DRAWN.test(cue);
  const extended = ARM_EXTENDED.test(cue);
  const headArea = HEAD_AREA.test(cue);
  const impact = IMPACT.test(cue);
  const airborne = AIRBORNE.test(cue);
  const grip = GRIP.test(cue);
  const guard = GUARD.test(cue);
  const point = POINT.test(cue);
  const kick = KICK.test(cue);
  const kneel = KNEEL.test(cue);
  const collapse = COLLAPSE.test(cue);
  const actionLabel = action?.action || '';

  // A model/label that already states the same root is evidence enough.
  if (actionLabel && actionRoot(actionLabel) === root) {
    return { ok: true, verb, root };
  }
  // A label that states a different root is the clearest contradiction.
  if (actionLabel && actionRoot(actionLabel) !== 'unknown' && root !== 'salute' && root !== 'punch') {
    const labelRoot = actionRoot(actionLabel);
    if (labelRoot !== root) {
      return {
        ok: false,
        verb,
        root,
        reason: `narration says "${verb}" but the panel reads "${actionLabel}"`
      };
    }
  }

  switch (root) {
    case 'salute':
      // Saluting needs an open palm up by the head and no strike evidence.
      if (openPalm && headArea && !fist && !impact) return { ok: true, verb, root };
      return {
        ok: false,
        verb,
        root,
        reason: fist || drawn || impact
          ? `"${verb}" over a clenched fist / strike cue — this reads as a wind-up, not a salute`
          : `"${verb}" without an open palm at the head`
      };
    case 'punch':
      if (fist || impact || (drawn && extended)) return { ok: true, verb, root };
      return {
        ok: false,
        verb,
        root,
        reason: `"${verb}" without a fist, impact or extension cue`
      };
    case 'throw':
      if (drawn || airborne || (fist && extended)) return { ok: true, verb, root };
      return { ok: false, verb, root, reason: `"${verb}" without a wind-up or a flying object` };
    case 'grab':
      if (grip) return { ok: true, verb, root };
      return { ok: false, verb, root, reason: `"${verb}" without a grip cue` };
    case 'block':
      if (guard) return { ok: true, verb, root };
      return { ok: false, verb, root, reason: `"${verb}" without a raised guard` };
    case 'point':
      if (point || extended) return { ok: true, verb, root };
      return { ok: false, verb, root, reason: `"${verb}" without an extended arm` };
    case 'kick':
      if (kick) return { ok: true, verb, root };
      return { ok: false, verb, root, reason: `"${verb}" without a leg cue` };
    case 'kneel':
      if (kneel) return { ok: true, verb, root };
      return { ok: false, verb, root, reason: `"${verb}" without knees on the ground` };
    case 'collapse':
      if (collapse) return { ok: true, verb, root };
      return { ok: false, verb, root, reason: `"${verb}" without a limp body / floor cue` };
    default:
      return { ok: true, verb, root };
  }
}

/**
 * True when a panel's physical read is too thin to trust as an action.
 * Used to decide whether the gated pair reader should send it to a model.
 */
export function isAmbiguousAction(action: ActionRead | undefined, visual?: string): boolean {
  const hasHands = !!action?.hands;
  const hasContact = !!action?.contact;
  const hasMotion = !!action?.motionCues?.length;
  const txt = actionCueText(action, visual);
  if (!txt) return false;
  const looksActive = /\b(?:raise|lift|swing|throw|strike|hit|push|pull|reach|hold|grip|clench|point|aim|kick|block|salute)\w*\b/i.test(txt);
  if (!looksActive) return false;
  if (action?.action && (hasHands || hasContact || hasMotion)) return false;
  return !hasHands || (!hasContact && !hasMotion);
}
