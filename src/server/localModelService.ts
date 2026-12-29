
import { ChapterStoryArc, StoryCharacter, CharacterDossierItem, StoryBeat, YouTubePackaging, CameraMotion, SceneTransition, SfxType, SceneLedgerItem } from '../types/recap.js';
import { sanitizeOcrText, sanitizeRecapNarration, isScanlationOrPromoText, isScanlationCreditImage, isScanlationCreditPage, isMetaTitleString, cleanAndValidateVisualDescription, transmuteDialogueToRecapProse } from '../utils/scanlationCleaner.js';
import { detectSmartCameraMotion } from '../utils/cameraMotionDetector.js';
import { runBatchLocalOCR } from './localOcrService.js';
import { discoverAndTrackCharacters, isValidCharacterName, type LLMChatFn, type LocalModelOptions } from './aiCharacterLearner.js';
import { evaluateScenesNarrativeValue } from './sceneValueEvaluator.js';
import { evaluateTriSceneContinuity } from './continuityEngine.js';

/**
 * Extracts raw base64 string from data URL
 */
export interface StoryboardVisionScene {
  sceneNumber: number;
  panelIndex: number;
  ocrText: string;
  visualDescription: string;
  characters: string[];
  keep: boolean;
  flagReason: string;
  cameraMotion?: CameraMotion;
  transition?: SceneTransition;
  sfx?: SfxType;
  titleFoldedText?: string;
}

export const MANHWA_TALES_DIRECTOR_PROMPT = `You are an elite YouTube Manhwa Recap Director & Scriptwriter (Engineered from Manhwa Tales: "How to Write Better Manhwa Recap Scripts That Actually Get Views").
Your goal is to transform raw manhwa/manga chapter panels into high-retention, viral recap videos (1080p 16:9).

---

## PART 1: Fast Vision AI & Scene Pruning (The "Editor")

### 1. Composite Storyboard Grid Scanning
- Sequential panels (4–6 panels) are batched into a single combined composite image stamped with high-contrast red badges: [ SCENE #1 ], [ SCENE #2 ], [ SCENE #3 ], etc.
- The Vision AI inspects this grid all at once to maintain sequential narrative continuity, track character designs, and understand multi-bubble dialogue exchanges.

### 2. Ruthless Scene Pruning & Pacing
For each numbered panel in the grid, classify and prune:
- Scanlator & Promo Elimination: Flag and purge all scanlator recruitment cards, Discord invites, Patreon links, translation notes, and chapter end cards (keep: false, flagReason: "Promo/Credits").
- Filler & Blank Gutters: Purge pure black/white void slices, solid color dividers, and identical duplicate frames (keep: false, flagReason: "Blank/Duplicate").
- Standalone Text & Chapter Cards: When a panel is a standalone title card (e.g., solid screen with "Chapter 4: The Awakeners") or pure status screen:
  - Do NOT show it as a visual scene (keep: false, flagReason: "Chapter title card").
  - FOLD ITS TEXT into the narration of the very next actual story scene (keep: true), explaining it naturally in flow.

---

## PART 2: The Scriptwriting Engine (The "Manhwa Tales" Formula)

When writing narration for the kept story scenes, strictly enforce these 6 core rules:

### Rule 1: The 10-Word Instant Hook (Opening Scene)
- BANNED: "Welcome back to the channel...", "Today we are recapping...", or "Chapter 1 starts with a boy who lived in a village..."
- REQUIRED: The very first sentence must establish high stakes, conflict, and character within the first 10 words. Never start with channel intros, greetings, or slow world-building.
- Example: "Cornered by lethal foes, our protagonist was supposed to die today."

### Rule 2: Transformative Narration (No Audiobook Reading)
- Never read speech bubbles word-for-word. The audience can already see the artwork.
- Narrate the unspoken tension, combat strategy, stakes, and consequences in third-person present tense:
  - ❌ Weak / Robotic: "He says 'I will defeat you', then he swings his sword."
  - ✅ High-Retention Recap: "Realizing he was completely outmatched, he didn't hesitate—channeling every ounce of mana into one final, reckless strike."

### Rule 3: Narrative Text Folding
- Never treat chapter titles, cover cards, or system status screens as separate scenes.
- Fold their text naturally into the narration of the very next action scene (e.g. "Chapter 4 kicks off as Arthur steps onto the battlefield...").

### Rule 4: Dynamic Sentence Bursts (Pacing)
- Combat & Shock: 15–25 words per scene (fast, punchy, urgent). Creates adrenaline and tension.
- Strategy & Revelations: 25–35 words per scene (controlled, dramatic).
- Cut every single word that does not raise the stakes or advance the plot.

### Rule 5: No Obvious Visual Descriptions
- Do not describe what the viewer can already see with their own eyes (e.g., NEVER say "He draws his sword" or "The protagonist stands in a crouch").
- Instead, narrate the intent, lethal danger, or tactical stakes (e.g., "Knowing a single scratch from that blade meant instant death, he readied his counter-attack").

### Rule 6: Micro-Hooks Between Scenes
- Use small tension-building bridges between scene cuts ("Little did he know...", "Before he could react...", "That was his first fatal mistake...", "What he didn't realize was...") to keep viewer retention and watch time high.`;

/**
 * Strict Chapter Title Card Detection:
 * ONLY matches genuine chapter/episode heading titles (e.g. "Chapter 1", "Prologue").
 * NEVER prunes speech bubbles, combat shouts, or character dialogue!
 */
