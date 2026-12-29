import { CameraMotion, SceneTransition } from '../types/recap';
import { chooseSmartTransition, type TransitionSceneLike } from './transitionDirector';

export interface SmartMotionDecision {
  cameraMotion: CameraMotion;
  transition: SceneTransition;
  reason: string;
}

export interface DetectSmartCameraParams {
  aspectRatio?: number;
  visualDescription?: string;
  ocrText?: string;
  narration?: string;
  sceneIndex?: number;
  totalScenes?: number;
  previousMotion?: CameraMotion;
  chapterStoryArc?: any;
  importanceScore?: number;
  /** Transition chosen for the previous scene, used for anti-repetition. */
  previousTransition?: string | null;
  /** Full earlier transition history (oldest → newest), optional. */
  transitionHistory?: ReadonlyArray<string | null | undefined>;
  /** Optional panel metadata for the beat classifier. */
  duration?: number;
  intensity?: string;
  actionRead?: TransitionSceneLike['actionRead'];
  prevScene?: TransitionSceneLike | null;
  nextScene?: TransitionSceneLike | null;
}

/**
 * Smart camera motion + transition decision.
 *
 * Camera motion comes from the composition/action heuristics below; the
 * transition is delegated to the shared `transitionDirector`, which uses
 * narration/metadata/aspect/chapter cues and enforces anti-repetition (never
 * the same move twice in a row except a legal cross-fade pair in a calm beat,
 * and at most two uses of any transition per 10-scene window).
 */
export function detectSmartCameraMotion(params: DetectSmartCameraParams): SmartMotionDecision {
  const base = detectCameraMotionBase(params);
  const sceneIndex = params.sceneIndex ?? 0;
  const transition = chooseSmartTransition(
    {
      narration: params.narration || '',
      visualDescription: params.visualDescription || '',
      ocrText: params.ocrText || '',
      aspectRatio: params.aspectRatio,
      duration: params.duration,
      intensity: params.intensity,
      actionRead: params.actionRead
    },
    params.prevScene ?? null,
    params.nextScene ?? null,
    sceneIndex,
    params.previousTransition,
    params.transitionHistory
  );
  return {
    cameraMotion: base.cameraMotion,
    transition,
    reason: `${base.reason} · smart transition: ${transition}`
  };
}

/**
 * Enhanced camera motion detector with cinematic intelligence.
 * Analyzes composition, action, emotional beats, and visual flow for natural motion.
 */
