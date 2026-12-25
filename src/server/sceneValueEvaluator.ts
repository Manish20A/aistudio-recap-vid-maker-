/**
 * Intelligent Scene Value & Pruning Evaluator
 * Evaluates comic/manhwa panels across 6 Storytelling Pillars:
 * 1. Plot Progression
 * 2. Emotional & Character Arc
 * 3. Conflict & Stakes
 * 4. Setup & Payoff
 * 5. Atmospheric Pacing (Quiet Beat Protection)
 * 6. Visual Information Density
 * 
 * Powered by the Tri-Scene Visual Continuity & Disambiguation Engine.
 * Generates human-readable storytelling reasons for any prune recommendation.
 * Strictly protects emotional anchors and quiet beats from accidental deletion.
 */

import { evaluateTriSceneContinuity } from './continuityEngine.js';

export interface SceneValueEvaluationInput {
  panelIndex: number;
  sceneNumber: number;
  ocrText?: string;
  visualDescription?: string;
  aspectRatio?: number;
  characters?: string[];
  totalScenes?: number;
  titleFoldedText?: string;
}

export interface SceneValueEvaluationResult {
  panelIndex: number;
  sceneNumber: number;
  keep: boolean;
  narrativeValue: 'high' | 'medium' | 'low' | 'prune_recommended';
  flagReason?: string;
  valuePillarScores: {
    plot: number;
    emotion: number;
    conflict: number;
    setupPayoff: number;
    atmosphericPacing: number;
    visualUniqueness: number;
  };
}

/**
 * Evaluates a sequence of scenes and returns storytelling curation recommendations.
 */
export function evaluateScenesNarrativeValue(
  scenes: SceneValueEvaluationInput[],
  options?: {
    protagonistName?: string;
    antagonistName?: string;
    accompliceName?: string;
    seriesTitle?: string;
  }
): SceneValueEvaluationResult[] {
  const triResults = evaluateTriSceneContinuity(
    scenes.map(s => ({
      panelIndex: s.panelIndex,
      sceneNumber: s.sceneNumber,
      ocrText: s.ocrText,
      visualDescription: s.visualDescription,
      aspectRatio: s.aspectRatio,
      characters: s.characters,
      titleFoldedText: s.titleFoldedText
    })),
    options
  );

  return triResults.map(tr => ({
    panelIndex: tr.panelIndex,
    sceneNumber: tr.sceneNumber,
    keep: tr.keep,
    narrativeValue: tr.narrativeValue,
    flagReason: tr.flagReason,
    valuePillarScores: tr.narrativeDelta.valuePillarScores
  }));
}
