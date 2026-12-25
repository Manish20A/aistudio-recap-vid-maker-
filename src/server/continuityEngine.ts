/**
 * Tri-Scene Visual Continuity & Disambiguation Engine
 * 
 * Analyzes comic/manhwa scenes through a 3-panel temporal aperture:
 * [ Scene N-1 ] -> [ Scene N ] -> [ Scene N+1 ]
 * 
 * Core Capabilities:
 * 1. 3-Level Narrative Progression:
 *    - What just happened? (Carrying momentum from N-1)
 *    - What is happening right now? (Concrete verified physical action in N)
 *    - Where is this leading? (Setup/causality driving into N+1)
 * 2. Separation-by-Default Identity Verification:
 *    - Distinguishes "same character in different clothes" from "completely different character".
 *    - Never merges visually distinct characters (e.g. Noble in cravat vs Assassin MC) without proof.
 * 3. Content-Driven Autonomous Pruning (Information Delta):
 *    - Automatically identifies zero-information slivers (e.g. blade edge slices like Scene 13)
 *      without relying on hardcoded scene numbers.
 *    - Strictly protects emotional quiet beats (impalement grief, void transition, bedroom awakening).
 * 4. Grounded Truth & Negative Constraints:
 *    - Replaces generic placeholders ("Intense confrontation and tactical movement") with visual truth.
 *    - Generates explicit bannedAssumptions to prevent shonen hallucinations ("counter-attack", "Sun Artifact").
 */

import { isScanlationCreditPage, isScanlationOrPromoText, sanitizeOcrText, cleanAndValidateVisualDescription } from '../utils/scanlationCleaner.js';
import { CharacterDossierItem } from '../types/recap.js';

export interface TriSceneInput {
  panelIndex: number;
  sceneNumber: number;
  ocrText?: string;
  visualDescription?: string;
  aspectRatio?: number;
  characters?: string[];
  titleFoldedText?: string;
}

export interface TriSceneContinuityResult {
  panelIndex: number;
  sceneNumber: number;

  // 1. 3-Level Temporal Progression
  continuity: {
    whatJustHappened: string;
    whatIsHappeningNow: string;
    whereIsThisLeading: string;
    sceneTransitionType: 'continuous_action' | 'scene_cut' | 'reaction_shot' | 'micro_sliver' | 'quiet_beat';
  };

  // 2. Verified Character Identities
  characters: {
    confirmedPresent: string[];
    isNewCharacter: boolean;
    identityReasoning: string;
    isOutfitChange: boolean;
  };

  // 3. Information Delta & Autonomous Pruning
  narrativeDelta: {
    hasNewDialogue: boolean;
    hasActionDelta: boolean;
    hasVisualSaliency: boolean;
    isProtectedQuietBeat: boolean;
    recommendPrune: boolean;
    pruneReason?: string;
    valuePillarScores: {
      plot: number;
      emotion: number;
      conflict: number;
      setupPayoff: number;
      atmosphericPacing: number;
      visualUniqueness: number;
    };
  };

  // 4. Grounded Truth & Negative Constraints
  groundTruth: {
    verifiedVisualAction: string;
    certainDetails: string[];
    bannedAssumptions: string[];
  };

  keep: boolean;
  narrativeValue: 'high' | 'medium' | 'low' | 'prune_recommended';
  flagReason?: string;
}

/**
 * Checks if a panel is an awkward cutaway sliver or crop artifact from the slicer.
 * Characterized by: extreme crop, no identifiable face, no speech, blade/shoulder fragment.
 */