function detectCameraMotionBase(params: DetectSmartCameraParams): SmartMotionDecision {
  const {
    aspectRatio = 1.0,
    visualDescription = '',
    ocrText = '',
    narration = '',
    sceneIndex = 0,
    totalScenes = 10,
    previousMotion,
    importanceScore = 0.5
  } = params;

  const textCombined = `${visualDescription} ${ocrText} ${narration}`.toLowerCase();
  const progress = totalScenes <= 1 ? 0 : sceneIndex / (totalScenes - 1);

  // 1. Semantic keyword matching
  const isCombatImpact = /\b(slash|strike|cut|blade|sword|punch|crush|blast|explosion|shatter|impact|burst|smash|hit|pierce)\b/i.test(textCombined);
  const isRapidMovement = /\b(dodge|dash|teleport|sprint|run|flee|leap|jump|fly|speed|evade|vanish|disappear|flash)\b/i.test(textCombined);
  const isEpicReveal = /\b(reveal|appear|dungeon|castle|gate|giant|army|monster|dragon|monarch|awakened|massive|colossal|tower|landscape|domain|realm)\b/i.test(textCombined);
  const isReactionOrFace = /\b(shock|surpris|eyes? widen|glare|gasp|smirk|smile|stare|face|expression|realiz|disbelief|horror|trembl)\b/i.test(textCombined);

  // 2. Aspect ratio overrides (Strongest visual cue for manhwa/manga layout)

  // Tall vertical manhwa strips. Sliced panels are already cropped to the beat,
  // so a full downward sweep reads as the frame falling away from the artwork.
  // Only genuinely long crops pan at all, and never twice in a row.
  const previousWasVerticalPan = previousMotion === 'pan-down' || previousMotion === 'pan-up';
  if (aspectRatio < 0.72) {
    const genuinelyTall = aspectRatio < 0.45;
    if (isCombatImpact) {
      return {
        cameraMotion: genuinelyTall && !previousWasVerticalPan ? 'pan-down' : 'zoom-in',
        transition: 'flash-cut',
        reason: 'Vertical manhwa strip with combat strike: punch-in with flash cut'
      };
    }
    if (isRapidMovement) {
      return {
        cameraMotion: 'drift',
        transition: 'whip-zoom',
        reason: 'Vertical action strip: lateral drift with whip-zoom transition'
      };
    }
    if (genuinelyTall && !previousWasVerticalPan) {
      return {
        cameraMotion: 'pan-down',
        transition: 'cross-fade',
        reason: 'Very tall strip: short downward reveal inside the panel'
      };
    }
    return {
      cameraMotion: previousMotion === 'zoom-in' ? 'drift' : 'zoom-in',
      transition: 'cross-fade',
      reason: 'Vertical strip: slow push-in that keeps the subject in frame'
    };
  }

  // Wide panoramic / two-page spread panels (aspect ratio > 1.35)
  if (aspectRatio > 1.35) {
    if (isEpicReveal || isCombatImpact) {
      return {
        cameraMotion: 'zoom-out',
        transition: 'cross-fade',
        reason: 'Wide panoramic panel: pulling back to show full battlefield scale'
      };
    }
    return {
      cameraMotion: previousMotion === 'drift' ? 'pan-right' : 'drift',
      transition: 'cross-fade',
      reason: 'Wide panoramic panel: drifting horizontally across the wide artwork'
    };
  }

  // 3. Action-based semantic motion
  if (isCombatImpact) {
    return {
      cameraMotion: previousMotion === 'zoom-in' ? 'drift' : 'zoom-in',
      transition: 'flash-cut',
      reason: 'Combat impact: dynamic camera punch with flash-cut impact'
    };
  }

  if (isReactionOrFace) {
    return {
      cameraMotion: previousMotion === 'static' ? 'zoom-in' : 'drift',
      transition: 'cross-fade',
      reason: 'Reaction shot: subtle camera drift for emotional emphasis'
    };
  }

  if (isRapidMovement) {
    return {
      cameraMotion: 'drift',
      transition: 'whip-zoom',
      reason: 'Rapid character movement: drifting motion blur with whip-zoom'
    };
  }

  if (isEpicReveal) {
    return {
      cameraMotion: 'zoom-out',
      transition: 'cross-fade',
      reason: 'Epic reveal: pulling out to reveal the grand scene'
    };
  }

  if (isReactionOrFace) {
    return {
      cameraMotion: 'zoom-in',
      transition: 'cross-fade',
      reason: 'Close-up character reaction: slow suspenseful zoom-in'
    };
  }

  // 4. Pacing & narrative flow (prevent repetitive zoom-in)
  // Scene 0: Establishing hook
  if (sceneIndex === 0) {
    return {
      cameraMotion: 'zoom-in',
      transition: 'cross-fade',
      reason: 'Opening scene: focused zoom-in establishing the hook'
    };
  }

  // Climax / final scenes: pull back or dramatic sweep
  if (progress > 0.85) {
    return {
      cameraMotion: previousMotion === 'zoom-out' ? 'drift' : 'zoom-out',
      transition: 'cross-fade',
      reason: 'Climax / resolution: pulling out for dramatic impact'
    };
  }

  // Anti-monotony alternation: if previous was zoom-in, cycle through drift, zoom-out, pan-right
  if (previousMotion === 'zoom-in') {
    const alternateMotions: CameraMotion[] = ['drift', 'zoom-out', 'pan-right', 'zoom-in'];
    const pick = alternateMotions[sceneIndex % alternateMotions.length];
    return {
      cameraMotion: pick,
      transition: sceneIndex % 3 === 0 ? 'whip-zoom' : 'cross-fade',
      reason: 'Alternating dynamic camera angle to keep visual pacing fresh'
    };
  }

  // 5. Emotional beat matching - cinematic pacing
  const isDramatic = /\b(realize|understand|truth|secret|reveal|decide|choose|finally)\b/i.test(textCombined);
  const isQuietMoment = /\b(quiet|calm|peace|rest|sleep|dream|memory|remember|thought|reflection)\b/i.test(textCombined);

  if (isDramatic && importanceScore > 0.6) {
    return {
      cameraMotion: 'drift',
      transition: 'whip-zoom',
      reason: 'Dramatic revelation: slow build then explosive reveal'
    };
  }

  if (isQuietMoment) {
    // Quiet reflective moment: gentle, contemplative movement
    // When previous was zoom-in, use static to give viewer a moment to absorb
    const prev = previousMotion as 'zoom-in' | 'pan-down' | 'drift' | 'static' | 'zoom-out' | 'pan-left' | 'pan-right' | 'auto' | undefined;
    if (prev === 'zoom-in' || prev === 'drift') {
      return {
        cameraMotion: 'static',
        transition: 'cross-fade',
        reason: 'Quiet reflective moment: gentle pause before continuing'
      };
    }
    return {
      cameraMotion: 'static',
      transition: 'cross-fade',
      reason: 'Quiet reflective moment: gentle, contemplative movement'
    };
  }

  // 6. Narrative role based motion (from scene ranking)
  const narrativeRole = params.chapterStoryArc?.keyMoments?.[sceneIndex]?.beat || '';
  if (narrativeRole.includes('reveal') || narrativeRole.includes('Revelation')) {
    return {
      cameraMotion: 'zoom-out',
      transition: 'flash-cut',
      reason: 'Narrative reveal: pulling back for cinematic impact'
    };
  }

  if (narrativeRole.includes('Climax') || narrativeRole.includes('confrontation')) {
    return {
      cameraMotion: 'drift',
      transition: 'whip-zoom',
      reason: 'Climactic action: dynamic tracking motion'
    };
  }

  if (narrativeRole.includes('Resolution') || narrativeRole.includes('Ending')) {
    return {
      cameraMotion: 'zoom-out',
      transition: 'cross-fade',
      reason: 'Resolution: slow pull-back to let it sink in'
    };
  }

  return {
    cameraMotion: sceneIndex % 2 === 0 ? 'zoom-in' : 'drift',
    transition: 'cross-fade',
    reason: 'Balanced narrative motion'
  };
}
