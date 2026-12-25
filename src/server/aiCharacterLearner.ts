/**
 * Autonomous Multi-Modal Character Discovery & Tracking Learner
 * 
 * Open-ended Cast Intelligence Engine:
 * Dynamically identifies ANY number of characters (2, 4, 6, 8, 12+) from comic/manhwa panels
 * through linguistic vocatives in dialogue, visual figure clustering across scenes,
 * and deep storytelling synthesis.
 * 
 * Supports on-demand addition: automatically detects and registers new characters
 * whenever they enter the story across new or updated panels.
 * 
 * ZERO HARDCODED NAMES OR HARD LIMITS - Universal for any Manga / Manhwa series.
 */

import { CharacterDossierItem, CharacterRelationship, StoryCharacter, CharacterPowerUpState } from '../types/recap.js';
import { sanitizeOcrText } from '../utils/scanlationCleaner.js';
import { isPlaceholderCastName, normalizeCastKey, discoverRecurringDescriptors } from './castIdentity.js';

/**
 * Folds duplicate dossier entries into one person.
 *
 * Discovery runs twice over the chapter (named figures from dialogue + role
 * figures from vision). That reliably produced pairs like "The Protagonist"
 * and "The Bullied Student" for the same character. This pass keeps the real
 * or descriptive name, absorbs the placeholder as an alias, and unions the
 * visual identifiers / wardrobes / relationships.
 */
export function consolidateDossier(dossier: CharacterDossierItem[]): CharacterDossierItem[] {
  const itemKeys = (item: CharacterDossierItem): string[] =>
    [item.name, item.canonicalName, ...(item.aliases || [])]
      .filter((n): n is string => !!n && n.trim().length > 0)
      .map(normalizeCastKey)
      .filter(Boolean);

  const groups: CharacterDossierItem[][] = [];

  for (const item of dossier) {
    const keys = new Set(itemKeys(item));
    let target = groups.find((group) =>
      group.some((other) => itemKeys(other).some((key) => keys.has(key)))
    );

    if (!target) {
      // A role placeholder ("The Protagonist") and a named figure with the same
      // role are the same person. Two named figures are never merged this way.
      target = groups.find((group) => {
        const other = group[0];
        if (isPlaceholderCastName(other.name) === isPlaceholderCastName(item.name)) return false;
        return normalizeCastKey(other.role) === normalizeCastKey(item.role);
      });
    }

    if (target) target.push(item);
    else groups.push([item]);
  }

  return groups.map((group) => {
    const primary = group.find((g) => !isPlaceholderCastName(g.name)) || group[0];

    const aliases = new Set<string>();
    for (const item of group) {
      for (const alias of [item.name, item.canonicalName, ...(item.aliases || [])]) {
        if (!alias) continue;
        if (normalizeCastKey(alias) === normalizeCastKey(primary.name)) continue;
        if (isPlaceholderCastName(alias)) continue;
        aliases.add(alias.trim());
      }
    }

    const identifiers = new Set<string>();
    for (const item of group) {
      const bv = item.baseVisuals || ({} as CharacterDossierItem['baseVisuals']);
      if (bv.hair) identifiers.add(bv.hair);
      if (bv.clothingDescription) identifiers.add(bv.clothingDescription);
      for (const id of bv.keyIdentifiers || []) if (id) identifiers.add(id);
    }

    const wardrobes = [...group.flatMap((g) => g.wardrobes || [])].reduce<CharacterDossierItem['wardrobes']>(
      (acc, w) => {
        if (!w || acc!.some((e) => normalizeCastKey(e.description) === normalizeCastKey(w.description))) return acc;
        acc!.push(w);
        return acc;
      },
      []
    );

    const relationships = [...group.flatMap((g) => g.relationships || [])].reduce<CharacterRelationship[]>(
      (acc, r) => {
        if (!r || acc.some((e) => normalizeCastKey(e.targetName) === normalizeCastKey(r.targetName))) return acc;
        acc.push(r);
        return acc;
      },
      []
    );

    return {
      ...primary,
      name: primary.name,
      canonicalName: primary.canonicalName || primary.name,
      aliases: Array.from(aliases),
      role: primary.role,
      relationships,
      baseVisuals: {
        ...(primary.baseVisuals || {}),
        keyIdentifiers: Array.from(identifiers)
      },
      wardrobes: wardrobes && wardrobes.length > 0 ? wardrobes : primary.wardrobes
    } as CharacterDossierItem;
  });
}

/**
 * Optional LLM callback for deep character-profile synthesis.
 * The default discovery path is pure regex (no network). Pass a callback
 * (e.g. from a cloud provider) to enable LLM-synthesized personality/motivations.
 */
export type LLMChatFn = (
  messages: Array<{ role: string; content: string }>,
  model?: string
) => Promise<string | null>;

export interface LocalModelOptions {
  ollamaUrl?: string;
  visionModel?: string;
  textModel?: string;
}

export interface CharacterDiscoveryInputPanel {
  panelIndex: number;
  ocrText?: string;
  visualDescription?: string;
  aspectRatio?: number;
}

export interface CharacterDiscoveryResult {
  characters: StoryCharacter[];
  characterDossier: CharacterDossierItem[];
  protagonistName: string;
  antagonistName: string;
  narrativeArc: string;
  synopsis: string;
}

export interface DiscoveredDialogueEntity {
  name: string;
  canonicalName: string;
  titles: string[];
  inferredRole: 'protagonist' | 'antagonist' | 'supporting' | 'monster';
  mentionedInScenes: number[];
  sampleQuotes: string[];
  relationships: CharacterRelationship[];
}

export interface DiscoveredVisualEntity {
  entityId: string;
  name: string;
  suggestedRole: 'protagonist' | 'antagonist' | 'supporting' | 'monster';
  gender: 'male' | 'female' | 'monster' | 'unknown';
  hair?: string;
  eyeColor?: string;
  facialFeatures?: string;
  clothingDescription?: string;
  powerUpStates?: import('../types/recap.js').CharacterPowerUpState[];
  keyIdentifiers: string[];
  sceneIndices: number[];
  wardrobes: Array<{ outfitId: string; description: string; sceneIndices: number[] }>;
}

const ENGLISH_STOP_AND_GRAMMAR_WORDS = new Set([
  'were', 'there', 'they', 'them', 'their', 'theirs', 'this', 'that', 'these', 'those',
  'what', 'why', 'where', 'when', 'who', 'whom', 'whose', 'which', 'how',
  'is', 'are', 'was', 'am', 'be', 'been', 'being', 'have', 'has', 'had', 'having',
  'do', 'does', 'did', 'doing', 'can', 'could', 'will', 'would', 'shall', 'should', 'may', 'might', 'must',
  'it', 'its', 'he', 'him', 'his', 'she', 'her', 'hers', 'we', 'us', 'our', 'ours', 'you', 'your', 'yours', 'i', 'me', 'my', 'mine',
  'not', 'no', 'yes', 'if', 'as', 'so', 'but', 'and', 'or', 'nor', 'yet', 'for',
  'because', 'although', 'since', 'unless', 'while', 'whereas', 'either', 'neither',
  'with', 'at', 'from', 'into', 'during', 'including', 'until', 'against', 'among', 'throughout',
  'despite', 'towards', 'upon', 'concerning', 'about', 'above', 'over', 'across', 'behind',
  'under', 'before', 'after', 'beneath', 'beside', 'between', 'down', 'during', 'except', 'inside', 'outside',
  'just', 'only', 'even', 'then', 'now', 'here', 'again', 'already', 'also', 'never', 'always', 'sometimes',
  'someone', 'anyone', 'everyone', 'nobody', 'somebody', 'anybody', 'everybody',
  'something', 'anything', 'everything', 'nothing',
  'somewhere', 'anywhere', 'everywhere', 'nowhere',
  'more', 'most', 'less', 'least', 'many', 'much', 'few', 'fewer', 'some', 'any', 'all', 'both', 'each', 'every', 'other', 'another',
  'please', 'thank', 'thanks', 'welcome', 'hello', 'goodbye', 'sorry', 'excuse', 'pardon',
  'listen', 'look', 'wait', 'stop', 'hurry', 'help', 'die', 'kill', 'run', 'come', 'go', 'see', 'watch', 'stand', 'get',
  'okay', 'alright', 'fine', 'yeah', 'nope', 'nah', 'huh', 'damn', 'shit', 'fuck', 'bastard', 'idiot', 'fool',
  'chapter', 'scene', 'panel', 'volume', 'season', 'episode', 'page', 'scan', 'credit', 'translation', 'discord', 'patreon'
]);