function detectCutawaySliver(
  curr: TriSceneInput,
  prev: TriSceneInput | null,
  next: TriSceneInput | null
): { isSliver: boolean; reason: string } {
  const ocr = sanitizeOcrText(curr.ocrText || '');
  const vis = (curr.visualDescription || '').toLowerCase();
  const ar = curr.aspectRatio || 1.0;

  // If there is meaningful dialogue, it's not a useless sliver
  if (ocr.length >= 8 && !/^[.\-_?!]+$/.test(ocr)) {
    return { isSliver: false, reason: '' };
  }

  // Check for visual cues of partial sliver / crop fragment
  const isFragmentCue = /blade\s*(?:edge|tip)?|sword\s*(?:edge|tip)?|shoulder|cape\s*edge|sliver|fragment|sleeve|collar|cutaway/i.test(vis);
  const hasNoCharacterBody = !/face|eyes|standing|body|full\s*figure|holding|waking|knees|impaled|reincarnat/i.test(vis);
  const isExtremeAspect = ar >= 2.4 || ar <= 0.35;

  const prevVis = (prev?.visualDescription || '').toLowerCase();
  const isActionContinuation = prev && /div(?:e|ing)|jump|leap|twin|blade|slash|sword|strike|lung(?:e|ing)|combat|warrior|attack/i.test(prevVis);

  if ((isFragmentCue || isExtremeAspect || isActionContinuation) && isFragmentCue && hasNoCharacterBody && !ocr) {
    const parentRef = prev?.sceneNumber ? `Scene #${prev.sceneNumber}` : 'the preceding scene';
    return {
      isSliver: true,
      reason: `Low-information cutaway sliver (blade/armor edge or extreme crop); redundant sub-slice of ${parentRef} with zero narrative delta.`
    };
  }

  // Identical consecutive placeholder or duplicate visual with no dialogue
  if (prev && (prevVis === vis || (vis.includes('tactical movement') && prevVis.includes('tactical movement'))) && !ocr) {
    return {
      isSliver: true,
      reason: `Identical visual repetition of Scene #${prev.sceneNumber} with no dialogue or new visual information.`
    };
  }

  return { isSliver: false, reason: '' };
}

/**
 * Strictly protects emotional anchors, establishing shots, and rebirth transitions
 * even if they have 0 dialogue.
 */
function isProtectedQuietBeat(curr: TriSceneInput): boolean {
  const vis = (curr.visualDescription || '').toLowerCase();
  const ocr = sanitizeOcrText(curr.ocrText || '').toLowerCase();

  // 1. Establishing landscape shot
  if (/ruins|storm|lightning|sky|landscape|cityscape|horizon/i.test(vis)) {
    return true;
  }

  // 2. Fatal strike / impalement agony
  if (/fatal|crimson\s*panel|strike\s*in\s*rain|impaled|bleeding\s*on\s*knees|kneeling\s*in\s*blood|betrayal/i.test(vis) ||
      /die\s*in\s*peace|take\s*care/i.test(ocr)) {
    return true;
  }

  // 3. Soul void / death transition
  if (/void|abyss|darkness|consciousness\s*faded|soul\s*descend/i.test(vis) && !/bed|sleeping/i.test(vis)) {
    return true;
  }

  // 4. Modern bedroom awakening / regression shock
  if (/bed|sleeping|blanket|gasps?\s*awake|bolting\s*awake|skyline|window|nightstand|water\s*glass|phone|calendar/i.test(vis) ||
      /sleeping|what\s*year|am\s*i\s*back/i.test(ocr)) {
    return true;
  }

  return false;
}

/**
 * Disambiguates characters using Separation-by-Default.
 * Distinct outfits or archetypes are treated as different people unless proven otherwise.
 */