function isStrictChapterTitleCard(ocr: string, visual: string): boolean {
  if (!ocr || ocr.length < 3) return false;
  const clean = ocr.trim();
  const words = clean.split(/\s+/);
  if (words.length > 8) return false; // Genuine dialogue is longer; title cards are concise

  // Safety guard: character dialogue is NEVER a title card!
  if (/[?!"“”]/.test(clean) || /\b(i|you|me|we|us|he|she|they|them|my|your|our|his|her|their)\b/i.test(clean)) {
    return false;
  }
  if (/\b(don'?t|can'?t|won'?t|what|why|who|how|where|when|please|stop|wait|listen|look|die|kill|fight|attack|help)\b/i.test(clean)) {
    return false;
  }

  // Strict chapter / episode / prologue pattern
  const isTitleFormat = /^\s*(?:chapter|episode|season|act|part|ch\.?|ep\.?)\s*\d+/i.test(clean) ||
    /^\s*(?:prologue|epilogue)(?:\s*[:\-–]\s*[\w\s]{0,35})?$/i.test(clean);
  if (isTitleFormat) return true;

  // Standalone system notification card on dark/blank background
  const isSystemPrompt = /^\[\s*(?:system|quest|alert|notice|status|skill)\s*[:\]]/i.test(clean);
  const isDarkOrVoidVisual = /black|dark|void|solid|title\s*card/i.test(visual);
  if (isSystemPrompt && isDarkOrVoidVisual) return true;

  return false;
}

/**
 * Fast & Context-Aware Vision: Scans numbered storyboard contact sheets stamped with [ SCENE #X ] badges.
 * Uses local VLM (Moondream / Qwen2.5-VL) to extract dialogue, concrete actions, and classify keep/discard.
 */
export interface ChapterMemory {
  seriesTitle: string;
  genreTone: string;
  synopsis: string;
  protagonistName?: string;
  antagonistName?: string;
  settingAndRelic?: string;
  characters: StoryCharacter[];
  characterDossier?: CharacterDossierItem[];
  panelTimeline: Array<{
    panelIndex: number;
    ocrText: string;
    visualDescription: string;
    characters: string[];
    isPotentialTitleCard?: boolean;
    isPotentialPromoOrCredit?: boolean;
  }>;
  overallNarrativeArc: string;
}

/**
 * Phase 1: Builds temporary Chapter Memory from all scanned panels & contact sheets.
 * Holds character roster, sequential dialogue, and narrative arc so Phase 2
 * scene scripting NEVER hallucinates unrelated plots or characters.
 */
export async function buildChapterMemory(
  panels: Array<{
    panelIndex: number;
    ocrText: string;
    visualDescription: string;
    characters?: string[];
  }>,
  seriesTitle = 'Manhwa Series',
  chapterStoryArc?: ChapterStoryArc,
  llmChat?: LLMChatFn
): Promise<ChapterMemory> {
  const textModel = 'cloud';

  const existingChars = chapterStoryArc?.characters || [];
  const existingArc = chapterStoryArc?.fullNarrativeFlow || chapterStoryArc?.synopsis || '';

  const timelineEntries = panels.map(p => {
    const ocr = (p.ocrText || '').trim();
    const vis = (p.visualDescription || '').trim();
    const isPromo = isScanlationOrPromoText(ocr) || isScanlationOrPromoText(vis);
    const isTitle = /chapter|episode|act\s+\d+|season|awakening/i.test(ocr) && !isPromo;
    return {
      panelIndex: p.panelIndex,
      ocrText: ocr,
      visualDescription: vis,
      characters: p.characters || [],
      isPotentialTitleCard: isTitle,
      isPotentialPromoOrCredit: isPromo
    };
  });

  const timelineSummary = timelineEntries
    .filter(t => !t.isPotentialPromoOrCredit)
    .slice(0, 30)
    .map(t => {
      const parts: string[] = [];
      if (t.ocrText) parts.push(`Dialogue: "${t.ocrText}"`);
      if (t.visualDescription) parts.push(`Visual: ${t.visualDescription.slice(0, 100)}`);
      return `[Scene #${t.panelIndex + 1}] ${parts.join(' | ')}`;
    })
    .join('\n');

  // Autonomous Multi-Modal Character Discovery & Tracking Learner
  const discovery = await discoverAndTrackCharacters(
    panels.map(p => ({
      panelIndex: p.panelIndex,
      ocrText: p.ocrText,
      visualDescription: p.visualDescription
    })),
    seriesTitle,
    llmChat
  );

  const allOcrJoined = panels.map(p => p.ocrText || '').join(' ');
  let detectedSetting = '';
  const settingMatch = allOcrJoined.match(/ruins\s+of\s+(?:the\s+)?([A-Za-z\s]+?)(?:,|\.|\n|$)/i);
  if (settingMatch) {
    detectedSetting = `Ruins of ${settingMatch[1].trim()}`;
  } else if (/ruins/i.test(allOcrJoined)) {
    detectedSetting = 'Ancient Ruins';
  } else {
    detectedSetting = 'The Battlefield';
  }

  const characters: StoryCharacter[] = discovery.characters.length > 0 ? discovery.characters : (
    existingChars.length > 0 ? existingChars : [
      { name: discovery.protagonistName, role: 'Main Lead' }
    ]
  );

  return {
    seriesTitle,
    genreTone: chapterStoryArc?.genreTone || 'Action / Dark Fantasy',
    synopsis: discovery.synopsis || chapterStoryArc?.synopsis || discovery.narrativeArc.slice(0, 200),
    protagonistName: discovery.protagonistName,
    antagonistName: discovery.antagonistName,
    settingAndRelic: detectedSetting,
    characters,
    characterDossier: discovery.characterDossier,
    panelTimeline: timelineEntries,
    overallNarrativeArc: discovery.narrativeArc || chapterStoryArc?.fullNarrativeFlow || existingArc || ''
  };
}

export interface ScriptwriterSceneInput {
  panelIndex: number;
  sceneNumber?: number;
  ocrText?: string;
  visualDescription?: string;
  characters?: string[];
  titleFoldedText?: string;
  aspectRatio?: number;
}

/**
 * Unified 3-Pass Continuous Recap Scriptwriter (Engineered from Manhwa Tales High-Retention Formula)
 * Pass 1: Scene Semantic Profiling (Grounds scene in story arc, characters, establishing shots, boss fights, betrayals)
 * Pass 2: Sequential Voiceover Stream (Generates continuous cause-and-effect spoken narrative with micro-hooks)
 * Pass 3: Transformative Prose Polish (Scrubs verbatim dialogue quotes, syncs duration with TTS speech pacing)
 */
export async function executeContinuous3PassScriptwriter(
  scenes: ScriptwriterSceneInput[],
  seriesTitle: string,
  chapterMemory: ChapterMemory,
  options?: LocalModelOptions,
  openingHookProvided?: string,
  llmChat?: LLMChatFn
): Promise<Array<{
  panelIndex: number;
  narration: string;
  estimatedSeconds: number;
  cameraMotion: CameraMotion;
  transition: SceneTransition;
  sfx: SfxType;
  intensity: 'low' | 'medium' | 'high' | 'climax';
  keep: boolean;
  narrativeValue?: 'high' | 'medium' | 'low' | 'prune_recommended';
  flagReason?: string;
  valuePillarScores?: {
    plot: number;
    emotion: number;
    conflict: number;
    setupPayoff: number;
    atmosphericPacing: number;
    visualUniqueness: number;
  };
  ocrText?: string;
  visualDescription?: string;
  characters?: string[];
  continuity?: {
    whatJustHappened: string;
    whatIsHappeningNow: string;
    whereIsThisLeading: string;
    sceneTransitionType: 'continuous_action' | 'scene_cut' | 'reaction_shot' | 'micro_sliver' | 'quiet_beat';
  };
  bannedAssumptions?: string[];
}>> {
  const textModel = 'cloud';

  // Evaluate Tri-Scene Continuity [N-1 -> N -> N+1], Separation by Default, and Autonomous Pruning
  const hero = isValidCharacterName(chapterMemory.protagonistName || '') ? chapterMemory.protagonistName! : 'The Protagonist';
  const antagonist = isValidCharacterName(chapterMemory.antagonistName || '') ? chapterMemory.antagonistName! : 'The Betrayer';
  const accompliceChar = (chapterMemory.characters || []).find(c =>
    c.role.toLowerCase().includes('accomplice') ||
    c.role.toLowerCase().includes('executioner') ||
    c.name.toLowerCase().includes('swordsman')
  );
  const accomplice = accompliceChar ? accompliceChar.name : 'The Traitor Swordsman';
  const setting = chapterMemory.settingAndRelic || 'the battlefield';
  const totalScenes = scenes.length;

  const continuityResults = evaluateTriSceneContinuity(
    scenes.map((s, idx) => ({
      panelIndex: s.panelIndex,
      sceneNumber: s.sceneNumber ?? (s.panelIndex + 1),
      ocrText: s.ocrText,
      visualDescription: s.visualDescription,
      aspectRatio: s.aspectRatio,
      characters: s.characters,
      titleFoldedText: s.titleFoldedText
    })),
    {
      protagonistName: hero,
      antagonistName: antagonist,
      accompliceName: accomplice,
      seriesTitle,
      characterDossier: chapterMemory.characterDossier
    }
  );
  const continuityMap = new Map(continuityResults.map(c => [c.panelIndex, c]));

  // --- PASS 1: Scene Semantic Profiling & Ground Truth Enrichment ---
  const profiledScenes = scenes.map((s, idx) => {
    const sceneNum = s.sceneNumber ?? (s.panelIndex + 1);
    const cont = continuityMap.get(s.panelIndex);
    const ocr = sanitizeOcrText(s.ocrText || '');
    // Folded title text no longer exists; classification reads real dialogue
    // and art only, so a stale title cannot make a frame look like a story beat.
    const folded = '';
    const vis = (cont?.groundTruth.verifiedVisualAction || s.visualDescription || '').trim();
    const visLower = vis.toLowerCase();
    const combinedText = `${ocr} ${folded} ${visLower}`.toLowerCase();

    // Semantic Shot Categorization (Visual & Content-Driven)
    const isLandscape = (idx === 0 || s.panelIndex === 0) &&
      (!ocr || ocr.length < 15 || /desolate|ruins|landscape|skyline|horizon|storm|clouds|establishing/i.test(visLower));

    const isBetrayal = /why.*betray|why.*do\s+this|stab|spear|blood|agony|impaled/i.test(combinedText) ||
      /impaled|spear.*chest|bleeding.*knees|blood.*rain|kneeling.*rain/i.test(visLower);

    const isCombat = !isBetrayal &&
      /(?:blade|sword|knife|slash|strike|attack|combat|clash|firearm|gun|dodge|parry)/i.test(visLower);

    const isAntagonistPresent = !isBetrayal &&
      ((antagonist && new RegExp(`\\b${antagonist.replace(/\\s+/g, '|').toLowerCase()}\\b`, 'i').test(combinedText)) ||
       /enemy|adversary|villain|traitor|haughty\s+sneer|boss/i.test(combinedText));

    const isFatalRedStrike = !/bed|sleeping|blanket/i.test(combinedText) &&
      (/\b(?:crimson|blood-red|red\s+panel|fatal\s+strike|pierced\s+through\s+heart)\b/i.test(visLower) ||
       /life\s+extinguished/i.test(visLower));

    const isDeathTransition = !/bed|sleeping|blanket/i.test(combinedText) && !isLandscape &&
      (/darkness|void|black\s+screen|fading\s+into\s+black|blade\s+tip\s+in\s+darkness|abyss/i.test(visLower) ||
       /consciousness\s+faded/i.test(combinedText));

    const isBedAwakening = /bed|sleeping|blanket|sheets|bolting\s+awake|gasps?\s+awake|waking\s+up/i.test(combinedText) ||
      /sleeping/i.test(ocr);

    // Truncated speech bubble detection (e.g. cut off at panel boundary)
    const isTruncatedText = /^[a-z]|(\.\.\.$|—$|-$|\b(?:the|a|an|of|and|when|with|where|how|why)\b\s*$)/i.test(ocr) ||
      (s.aspectRatio && s.aspectRatio < 0.45 && ocr.length > 0 && !/[.!?]$/.test(ocr));

    // Refined Characters: dynamically driven by continuityEngine & character dossier
    let chars: string[] = cont?.characters.confirmedPresent && cont.characters.confirmedPresent.length > 0
      ? [...cont.characters.confirmedPresent]
      : s.characters && s.characters.length > 0 && s.characters[0] !== 'Protagonist'
      ? [...s.characters]
      : [];

    if (isLandscape) {
      chars = [];
    } else if (chars.length === 0) {
      if (isAntagonistPresent) {
        chars = [antagonist];
      } else {
        chars = [hero];
      }
    }

    return {
      ...s,
      sceneNumber: sceneNum,
      ocrText: ocr,
      visualDescription: vis,
      characters: chars,
      isLandscape,
      isAntagonistPresent,
      isBetrayal,
      isFatalRedStrike,
      isDeathTransition,
      isTruncatedText,
      narrativeValue: cont?.narrativeValue ?? 'medium',
      keep: cont?.keep ?? true,
      flagReason: cont?.flagReason,
      valuePillarScores: cont?.narrativeDelta.valuePillarScores,
      continuity: cont?.continuity,
      bannedAssumptions: cont?.groundTruth.bannedAssumptions
    };
  });

  // --- PASS 2: Sequential Voiceover Stream in Sliding Window Batches ---
  const finalScenes: any[] = [];
  const usedNarrations = new Set<string>();
  let lastCameraMotion: CameraMotion | undefined = undefined;
  // Anti-repetition history for the smart transition director.
  let lastTransition: SceneTransition | undefined = undefined;
  const transitionHistory: string[] = [];
  let previousSceneContext = '';

  const BATCH_SIZE = 6;
  for (let b = 0; b < profiledScenes.length; b += BATCH_SIZE) {
    const chunk = profiledScenes.slice(b, b + BATCH_SIZE);
    const isFirstBatch = b === 0;

    const ledgerBlock = chunk.map(p => {
      const parts = [
        `[SCENE ${p.sceneNumber}] (Panel #${p.panelIndex})`,
        `VISIBLE ON SCREEN: ${p.visualDescription}`,
        `DIALOGUE IN PANEL: ${p.ocrText ? `"${p.ocrText}"` : 'None (Silent / Action / Scenery)'}${p.isTruncatedText ? ' [PARTIAL / CUT-OFF BUBBLE: Focus on visible character action, do not guess missing text]' : ''}`,
        `CHARACTERS IN FRAME: ${p.characters.length > 0 ? p.characters.join(', ') : 'None (Scenery / Environment)'}`,
        `CONTINUITY FLOW: [Just Happened: ${p.continuity?.whatJustHappened || 'Tension escalates'}] -> [Happening Now: ${p.continuity?.whatIsHappeningNow || p.visualDescription}] -> [Leading Toward: ${p.continuity?.whereIsThisLeading || 'Next beat'}]`
      ];
      if (p.bannedAssumptions && p.bannedAssumptions.length > 0) {
        parts.push(`BANNED ASSUMPTIONS (DO NOT MENTION OR INVENT): ${p.bannedAssumptions.join(', ')}`);
      }
      // Title/credits card text is removed from the video and the script, so it
      // is never injected here as "subtitle / lore" even on older saved scenes.
      return parts.join('\n');
    }).join('\n\n');

    const scriptPrompt = `You are the master voiceover narrator of YouTube's top manhwa recap channel (in the style of Manhwa Tales).
Series: ${seriesTitle}
Protagonist: ${hero}
Antagonist: ${antagonist}
Setting / Lore: ${setting}
Story Arc: ${chapterMemory.synopsis || chapterMemory.overallNarrativeArc || 'A high-stakes clash'}

${previousSceneContext ? `PREVIOUS SCENE NARRATION CONTEXT (Continue seamlessly from here with cause-and-effect flow):\n"${previousSceneContext}"\n` : ''}
Sequential Scenes to Script:
${ledgerBlock}

CRITICAL VISUAL GROUNDING & CONTINUITY RULES:
1. STRICT VISUAL FIDELITY: Only assert that objects, characters, or weapons are present if they are explicitly described in "VISIBLE ON SCREEN". Never invent unseen items or characters.
2. 3-LEVEL CONTINUITY & BANNED ASSUMPTIONS: Follow the CONTINUITY FLOW smoothly. NEVER invent or claim any item, action, or trope listed under BANNED ASSUMPTIONS (e.g. no phantom relics, no fake counter-attacks during injuries, no fake imminent victories).
3. ESTABLISHING SHOTS: If a scene is pure landscape/environment with no characters, keep strictly between 6–12 words describing the atmospheric mood. DO NOT foreshadow future battles.
4. CUT-OFF SPEECH BUBBLES: When dialogue is cut off or partial, do NOT guess missing sentences. Ground your narration in the visible character's posture, action, and physical stakes.
5. STRICT 3RD-PERSON RECAP: NEVER transcribe speech bubbles inside quotation marks or write dialogue tags ("he says"). Transmute speech into tension, stakes, and narrative drama.
6. PACING: 6–12 words for pure establishing scenery; 15–25 words for character action and dialogue.

Output format strictly:
${chunk.map(p => `[SCENE ${p.sceneNumber}] <voiceover narration>`).join('\n')}`;

    let rawStream = '';
    if (llmChat) {
      try {
        rawStream = await llmChat(
          [{ role: 'user', content: scriptPrompt }],
          textModel
        );
      } catch (err) {
        console.warn(`[3-Pass] Batch at index ${b} notice:`, err);
      }
    }

    // --- PASS 3: Transformative Prose Polish & Pacing Synchronization ---
    for (let ci = 0; ci < chunk.length; ci++) {
      const p = chunk[ci];
      const isFirstSceneOverall = (b + ci) === 0;

      // Extract from raw output
      const sceneRegex = new RegExp(`\\[SCENE\\s*${p.sceneNumber}\\]([\\s\\S]*?)(?=\\[SCENE\\s*\\d+\\]|$)`, 'i');
      const match = rawStream.match(sceneRegex);
      let rawLine = match ? match[1].trim() : '';

      // Fallback if missing or too brief
      if (!rawLine || rawLine.length < 10) {
        if (isFirstSceneOverall && openingHookProvided) {
          rawLine = openingHookProvided;
        } else {
          rawLine = generateManhwaTalesNarration(p.panelIndex, totalScenes, seriesTitle, p);
        }
      }

      // Transmute dialogue & scrub audiobook quotes
      let narration = transmuteDialogueToRecapProse(rawLine, {
        hero,
        antagonist,
        ocrText: p.ocrText,
        isLandscapeOrEstablishing: p.isLandscape,
        isAntagonistScene: p.isAntagonistPresent,
        isHeroPresent: p.characters.includes(hero)
      });

      // Run deep sanitizer with context preserved
      narration = sanitizeRecapNarration(narration, p.panelIndex, totalScenes, {
        hero,
        antagonist,
        ocrText: p.ocrText,
        isLandscapeOrEstablishing: p.isLandscape,
        isAntagonistScene: p.isAntagonistPresent,
        isHeroPresent: p.characters.includes(hero)
      });

      // Duplicate prevention
      if (usedNarrations.has(narration.toLowerCase())) {
        narration = generateManhwaTalesNarration(p.panelIndex, totalScenes, seriesTitle, p);
      }
      usedNarrations.add(narration.toLowerCase());

      // Pacing calculation (~2.3 words per second + pause buffer)
      const words = narration.split(/\s+/).filter(Boolean).length;
      const estimatedSeconds = Math.max(3.2, Math.round((words / 2.3 + 0.6) * 10) / 10);

      // Smart Camera Motion
      const smartDecision = detectSmartCameraMotion({
        aspectRatio: p.aspectRatio || 1.0,
        visualDescription: p.visualDescription,
        ocrText: p.ocrText,
        narration,
        sceneIndex: b + ci,
        totalScenes,
        previousMotion: lastCameraMotion,
        previousTransition: lastTransition,
        transitionHistory,
        duration: estimatedSeconds
      });
      lastCameraMotion = smartDecision.cameraMotion;
      lastTransition = smartDecision.transition;
      transitionHistory.push(smartDecision.transition);

      // Update sliding window context for next batch
      previousSceneContext = narration.slice(-120);

      finalScenes.push({
        panelIndex: p.panelIndex,
        narration,
        estimatedSeconds,
        cameraMotion: smartDecision.cameraMotion,
        transition: smartDecision.transition,
        sfx: 'none' as SfxType,
        intensity: 'medium' as const,
        keep: p.keep !== undefined ? p.keep : true,
        narrativeValue: p.narrativeValue || 'medium',
        flagReason: p.flagReason,
        valuePillarScores: p.valuePillarScores,
        ocrText: p.ocrText,
        visualDescription: p.visualDescription,
        characters: p.characters
      });
    }
  }

  // --- PASS 4: The Director's Review (Story Logic, Character Grounding, and Pronoun Smoothing) ---
  console.log(`[Local LLM] Pass 4 Director's Review: Smoothing pronoun cadence and verifying character logic...`);
  return executePass4DirectorReview(finalScenes, chapterMemory, seriesTitle);
}

/**
 * Pass 4: The Director's Review (Story Logic, Character Grounding, and Pronoun Smoothing)
 * - Eliminates pronoun fatigue (alternates hero name with "he", "his", aliases)
 * - Corrects character misattributions (e.g. antagonist holding rings vs hero slaying colossus)
 * - Scrubs any residual template leaks ("Intense confrontation...", "None explicitly mentioned")
 * - Enforces visual grounding and keeps Scene 1 / Scene 2 truthful to frame
 */
export function executePass4DirectorReview(
  scenes: Array<{
    panelIndex: number;
    narration: string;
    estimatedSeconds: number;
    cameraMotion: CameraMotion;
    transition: SceneTransition;
    sfx: SfxType;
    intensity: 'low' | 'medium' | 'high' | 'climax';
    keep: boolean;
    narrativeValue?: 'high' | 'medium' | 'low' | 'prune_recommended';
    flagReason?: string;
    valuePillarScores?: {
      plot: number;
      emotion: number;
      conflict: number;
      setupPayoff: number;
      atmosphericPacing: number;
      visualUniqueness: number;
    };
    ocrText?: string;
    visualDescription?: string;
    characters?: string[];
    continuity?: {
      whatJustHappened: string;
      whatIsHappeningNow: string;
      whereIsThisLeading: string;
      sceneTransitionType: 'continuous_action' | 'scene_cut' | 'reaction_shot' | 'micro_sliver' | 'quiet_beat';
    };
    bannedAssumptions?: string[];
  }>,
  chapterMemory: ChapterMemory,
  seriesTitle = 'Manhwa Series'
): Array<{
  panelIndex: number;
  narration: string;
  estimatedSeconds: number;
  cameraMotion: CameraMotion;
  transition: SceneTransition;
  sfx: SfxType;
  intensity: 'low' | 'medium' | 'high' | 'climax';
  keep: boolean;
  narrativeValue?: 'high' | 'medium' | 'low' | 'prune_recommended';
  flagReason?: string;
  valuePillarScores?: {
    plot: number;
    emotion: number;
    conflict: number;
    setupPayoff: number;
    atmosphericPacing: number;
    visualUniqueness: number;
  };
  ocrText?: string;
  visualDescription?: string;
  characters?: string[];
  continuity?: {
    whatJustHappened: string;
    whatIsHappeningNow: string;
    whereIsThisLeading: string;
    sceneTransitionType: 'continuous_action' | 'scene_cut' | 'reaction_shot' | 'micro_sliver' | 'quiet_beat';
  };
  bannedAssumptions?: string[];
}> {
  const hero = isValidCharacterName(chapterMemory.protagonistName || '') ? chapterMemory.protagonistName! : 'The Protagonist';
  const antagonist = isValidCharacterName(chapterMemory.antagonistName || '') ? chapterMemory.antagonistName! : 'The Betrayer';
  const accompliceChar = (chapterMemory.characters || []).find(c =>
    c.role.toLowerCase().includes('accomplice') ||
    c.role.toLowerCase().includes('executioner') ||
    c.name.toLowerCase().includes('swordsman')
  );
  const accomplice = accompliceChar ? accompliceChar.name : 'The Traitor Swordsman';

  let lastSubject = '';

  return scenes.map((s, idx) => {
    let narration = s.narration || '';
    let visual = s.visualDescription || '';
    let chars = s.characters ? [...s.characters] : [];
    const ocr = (s.ocrText || '').trim();
    const ocrLower = ocr.toLowerCase();
    const visLower = visual.toLowerCase();
    const combined = `${ocrLower} ${visLower}`;

    // --- STEP 1: Scrub ANY Leaked Fallback Prefixes, Audio Sound Effects & Placeholders ---
    narration = narration
      .replace(/^Intense\s+confrontation\s+and\s+tactical\s+movement[.:\s]*/i, '')
      .replace(/^With\s+tension\s+escalating,?\s*focus\s+shifts\s+to[^.:]*[.:\s]*/i, '')
      .replace(/^Pushing\s+the\s+stakes\s+to\s+their\s+absolute\s+limit,?\s*[^.:]*[.:\s]*/i, '')
      .replace(/^Characters?\s+in\s+focused\s+dialogue:?[^.:]*[.:\s]*/i, '')
      .replace(/^Dialogue:\s*[^.:]*[.:\s]*/i, '')
      .replace(/\bNone\s+explicitly\s+mentioned\b/gi, antagonist)
      .replace(/\bNone\b/gi, antagonist)
      .replace(/^Ding[.:\s]*/i, '')
      .replace(/^Dong[.:\s]*/i, '')
      .replace(/\s*\b(?:dong|ding)\b[.]?$/i, '')
      .trim();

    // Fix possessive typos: "Hero's", "Antagonist's"
    narration = narration.replace(new RegExp(`\\b${hero}s\\b`, 'gi'), `${hero}'s`);
    narration = narration.replace(new RegExp(`\\b${antagonist}s\\b`, 'gi'), `${antagonist}'s`);

    // --- STEP 2: Ground Truth Fallback Filling (Only if narration is missing/empty) ---
    if (!narration || narration.length < 15) {
      narration = generateManhwaTalesNarration(idx, scenes.length, seriesTitle, s);
    }

    if (!visual || visual.length < 5) {
      visual = cleanAndValidateVisualDescription(s.visualDescription || '') || `Key confrontation in scene #${idx + 1}.`;
    }

    // --- STEP 3: Natural Pronoun Smoothing (Anti-Fatigue) ---
    if (lastSubject === hero) {
      narration = narration
        .replace(new RegExp(`^${hero}'s\\b`, 'i'), 'His')
        .replace(new RegExp(`^${hero}\\b`, 'i'), 'He');
    }

      let heroMentions = 0;
      narration = narration.replace(new RegExp(`(?:(\\b(?:over|at|to|with|for|before|behind|near|from|by|beside)\\s+))?\\b${hero}(?:'s)?\\b`, 'gi'), (match, prep) => {
        heroMentions++;
        if (heroMentions === 1 && lastSubject !== hero) return match;
        const isPossessive = match.toLowerCase().endsWith("'s");
        if (isPossessive) return prep ? `${prep}his` : 'his';
        if (prep) return `${prep}him`;
        return 'he';
      });

      if (heroMentions > 0) {
        lastSubject = hero;
      }

      if (lastSubject === antagonist) {
        narration = narration
          .replace(new RegExp(`^${antagonist}'s\\b`, 'i'), 'Her')
          .replace(new RegExp(`^${antagonist}\\b`, 'i'), 'She');
      }

      let antagMentions = 0;
      narration = narration.replace(new RegExp(`(?:(\\b(?:over|at|to|with|for|before|behind|near|from|by|beside)\\s+))?\\b${antagonist}(?:'s)?\\b`, 'gi'), (match, prep) => {
        antagMentions++;
        if (antagMentions === 1 && lastSubject !== antagonist) return match;
        const isPossessive = match.toLowerCase().endsWith("'s");
        if (isPossessive) return prep ? `${prep}her` : 'her';
        if (prep) return `${prep}her`;
        return 'she';
      });

      if (antagMentions > 0) {
        lastSubject = antagonist;
      }

      if (lastSubject === accomplice) {
        narration = narration
          .replace(new RegExp(`^${accomplice}'s\\b`, 'i'), 'His')
          .replace(new RegExp(`^${accomplice}\\b`, 'i'), 'He');
      }

      let accompliceMentions = 0;
      narration = narration.replace(new RegExp(`(?:(\\b(?:over|at|to|with|for|before|behind|near|from|by|beside)\\s+))?\\b${accomplice}(?:'s)?\\b`, 'gi'), (match, prep) => {
        accompliceMentions++;
        if (accompliceMentions === 1 && lastSubject !== accomplice) return match;
        const isPossessive = match.toLowerCase().endsWith("'s");
        if (isPossessive) return prep ? `${prep}his` : 'his';
        if (prep) return `${prep}him`;
        return 'he';
      });

      if (accompliceMentions > 0) {
        lastSubject = accomplice;
      }

    // Clean up any remaining visual mismatches across scenes:
    // Visual truth 1: Never mention sun artifact being vulnerable unless explicitly in frame
    if (!visLower.includes('artifact') && !visLower.includes('rings')) {
      narration = narration
        .replace(/,\s*leaving\s+the\s+(?:coveted\s+)?sun\s+artifact\s+vulnerable[.]?/gi, '.')
        .replace(/leaving\s+the\s+(?:coveted\s+)?sun\s+artifact\s+vulnerable/gi, 'leaving the ancient battlefield in silence')
        .replace(/revealing\s+the\s+(?:coveted\s+)?sun\s+artifact/gi, 'marking the end of a grueling struggle');
    }

    // Visual truth 2: Establishing shot truth: Pure atmospheric environment, no future struggle predictions
    if (idx === 0 || s.panelIndex === 0) {
      narration = narration
        .replace(/,\s*a\s+haunting\s+backdrop\s+to\s+the\s+epic\s+struggle\s+ahead[.]?/gi, '.')
        .replace(/,\s*a\s+grim\s+foreshadowing\s+of\s+what\s+lies\s+ahead[.]?/gi, '.')
        .replace(/epic\s+struggle\s+ahead/gi, 'ancient ruins');
    }

    // Capitalize and punctuate
    narration = narration.trim();
    if (narration.length > 0) {
      narration = narration.charAt(0).toUpperCase() + narration.slice(1);
      if (!/[.!?]$/.test(narration)) narration += '.';
    }

    // Recalibrate timing to words (~2.3 words/sec + 0.6 buffer)
    const words = narration.split(/\s+/).filter(Boolean).length;
    const estimatedSeconds = Math.max(3.2, Math.round((words / 2.3 + 0.6) * 10) / 10);

    return {
      ...s,
      narration,
      visualDescription: visual,
      characters: chars,
      estimatedSeconds,
      keep: s.keep !== undefined ? s.keep : true,
      narrativeValue: s.narrativeValue || 'medium',
      flagReason: s.flagReason,
      valuePillarScores: s.valuePillarScores,
      continuity: s.continuity,
      bannedAssumptions: s.bannedAssumptions
    };
  });
}

/**
 * 3. Local Storyboard Recap Script Generation (Engineered from Manhwa Tales Formula)
 * - 10-Word Instant Hook (Opening Scene)
 * - Transformative Narration (tension, strategy, emotional subtext - never reading bubbles like an audiobook)
 * - Dynamic Pacing & Text Bursts (15-25 words for combat/shock, 25-35 words for strategy/plot)
 * - Cinematic Directing (Smart Camera Motions & none SFX)
 * - Narrative Text Folding (seamlessly fold pruned chapter title cards into next scene)
 */
function generateManhwaTalesNarration(
  index: number,
  total: number,
  seriesTitle: string,
  panel?: { visualDescription?: string; ocrText?: string; titleFoldedText?: string }
): string {
  const progress = total <= 1 ? 0 : index / (total - 1);
  const title = seriesTitle || 'this story';
  const vis = (panel?.visualDescription || '').trim();
  const visLower = vis.toLowerCase();
  const rawOcr = (panel?.ocrText || '').trim();
  const ocr = sanitizeOcrText(rawOcr);
  const ocrLower = ocr.toLowerCase();
  // Title / end-card text is never narrated. It used to be folded into the
  // next scene as "lore"; the operator wants it gone from the script entirely.
  const safeTitleCtx = '';

  // Helper: clean visual description from technical keywords and speech noise
  function condenseVisual(desc: string, maxLen = 120): string {
    return cleanAndValidateVisualDescription(desc, maxLen);
  }

  const condensed = condenseVisual(vis);
  const hasRealVisual = condensed.length > 8 && !/characters speaking/i.test(condensed);

  // 1. Digital countdown timer / bomb clock detection
  const isBombTimer = /00:\d\d|\b(?:countdown|timer|seconds?|bomb|detonat|explosive|clock|digital)\b/i.test(ocrLower + ' ' + visLower);
  if (isBombTimer) {
    return (index % 2 === 0)
      ? `With precious seconds ticking away on the digital timer, every heartbeat counts in a desperate race against imminent destruction.`
      : `The countdown relentlessly approaches zero, leaving no margin for error in the heart-pounding escape.`;
  }

  // 2. Modern tactical operative / corridor / firearms / knives
  const isTacticalCombat = /(?:knife|knives|dagger|gun|firearm|pistol|corridor|hallway|tactical|operative|assassin|stealth|crouch|flank)/i.test(ocrLower + ' ' + visLower);
  if (isTacticalCombat) {
    return (index % 2 === 0)
      ? `Moving with lethal precision through the corridor, our operative prepares to neutralize the threat before an alarm can sound.`
      : `Cornered in the narrow passage, he braces for the clash ahead, exploiting a split-second opening with lethal speed.`;
  }

  // 3. Night sky / cliff / landscape establishing
  const isNightOrLandscape = /(?:moon|night|sky|cliff|ruins|wasteland|landscape|mountain)/i.test(visLower);
  if (isNightOrLandscape && ocr.length < 15) {
    return (index % 2 === 0)
      ? `Beneath the shadows of the night sky, an ominous quiet descends over the landscape before the battle unfolds.`
      : `Under the pale glow of the moon, danger brews in the silence, heralding an inevitable confrontation.`;
  }

  // 4. Grounded dialogue transmutation from actual OCR
  if (ocr && ocr.length >= 4 && !isScanlationOrPromoText(ocr)) {
    const transmuted = transmuteDialogueToRecapProse(ocr, {
      hero: 'our protagonist',
      antagonist: 'his adversary',
      ocrText: ocr
    });
    if (transmuted && transmuted.length >= 18 && !transmuted.toLowerCase().includes('suffocating silence')) {
      return transmuted;
    }
  }

  // 5. Sentiment & subtext based variety (Never repeat identical lines!)
  const isDreadOrShock = /opened my eyes|here|what (is|are)|who (is|are)|impossible|monster|demon|shadow|danger|fear|run|flee|hide|dark|creature|trap|chilling|shiver|tremble/i.test(ocrLower) ||
    /shock|horror|fear|terror|stun|gasp|widen|disbelief|freeze|shiver|tremble|suspense/i.test(visLower);

  const isCombatOrDefiance = /kill|die|defeat|strike|slash|punch|won't|never|stop|yield|smash|destroy|crush|blade|sword|fist|attack|fight|blood/i.test(ocrLower) ||
    /slash|strike|sword|blade|punch|blast|attack|fire|dodge|blood|hit|kick|weapon|clash/i.test(visLower);

  const isAwakeningOrSystem = /system|level|quest|rank|awaken|power|mana|magic|skill|unlock|evolve|hidden|authority/i.test(ocrLower) ||
    /reveal|transform|awaken|evolve|unlock|emerge|appear|glow|aura|power up/i.test(visLower);

  const isMockeryOrArrogance = /weak|trash|fool|pathetic|die like|laugh|beg|kneel|pest/i.test(ocrLower);

  // Opening Scene Hook
  if (index === 0) {
    if (safeTitleCtx) {
      return `${safeTitleCtx} kicks off as our protagonist faces lethal, insurmountable danger.`;
    }
    if (isCombatOrDefiance) {
      return `Cornered by lethal danger, our protagonist stood marked for death.`;
    }
    return `Trapped in enemy territory, our protagonist was supposed to die today.`;
  }

  if (isDreadOrShock) {
    const dreadLines = [
      `A cold tremor runs through him as the terrifying gravity of the situation takes hold.`,
      `Every survival instinct screams at him to move, realizing the imminent danger lurking just steps away.`,
      `Frozen in disbelief, he faces the horrifying truth that retreat is no longer an option.`,
      `Before he can even formulate a plan, chilling dread settles in, raising the stakes to an absolute fever pitch.`
    ];
    return dreadLines[index % dreadLines.length];
  }

  if (isCombatOrDefiance) {
    const combatLines = [
      `Refusing to yield an inch, he steels his resolve and braces for the devastating impact of the oncoming clash.`,
      `Exploiting a split-second gap in the enemy's stance, our fighter drives forward with relentless momentum.`,
      `With lethal consequences riding on a single mistake, he channels every ounce of focus into a decisive counter-strike.`,
      `The clash erupts with ferocious energy, proving that neither side intends to back down without bloodshed.`
    ];
    return combatLines[index % combatLines.length];
  }

  if (isAwakeningOrSystem) {
    return `In an extraordinary turn of events, an unexpected surge of capability shatters all previous calculations.`;
  }

  if (isMockeryOrArrogance) {
    return `Little did the enemy realize, their arrogant overconfidence had already walked them straight into his trap.`;
  }

  // 6. Grounded in visual action if no dialogue sentiment was detected
  if (hasRealVisual) {
    let visualSubject = condensed
      .replace(/^(a|an|the)\s+/i, '')
      .replace(/^dialogue:\s*/i, '')
      .replace(/^characters?\s+in\s+focused\s+dialogue:\s*/i, '');
    if (visualSubject.toLowerCase().includes('scene #') || 
        visualSubject.toLowerCase().includes('story action') || 
        visualSubject.toLowerCase().includes('action sequence') ||
        visualSubject.toLowerCase().includes('focused dialogue') ||
        visualSubject.toLowerCase().includes('dialogue:') ||
        /[\u4e00-\u9fa5]/.test(visualSubject) ||
        visualSubject.length < 5) {
      visualSubject = 'the escalating crisis';
    }
    if (progress < 0.3) {
      return `With tension escalating, focus shifts to ${visualSubject.toLowerCase()}, setting the stage for an explosive confrontation.`;
    } else if (progress < 0.7) {
      return `Every move becomes critical as focus falls on ${visualSubject.toLowerCase()}, pulling both combatants deeper into the conflict.`;
    }
    return `Pushing the stakes to their absolute limit, ${visualSubject.toLowerCase()} marks a pivotal turning point in the battle.`;
  }

  // 5. Chapter title folded in
  if (safeTitleCtx) {
    return `${safeTitleCtx}—the story shifts seamlessly into the next escalating confrontation of the chapter.`;
  }

  // 6. Climax / Pacing fallbacks
  if (progress > 0.85) {
    return `As the dust settles, a sudden shift in power leaves the entire outcome hanging by a thread on an unforgettable cliffhanger.`;
  }
  return `Anticipating the danger by a fraction of a second, our protagonist maintains laser focus to survive the unfolding crisis.`;
}

/**
 * 5. Local YouTube Viral Packaging Generator
 */
