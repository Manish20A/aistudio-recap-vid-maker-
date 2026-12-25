/**
 * Intelligent Scene Ranking System
 */
import { RecapScene, ChapterStoryArc } from '../types/recap';
import { isScanlationOrPromoText } from '../utils/scanlationCleaner.js';

export interface SceneRank {
  index: number;
  importanceScore: number;
  plotSignificance: number;
  characterDevelopment: number;
  emotionalWeight: number;
  visualImportance: number;
  keyMomentsCovered: string[];
  narrativeRole: 'hook' | 'setup' | 'development' | 'reveal' | 'climax' | 'resolution' | 'transition' | 'filler';
  redundancyScore: number;
  reason: string;
}

const cachedRanks = new Map<number, SceneRank>();

export function rankScenesByImportance(
  scenes: RecapScene[],
  chapterStoryArc: ChapterStoryArc | null
): SceneRank[] {
  if (!scenes || scenes.length === 0) return [];

  const ranks: SceneRank[] = scenes.map((scene, idx) => {
    const rank: SceneRank = {
      index: idx,
      importanceScore: 0,
      plotSignificance: 0,
      characterDevelopment: 0,
      emotionalWeight: 0,
      visualImportance: 0,
      keyMomentsCovered: [],
      narrativeRole: determineNarrativeRole(scene, idx, scenes.length, chapterStoryArc),
      redundancyScore: 0,
      reason: ''
    };

    rank.plotSignificance = calculatePlotSignificance(scene, chapterStoryArc, idx);
    rank.characterDevelopment = calculateCharacterDevelopment(scene);
    rank.emotionalWeight = calculateEmotionalWeight(scene);
    rank.visualImportance = calculateVisualImportance(scene);
    rank.redundancyScore = calculateRedundancyScore(scenes, idx, chapterStoryArc);
    rank.keyMomentsCovered = identifyCoveredMoments(scene, chapterStoryArc);
    rank.importanceScore = calculateFinalImportanceScore(rank);
    rank.reason = generateRankReason(rank);

    return rank;
  });

  cachedRanks.clear();
  ranks.forEach(r => cachedRanks.set(r.index, r));
  return ranks;
}

function cacheRanks(ranks: SceneRank[]): void {
  cachedRanks.clear();
  ranks.forEach(r => cachedRanks.set(r.index, r));
}

function getCachedRank(index: number): SceneRank | undefined {
  return cachedRanks.get(index);
}

function determineNarrativeRole(
  scene: RecapScene,
  index: number,
  totalLength: number,
  chapterStoryArc: ChapterStoryArc | null
): SceneRank['narrativeRole'] {
  const firstScene = index === 0;
  const lastScene = index === totalLength - 1;

  if (firstScene) return 'hook';

  if (lastScene) {
    const hasAction = (scene.narration?.toLowerCase() || '').includes('reveals') ||
                      (scene.narration?.toLowerCase() || '').includes('finally');
    return hasAction ? 'resolution' : 'transition';
  }

  const narration = scene.narration?.toLowerCase() || '';
  const ocr = scene.ocrText?.toLowerCase() || '';
  const fullText = `${narration} ${ocr}`;

  if (fullText.includes('reveal') || fullText.includes('suddenly') || 
      fullText.includes('realizes') || scene.flagReason?.includes('high')) {
    return 'reveal';
  }

  // Check if this is near the midpoint and scene looks climactic
  const midPoint = Math.floor(totalLength / 2);
  const isNearMidpoint = Math.abs(index - midPoint) <= Math.max(1, Math.floor(totalLength / 6));

  if (isNearMidpoint) {
    const narration = scene.narration?.toLowerCase() || '';
    const isClimactic = narration.includes('climax') || narration.includes('final') ||
                        narration.includes('ultimate') || narration.includes('turning point');
    if (isClimactic) return 'climax';
  }

  return 'development';
}

function calculatePlotSignificance(
  scene: RecapScene,
  chapterStoryArc: ChapterStoryArc | null,
  index: number
): number {
  if (!chapterStoryArc?.keyMoments) return 0.5;

  let score = 0;
  const narration = scene.narration?.toLowerCase() || '';

  for (const moment of chapterStoryArc.keyMoments) {
    const words = moment.description.split(' ').slice(0, 4).join(' ').toLowerCase();
    if (narration.includes(words) || words.includes(narration.split(' ').slice(0, 3).join(' '))) {
      score += 0.3;
    }
  }

  if (index === 0 || index === (chapterStoryArc.analyzedPageCount || 0) - 1) {
    score += 0.2;
  }

  return Math.min(1.0, score);
}

function calculateCharacterDevelopment(scene: RecapScene): number {
  const narration = scene.narration?.toLowerCase() || '';

  const introKeywords = ['introduces', 'appears as', 'first time', 'is known as', 'goes by', 'called', 'reveals'];
  let score = 0;

  for (const kw of introKeywords) {
    if (narration.includes(kw)) score += 0.25;
  }

  const hasDialogue = (scene.ocrText?.length || 0) > 10;
  if (hasDialogue) score += 0.15;

  return Math.min(1.0, score);
}

function calculateEmotionalWeight(scene: RecapScene): number {
  const narration = scene.narration?.toLowerCase() || '';
  const ocr = scene.ocrText?.toLowerCase() || '';
  const fullText = `${narration} ${ocr}`;

  let score = 0;
  const emotionalKeywords = [
    'sad', 'happy', 'emotional', 'tears', 'crying', 'angry', 'frustrated',
    'joy', 'relief', 'fear', 'despair', 'hope', 'love', 'hatred', 'shocked'
  ];

  for (const kw of emotionalKeywords) {
    if (fullText.includes(kw)) score += 0.1;
  }

  if (ocr.includes('!')) score += 0.1;
  if (ocr.includes('?')) score += 0.1;

  return Math.min(1.0, score);
}