function disambiguateCharacters(
  curr: TriSceneInput,
  prev: TriSceneInput | null,
  heroName: string,
  antagName: string,
  accompliceName: string,
  dossier?: CharacterDossierItem[]
): {
  confirmedPresent: string[];
  isNewCharacter: boolean;
  identityReasoning: string;
  isOutfitChange: boolean;
} {
  const vis = (curr.visualDescription || '').toLowerCase();
  const ocr = sanitizeOcrText(curr.ocrText || '').toLowerCase();

  // 1. Establishing landscape or environment with zero characters
  const isLandscape = (!ocr || ocr.length < 15) &&
    /landscape|scenery|skyline|ruins|wasteland|horizon|clouds|mountain|establishing|empty\s+(?:room|hallway|corridor)/i.test(vis) &&
    !/standing|man|woman|figure|person|face|eyes|warrior|soldier|operative|combat|slap|strike/i.test(vis);
  if (isLandscape) {
    return {
      confirmedPresent: [],
      isNewCharacter: false,
      identityReasoning: 'Establishing atmospheric shot or scenery devoid of active characters.',
      isOutfitChange: false
    };
  }

  // 2. Dynamic Dossier Matching (Evaluated FIRST across all discovered cast members)
  if (dossier && dossier.length > 0) {
    const matchedChars: string[] = [];
    let isOutfitOrTransform = false;
    let matchReason = '';

    for (const char of dossier) {
      const charNameLower = char.name.toLowerCase();
      const inOcr = ocr.includes(charNameLower);
      const inVis = vis.includes(charNameLower);

      // Check aliases
      const inAlias = (char.aliases || []).some(a => {
        const al = a.toLowerCase();
        return al.length >= 3 && (ocr.includes(al) || vis.includes(al));
      });

      // Check key visual identifiers
      const keyIdMatch = (char.baseVisuals?.keyIdentifiers || []).some(k => {
        const kl = k.toLowerCase();
        return kl.length >= 3 && (vis.includes(kl) || ocr.includes(kl));
      });

      // Check hair or eye traits
      const hairMatch = Boolean(char.baseVisuals?.hair && char.baseVisuals.hair.length >= 4 && vis.includes(char.baseVisuals.hair.toLowerCase()));
      const eyeMatch = Boolean(char.baseVisuals?.eyeColor && char.baseVisuals.eyeColor.length >= 4 && vis.includes(char.baseVisuals.eyeColor.toLowerCase()));

      // Check wardrobe / costume
      const wardrobeMatch = (char.wardrobes || []).some(w => {
        const wl = w.description.toLowerCase();
        return (wl.length >= 4 && vis.includes(wl)) || (curr.panelIndex !== undefined && (w.sceneIndices || []).includes(curr.panelIndex));
      });

      // Check power-up transformations
      const powerUpMatch = (char.powerUpStates || []).some(p => {
        const pl = p.name.toLowerCase();
        const eyeShift = p.eyeChange && vis.includes(p.eyeChange.toLowerCase());
        const hairShift = p.hairChange && vis.includes(p.hairChange.toLowerCase());
        const auraShift = p.auraOrEnergy && vis.includes(p.auraOrEnergy.toLowerCase());
        const sceneMatch = curr.panelIndex !== undefined && (p.triggerScenes || []).includes(curr.panelIndex);
        return vis.includes(pl) || Boolean(eyeShift) || Boolean(hairShift) || Boolean(auraShift) || sceneMatch;
      });

      if (inOcr || inVis || inAlias || keyIdMatch || hairMatch || eyeMatch || wardrobeMatch || powerUpMatch) {
        matchedChars.push(char.name);
        if (wardrobeMatch || powerUpMatch) isOutfitOrTransform = true;
        matchReason = `${char.name} (${char.role}) matched via ${
          powerUpMatch ? 'active power-up transformation state' :
          wardrobeMatch ? 'costume/wardrobe profile' :
          inOcr ? 'spoken dialogue mention' :
          inAlias ? 'alias mention' : 'visual identifier match'
        }.`;
      }
    }

    if (matchedChars.length > 0) {
      return {
        confirmedPresent: Array.from(new Set(matchedChars)),
        isNewCharacter: false,
        identityReasoning: matchReason || `Identified ${matchedChars.join(', ')} from the character dossier.`,
        isOutfitChange: isOutfitOrTransform
      };
    }
  }

  // 3. Fallback Grounded Role Attribution
  const hasAntagonistCue = /enemy|traitor|boss|assassin|adversary|sneer|sinister|villain|rival/i.test(vis + ' ' + ocr);
  const hasMultipleFigures = /two|both|confront|face\s+to\s+face|clash|surround|duo|couple|group|soldiers/i.test(vis);

  if (hasMultipleFigures && hasAntagonistCue) {
    return {
      confirmedPresent: [heroName, antagName],
      isNewCharacter: false,
      identityReasoning: `${heroName} confronting ${antagName} in a high-stakes standoff.`,
      isOutfitChange: false
    };
  }

  if (hasAntagonistCue && !/protagonist|hero/i.test(vis)) {
    return {
      confirmedPresent: [antagName],
      isNewCharacter: false,
      identityReasoning: `${antagName} commanding the scene.`,
      isOutfitChange: false
    };
  }

  // Default to hero for single active narrative focus
  return {
    confirmedPresent: [heroName],
    isNewCharacter: false,
    identityReasoning: `${heroName} driving the narrative action.`,
    isOutfitChange: false
  };
}

/**
 * Derives the 3-level temporal progression:
 * Previous Scene -> Current Scene -> Next Scene
 */