/**
 * Validates that an extracted name is a genuine storytelling name and not a prompt leakage placeholder.
 */
export function isValidCharacterName(name: string): boolean {
  if (!name || typeof name !== 'string') return false;
  const clean = name.trim();
  if (clean.length < 2 || clean.length > 35) return false;

  const forbiddenPlaceholders = [
    'none', 'none explicitly mentioned', 'not mentioned', 'unknown', 'n/a', 'null',
    'the protagonist', 'the hero', 'the antagonist', 'the villain', 'the character',
    'main character', 'unnamed', 'unidentified', 'adversary', 'enemy', 'undefined',
    'in peace', 'die in peace', 'peace', 'die', 'kill', 'good care', 'care of',
    'someone', 'anyone', 'everyone', 'nobody', 'character', 'person'
  ];

  // Camera framings, transitions and locations are NOT people. The vision pass
  // sometimes returns "Close-up of a Man", "Wide shot of the campus" or "A stark
  // white panel" as a "character", and those became cast entries that the
  // narrator then treated as people ("Close-up of a Man assesses Close-up of a
  // Man's fighting ability"). Reject them before they reach the cast.
  const CAMERA_FRAMING_PATTERN = /\b(close-?up|wide\s+shot|medium\s+shot|full\s+shot|low-?angle|high-?angle|pan|zoom|cut|fade|transition|establishing|stark|blank|obscured|partially\s+visible|maintaining\s+scene)\b/i;
  const LOCATION_PATTERN = /\b(university|school|campus|hallway|corridor|locker\s+room|alley|warehouse|field|grass|pavement|building|classroom|office|room|street|dirt\s+path|guardrail|rail|roof|door|table|floor|ground|window|car|motorcycle|helmet|city|sky|sunset|sign|nameplate|glasses|backpack|cigarette|cough|blood|tears|sweat)\b/i;

  const lower = clean.toLowerCase();
  for (const f of forbiddenPlaceholders) {
    if (lower === f || lower.startsWith('none ') || lower.includes('explicitly mentioned') || lower === 'in peace') {
      return false;
    }
  }

  // Reject anything that reads like a camera direction, a transition, or a
  // setting rather than a person.
  if (CAMERA_FRAMING_PATTERN.test(clean)) return false;
  if (/\b(shot|panel|frame|scene|image|artwork|backdrop|foreground|background)\b/i.test(clean)
      && /\b(of|shows|depicts|displays|obscures|maintains)\b/i.test(clean)) return false;
  // A name that is mostly location nouns is a setting, not a person.
  const nameWords = lower.split(/\s+/).filter(Boolean);
  if (nameWords.length >= 2 && nameWords.every(w => LOCATION_PATTERN.test(w))) return false;
  // "The Lead Operative" is the discovery prompt's own example phrase; reject it
  // so it cannot become the protagonist's canonical name.
  if (lower === 'the lead operative' || lower === 'the shadow assassin' || lower === 'squad commander') return false;

  // A name whose modifiers are only state adjectives is a description of a pose,
  // not an identity: "Lone Figure", "Fallen Figure", "Battered Young Man",
  // "the hallway as another man". Distinctive modifiers ("Blue-haired Man",
  // "Suited Man", "Masked Man", "The Bully Leader", "The Stern Guardian") are
  // fine, so only reject when every modifier is a state word.
  const BARE_ROLE_NOUNS = new Set(['figure', 'person', 'man', 'woman', 'boy', 'girl', 'student', 'adult', 'teen', 'teenager', 'youth', 'kid', 'child']);
  const STATE_ADJECTIVES = new Set([
    'lone', 'fallen', 'battered', 'bruised', 'bloodied', 'injured', 'wounded', 'broken',
    'crushed', 'defeated', 'falling', 'lying', 'seated', 'crouched', 'kneeling', 'standing',
    'walking', 'running', 'crying', 'screaming', 'shouting', 'smiling', 'shocked', 'pained',
    'distressed', 'terrified', 'fearful', 'angry', 'furious', 'determined', 'resigned',
    'exhausted', 'collapsed', 'unconscious', 'dead', 'still', 'motionless', 'hurt', 'sweat'
  ]);
  // "Young Man" and "Older Man" are legitimate cast labels, so an age word alone
  // is not a state adjective. But "Battered Young Man" is a pose description —
  // one state word plus an age word is still a pose, not an identity.
  const AGE_MODIFIERS = new Set(['young', 'older', 'old', 'elderly', 'aged']);
  if (nameWords.length >= 2 && BARE_ROLE_NOUNS.has(nameWords[nameWords.length - 1])) {
    const modifiers = nameWords.slice(0, -1).filter(w => !['the', 'a', 'an'].includes(w));
    // Only reject when we HAVE modifiers and they're all state words. An empty
    // list means the label was just "The Student", which is a valid descriptor.
    if (modifiers.length > 0) {
      const allState = modifiers.every(w => STATE_ADJECTIVES.has(w));
      const allStateOrAge = modifiers.every(w => STATE_ADJECTIVES.has(w) || AGE_MODIFIERS.has(w));
      const hasState = modifiers.some(w => STATE_ADJECTIVES.has(w));
      if (allState || (allStateOrAge && hasState)) return false;
    }
  }

  // A name that mentions a setting ("the hallway as another man") is a
  // location, not a person — unless it also carries a distinctive modifier
  // that is neither a location noun nor a generic adjective.
  const GENERIC_ADJ = new Set(['young', 'old', 'fallen', 'lone', 'poor', 'rich', 'dark', 'light', 'big', 'small', 'little', 'good', 'bad', 'tall', 'short', 'weak', 'strong', 'thin', 'full', 'empty', 'clean', 'dirty', 'wet', 'dry', 'dead', 'alive', 'blind', 'deaf', 'dumb', 'mute', 'new', 'used', 'free', 'paid', 'public', 'private', 'secret', 'open', 'closed', 'loose', 'tight', 'smooth', 'rough', 'hard', 'soft', 'sharp', 'dull', 'straight', 'curved', 'flat', 'round', 'deep', 'shallow', 'wide', 'narrow', 'high', 'low', 'heavy', 'first', 'last', 'next', 'previous', 'single', 'double', 'main', 'other']);
  const DISTINCTIVE = (w: string) => w.length > 3 && !GENERIC_ADJ.has(w) && !LOCATION_PATTERN.test(w);
  if (nameWords.some(w => LOCATION_PATTERN.test(w)) && !nameWords.some(w => DISTINCTIVE(w))) return false;

  // A few labels the vision pass produced that are descriptions of a state, not
  // a person. Kept explicit rather than inferred, so a real "Fallen" or
  // "Figure" in a different context is not accidentally blocked.
  const STATE_DESCRIPTIONS = new Set(['fallen figure', 'lying figure', 'seated figure', 'crouched figure', 'standing figure', 'smiling face', 'shocked face', 'pained face', 'bloodied face', 'bruised face']);
  if (STATE_DESCRIPTIONS.has(lower)) return false;

  // Reject names with punctuation like quotation marks, colons, or brackets
  if (/[:;{}[\]()"`]/.test(clean)) return false;

  // Linguistic Stop Word & Grammar Phrase Guard (prevents "Were There", "Why Did", "Could It", etc.)
  const words = lower.split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;

  // If every word in the candidate is a common English grammar/stop word -> REJECT
  if (words.every(w => ENGLISH_STOP_AND_GRAMMAR_WORDS.has(w))) {
    return false;
  }

  // If candidate starts with an auxiliary verb, question word, or conversational particle -> REJECT
  const firstWord = words[0];
  const lastWord = words[words.length - 1];
  if (
    /^(were|was|are|is|am|do|does|did|could|would|should|can|will|have|has|had|what|why|where|when|who|how|if|because|although|listen|look|wait|stop|here|there)$/.test(firstWord)
  ) {
    return false;
  }
  if (
    /^(there|here|then|now|too|yet|again|also|already|out|in|on|at|by|from|to|for|with)$/.test(lastWord)
  ) {
    return false;
  }

  return true;
}

/**
 * Sanitizes an extracted character name by stripping trailing prepositions, pronouns, or punctuation.
 */
export function sanitizeExtractedName(raw: string): string {
  if (!raw) return '';
  let clean = raw.trim();
  // Strip trailing prepositions, pronouns, or conjunctions
  clean = clean.replace(/\s+(?:for|to|with|and|or|by|at|from|in|on|you|me|us|him|her|them|now|then|too|just)\b.*$/gi, '').trim();
  // Strip leading punctuation
  clean = clean.replace(/^[^a-zA-Z]+/, '').trim();
  // Strip trailing punctuation
  clean = clean.replace(/[^a-zA-Z]+$/, '').trim();
  return clean;
}

/**
 * Extracts ALL named entities from dialogue across scenes using linguistic patterns.
 * Handles ANY number of characters: protagonists, antagonists, mentors, commanders, elders, allies, monsters.
 */
export function extractAllDialogueEntities(
  observations: Array<{ sceneNumber: number; ocrText: string; visualDescription: string }>
): DiscoveredDialogueEntity[] {
  const entityMap = new Map<string, DiscoveredDialogueEntity>();

  const registerEntity = (
    rawName: string,
    sceneNum: number,
    quote: string,
    title?: string,
    roleHint?: 'protagonist' | 'antagonist' | 'supporting' | 'monster'
  ) => {
    const clean = sanitizeExtractedName(rawName);
    if (!isValidCharacterName(clean)) return;

    const key = clean.toLowerCase();
    let existing = entityMap.get(key);
    if (!existing) {
      existing = {
        name: clean,
        canonicalName: clean,
        titles: [],
        inferredRole: roleHint || 'supporting',
        mentionedInScenes: [],
        sampleQuotes: [],
        relationships: []
      };
      entityMap.set(key, existing);
    }

    if (title && !existing.titles.includes(title)) {
      existing.titles.push(title);
    }
    if (!existing.mentionedInScenes.includes(sceneNum - 1)) {
      existing.mentionedInScenes.push(sceneNum - 1);
    }
    if (quote && existing.sampleQuotes.length < 5) {
      existing.sampleQuotes.push(quote.slice(0, 120));
    }
    if (roleHint && existing.inferredRole === 'supporting') {
      existing.inferredRole = roleHint;
    }
  };

  observations.forEach(o => {
    const ocr = o.ocrText;
    if (!ocr) return;

    // 1. Honorific and Professional Titles + Name (Elders, Doctors, Commanders, Generals, Royals)
    const titleRegex = /(?:Master|Elder|Grandmaster|Doctor|Captain|Commander|General|Lord|Lady|Emperor|Empress|King|Queen|Prince|Princess|Patriarch|Matriarch|Leader|Chief|Senior|Junior|Brother|Sister|Uncle|Aunt|Dean|Chancellor|Priest|Knight|Mage|Saint|Saintess)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/g;
    let match: RegExpExecArray | null;
    while ((match = titleRegex.exec(ocr)) !== null) {
      const fullTitleMatch = match[0].split(/\s+/)[0];
      registerEntity(match[1], o.sceneNumber, ocr, fullTitleMatch, 'supporting');
    }

    // 2. Direct Vocatives in High-Stakes Dialogue (addressed to target or companion)
    // e.g. "Arthur, hurry!", "Elena, watch out!", "Ren, get behind cover!"
    const vocativeTargetRegex = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)[,!]\s+(?:just\s+die|die|wake\s+up|hurry|run|get\s+(?:back|down|behind|out|in|away|over)|take\s+cover|watch\s+out|look\s+out|stand\s+down|surrender|duck|move|behind\s+you|focus|stay\s+(?:back|down|close)|hold\s+on)/g;
    while ((match = vocativeTargetRegex.exec(ocr)) !== null) {
      registerEntity(match[1], o.sceneNumber, ocr, undefined, 'protagonist');
    }

    // Direct sentence-opening address: e.g. "Ren, get behind cover before the sniper locks on!"
    const sentenceOpeningAddress = /^[“"']?\s*([A-Z][a-z]+)\s*,\s+[a-z]/;
    const startMatch = ocr.match(sentenceOpeningAddress);
    if (startMatch && isValidCharacterName(startMatch[1])) {
      registerEntity(startMatch[1], o.sceneNumber, ocr, undefined, 'protagonist');
    }

    // 3. Preceding Vocatives (e.g. "Die, Vance!", "Farewell, Arthur", "Save us, Vance!")
    const directAddressRegex = /(?:die\s+in\s+peace|farewell|goodbye|curse\s+you|save\s+us|forgive\s+me),?\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/g;
    while ((match = directAddressRegex.exec(ocr)) !== null) {
      const candidate = match[1];
      const isHostile = /die|curse/i.test(match[0]);
      registerEntity(candidate, o.sceneNumber, ocr, undefined, isHostile ? 'protagonist' : 'supporting');
    }

    // 4. Third-Person Targeted Actions (e.g. "protect Arthur", "leave Vance to me")
    const thirdPartyActionRegex = /(?:take\s+good\s+care\s+of|leave|protect|serve|avenge)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/g;
    while ((match = thirdPartyActionRegex.exec(ocr)) !== null) {
      registerEntity(match[1], o.sceneNumber, ocr, undefined, 'antagonist');
    }

    // 5. Self Identification (e.g. "I am Vance", "Call me Elena", "My name is Chen")
    const selfIntroRegex = /(?:I\s+am|call\s+me|my\s+name\s+is|known\s+as)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/g;
    while ((match = selfIntroRegex.exec(ocr)) !== null) {
      registerEntity(match[1], o.sceneNumber, ocr, undefined, 'supporting');
    }

    // 6. Visual Description Proper Noun Subject Detection (e.g. "Ren grips a tactical knife...")
    if (o.visualDescription) {
      const visSubjectMatch = o.visualDescription.match(/^([A-Z][a-z]+)\s+(?:grips|takes|stands|surrounds|leaps|strikes|runs|draws|fights|wakes|holds|prepares|activates|neutralizes|fires)/);
      if (visSubjectMatch && isValidCharacterName(visSubjectMatch[1])) {
        registerEntity(visSubjectMatch[1], o.sceneNumber, ocr || o.visualDescription, undefined, 'protagonist');
      }
    }
  });

  return Array.from(entityMap.values());
}

/**
 * Extracts distinct visual character entities and archetypes across scenes.
 * Clusters figures dynamically based on actual visual descriptions, clothing, weapons, and power-up cues.
 */
export function extractAllVisualEntities(
  observations: Array<{ sceneNumber: number; ocrText: string; visualDescription: string }>
): DiscoveredVisualEntity[] {
  const visualEntities: DiscoveredVisualEntity[] = [];

  const allVisJoined = observations.map(o => o.visualDescription || '').join(' ').toLowerCase();
  const allOcrJoined = observations.map(o => o.ocrText || '').join(' ').toLowerCase();
  const fullContext = `${allVisJoined} ${allOcrJoined}`;

  const isTactical = /knife|knives|dagger|gun|rifle|pistol|corridor|hallway|tactical|operative|assassin|stealth|crouch|soldier|mercenary|killer|son-in-law|bullet|sniper/i.test(fullContext);
  const isFantasy = /magic|mana|spell|sword|blade|cultivat|relic|dungeon|monster|beast|colossus|demon|dragon/i.test(fullContext);

  // 1. Analyze observed physical traits across scenes
  const hairMatch = allVisJoined.match(/\b(black|dark|blonde|silver|white|red|brown|blue|green|spiky|short|long)\s+hair\b/i);
  const detectedHair = hairMatch ? hairMatch[0].trim() : 'dark hair';

  const eyeMatch = allVisJoined.match(/\b(glowing\s+red|crimson|gold|golden|sharp|cold|dark|blue|green|amber)\s+eyes?\b/i);
  const detectedEyes = eyeMatch ? eyeMatch[0].trim() : 'focused dark eyes';

  const clothingMatches = allVisJoined.match(/\b(tactical\s+vest|combat\s+gear|tank\s+top|hoodie|military\s+fatigue|suit|uniform|armor|plate|robe|t-shirt|cloak)\b/gi) || [];
  const uniqueClothing = Array.from(new Set(clothingMatches.map(c => c.toLowerCase())));
  const primaryClothing = uniqueClothing[0] || (isTactical ? 'tactical combat gear' : isFantasy ? 'battle armor' : 'signature attire');

  const weaponMatches = allVisJoined.match(/\b(red\s+headband|headband|mask|bandana|combat\s+knives?|knives?|dagger|assault\s+rifle|rifle|gun|pistol|sword|blade|sniper|katana)\b/gi) || [];
  const uniqueWeapons = Array.from(new Set(weaponMatches.map(w => w.toLowerCase())));

  // Check for power-up / transformed state cues across scenes
  const powerUpScenes: number[] = [];
  observations.forEach((o, idx) => {
    const text = `${o.visualDescription || ''} ${o.ocrText || ''}`.toLowerCase();
    if (/glow|glowing\s+red|crimson\s+eyes|aura|shadow\s+shroud|energy|surge|awakened|power\s*up|berserk/i.test(text)) {
      powerUpScenes.push(idx);
    }
  });

  const detectedPowerUps: CharacterPowerUpState[] = [];
  if (powerUpScenes.length > 0) {
    const hasRedEyes = /red\s+eyes|glowing\s+red|crimson/i.test(allVisJoined);
    const hasShadowAura = /shadow|aura|energy|shroud/i.test(allVisJoined);
    detectedPowerUps.push({
      stateId: 'state_awakened',
      name: hasRedEyes ? 'Awakened State / Glowing Red Eyes' : 'Power-Up / Surge State',
      triggerScenes: powerUpScenes,
      hairChange: /white|spiky|flame/i.test(allVisJoined) ? 'Hair surges with power' : undefined,
      eyeChange: hasRedEyes ? 'Glowing crimson red' : 'Intensified energy glow',
      auraOrEnergy: hasShadowAura ? 'Dark shadow shroud' : 'Surging battle aura',
      clothingChange: /torn|shroud/i.test(allVisJoined) ? 'Aura wraps around clothing' : undefined,
      description: 'Undergoes high-stakes awakening, increasing lethal precision and sensory focus.'
    });
  }

  // 2. Identify Hostile Adversary / Opposing Figure Scenes
  const hostileScenes: number[] = [];
  const patrolScenes: number[] = [];
  observations.forEach((o, idx) => {
    const text = (o.visualDescription || '').toLowerCase();
    if (/knife\s+to\s+throat|attacking\s+from\s+behind|ambush|choke\s+hold|tackle|adversary|enemy\s+combatant/i.test(text)) {
      hostileScenes.push(idx);
    } else if (/patrol|\bguards?\b|sentry|soldier\s+with\s+(?:a\s+)?rifle|hallway\s+guard/i.test(text)) {
      // `\bguards?\b` deliberately excludes "guardian": a stern guardian is a
      // family figure, not a perimeter patrol.
      patrolScenes.push(idx);
    }
  });

  // Protagonist (Central Viewpoint Figure)
  //
  // "The Lead Operative" and "The Protagonist" were hardcoded here and bypassed
  // isValidCharacterName, so the guard never saw them. Both are role placeholders,
  // not real names: for a school-hallway chapter the protagonist is a student, not
  // an operative. Use a bare descriptive moniker instead, and let the dialogue
  // pass supply a real name if one is spoken.
  const heroName = isTactical ? 'The Operative' : 'The Student';
  visualEntities.push({
    entityId: 'visual_protagonist',
    name: heroName,
    suggestedRole: 'protagonist',
    gender: 'male',
    hair: detectedHair,
    eyeColor: detectedEyes,
    clothingDescription: primaryClothing,
    keyIdentifiers: uniqueWeapons.length > 0 ? uniqueWeapons.slice(0, 4) : ['central viewpoint figure'],
    powerUpStates: detectedPowerUps,
    sceneIndices: observations.map((_, i) => i),
    wardrobes: [
      {
        outfitId: 'outfit_primary',
        description: primaryClothing,
        sceneIndices: observations.map((_, i) => i)
      }
    ]
  });

  // Antagonist / Hostile Figure (ONLY if detected in action scenes)
  if (hostileScenes.length > 0) {
    const antagName = isTactical ? 'The Ambusher' : 'The Primary Opponent';
    visualEntities.push({
      entityId: 'visual_antagonist',
      name: antagName,
      suggestedRole: 'antagonist',
      gender: 'male',
      hair: 'short dark hair',
      clothingDescription: isTactical ? 'tank top and combat gear' : 'hostile battle attire',
      keyIdentifiers: isTactical ? ['close-quarters combatant', 'target of ambush'] : ['opposing combatant'],
      sceneIndices: hostileScenes,
      wardrobes: [
        {
          outfitId: 'outfit_hostile',
          description: isTactical ? 'Combat sleeveless attire' : 'Adversary armor',
          sceneIndices: hostileScenes
        }
      ]
    });
  }

  // Supporting Patrol / Guard (ONLY if detected)
  if (patrolScenes.length > 0) {
    visualEntities.push({
      entityId: 'visual_patrol',
      name: 'The Perimeter Guard',
      suggestedRole: 'supporting',
      gender: 'male',
      clothingDescription: 'tactical guard uniform',
      keyIdentifiers: ['assault rifle', 'perimeter patrol'],
      sceneIndices: patrolScenes,
      wardrobes: [
        {
          outfitId: 'outfit_patrol',
          description: 'Standard patrol uniform',
          sceneIndices: patrolScenes
        }
      ]
    });
  }

  return visualEntities;
}

/**
 * Generates rich, complete psychological and narrative attributes for a discovered character
 * tailored dynamically to the comic's observed context, without hardcoded story leakages.
 */
export function synthesizeRichCharacterProfile(
  name: string,
  role: 'protagonist' | 'antagonist' | 'supporting' | 'monster',
  contextHint = ''
): {
  personality: string;
  motivations: string;
  conflicts: string;
  characterArc: string;
} {
  const isTactical = /killer|son-in-law|tactical|operative|assassin|corridor|rifle|knife|bomb|timer|patrol/i.test(contextHint + ' ' + name);
  const isFantasy = /magic|mana|cultivat|sword|beast|monster|demon|dungeon/i.test(contextHint + ' ' + name);

  if (isTactical) {
    switch (role) {
      case 'protagonist':
        return {
          personality: 'Tactical, observant, and deadly calm; assesses hostile perimeters and exploits enemy blind spots with lethal precision.',
          motivations: 'Neutralizing armed hostiles, fulfilling high-stakes contracts, and surviving coordinated tactical ambushes.',
          conflicts: 'Navigating enemy crossfire, timed explosives, and close-quarters assassination encounters.',
          characterArc: 'Infiltrates hostile strongholds, outmaneuvering enemy squads to turn the battlefield into an execution ground.'
        };
      case 'antagonist':
        return {
          personality: 'Aggressive, vigilant, and heavily armed; enforces strict perimeter lockdowns against intruders.',
          motivations: 'Eliminating infiltration threats and securing the hostile stronghold.',
          conflicts: 'Struggling to contain an elusive, lethal adversary moving through the shadows.',
          characterArc: 'Confronts the protagonist directly, escalating the confrontation to lethal stakes.'
        };
      case 'monster':
        return {
          personality: 'Relentless and apex; operates with mechanical or beastly lethal efficiency.',
          motivations: 'Destroying all perimeter intruders.',
          conflicts: 'Confronting high-level tactical infiltration.',
          characterArc: 'Serves as an overwhelming obstacle testing the operative\'s survival limits.'
        };
      case 'supporting':
      default:
        return {
          personality: 'Disciplined and alert; follows tactical protocols under escalating pressure.',
          motivations: 'Maintaining defense lines and reporting hostile movement.',
          conflicts: 'Caught in the crossfire of high-stakes covert operations.',
          characterArc: 'Responds to sudden ambushes as the security situation collapses.'
        };
    }
  }

  if (isFantasy) {
    switch (role) {
      case 'protagonist':
        return {
          personality: 'Resolute and battle-forged; balances disciplined combat instincts with sudden bursts of devastating power.',
          motivations: 'Overcoming lethal adversaries, protecting companions, and breaking mortal limits in the heat of battle.',
          conflicts: 'Clashing with formidable rivals in high-stakes confrontations.',
          characterArc: 'Transforms through intense trials, rising to dominate the conflict.'
        };
      case 'antagonist':
        return {
          personality: 'Ruthless, ambitious, and calculating; views adversaries as stepping stones to dominance.',
          motivations: 'Crushing opposing forces and asserting absolute supremacy.',
          conflicts: 'Facing unexpected defiance from an opponent who refuses to fall.',
          characterArc: 'Pushes the confrontation to its limits to crush the protagonist\'s defiance.'
        };
      case 'monster':
        return {
          personality: 'Primal, ferocious, and territorial; driven by overwhelming destructive might.',
          motivations: 'Crushing all intruders who step onto its domain.',
          conflicts: 'Clashing with warriors seeking to pierce its armor.',
          characterArc: 'Acts as a towering trial of combat power.'
        };
      case 'supporting':
      default:
        return {
          personality: 'Observant and cautious; navigates shifting battlefield allegiances.',
          motivations: 'Surviving lethal encounters and supporting allies.',
          conflicts: 'Navigating danger amidst escalating clashes.',
          characterArc: 'Aids key allies as the larger crisis unfolds.'
        };
    }
  }

  // Universal action defaults
  switch (role) {
    case 'protagonist':
      return {
        personality: 'Composed, strategic, and quick to adapt; reads adversaries\' intentions before they can strike.',
        motivations: 'Neutralizing immediate threats, surviving impossible odds, and seizing control of the confrontation.',
        conflicts: 'Cornered by dangerous opposition and forced into split-second life-or-death decisions.',
        characterArc: 'Adapts under extreme pressure, exploiting critical openings to reverse the momentum of battle.'
      };
    case 'antagonist':
      return {
        personality: 'Unyielding and confrontational; leverages superior position to overpower targets.',
        motivations: 'Eliminating opposition and maintaining absolute control.',
        conflicts: 'Countering the protagonist\'s unexpected resilience and maneuvers.',
        characterArc: 'Clashes directly with the protagonist, driving the tension to its peak.'
      };
    case 'monster':
      return {
        personality: 'Formidable and overwhelming; strikes with brute force.',
        motivations: 'Crushing all opposition in its path.',
        conflicts: 'Testing the limits of mortal resilience.',
        characterArc: 'Acts as the ultimate obstacle in the conflict.'
      };
    case 'supporting':
    default:
      return {
        personality: 'Pragmatic and alert; reacts quickly to sudden shifts in the conflict.',
        motivations: 'Surviving the engagement and assisting allies.',
        conflicts: 'Caught in high-stakes confrontations.',
        characterArc: 'Provides crucial tactical support as events unfold.'
      };
  }
}

/**
 * Discovers and tracks characters across the chapter panels using multi-modal clustering and LLM synthesis.
 * Handles ANY arbitrary number of characters (2, 4, 6, 8, 12+).
 */
export async function discoverAndTrackCharacters(
  panels: CharacterDiscoveryInputPanel[],
  seriesTitle = 'Manhwa Series',
  llmChat?: LLMChatFn,
  /** Names, signs and system strings read from the uncropped pages. */
  printedNames: string[] = []
): Promise<CharacterDiscoveryResult> {
  const baseUrl = '';

  // 1. Build chronological timeline ledger
  const timelineObservations = panels.map((p, idx) => {
    const ocr = sanitizeOcrText(p.ocrText || '');
    const vis = (p.visualDescription || '').trim();
    return {
      panelIndex: p.panelIndex ?? idx,
      sceneNumber: idx + 1,
      ocrText: ocr,
      visualDescription: vis
    };
  });

  const timelineSummary = timelineObservations
    .slice(0, 120)
    .map(t => {
      const parts: string[] = [];
      if (t.ocrText) parts.push(`Dialogue: "${t.ocrText}"`);
      if (t.visualDescription) parts.push(`Visual: ${t.visualDescription.slice(0, 110)}`);
      return `[Scene #${t.sceneNumber}] ${parts.join(' | ')}`;
    })
    .join('\n');

  // 2. Open-Ended Multi-Modal Discovery Graph
  const dialogueEntities = extractAllDialogueEntities(timelineObservations);
  const visualEntities = extractAllVisualEntities(timelineObservations);

  // 3. Optional Deep Story Intelligence Synthesis via LLM callback (cloud providers).
  // Pure-regex discovery still runs regardless; this only enriches profiles when a callback is supplied.
  let llmDiscovery: any = null;
  if (llmChat) {
    try {
      const extractionPrompt = `You are an elite Character Development and Storytelling Director analyzing comic/manhwa panels for "${seriesTitle}".
Scanned Chapter Timeline:
${timelineSummary || 'Action panels'}
${printedNames.length > 0 ? `
PRINTED ON THE FULL PAGES (OCR from uncropped pages; a crop may have cut it off):
${printedNames.slice(0, 24).map((name) => `- ${name}`).join('\n')}
A printed string may be a person, a place, a sign or a system window. Use one as a character name only when the art shows someone being named or addressed. A village or shop sign is not a character.
` : ''}
CRITICAL INSTRUCTIONS:
1. IDENTIFY ALL CHARACTERS: A story can have ANY number of cast members (e.g. 2, 4, 6, 8, 12, or more). List every distinct person who appears in two or more panels OR who speaks, including quiet authority figures, guardians, parents, teachers and bystanders. Do not stop at the protagonist and the main villain.
2. ONE PERSON = ONE ENTRY: Never list the same person twice under two labels. "The Protagonist" and "The Bullied Student" are one entry if they are the same boy. Likewise a masked figure and the character revealed behind the mask are one entry.
3. NAMES OVER ROLE TITLES: Prefer a name spoken in dialogue. Otherwise use one clear descriptive moniker built from the art (e.g. "The Stern Guardian", "The Blonde Bully Leader"). Do not use "The Protagonist", "The Hero", "The Antagonist", "The Villain", "Unknown" or "None" as a canonical name when any descriptive alternative exists.

   3b. A NAME MUST BE A PERSON, NOT A POSE OR A SHOT. These are all INVALID and will be thrown away:
      - Camera framings: "Close-up of a Man", "Wide shot of the campus", "A stark white panel", "A young man's white shirt".
      - Pose descriptions: "Lone Figure", "Fallen Figure", "Battered Young Man", "Seated Figure", "Smiling Face", "Bloodied Face", "Shocked Face", "Bruised Face", "Standing Figure", "Crouched Figure", "Walking Figure", "Crying Face".
      - Role placeholders: "The Protagonist", "The Hero", "The Antagonist", "The Villain", "The Lead Operative", "The Primary Adversary", "The Ambush Target", "The Perimeter Guard".
      - Locations: "the hallway as another man", "an alley as a figure".
      A valid name is a bare descriptive moniker with a distinctive modifier: "Blue-haired Man", "Suited Man", "Masked Man", "Older Man", "Young Man", "The Bully Leader", "The Stern Guardian", "The Blonde Bully", "The Bespectacled Student". If you cannot name a person, do not create an entry for them.
4. ALIASES: Put every nickname, title, honorific, masked identity, or alternate spelling used in this chapter into "aliases". A character can be "Hana" in one scene and "the class president" in another — both belong to the same entry.
5. ALLEGIANCE CAN CHANGE: "role" is the character's CURRENT stance in this chapter. If they turn (enemy becomes ally or ally becomes enemy), keep one entry and describe the turn in "characterArc" — do not create a second person.
6. STRICT ACCURACY: Ground every profile ONLY in the provided dialogue or visual descriptions of THIS chapter. NEVER invent names, relationships, or events from unrelated stories.
3. For EACH character, produce a COMPLETE storytelling profile:
   - "canonicalName": Their actual name if spoken/revealed in dialogue, OR a clear descriptive moniker based on THIS comic's visuals (e.g. "The Lead Operative", "The Shadow Assassin", "Squad Commander"). NEVER return "None", "Unknown", or English filler phrases.
   - "aliases": Any titles or nicknames used for them in dialogue.
   - "role": "protagonist", "antagonist", "supporting", or "monster".
   - "personality": 1-2 detailed sentences on their temperament and demeanor.
   - "motivations": What drives them in this chapter?
   - "conflicts": The central dilemma or danger they face.
   - "characterArc": How they transform or progress.
   - "relationships": Array of { "targetName": string, "relationType": "ally" | "rival" | "enemy" | "family" | "accomplice", "description": string }.
   - "baseVisuals": { "gender": "male" | "female" | "monster" | "unknown", "hair": "string", "eyeColor": "string", "clothingDescription": "string", "keyIdentifiers": ["string"] }.
   - "powerUpStates": Array of { "stateId": "string", "name": "string", "triggerScenes": [number], "hairChange": "string", "eyeChange": "string", "auraOrEnergy": "string", "clothingChange": "string", "description": "string" }.
   - "wardrobes": Array of { "outfitId": "string", "description": "string", "sceneIndices": [number] }.
4. Synthesize the Narrative Arc:
   - "protagonistName": Name of the main lead.
   - "antagonistName": Name of the primary adversary if one exists, or "Hostile Forces".
   - "overallNarrativeArc": 1-paragraph summary of the full chapter's story progression.
   - "synopsis": 2-3 sentence high-tension synopsis.

Respond strictly in JSON:
{
  "protagonistName": "string",
  "antagonistName": "string",
  "overallNarrativeArc": "string",
  "synopsis": "string",
  "characters": [
    {
      "name": "string",
      "aliases": ["string"],
      "role": "protagonist",
      "personality": "string",
      "motivations": "string",
      "conflicts": "string",
      "characterArc": "string",
      "relationships": [],
      "baseVisuals": {
        "gender": "male",
        "hair": "string",
        "eyeColor": "string",
        "clothingDescription": "string",
        "keyIdentifiers": ["string"]
      },
      "powerUpStates": [],
      "wardrobes": []
    }
  ]
}`;

    const rawJson = await llmChat(
        [{ role: 'user', content: extractionPrompt }],
        undefined
      );

      if (rawJson) {
        const parsed = JSON.parse(rawJson);
        if (parsed && Array.isArray(parsed.characters) && parsed.characters.length > 0) {
          llmDiscovery = parsed;
        }
      }
    } catch (err) {
      console.warn('[AI Character Learner] LLM synthesis notice:', err);
    }
  }

  // 4. Assemble Ground Truth Characters from LLM Discovery OR Fallback Graph
  let characterDossier: CharacterDossierItem[] = [];
  const storyCharacters: StoryCharacter[] = [];

  let finalProtagonistName = '';
  let finalAntagonistName = '';
  let finalNarrativeArc = '';
  let finalSynopsis = '';

  if (llmDiscovery) {
    for (const c of llmDiscovery.characters) {
      const charName = (c.name || '').trim();
      if (!isValidCharacterName(charName)) continue;

      const profile = synthesizeRichCharacterProfile(charName, c.role || 'supporting', seriesTitle);
      const dossierItem: CharacterDossierItem = {
        id: `char_${c.role || 'character'}_${characterDossier.length}`,
        name: charName,
        canonicalName: charName,
        aliases: Array.isArray(c.aliases) ? c.aliases.filter((a: string) => isValidCharacterName(a)) : [],
        role: c.role || 'supporting',
        personality: (c.personality && c.personality.trim().length >= 8) ? c.personality : profile.personality,
        motivations: (c.motivations && c.motivations.trim().length >= 8) ? c.motivations : profile.motivations,
        conflicts: (c.conflicts && c.conflicts.trim().length >= 8) ? c.conflicts : profile.conflicts,
        characterArc: (c.characterArc && c.characterArc.trim().length >= 8) ? c.characterArc : profile.characterArc,
        relationships: Array.isArray(c.relationships) ? c.relationships : [],
        baseVisuals: {
          gender: c.baseVisuals?.gender || 'unknown',
          hair: c.baseVisuals?.hair || 'distinctive hair',
          eyeColor: c.baseVisuals?.eyeColor,
          facialFeatures: c.baseVisuals?.facialFeatures,
          clothingDescription: c.baseVisuals?.clothingDescription,
          keyIdentifiers: Array.isArray(c.baseVisuals?.keyIdentifiers) ? c.baseVisuals.keyIdentifiers : []
        },
        powerUpStates: Array.isArray(c.powerUpStates) ? c.powerUpStates : [],
        wardrobes: Array.isArray(c.wardrobes) && c.wardrobes.length > 0 ? c.wardrobes : [
          {
            outfitId: 'outfit_standard',
            description: c.baseVisuals?.clothingDescription || 'Standard signature attire',
            sceneIndices: []
          }
        ]
      };

      characterDossier.push(dossierItem);
      storyCharacters.push({
        name: charName,
        role: `${c.role === 'protagonist' ? 'Main Lead' : c.role === 'antagonist' ? 'Primary Opposition' : 'Supporting Figure'} - ${dossierItem.motivations}`
      });

      if (c.role === 'protagonist' && !finalProtagonistName) finalProtagonistName = charName;
      if (c.role === 'antagonist' && !finalAntagonistName) finalAntagonistName = charName;
    }

    if (isValidCharacterName(llmDiscovery.protagonistName)) finalProtagonistName = llmDiscovery.protagonistName;
    if (isValidCharacterName(llmDiscovery.antagonistName)) finalAntagonistName = llmDiscovery.antagonistName;
    if (llmDiscovery.overallNarrativeArc) finalNarrativeArc = llmDiscovery.overallNarrativeArc;
    if (llmDiscovery.synopsis) finalSynopsis = llmDiscovery.synopsis;
  }

  // Collapse duplicate discoveries before the fallback pass so a placeholder
  // protagonist and the named boy cannot both enter the cast.
  characterDossier = consolidateDossier(characterDossier);

  // 5. Ground-Truth Fallback Integration with Dialogue & Visual Entities
  const heroDialogue = dialogueEntities.find(d => d.inferredRole === 'protagonist') || dialogueEntities[0];
  const antagDialogue = dialogueEntities.find(d => d.inferredRole === 'antagonist') ||
    (dialogueEntities.length > 1 ? dialogueEntities[1] : undefined);
  const heroVisual = visualEntities.find(v => v.suggestedRole === 'protagonist') || visualEntities[0];
  const antagVisual = visualEntities.find(v => v.suggestedRole === 'antagonist');

  const existingProtagonist = characterDossier.find(c => c.role === 'protagonist');
  const existingAntagonist = characterDossier.find(c => c.role === 'antagonist');

  // Fallback defaults. These used to be "The Protagonist" and "The Primary
  // Adversary", which are role placeholders, not names — and they bypassed
  // isValidCharacterName, so the guard never saw them. Use bare descriptive
  // monikers instead; the dialogue pass supplies a real name if one is spoken.
  const heroName = finalProtagonistName || existingProtagonist?.name || heroDialogue?.name || heroVisual?.name || 'The Student';
  const antagName = finalAntagonistName || existingAntagonist?.name || antagDialogue?.name || antagVisual?.name || (antagVisual ? 'The Primary Opponent' : '');

  if (!finalProtagonistName) finalProtagonistName = heroName;
  if (!finalAntagonistName && antagName) finalAntagonistName = antagName;

  const hasCharInDossier = (name: string): boolean => {
    const cleanLower = name.toLowerCase();
    return characterDossier.some(c =>
      c.name.toLowerCase() === cleanLower ||
      c.canonicalName?.toLowerCase() === cleanLower ||
      (c.aliases && c.aliases.some(a => a.toLowerCase() === cleanLower))
    );
  };

  // 5a. Ensure Protagonist exists
  if (!existingProtagonist && !hasCharInDossier(heroName)) {
    const prof = synthesizeRichCharacterProfile(heroName, 'protagonist', seriesTitle);
    characterDossier.unshift({
      id: 'char_protagonist_0',
      name: heroName,
      canonicalName: heroName,
      aliases: heroDialogue?.titles || [],
      role: 'protagonist',
      personality: prof.personality,
      motivations: prof.motivations,
      conflicts: prof.conflicts,
      characterArc: prof.characterArc,
      relationships: antagName ? [
        { targetName: antagName, relationType: 'enemy', description: 'Primary hostile opposition in this chapter.' }
      ] : [],
      baseVisuals: {
        gender: heroVisual?.gender || 'male',
        hair: heroVisual?.hair || 'dark hair',
        eyeColor: heroVisual?.eyeColor || 'focused dark eyes',
        facialFeatures: heroVisual?.facialFeatures,
        clothingDescription: heroVisual?.clothingDescription || 'combat attire',
        keyIdentifiers: heroVisual?.keyIdentifiers || ['central viewpoint figure']
      },
      powerUpStates: heroVisual?.powerUpStates || [],
      wardrobes: heroVisual?.wardrobes || [
        { outfitId: 'outfit_primary', description: heroVisual?.clothingDescription || 'Primary combat attire', sceneIndices: [] }
      ]
    });
    storyCharacters.unshift({
      name: heroName,
      role: `Main Lead - ${prof.motivations}`
    });
  }

  // 5b. Add Antagonist ONLY if genuinely present in dialogue or visuals
  if (antagName && !existingAntagonist && !hasCharInDossier(antagName)) {
    const prof = synthesizeRichCharacterProfile(antagName, 'antagonist', seriesTitle);
    characterDossier.push({
      id: 'char_antagonist_0',
      name: antagName,
      canonicalName: antagName,
      aliases: antagDialogue?.titles || [],
      role: 'antagonist',
      personality: prof.personality,
      motivations: prof.motivations,
      conflicts: prof.conflicts,
      characterArc: prof.characterArc,
      relationships: [
        { targetName: heroName, relationType: 'enemy', description: 'Target of hostile encounter.' }
      ],
      baseVisuals: {
        gender: antagVisual?.gender || 'male',
        hair: antagVisual?.hair || 'dark hair',
        eyeColor: antagVisual?.eyeColor,
        facialFeatures: antagVisual?.facialFeatures,
        clothingDescription: antagVisual?.clothingDescription || 'hostile attire',
        keyIdentifiers: antagVisual?.keyIdentifiers || ['opposing combatant']
      },
      wardrobes: antagVisual?.wardrobes || [
        { outfitId: 'outfit_antag', description: antagVisual?.clothingDescription || 'Hostile attire', sceneIndices: [] }
      ]
    });
    storyCharacters.push({
      name: antagName,
      role: `Primary Opposition - ${prof.motivations}`
    });
  }

  // 5c. Merge any genuine supporting Visual Entities (patrol guards, allies)
  visualEntities.forEach(ve => {
    if (ve.suggestedRole === 'protagonist' || ve.suggestedRole === 'antagonist') return;
    if (!hasCharInDossier(ve.name)) {
      const prof = synthesizeRichCharacterProfile(ve.name, ve.suggestedRole, seriesTitle);
      characterDossier.push({
        id: `char_${ve.suggestedRole}_${characterDossier.length}`,
        name: ve.name,
        canonicalName: ve.name,
        aliases: [],
        role: ve.suggestedRole,
        personality: prof.personality,
        motivations: prof.motivations,
        conflicts: prof.conflicts,
        characterArc: prof.characterArc,
        relationships: [
          { targetName: heroName, relationType: 'enemy', description: 'Encountered on patrol.' }
        ],
        baseVisuals: {
          gender: ve.gender,
          hair: ve.hair,
          eyeColor: ve.eyeColor,
          clothingDescription: ve.clothingDescription,
          keyIdentifiers: ve.keyIdentifiers
        },
        wardrobes: ve.wardrobes
      });
      storyCharacters.push({
        name: ve.name,
        role: `${ve.suggestedRole} - ${prof.motivations}`
      });
    }
  });

  // 5d. Merge any dialogue entities not yet cataloged
  dialogueEntities.forEach(de => {
    if (!hasCharInDossier(de.name)) {
      const prof = synthesizeRichCharacterProfile(de.name, de.inferredRole, seriesTitle);
      characterDossier.push({
        id: `char_${de.inferredRole}_${characterDossier.length}`,
        name: de.name,
        canonicalName: de.name,
        aliases: de.titles,
        role: de.inferredRole,
        personality: prof.personality,
        motivations: prof.motivations,
        conflicts: prof.conflicts,
        characterArc: prof.characterArc,
        relationships: de.relationships.length > 0 ? de.relationships : [
          { targetName: heroName, relationType: 'ally', description: 'Referenced in dialogue.' }
        ],
        baseVisuals: {
          gender: 'unknown',
          keyIdentifiers: de.titles.length > 0 ? de.titles : ['named figure in dialogue']
        },
        wardrobes: [
          {
            outfitId: `outfit_${de.name.toLowerCase().replace(/\s+/g, '_')}`,
            description: 'Standard signature attire',
            sceneIndices: de.mentionedInScenes
          }
        ]
      });
      storyCharacters.push({
        name: de.name,
        role: `${de.inferredRole} - ${prof.motivations}`
      });
    }
  });

  // 5e. Catch recurring people discovery described but never named: a stern
  // guardian who appears in six panels is a cast member, not "the stern figure".
  const recurringDescriptors = discoverRecurringDescriptors(
    timelineObservations,
    characterDossier.map((c) => ({
      name: c.canonicalName || c.name,
      role: c.role,
      aliases: c.aliases,
      visualIdentifiers: [
        c.baseVisuals?.hair,
        c.baseVisuals?.clothingDescription,
        ...(c.baseVisuals?.keyIdentifiers || [])
      ].filter((v): v is string => !!v)
    }))
  );

  for (const descriptor of recurringDescriptors) {
    if (hasCharInDossier(descriptor.name)) continue;
    const prof = synthesizeRichCharacterProfile(descriptor.name, (descriptor.role as any) || 'supporting', seriesTitle);
    characterDossier.push({
      id: `char_${descriptor.role || 'supporting'}_${characterDossier.length}`,
      name: descriptor.name,
      canonicalName: descriptor.name,
      aliases: [],
      role: (descriptor.role as any) || 'supporting',
      personality: prof.personality,
      motivations: prof.motivations,
      conflicts: prof.conflicts,
      characterArc: prof.characterArc,
      relationships: [],
      baseVisuals: {
        gender: 'unknown',
        keyIdentifiers: descriptor.visualIdentifiers || []
      },
      wardrobes: [
        {
          outfitId: `outfit_${normalizeCastKey(descriptor.name).replace(/\s+/g, '_')}`,
          description: 'Signature appearance',
          sceneIndices: []
        }
      ]
    });
  }

  // Final consolidation: fallback entities can still introduce a second label
  // for someone already in the cast (e.g. "The Perimeter Guard"). One person,
  // one dossier entry.
  characterDossier = consolidateDossier(characterDossier);

  const finalStoryCharacters: StoryCharacter[] = characterDossier.map((c) => ({
    name: c.canonicalName || c.name,
    role: `${c.role}${c.motivations ? ` - ${c.motivations}` : ''}`,
    appearanceOrPower: c.baseVisuals?.clothingDescription
  }));

  return {
    characters: finalStoryCharacters,
    characterDossier,
    protagonistName: finalProtagonistName,
    antagonistName: finalAntagonistName || 'Hostile Forces',
    narrativeArc: finalNarrativeArc || `The chapter follows ${heroName} in a high-tension confrontation.`,
    synopsis: finalSynopsis || `Facing escalating danger, ${heroName} navigates lethal stakes in ${seriesTitle}.`
  };
}

/**
 * On-demand autonomous character detector:
 * Inspects new/updated panels against an existing dossier and automatically adds
 * any newly discovered entities (e.g. new characters introduced in later scenes).
 */
export function detectAndMergeNewCharacters(
  existingDossier: CharacterDossierItem[] = [],
  panels: CharacterDiscoveryInputPanel[],
  seriesTitle = 'Manhwa Series'
): {
  updatedDossier: CharacterDossierItem[];
  addedCharacters: CharacterDossierItem[];
} {
  const observations = panels.map((p, idx) => ({
    sceneNumber: (p.panelIndex ?? idx) + 1,
    ocrText: sanitizeOcrText(p.ocrText || ''),
    visualDescription: (p.visualDescription || '').trim()
  }));

  const dialogueEntities = extractAllDialogueEntities(observations);
  const visualEntities = extractAllVisualEntities(observations);

  const updatedDossier = [...existingDossier];
  const addedCharacters: CharacterDossierItem[] = [];

  const existsInDossier = (name: string): boolean => {
    const cleanLower = name.toLowerCase().trim();
    return updatedDossier.some(c =>
      c.name.toLowerCase().trim() === cleanLower ||
      c.canonicalName?.toLowerCase().trim() === cleanLower ||
      (c.aliases && c.aliases.some(a => a.toLowerCase().trim() === cleanLower))
    );
  };

  visualEntities.forEach(ve => {
    if (ve.suggestedRole === 'protagonist' && updatedDossier.some(c => c.role === 'protagonist')) return;
    if (ve.suggestedRole === 'antagonist' && updatedDossier.some(c => c.role === 'antagonist')) return;
    if (!existsInDossier(ve.name)) {
      const prof = synthesizeRichCharacterProfile(ve.name, ve.suggestedRole, seriesTitle);
      const newChar: CharacterDossierItem = {
        id: `char_${ve.suggestedRole}_${Date.now()}_${updatedDossier.length}`,
        name: ve.name,
        canonicalName: ve.name,
        aliases: [],
        role: ve.suggestedRole,
        personality: prof.personality,
        motivations: prof.motivations,
        conflicts: prof.conflicts,
        characterArc: prof.characterArc,
        relationships: [],
        baseVisuals: {
          gender: ve.gender,
          hair: ve.hair,
          eyeColor: ve.eyeColor,
          clothingDescription: ve.clothingDescription,
          keyIdentifiers: ve.keyIdentifiers
        },
        powerUpStates: ve.powerUpStates,
        wardrobes: ve.wardrobes
      };
      updatedDossier.push(newChar);
      addedCharacters.push(newChar);
    }
  });

  dialogueEntities.forEach(de => {
    if (!existsInDossier(de.name)) {
      const prof = synthesizeRichCharacterProfile(de.name, de.inferredRole, seriesTitle);
      const newChar: CharacterDossierItem = {
        id: `char_${de.inferredRole}_${Date.now()}_${updatedDossier.length}`,
        name: de.name,
        canonicalName: de.name,
        aliases: de.titles,
        role: de.inferredRole,
        personality: prof.personality,
        motivations: prof.motivations,
        conflicts: prof.conflicts,
        characterArc: prof.characterArc,
        relationships: de.relationships,
        baseVisuals: {
          gender: 'unknown',
          keyIdentifiers: de.titles
        },
        wardrobes: [
          {
            outfitId: `outfit_${de.name.toLowerCase().replace(/\s+/g, '_')}`,
            description: 'Standard signature attire',
            sceneIndices: de.mentionedInScenes
          }
        ]
      };
      updatedDossier.push(newChar);
      addedCharacters.push(newChar);
    }
  });

  // Recurring-description discovery: a stern guardian who keeps appearing is a
  // cast member even when the named-entity pass never caught a name.
  const recurring = discoverRecurringDescriptors(
    observations,
    updatedDossier.map((c) => ({
      name: c.canonicalName || c.name,
      role: c.role,
      aliases: c.aliases,
      visualIdentifiers: [
        c.baseVisuals?.hair,
        c.baseVisuals?.clothingDescription,
        ...(c.baseVisuals?.keyIdentifiers || [])
      ].filter((v): v is string => !!v)
    }))
  );

  for (const descriptor of recurring) {
    if (existsInDossier(descriptor.name)) continue;
    const prof = synthesizeRichCharacterProfile(descriptor.name, (descriptor.role as any) || 'supporting', seriesTitle);
    const newChar: CharacterDossierItem = {
      id: `char_${descriptor.role || 'supporting'}_${Date.now()}_${updatedDossier.length}`,
      name: descriptor.name,
      canonicalName: descriptor.name,
      aliases: [],
      role: (descriptor.role as any) || 'supporting',
      personality: prof.personality,
      motivations: prof.motivations,
      conflicts: prof.conflicts,
      characterArc: prof.characterArc,
      relationships: [],
      baseVisuals: {
        gender: 'unknown',
        keyIdentifiers: descriptor.visualIdentifiers || []
      },
      wardrobes: [
        {
          outfitId: `outfit_${normalizeCastKey(descriptor.name).replace(/\s+/g, '_')}`,
          description: 'Signature appearance',
          sceneIndices: []
        }
      ]
    };
    updatedDossier.push(newChar);
    addedCharacters.push(newChar);
  }

  return { updatedDossier: consolidateDossier(updatedDossier), addedCharacters };
}