function calculateVisualImportance(scene: RecapScene): number {
  const durationScore = Math.min(0.3, ((scene.duration || 3.0) / 12.0));
  const motionBonus = scene.cameraMotion ? 0.2 : 0;
  const visualBonus = scene.visualDescription ? 0.15 : 0;

  return Math.min(1.0, durationScore + motionBonus + visualBonus);
}

function calculateRedundancyScore(scenes: RecapScene[], currentIndex: number, chapterStoryArc: ChapterStoryArc | null): number {
  if (scenes.length < 2) return 0;

  const current = scenes[currentIndex];
  let maxSimilarity = 0;

  if (currentIndex > 0) {
    const prev = scenes[currentIndex - 1];
    const similarity = calculateSimilarity(current, prev);
    maxSimilarity = Math.max(maxSimilarity, similarity);
  }

  if (currentIndex < scenes.length - 1) {
    const next = scenes[currentIndex + 1];
    const similarity = calculateSimilarity(current, next);
    maxSimilarity = Math.max(maxSimilarity, similarity);
  }

  if (currentIndex > 0 && currentIndex < scenes.length - 1) {
    const prevRank = getCachedRank(currentIndex - 1);
    const nextRank = getCachedRank(currentIndex + 1);
    if (prevRank && nextRank && prevRank.importanceScore < 0.4 && nextRank.importanceScore < 0.4) {
      maxSimilarity = Math.min(1.0, maxSimilarity + 0.3);
    }
  }

  return maxSimilarity;
}

function calculateSimilarity(sceneA: RecapScene, sceneB: RecapScene): number {
  const ocrA = (sceneA.ocrText || '').toLowerCase().split(/\s+/).filter(w => w.length > 2);
  const ocrB = (sceneB.ocrText || '').toLowerCase().split(/\s+/).filter(w => w.length > 2);

  if (ocrA.length === 0 && ocrB.length === 0) return 0;

  const setA = new Set(ocrA);
  const setB = new Set(ocrB);

  let intersection = 0;
  for (const word of setA) {
    if (setB.has(word)) intersection++;
  }

  const union = setA.size + setB.size;
  return union > 0 ? intersection / union : 0;
}

function identifyCoveredMoments(scene: RecapScene, chapterStoryArc: ChapterStoryArc | null): string[] {
  if (!chapterStoryArc?.keyMoments) return [];

  const covered: string[] = [];
  const narration = scene.narration?.toLowerCase() || '';

  for (const moment of chapterStoryArc.keyMoments) {
    const words = narration.split(' ').slice(0, 5).join(' ');
    const momentLower = moment.beat.toLowerCase() + ' ' + moment.description.toLowerCase();
    if (words.toLowerCase() || momentLower.includes(narration.slice(0, 50))) {
      covered.push(moment.beat);
    }
  }

  return covered;
}

function calculateFinalImportanceScore(rank: SceneRank): number {
  const weights = {
    plotSignificance: 0.30,
    characterDevelopment: 0.20,
    emotionalWeight: 0.20,
    visualImportance: 0.15,
    narrativeRole: 0.15
  };

  let roleScore = 0;
  if (rank.narrativeRole === 'hook') roleScore = 1.0;
  else if (rank.narrativeRole === 'climax') roleScore = 0.9;
  else if (rank.narrativeRole === 'reveal') roleScore = 0.8;
  else if (rank.narrativeRole === 'resolution') roleScore = 0.7;
  else if (rank.narrativeRole === 'setup') roleScore = 0.5;
  else if (rank.narrativeRole === 'development') roleScore = 0.4;
  else if (rank.narrativeRole === 'transition') roleScore = 0.3;
  else if (rank.narrativeRole === 'filler') roleScore = 0.1;

  const rawScore = rank.plotSignificance * weights.plotSignificance +
                   rank.characterDevelopment * weights.characterDevelopment +
                   rank.emotionalWeight * weights.emotionalWeight +
                   rank.visualImportance * weights.visualImportance +
                   roleScore * weights.narrativeRole;

  const adjustedScore = rawScore * (1 - rank.redundancyScore * 0.5);

  return Math.min(1.0, Math.max(0, adjustedScore));
}

function generateRankReason(rank: SceneRank): string {
  const reasons: string[] = [];

  if (rank.importanceScore > 0.7) reasons.push('high-impact');
  if (rank.plotSignificance > 0.6) reasons.push('plot-critical');
  if (rank.emotionalWeight > 0.5) reasons.push('emotionally-rich');
  if (rank.characterDevelopment > 0.5) reasons.push('character-focused');
  if (rank.narrativeRole === 'hook') reasons.push('opening hook');
  if (rank.narrativeRole === 'climax') reasons.push('climactic moment');
  if (rank.redundancyScore > 0.4) reasons.push('potential filler');

  return reasons.join(', ');
}

export function getScenesToRemove(scenes: RecapScene[], chapterStoryArc: ChapterStoryArc | null, threshold = 0.3): number[] {
  const ranks = rankScenesByImportance(scenes, chapterStoryArc);
  return ranks.filter(r => r.importanceScore < threshold && r.redundancyScore > 0.3).map(r => r.index);
}

export function getHighImpactScenes(scenes: RecapScene[], chapterStoryArc: ChapterStoryArc | null, minScore = 0.7): number[] {
  const ranks = rankScenesByImportance(scenes, chapterStoryArc);
  return ranks.filter(r => r.importanceScore >= minScore).map(r => r.index);
}