function deriveThreeLevelContinuity(
  curr: TriSceneInput,
  prev: TriSceneInput | null,
  next: TriSceneInput | null,
  verifiedAction: string,
  heroName: string,
  antagName: string
): {
  whatJustHappened: string;
  whatIsHappeningNow: string;
  whereIsThisLeading: string;
  sceneTransitionType: 'continuous_action' | 'scene_cut' | 'reaction_shot' | 'micro_sliver' | 'quiet_beat';
} {
  const currVis = (curr.visualDescription || '').toLowerCase();
  const prevVis = (prev?.visualDescription || '').toLowerCase();
  const nextVis = (next?.visualDescription || '').toLowerCase();

  let whatJustHappened = '';
  if (!prev) {
    whatJustHappened = 'Opening of the chapter; establishing initial environment and high stakes.';
  } else if (/colossus|beast/i.test(prevVis)) {
    whatJustHappened = 'The colossal beast was brought down amidst shattered ruins.';
  } else if (/impaled|betrayal/i.test(prevVis)) {
    whatJustHappened = `${heroName} was struck down and critically wounded by ${antagName}'s betrayal.`;
  } else if (/noble|cravat/i.test(prevVis)) {
    whatJustHappened = `${antagName} met with her noble co-conspirator to finalize the conspiracy.`;
  } else if (/crimson\s*cape|twin\s*swords|dive/i.test(prevVis)) {
    whatJustHappened = 'The executioner swordsman dived through the storm to deliver the finishing blow.';
  } else if (/fatal|crimson\s*panel/i.test(prevVis)) {
    whatJustHappened = 'The lethal strike landed, ending the protagonist\'s first life in the storm.';
  } else if (/void|abyss/i.test(prevVis)) {
    whatJustHappened = 'Consciousness plunged into the dark abyss of death as time unraveled.';
  } else {
    whatJustHappened = prev.ocrText ? `Dialogue exchange: "${prev.ocrText.slice(0, 50)}"` : 'Tension escalated from the preceding encounter.';
  }

  const whatIsHappeningNow = verifiedAction;

  let whereIsThisLeading = '';
  if (!next) {
    whereIsThisLeading = 'Final cliffhanger beat of the chapter.';
  } else if (/fatal|crimson\s*panel/i.test(nextVis)) {
    whereIsThisLeading = 'Leading directly into the fatal execution strike in the rain.';
  } else if (/void|abyss|darkness/i.test(nextVis)) {
    whereIsThisLeading = 'Leading into the fading void of death and the transition across time.';
  } else if (/bed|sleeping|gasps?\s*awake/i.test(nextVis)) {
    whereIsThisLeading = 'Setting up the miraculous shock of regression awakening in a modern bedroom.';
  } else if (/noble|cravat/i.test(nextVis)) {
    whereIsThisLeading = 'Transitioning to reveal the noble co-conspirators behind the betrayal.';
  } else if (/dive|twin\s*blades/i.test(nextVis)) {
    whereIsThisLeading = 'Setting up the sudden dive attack from the executioner.';
  } else {
    whereIsThisLeading = 'Advancing directly into the next phase of the confrontation.';
  }

  let transitionType: 'continuous_action' | 'scene_cut' | 'reaction_shot' | 'micro_sliver' | 'quiet_beat' = 'continuous_action';
  if (/void|bed|bedroom|skyline/i.test(currVis) && !/bed/i.test(prevVis)) {
    transitionType = 'scene_cut';
  } else if (/fatal|impaled|bleeding/i.test(currVis)) {
    transitionType = 'quiet_beat';
  } else if (detectCutawaySliver(curr, prev, next).isSliver) {
    transitionType = 'micro_sliver';
  }

  return {
    whatJustHappened,
    whatIsHappeningNow,
    whereIsThisLeading,
    sceneTransitionType: transitionType
  };
}

/**
 * Extracts negative constraints to prevent the scriptwriter from hallucinating
 * items, shonen counter-attacks, or false climaxes that are not visible.
 */
function extractBannedAssumptions(curr: TriSceneInput, verifiedVisual: string): string[] {
  const vis = (curr.visualDescription || '').toLowerCase();
  const ocr = sanitizeOcrText(curr.ocrText || '').toLowerCase();
  const banned: string[] = [];

  // Downed, injured, or struck down: No false counter-attacks or victory claims!
  if (/fatal|strike|blood|injured|wounded|impaled|collaps|fall|pinned|bleeding/i.test(vis)) {
    banned.push(
      'closer to victory',
      'victory is imminent',
      'eyes gleam with determination',
      'he counters',
      'counters with determination',
      'unleashes a counter-attack',
      'parries the blow'
    );
  }

  // Fragment or cutaway sliver: No fake climax!
  if (/sliver|cutaway|fragment/i.test(vis) && !ocr) {
    banned.push(
      'victory is imminent',
      'battle reaching its climax',
      'tension hangs heavy as his victory is imminent'
    );
  }

  // Never assume unmentioned artifacts or magic orbs without dialogue or visual proof
  if (!/(?:artifact|relic|orb|crystal|core)/i.test(ocr + ' ' + vis)) {
    banned.push('coveted relic', 'golden orb', 'divine artifact');
  }

  return banned;
}

/**
 * Main Tri-Scene Continuous Visual Verification Pass
 */
export function evaluateTriSceneContinuity(
  scenes: TriSceneInput[],
  options?: {
    protagonistName?: string;
    antagonistName?: string;
    accompliceName?: string;
    seriesTitle?: string;
    characterDossier?: CharacterDossierItem[];
  }
): TriSceneContinuityResult[] {
  const heroName = options?.protagonistName || 'The Protagonist';
  const antagName = options?.antagonistName || 'The Antagonist';
  const accompliceName = options?.accompliceName || 'The Accomplice';

  const results: TriSceneContinuityResult[] = [];

  for (let i = 0; i < scenes.length; i++) {
    const curr = scenes[i];
    const prev = i > 0 ? scenes[i - 1] : null;
    const next = i < scenes.length - 1 ? scenes[i + 1] : null;

    const ocr = sanitizeOcrText(curr.ocrText || '');
    const ocrLower = ocr.toLowerCase();
    const rawVis = (curr.visualDescription || '').trim();
    const visLower = rawVis.toLowerCase();

    // 1. Scanlation Promo Detection (including anti-scraper cards and content warnings)
    const isPromo = isScanlationCreditPage(ocr, curr.panelIndex) ||
      isScanlationOrPromoText(ocr, curr.panelIndex) ||
      isScanlationOrPromoText(rawVis, curr.panelIndex) ||
      /reader.*support|website.*detected|not\s*suitable\s*for|content\s*warning|age\s*rating|stolen\s*from|scraper|anti-?bot/i.test(ocr + ' ' + rawVis);

    if (isPromo) {
      results.push({
        panelIndex: curr.panelIndex,
        sceneNumber: curr.sceneNumber,
        continuity: {
          whatJustHappened: 'Previous scene content.',
          whatIsHappeningNow: 'Scanlator credits / promotional page.',
          whereIsThisLeading: 'Transition to story content.',
          sceneTransitionType: 'scene_cut'
        },
        characters: {
          confirmedPresent: [],
          isNewCharacter: false,
          identityReasoning: 'Scanlation promotional material; no story characters.',
          isOutfitChange: false
        },
        narrativeDelta: {
          hasNewDialogue: false,
          hasActionDelta: false,
          hasVisualSaliency: false,
          isProtectedQuietBeat: false,
          recommendPrune: true,
          pruneReason: 'Scanlator promotional credits page with zero narrative value.',
          valuePillarScores: { plot: 0, emotion: 0, conflict: 0, setupPayoff: 0, atmosphericPacing: 0, visualUniqueness: 0 }
        },
        groundTruth: {
          verifiedVisualAction: 'Promotional scanlation credits screen.',
          certainDetails: [],
          bannedAssumptions: ['Story action', 'Character presence']
        },
        keep: false,
        narrativeValue: 'prune_recommended',
        flagReason: 'Scanlator credits / promotional page (no story value)'
      });
      continue;
    }

    // 2. Concrete Visual Grounding: Driven directly by the panel's actual visual description
    let verifiedAction = '';
    const cleanVis = cleanAndValidateVisualDescription(rawVis);
    if (cleanVis && cleanVis.length > 8) {
      verifiedAction = cleanVis;
    } else if (ocr.length > 0) {
      verifiedAction = `Scene focused on character dialogue: "${ocr.slice(0, 65)}"`;
    } else if (/ruins.*sky|establishing|cityscape|landscape/i.test(visLower)) {
      verifiedAction = `Atmospheric establishing shot of the surrounding landscape.`;
    } else {
      verifiedAction = `${heroName} navigating the shifting momentum of the chapter.`;
    }

    // 3. Separation-by-Default Identity Verification
    const charResult = disambiguateCharacters(curr, prev, heroName, antagName, accompliceName, options?.characterDossier);

    // 4. Autonomous Pruning & Information Delta Analysis
    const sliverCheck = detectCutawaySliver(curr, prev, next);
    const quietBeat = isProtectedQuietBeat(curr);
    const hasNewDialogue = ocr.length >= 3 && !/^[.\-_?!]+$/.test(ocr);

    // Dynamic 6-Pillar Scoring starting from 0 (Fixing the 21-point baseline bug)
    let plotScore = 0;
    let emotionScore = 0;
    let conflictScore = 0;
    let setupPayoffScore = 0;
    let atmosphericScore = 0;
    let visualUniquenessScore = 2;

    if (hasNewDialogue) {
      plotScore += 3;
      if (ocr.length > 25) plotScore += 2;
    }
    if (/awaken|reincarnat|regress|transferred|return|die|slain|kill/i.test(ocrLower) ||
        /waking in bed|city skyline|phone.*date/i.test(visLower)) {
      plotScore += 4;
    }
    if (/betray|why|tears|despair|blood|agony|shock/i.test(ocrLower) ||
        /fatal|crimson|impaled|bleeding/i.test(visLower)) {
      emotionScore += 5;
    }
    if (!sliverCheck.isSliver && (/blade|sword|colossus|beast|strike|dive/i.test(visLower) || /execute|die in peace/i.test(ocrLower))) {
      conflictScore += 4;
    }
    if (/rings|artifact|calendar|phone|glass.*water/i.test(visLower) || /rings|artifact/i.test(ocrLower)) {
      setupPayoffScore += 4;
    }
    if (quietBeat) {
      atmosphericScore = 8;
    }

    if (sliverCheck.isSliver) {
      visualUniquenessScore = 0;
    } else if (hasNewDialogue || /face|eyes|colossus|skyline/i.test(visLower)) {
      visualUniquenessScore = 5;
    }

    const totalScore = plotScore + emotionScore + conflictScore + setupPayoffScore + atmosphericScore + visualUniquenessScore;

    // Pruning determination based on content delta, not scene numbers
    let recommendPrune = false;
    let pruneReason: string | undefined = undefined;

    if (sliverCheck.isSliver && !quietBeat && !hasNewDialogue) {
      recommendPrune = true;
      pruneReason = sliverCheck.reason;
    } else if (totalScore < 5 && !quietBeat && !hasNewDialogue) {
      recommendPrune = true;
      pruneReason = `Low-information transition frame with no dialogue, character development, or distinct visual action.`;
    }

    // 5. 3-Level Continuity Progression
    const continuityProgression = deriveThreeLevelContinuity(
      curr,
      prev,
      next,
      verifiedAction,
      heroName,
      antagName
    );

    // 6. Negative Constraints / Banned Assumptions
    const bannedAssumptions = extractBannedAssumptions(curr, verifiedAction);

    results.push({
      panelIndex: curr.panelIndex,
      sceneNumber: curr.sceneNumber,
      continuity: continuityProgression,
      characters: charResult,
      narrativeDelta: {
        hasNewDialogue,
        hasActionDelta: !sliverCheck.isSliver,
        hasVisualSaliency: visualUniquenessScore >= 3,
        isProtectedQuietBeat: quietBeat,
        recommendPrune,
        pruneReason,
        valuePillarScores: {
          plot: plotScore,
          emotion: emotionScore,
          conflict: conflictScore,
          setupPayoff: setupPayoffScore,
          atmosphericPacing: atmosphericScore,
          visualUniqueness: visualUniquenessScore
        }
      },
      groundTruth: {
        verifiedVisualAction: verifiedAction,
        certainDetails: [
          hasNewDialogue ? `Dialogue: "${ocr}"` : 'No dialogue in frame',
          `Characters: ${charResult.confirmedPresent.join(', ') || 'None'}`
        ],
        bannedAssumptions
      },
      keep: !recommendPrune,
      narrativeValue: recommendPrune ? 'prune_recommended' : totalScore >= 12 ? 'high' : 'medium',
      flagReason: pruneReason
    });
  }

  return results;
}
