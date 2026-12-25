/**
 * Deterministic script doctor for the recap narration.
 *
 * The prompt can ask for the six retention rules; it cannot guarantee them. This
 * module enforces the parts that can be checked mechanically:
 *
 *  - a line that only describes the artwork is flagged and rewritten
 *  - a character's name may not appear before the panel that reveals it
 *  - one name drop, then a handle; no "The Unawakened" as a subject
 *  - repeated handles in consecutive scenes collapse to "he"
 *  - ALL-CAPS names are normalised, so TTS reads them as words
 *  - the cold-open hook must state a name or a change, in twelve words or fewer
 */
import type { LLMChatFn } from './aiCharacterLearner.js';

/**
 * Local word cap. Kept here (instead of importing scriptRules) so the dependency
 * runs one way: scriptRules -> scriptDoctor -> nothing.
 */
function capWords(line: string, max: number): string {
  const text = (line || '').replace(/\s+/g, ' ').trim();
  if (!text) return text;
  const words = text.split(' ').filter(Boolean);
  if (words.length <= max) return text;

  // Prefer a clause boundary. Cutting at the word count alone produced
  // "…turns the lobby into a." — a sentence sliced in the middle of a phrase.
  const segments = text.split(/(?<=[.!?;:,—–])\s+/).filter((segment) => segment.trim());
  if (segments.length > 1) {
    for (let keep = segments.length - 1; keep >= 1; keep--) {
      const candidate = segments.slice(0, keep).join(' ').trim();
      const count = candidate.split(' ').filter(Boolean).length;
      if (count > max) continue;
      if (count < Math.min(8, Math.floor(max * 0.5))) continue;
      return `${candidate.replace(/[\s,;:—–-]+$/, '')}${/[.!?]$/.test(candidate) ? '' : '.'}`;
    }
  }

  // No usable clause boundary: trim at the cap, but never leave a dangling
  // function word ("…into a", "…and"). Drop it and end the line cleanly.
  const stop = new Set(['a', 'an', 'the', 'and', 'or', 'but', 'nor', 'of', 'to', 'in', 'on', 'at',
    'by', 'for', 'with', 'from', 'into', 'onto', 'over', 'under', 'as', 'while', 'because',
    'that', 'which', 'who', 'whose', 'when', 'if', 'than', 'then', 'so', 'yet', 'like', 'about']);
  const cut = words.slice(0, max);
  while (cut.length > 1 && stop.has(cut[cut.length - 1].replace(/[^\p{L}']/gu, '').toLowerCase())) {
    cut.pop();
  }
  return `${cut.join(' ').replace(/[\s,;:—–-]+$/, '')}${/[.!?]$/.test(cut[cut.length - 1] || '') ? '' : '.'}`;
}

export interface DoctorScene {
  id: number;
  narration: string;
  visual?: string;
  ocr?: string;
  characters?: string[];
}

// ---------------------------------------------------------------------------
// Description detection
// ---------------------------------------------------------------------------

const POSTURE_VERB = /\b(?:stands?|standing|sits?|sitting|lies?|lying|kneels?|kneeling|stares?|staring|surveys?|surveying|glares?|gazing|gazes?|watches?|watching|looks?\s+(?:at|up|down|back|on|over)|glances?|glancing|appears?|appearing|seems?|remains?|is\s+shown|are\s+shown|is\s+seen|are\s+seen|reacts?|reacting|gasps?|screams?|smiles?|smiling|laughs?|cries|sobs?|stammers?|mutters?|whispers?|yells?|shouts?)\b/i;

/** A line that carries a real change: cost, decision, turn, reveal, death. */
const CHANGE_OR_STAKES = /\b(?:but|so|then|until|before|after|now|because|which|only|instead|finally|already|still|never|no\s+longer|costs?|cost|forces?|forced|leaves?|left|ends?|ended|starts?|started|turns?|turned|becomes?|became|realizes?|realized|decides?|decided|refuses?|refused|chooses?|chose|wins?|won|loses?|lost|dies|died|kills?|killed|breaks?|broke|saves?|saved|betrays?|betrayed|survives?|survived|fails?|failed|offers?|offered|demands?|demanded|admits?|admitted|reveals?|revealed|promises?|promised|swears?|swore|threatens?|threatened|orders?|ordered|warns?|warned|throws?|threw|toss(?:es|ed)?|hurl(?:s|ed)?|splash(?:es|ed)?|dump(?:s|ed)?|pour(?:s|ed)?|smear(?:s|ed)?|hands?\s+(?:him|her|them|over))\b/i;

const CONSEQUENCE_MARKER = /\b(?:dead|dying|died|killed|broken|bleeding|bloodied|blood[- ]soaked|blood[- ]stained|unconscious|motionless|collapsed|shattered|defeated|wounded|crippled|buried|covered\s+(?:in|with)|drenched|soaked|sodden|stained|smeared|bruis(?:ed|es)|black\s+eye|bloody\s+nose|limping)\b/i;

const OCR_NOISE = /\b(?:hahaha+|wh-what|you\s+mother|m\.\.|a\.\.|ahhh+|grrr+|tsk)\b/i;

/**
 * "His wide eyes betray his fear", "her posture shows both fear and resolve".
 * These read an emotion off the artwork; they are description with a thesaurus.
 */
const EXPRESSION_READ =
  /\b(?:eyes?|face|expression|posture|smile|grin|sweat|tears|fist|shoulders?|body|stance)\b[^.!?]{0,24}\b(?:betray|betrays|reveals?|shows?|tells?|says?|hints?|suggests?)\b|\b(?:indicating|suggesting|as\s+if|seems?\s+to|appears?\s+to)\b/i;

/** A line about the story's theme instead of the story. */
const META_CAPTION =
  /\b(?:internal (?:state|need|turmoil|conflict|struggle|world)|thematic focus|shown through|emphasi[sz](?:es|ing)|symboli[sz](?:es|ing)|foreshadow(?:s|ing)?|serves? as|represents? the|highlighting the|underscor(?:es|ing))\b/i;

/** "A wide shot of...", "The establishing view..." — a camera caption. */
const SCENERY_CAPTION =
  /^(?:a|an|the)\s+(?:(?:wide|close|medium|full|low|high|aerial|establishing|overhead|distant)\s+)*(?:shot|view|image|scene|frame|panel|close-?up)\b/i;

/** "Close-up of a brick building...", "Wide shot of the campus..." — no article. */
const HOOK_SCENERY =
  /^(?:close[- ]?up|wide shot|medium shot|full shot|aerial shot|establishing shot|overhead shot|distant shot|wide view|exterior|interior|a view of|an image of|a shot of|the scene|we see|the camera)\b|^(?:a|an|the)?\s*(?:desolate|empty|quiet|dark|vast|sweeping|panoramic)\s+(?:city|street|view|landscape|skyline|field|road|building|rooftop)\b/i;

/**
 * Names/pronouns that make a sentence about a person (or a crowd of people),
 * not scenery. Plural forms ("students", "guards") are the usual subject of a
 * reaction beat, so they must count as animate too.
 */
const ANIMATE_SUBJECT =
  /\b(?:he|she|they|his|her|their|him|them|(?:wo)?m[ae]n|boys?|girls?|brothers?|sisters?|mothers?|fathers?|teachers?|students?|kids?|guys?|guards?|kings?|captains?|friends?|classmates?|bull(?:y|ies)|thugs?|attackers?)\b/i;

/**
 * Vocabulary that describes the artwork instead of the story: composition,
 * lighting, colour and staging. These are the words a vision model uses when it
 * reads a screenshot back to the audience ("horizontal glowing streak", "against
 * a dark background", "surrounded by a radiant light burst").
 */
const STAGING_MARKERS =
  /\b(?:background|foreground|silhouette|framing|framed by|horizontal|vertical|close[- ]?up|wide shot|medium shot|light particles?|particles?|streaks?|glow(?:ing|s)?|radiant|luminous|aura|burst|bathed in|illuminated|atmosphere|composition|static scene|speech bubble|dialogue box|text box|caption box|no visible|camera|panel shows|scene shows|environment|in profile|scene (?:shifts?|changes?|cuts?|returns?|moves?))\b/gi;

/** Scenery nouns that only describe a place, never a beat. */
const SCENERY_NOUNS =
  /\b(?:sky|clouds?|castle|spires?|mountains?|forest|tavern|room|hallway|courtyard|street|building|rooftop|landscape|field|road|window|doorway|ceiling|floor)\b/gi;

const PERSON_SUBJECT =
  /\b(?:he|she|they|his|her|their|him|them|man|woman|boy|girl|kid|guy|figure|warrior|soldier|archer|swordsman|king|queen|guard|student|teacher|father|mother|brother|sister)\b/i;

const STORY_VERB =
  /\b(?:punch\w*|hit\w*|kick\w*|grab\w*|seiz\w*|stab\w*|slash\w*|cut\w*|strik\w*|throw\w*|slam\w*|push\w*|pull\w*|drag\w*|kill\w*|save\w*|protect\w*|betray\w*|warn\w*|threaten\w*|demand\w*|refus\w*|agree\w*|decid\w*|realiz\w*|enter\w*|leav\w*|escap\w*|fall\w*|collaps\w*|break\w*|shatter\w*|draw\w*|aim\w*|shoot\w*|run\w*|chas\w*|kneel\w*|rise\w*|swing\w*|block\w*|dodg\w*|attack\w*|defend\w*|press\w*|pin\w*|corner\w*)\b/i;

/**
 * True when a line is a description of the picture rather than a beat: a
 * composition caption ("Horizontal glowing streak against a dark background"),
 * a dead frame ("Static scene."), a speech-bubble note ("a text box floats over
 * the panel"), or a place with nobody acting ("two birds over a castle").
 *
 * `isDescriptiveLine` already catches pose and expression reads, but the vision
 * model's worst output is neither: it is a literal inventory of the artwork.
 * That is what reached the voice track in the Sword Saint project, so it gets
 * its own deterministic gate.
 */
export function isStagingLine(line: string): boolean {
  const text = (line || '').trim();
  if (!text) return false;

  // Known dead captions.
  if (/^(?:static scene|the scene is static|nothing happens|no movement)\b/i.test(text)) return true;
  // Composition vocabulary is never narration, even when the sentence carries a
  // real verb ("Shadowy environment shows glowing elements…", "a character in
  // profile facing left"). A story line does not talk about the environment, a
  // profile or a close-up.
  if (/\b(?:environment|in profile|close[- ]?up|wide shot|medium shot|background|foreground|composition|camera|setting|panel shows|scene shows|scene (?:shifts?|changes?|cuts?|returns?|moves?))\b/i.test(text)) {
    return true;
  }
  // Panel-inventory phrasing ("Multiple panels showing...", "Split panels
  // depict...") is a scanlation/recap caption, not a story beat.
  if (/\b(?:multiple|split|several|two|three|four|five|six|\d+)\s+panels?\b|\bpanels?\s+(?:show|shows|showing|depict|depicts|depicting|display|displays|displaying|reveal|reveals|revealing)\b/i.test(text)) {
    return true;
  }
  if (/\b(?:speech bubble|dialogue box|text box|caption box|no visible (?:character|person|setting|details?))\b/i.test(text)) return true;
  // Framing/crop vocabulary ("from the chest up", "head and shoulders") marks a
  // camera boundary, not a beat.
  if (/\b(?:from the (?:chest|waist|shoulders?|hips?) up|head[- ]and[- ]shoulders|chest[- ]up|waist[- ]up|knee[- ]up)\b/i.test(text)) return true;
  // A shot label or a place name is a caption, not a beat.
  if (/^(?:horizontal|vertical|close[- ]?up|wide shot|medium shot|interior|exterior|a wide|a close|the scene|we see|the camera)\b/i.test(text)) return true;
  // "surrounded by a radiant blue and gold light burst" is pure staging.
  if (/\bsurrounded by\b[^.!?]{0,48}\b(?:light|glow|aura|energy|sparks?|particles?|burst|flames?)\b/i.test(text)) return true;
  // Mood prose ("the air thickens with something older", "the moment curdles
  // into ominous foreboding") is atmosphere, not an event.
  if (
    /\b(?:air|atmosphere|silence|tension|dread|foreboding|mood|moment|scene)\b[^.!?]{0,30}\b(?:thickens?|curdles?|hangs?|settles?|crackles?|weighs?|deepens?)\b/i.test(text)
  ) {
    return true;
  }

  const stagingHits = (text.match(STAGING_MARKERS) || []).length;
  const sceneryHits = (text.match(SCENERY_NOUNS) || []).length;
  // A named subject ("Fang Zhou catches the glowing blade") is a person even
  // though the generic PERSON_SUBJECT list has no proper names. Without this,
  // one magic-effect word like "glowing" read every named action line as a
  // staging caption and muted the story.
  // A proper name must look like a name, not any capitalised opener ("Two white
  // birds..." is scenery). A two-word capitalised name ("Fang Zhou catches...")
  // is always a person; a single capitalised word counts only when the next word
  // is verb-like ("Fang catches...") and the opener is not a determiner, number
  // or colour.
  const NON_NAME_OPENER =
    /^(?:The|A|An|He|She|They|It|His|Her|Their|This|That|There|Then|When|As|After|Before|In|On|At|But|And|So|Yet|However|Meanwhile|Suddenly|Once|Every|No|Not|Despite|Although|While|If|For|With|From|By|To|Of|One|Two|Three|Four|Five|Six|Seven|Eight|Nine|Ten|Some|Many|Several|All|Most|Each|Both|Few|White|Black|Red|Blue|Green|Dark|Golden|Silver|Grey|Gray)$/;
  const twoWordName = text.match(/^([A-Z][a-z'’-]+)\s+([A-Z][a-z'’-]+)\s+[a-z]/);
  const oneWordName = text.match(/^([A-Z][a-z'’-]+)\s+([a-z][a-z'’-]+)/);
  const namedSubject = Boolean(
    (twoWordName && !NON_NAME_OPENER.test(twoWordName[1]) && !NON_NAME_OPENER.test(twoWordName[2])) ||
    (oneWordName &&
      !NON_NAME_OPENER.test(oneWordName[1]) &&
      STORY_VERB.test(oneWordName[2]))
  );
  const hasPerson = PERSON_SUBJECT.test(text) || namedSubject;
  const hasStoryVerb = STORY_VERB.test(text);

  // Two or more visual-effect words with no actor and no story verb: a description.
  if (stagingHits >= 2 && !hasPerson && !hasStoryVerb) return true;
  // One visual-effect word is enough when nobody is acting.
  if (stagingHits >= 1 && !hasPerson && !hasStoryVerb) return true;
  // A place inventory with no person and no story verb.
  if (!hasPerson && sceneryHits >= 2 && !hasStoryVerb) return true;
  // "The girl holding beer mug.", "The man kicking and holding beer mug." — a
  // subject frozen in a participle pose, no target and no change.
  if (
    /^(?:the|a|an)\s+(?:\w+\s+){0,2}(?:holding|wearing|carrying|looking|staring|standing|sitting|kneeling|kicking|punching|hitting|grabbing|swinging)\b/i.test(text) &&
    !/[,;]|\b(?:but|then|so|because)\b/i.test(text) &&
    // Direction adverbs ("looking down", "looking back") are still a pose. Only
    // a real object — pronoun, determiner, or a preposition with an object —
    // makes the participle a beat.
    !/\b(?:him|her|them|his|the|through|into|onto|toward|towards|across|at|over|behind|past|inside)\b/i.test(
      text.replace(/^(?:the|a|an)\s+(?:\w+\s+){0,2}(?:holding|wearing|carrying|looking|staring|standing|sitting|kneeling|kicking|punching|hitting|grabbing|swinging)\b/i, '')
    )
  ) {
    return true;
  }
  return false;
}

/**
 * A base verb the comic uses to order the reader around: the goal line of a
 * system window, a quest card, a training banner. Those lines are printed
 * instructions, not story, even when they carry enough setting words to look
 * like a world caption ("Fight against malicious ghosts and monsters on blue
 * star, carving out a living space for humanity.").
 */
const INSTRUCTION_OPENER =
  /^(?:Fight|Defeat|Protect|Explore|Survive|Collect|Level|Join|Enter|Kill|Hunt|Clear|Escape|Unlock|Summon|Train|Choose|Start|Devour|Recruit|Build|Upgrade|Equip|Attack|Defend|Flee|Claim|Conquer|Awaken|Slay|Destroy|Grind|Master|Pursue)\b/;

/**
 * True when a line is an imperative instruction rather than narration. Nothing
 * in a recap speaks to the viewer, so a sentence that opens on a bare verb from
 * the game-system / quest vocabulary is a menu caption.
 */
export function isInstructionLine(line: string): boolean {
  const text = (line || '').trim();
  if (!text) return false;
  const first = text.split(/(?<=[.!?…])\s+/)[0].replace(/[.!?…]+$/, '').trim();
  if (!INSTRUCTION_OPENER.test(first)) return false;
  // A narration line always has a subject before its verb, so a sentence whose
  // first token is the verb has none. The one false positive is the same word
  // used as a noun ("Fight breaks out across the courtyard."), and there the
  // second word is the finite verb; an instruction's second word is an object
  // or a preposition ("Fight against…", "Fight the horde.").
  const second = first.split(/\s+/)[1] || '';
  if (/^(?:[A-Za-z]{3,}(?:s|ed)|is|are|was|were|has|have|had|begins?|ends?)\b/i.test(second)) {
    return false;
  }
  return true;
}

/**
 * A generic reported-speech beat ("the hunter comments on the weapon") names no
 * actual statement or consequence. It reads as a placeholder for the bubble the
 * writer did not paraphrase; the page's printed line or a real action is better.
 */
const GENERIC_REPORT_RE =
  /\b(?:comments?|remarks?|notes?|observes?|mentions?|talks?|speaks?|discusses?)\s+(?:on|about|to|of|regarding)\s+(?:the|a|an|his|her|their|its|this|that|these|those|some)\s+(?:weapon|sword|blade|situation|scene|view|display|power|magic|energy|fight|battle|monster|creature|enemy|opponent|sight|event|moment|matter|issue|topic|subject|thing|stuff)\b/i;

export function isGenericReportLine(line: string): boolean {
  const text = (line || '').trim();
  return !!text && GENERIC_REPORT_RE.test(text);
}

/**
 * True when the line is a camera caption: it states a pose or an expression and
 * nothing changes. Those lines are the "description illusion" — the viewer can
 * already see them.
 */
export function isDescriptiveLine(line: string): boolean {
  const text = (line || '').trim();
  if (!text) return false;
  if (isStagingLine(text)) return true;
  if (isGenericReportLine(text)) return true;
  const words = text.split(/\s+/).filter(Boolean).length;
  if (words < 5) return false;
  // "betray" doubles as a stakes verb ("his eyes betray fear"), so the
  // expression read has to be judged before the stakes shortcut.
  if (EXPRESSION_READ.test(text)) return true;
  if (META_CAPTION.test(text)) return true;
  if (CHANGE_OR_STAKES.test(text)) return false;
  if (CONSEQUENCE_MARKER.test(text)) return false;
  if (OCR_NOISE.test(text)) return true;
  if (SCENERY_CAPTION.test(text)) return true;
  // An article-led line about no person is a caption, not a beat.
  if (/^(?:a|an|the)\b/i.test(text) && !ANIMATE_SUBJECT.test(text)) return true;
  return POSTURE_VERB.test(text);
}

/**
 * True when a line is an establishing shot or a camera caption with no person
 * acting in it. The cold open must never promise a building.
 */
export function isSceneryCaption(text: string): boolean {
  const line = (text || '').trim();
  if (!line) return false;
  if (HOOK_SCENERY.test(line) || SCENERY_CAPTION.test(line)) return true;
  return isDescriptiveLine(line) && !ANIMATE_SUBJECT.test(line);
}

/**
 * Repair a caption the writer paraphrased into a false claim.
 *
 * Two shapes reach the script when the writer half-reads a printed line:
 *   - "a name beginning with Lu is called" — a name the page never gives;
 *   - "carving out living space on Fang Zhou" — the pillaged object of the
 *     page's own "for humanity".
 *
 * Both are corrected only against the panel's printed text, so a real name the
 * writer got right is never touched.
 */
export function repairCaptionMisread(narration: string, ocr?: string): string {
  let text = narration || '';
  if (!text) return text;
  // Drop the inferred letter, keep the sentence ("a name is called").
  text = text.replace(
    /\b(a|the)\s+name\s+(?:beginning|starting)\s+with\s+[A-Z][a-z]+\b/gi,
    '$1 name'
  );
  const printed = (ocr || '').replace(/\s+/g, ' ');
  // The page says "a living space for humanity"; a named person in that slot is
  // a misread of the caption, not a new fact.
  if (/\bfor\s+(?:humanity|humankind|mankind|the\s+world)\b/i.test(printed)) {
    text = text.replace(
      /\bliving\s+space\s+on\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?/gi,
      'living space for humanity'
    );
  }
  return text;
}

/**
 * Words that appear in every panel description ("panel", "man", "face") or in
 * every narration line ("then", "with", "his"). Sharing one of these proves
 * nothing about whether the line belongs to its panel.
 */
const GROUNDING_STOPWORDS = new Set([
  'this', 'that', 'with', 'from', 'they', 'them', 'their', 'there', 'then',
  'than', 'when', 'what', 'which', 'while', 'into', 'onto', 'over', 'under',
  'have', 'has', 'had', 'been', 'being', 'will', 'would', 'could', 'should',
  'about', 'after', 'before', 'again', 'just', 'only', 'very', 'much', 'some',
  'more', 'most', 'other', 'another', 'because', 'through', 'toward', 'towards',
  'panel', 'image', 'scene', 'frame', 'face', 'eyes', 'look', 'looks', 'looking',
  'man', 'woman', 'person', 'people', 'figure', 'someone', 'something', 'himself',
  'herself', 'themselves', 'standing', 'staring', 'shown', 'seen'
]);

/**
 * True when the narration shares a concrete element with its own panel: a
 * character the panel names, an object / action word from the visual, or a word
 * from the printed dialogue. This is the mechanical version of "do not drift
 * from the art": a line that could sit on any panel in the chapter is rejected.
 *
 * By default a panel with no description at all passes (there is no evidence to
 * check). Pass `requireEvidence: true` from the audit to flag a line written
 * over a blind panel — that panel produced no vision and no OCR, so nothing in
 * the line can be grounded.
 */
export function isGroundedInPanel(
  line: string,
  panel: { visual?: string; ocr?: string; characters?: string[] },
  options: { requireEvidence?: boolean } = {}
): boolean {
  const text = (line || '').trim();
  if (!text) return false;
  const visual = (panel.visual || '').toLowerCase();
  const ocr = (panel.ocr || '').toLowerCase();
  const source = `${visual} ${ocr}`.trim();
  const characters = panel.characters || [];

  if (!source && characters.length === 0) return options.requireEvidence ? false : true;

  // A pronoun over a panel with at most one person is unambiguous enough.
  if (/^(?:he|she|they|his|her|their|him|them)\b/i.test(text) && characters.length <= 1) {
    return true;
  }

  // The panel's own character label appears in the line.
  const lower = text.toLowerCase();
  if (
    characters.some((label) => {
      const key = (label || '').toLowerCase().replace(/^the\s+/, '').trim();
      return key.length >= 3 && lower.includes(key);
    })
  ) {
    return true;
  }

  const tokens = lower
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length >= 4 && !GROUNDING_STOPWORDS.has(word));

  return tokens.some((token) => source.includes(token));
}

// ---------------------------------------------------------------------------
// Scene rewrite (batched, validated)
// ---------------------------------------------------------------------------

const DOCTOR_SYSTEM_PROMPT = `You are the script doctor for a YouTube manhua recap channel.
Every line you receive describes what is already visible on screen. That is the mistake.
The viewer is looking at the panel. Your line must tell them what it MEANS, what it COSTS, or what it SETS UP.

You never invent plot, names, events or promises. You may only reinterpret the evidence you are given.

Rewrite rules:
- One sentence. 15 to 18 words. Hard cap 20.
- State a decision, a consequence, a turn, or a threat. Never a pose, a facial expression, or artwork.
- Never use: "stands", "stares", "surveys", "we see", "the panel shows", "in this panel", "reveal", "revealing", "expression", "emphasizing", "highlighting".
- Never write a joke. Deadpan texture is allowed, a punchline is not.
- No quotation marks and no sound effects.
- Never read the picture back: no "his internal state", "his posture shows", "symbolizing".
- Use "he" or the provided handle for the protagonist. Never invent a name.

Return strictly valid JSON: {"scenes":[{"id":number,"narration":"..."}]}`;

function buildDoctorPrompt(
  batch: DoctorScene[],
  opts: { castNames: string[]; protagonistHandle: string }
): string {
  const block = batch
    .map((scene) => {
      const parts = [
        `[id ${scene.id}]`,
        scene.visual ? `VISIBLE: ${scene.visual.slice(0, 220)}` : '',
        scene.ocr ? `DIALOGUE: ${scene.ocr.slice(0, 220)}` : '',
        `CURRENT (do not keep this shape): ${scene.narration}`
      ].filter(Boolean);
      return parts.join('\n');
    })
    .join('\n\n');

  return `CAST (the only names allowed, and only if already revealed): ${opts.castNames.join(', ') || '(none)'}
PROTAGONIST HANDLE: ${opts.protagonistHandle}

Rewrite each scene below into a consequence, decision or reveal. Keep the id.
Return strictly valid JSON only.

SCENES:
${block}`;
}

function parseJsonLoose(raw: string): any | null {
  if (!raw) return null;
  const cleaned = raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const first = cleaned.indexOf('{');
    const last = cleaned.lastIndexOf('}');
    if (first === -1 || last <= first) return null;
    try {
      return JSON.parse(cleaned.slice(first, last + 1));
    } catch {
      return null;
    }
  }
}

function acceptableRewrite(next: string, original: string): boolean {
  const text = (next || '').trim();
  if (!text) return false;
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < 5 || words.length > 24) return false;
  if (text.toLowerCase() === (original || '').trim().toLowerCase()) return false;
  if (/\b(?:in this panel|the panel shows|we see|the camera|scene \d|as an ai)\b/i.test(text)) return false;
  if (isDescriptiveLine(text) && !CHANGE_OR_STAKES.test(text)) return false;
  return true;
}

/**
 * Rewrites only the lines flagged as pure description. Batches of six keep the
 * request small enough for the free OpenRouter models to answer in JSON.
 */
export async function rewriteDescriptiveLines(
  scenes: DoctorScene[],
  chat: LLMChatFn,
  opts: { castNames: string[]; protagonistHandle: string }
): Promise<{ narrations: Map<number, string>; warnings: string[] }> {
  const narrations = new Map<number, string>();
  const warnings: string[] = [];
  if (scenes.length === 0) return { narrations, warnings };

  const BATCH = 6;
  for (let i = 0; i < scenes.length; i += BATCH) {
    const batch = scenes.slice(i, i + BATCH);
    let raw: string | null = null;
    try {
      raw = await chat([
        { role: 'system', content: DOCTOR_SYSTEM_PROMPT },
        { role: 'user', content: buildDoctorPrompt(batch, opts) }
      ]);
    } catch (err: any) {
      warnings.push(`Script doctor call failed: ${err?.message || 'unknown error'}`);
      continue;
    }

    const parsed = parseJsonLoose(raw || '');
    const items: any[] = Array.isArray(parsed?.scenes)
      ? parsed.scenes
      : Array.isArray(parsed)
        ? parsed
        : [];

    for (const item of items) {
      const id = Number(item?.id);
      const original = batch.find((scene) => scene.id === id);
      if (!original || !Number.isFinite(id)) continue;
      const next = typeof item?.narration === 'string' ? item.narration : '';
      if (acceptableRewrite(next, original.narration)) {
        narrations.set(id, capWords(next.trim(), 20));
      }
    }
  }

  const missed = scenes.length - narrations.size;
  if (missed > 0) {
    warnings.push(`${missed} description line(s) kept their original wording after the script doctor.`);
  }
  return { narrations, warnings };
}

// ---------------------------------------------------------------------------
// Name reveal + identity policy
// ---------------------------------------------------------------------------

const TITLE_WORDS = new Set([
  'king', 'queen', 'prince', 'princess', 'lord', 'lady', 'duke', 'duchess',
  'emperor', 'empress', 'general', 'captain', 'commander', 'master', 'boss',
  'chief', 'doctor', 'professor', 'president', 'saint', 'god', 'demon',
  'archdemon', 'guardian', 'warden', 'elder'
]);

/** "Young Master", "Elder Brother": honorific address, not a birth name. */
const HONORIFIC_PREFIXES = new Set([
  'young', 'elder', 'big', 'little', 'old', 'grand', 'first', 'second', 'third', 'great'
]);

export function normalizePhrase(value: string | undefined): string {
  return (value || '')
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Generic ways the model introduces a supporting man, including "Bro". */
const SIDE_SUBJECT_PATTERN =
  /^(?:(?:but|and|then|so)\s+)?(?:bro|the\s+(?:(?:suited|well[- ]dressed|tall|big|older|younger|stern|masked|hooded|scarred|blond|red[- ]haired|dark[- ]haired|smirking|sneering)\s+)?(?:man|guy|figure|stranger)|the\s+(?:attacker|bully|father|brother|kid|student|teacher|boss|thug|guard))\b/i;

/**
 * When a panel names exactly one supporting character, every drifting label for
 * that person becomes their stable handle. The model calls the same man "Bro",
 * "the suited man" and "the father" in three consecutive scenes; that is what
 * reads as two people being mixed up.
 */
export function canonicalizeSideSubject(text: string, sideHandle: string): string {
  const handle = (sideHandle || '').trim();
  if (!text || !handle) return text;
  const match = text.match(SIDE_SUBJECT_PATTERN);
  if (!match) return text;
  if (normalizePhrase(match[0]) === normalizePhrase(handle)) return text;
  const lead = (match[0].match(/^(?:(?:but|and|then|so)\s+)?/i) || [''])[0];
  const rest = text.slice(match[0].length);
  return `${lead}${handle.charAt(0).toUpperCase()}${handle.slice(1)}${rest}`;
}

function containsPhrase(text: string, phrase: string): boolean {
  if (!text || !phrase) return false;
  return ` ${text} `.includes(` ${phrase} `);
}

/** "The King" is an in-world title: usable from the first panel, not a name. */
export function isTitleLikeName(name: string): boolean {
  const words = normalizePhrase(name).split(' ').filter(Boolean);
  if (words.length < 2) return false;
  if (!TITLE_WORDS.has(words[words.length - 1])) return false;
  // "Young Master" is address, not identity. It exists on page one and must not
  // be routed through the reveal gate like a birth name.
  return words[0] === 'the' || HONORIFIC_PREFIXES.has(words[0]);
}

/** "The Unawakened", "The Suited Man": a scene position dressed as a character. */
export function isEpithetName(name: string): boolean {
  const words = normalizePhrase(name).split(' ').filter(Boolean);
  if (words.length < 2 || words[0] !== 'the') return false;
  return !isTitleLikeName(name);
}

/**
 * First panel whose dialogue (OCR) actually says the name. `null` means the
 * chapter never reveals it, and the name must stay out of the narration even
 * though the summary knows it.
 */
export function buildNameRevealMap(
  panels: Array<{ id: number; ocr?: string }>,
  castNames: string[]
): Map<string, number | null> {
  const ordered = panels
    .slice()
    .sort((a, b) => a.id - b.id)
    .map((panel) => ({ id: panel.id, text: normalizePhrase(panel.ocr) }));

  const map = new Map<string, number | null>();
  for (const name of castNames) {
    if (!name || isTitleLikeName(name) || isEpithetName(name)) continue;
    const key = normalizePhrase(name);
    if (key.length < 3) continue;
    if (!/^[a-z][a-z0-9' -]*$/.test(key)) continue;

    let found: number | null = null;
    for (const panel of ordered) {
      if (panel.text && containsPhrase(panel.text, key)) {
        found = panel.id;
        break;
      }
    }
    map.set(name, found);
  }
  return map;
}

const PRONOUN_REPLACEMENTS = new Set(['he', 'him', 'she', 'her', 'they', 'them']);

/**
 * "the short guy in the brown suit" is one noun phrase. A pronoun cannot head
 * its modifier: replacing only "the short guy" leaves "He in the brown suit".
 */
const NOUN_MODIFIER_TAIL = /^\s+(?:in|with|wearing|from|of)\s+(?:the|a|an|his|her|their)\b/i;

function replacePhrase(text: string, phrase: string, replacement: string): string {
  const escaped = phrase
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\s+/g, '\\s+');
  const re = new RegExp(`\\b${escaped}(['’]s)?\\b`, 'gi');
  return text.replace(re, (_match, possessive: string | undefined, offset: number, whole: string) => {
    const isPronoun = !possessive && PRONOUN_REPLACEMENTS.has(replacement.toLowerCase().trim());
    const after = whole.slice(offset + _match.length);
    // Keep the descriptor when the match is only the head of a longer noun
    // phrase: "The short guy in the brown suit", not "He in the brown suit".
    if (isPronoun && NOUN_MODIFIER_TAIL.test(after)) {
      return _match;
    }
    if (!possessive && replacement.toLowerCase() === 'he') {
      // A name can sit in the object slot ("strikes Anran"); the pronoun must be
      // "him" there. The surrounding words decide the case.
      return objectPositionPronoun(whole.slice(0, offset));
    }
    if (!possessive) return replacement;
    // "Anran's hand" -> "his hand", never "he's hand".
    const lower = replacement.toLowerCase();
    const pronounPossessive =
      lower === 'he' ? 'his' : lower === 'she' ? 'her' : lower === 'they' ? 'their' : '';
    return pronounPossessive || `${replacement}'s`;
  });
}

/** Replace a name in narration but never inside spoken dialogue. */
function replaceOutsideQuotes(text: string, phrase: string, replacement: string): string {
  return text
    .split(/("[^"]*"|“[^”]*”)/g)
    .map((segment, index) => (index % 2 === 1 ? segment : replacePhrase(segment, phrase, replacement)))
    .join('');
}

/**
 * Deterministic scrub for caption vocabulary. It keeps the fact and changes the
 * verb ("reveals" -> "confirms"), because deleting the clause can leave a
 * fragment that says nothing.
 */
export function scrubCaptionWords(line: string): string {
  if (!line) return line;
  return line
    .replace(/\breveals\b/gi, 'confirms')
    .replace(/\brevealed\b/gi, 'confirmed')
    .replace(/\brevealing\b/gi, 'confirming')
    .replace(/\breveal\b/gi, 'confirm')
    .replace(/\bexpressions?\b/gi, 'face')
    .replace(/\bhighlighted\b/gi, 'central')
    .replace(/\bhighlighting\b/gi, 'proving')
    .replace(/\bemphasizing\b/gi, 'proving')
    .replace(/\bsymbolizing\b/gi, 'standing for')
    .replace(/\bforeshadowing\b/gi, 'setting up')
    .replace(/\binternal state\b/gi, 'resolve')
    .replace(/\binternal need\b/gi, 'need')
    .replace(/\bshown through\b/gi, 'visible in')
    .replace(/\bthe camera\b/gi, 'the view')
    .replace(/\bsecurity cameras?\b/gi, 'witnesses')
    .replace(/\bcameras?\b/gi, 'witnesses')
    .replace(/\bevident\b/gi, 'clear')
    // Analysis voice: the line talks about the scene instead of telling it.
    // "This moment shows..." / "serves as a symbol" is a reviewer, not a
    // narrator. Keep the fact, drop the commentary frame.
    .replace(/\bthis (?:moment|scene|panel|image|shot) (?:shows|reveals|marks|signals|proves)\b\s*/gi, '')
    .replace(/\bwhat follows (?:shows|reveals|proves)\b\s*/gi, '')
    .replace(/\bserves? as\b/gi, 'is')
    .replace(/\brepresents? the\b/gi, 'is the')
    .replace(/\bunderscores?\b/gi, 'proves')
    .replace(/\bspeaks? volumes\b/gi, 'says plenty')
    .replace(/\bsends? a message\b/gi, 'makes a point')
    .replace(/\bpower (?:dynamic|play)\b/gi, 'contest')
    .replace(/\bthematic (?:focus|weight|meaning)\b/gi, 'point');
}

/**
 * Remaining analysis-voice phrases after the scrub. These are reported, never
 * used to block a line: a warning must not cost the viewer a scene's voiceover.
 */
const ANALYSIS_VOICE =
  /\b(?:this (?:moment|scene|panel|image|shot|chapter|page) (?:shows|reveals|marks|signals)|serves? as|represents? the|underscores?|thematic|symboli[sz](?:es|ing)|power (?:dynamic|play)|speaks? volumes|sends? a message|an? (?:exposition|montage|timeskip|time-skip|narrator)|the (?:narrator|recap|script|panel|page) (?:introduces|establishes|explains|shows|reveals|marks)|(?:unfolding|ongoing)\s+situation|(?:future\s+destiny|destiny\s+(?:awaits?|calls|beckons)|fate\s+(?:awaits?|calls|beckons))|(?:\w+\s+)?transitions?\s+(?:leaves?|shows?|marks?|reveals?|signals?|introduces?)|either (?:genius|brilliant|a masterstroke) or (?:a )?(?:grave |fatal |serious )?mistake)\b/i;

export function detectAnalysisVoice(line: string): boolean {
  return ANALYSIS_VOICE.test(line || '');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Nouns that legitimately follow "young" ("young man", never the character). */
const YOUNG_NOUN_FOLLOWERS = [
  'man', 'woman', 'boy', 'girl', 'lady', 'people', 'men', 'women', 'boys',
  'girls', 'kid', 'kids', 'child', 'children', 'person', 'adult', 'adults',
  'student', 'students', 'master', 'masters', 'mistress', 'lord', 'king',
  'queen', 'prince', 'princess', 'hero', 'heroine', 'team', 'group', 'crowd',
  'folks', 'guy', 'guys', 'fighter', 'fighters', 'warrior', 'warriors'
];

/**
 * The model shortens an honorific cast name to its first word. "Young Master"
 * comes back as "Young", which reads like a first name and later gets replaced
 * with the protagonist. Restore the full address form when the short prefix is
 * used as a person (subject or possessive), and leave "young man" alone.
 */
function restoreHonorificTitles(text: string, castNames: string[]): string {
  if (!text) return text;
  let out = text;
  const followers = YOUNG_NOUN_FOLLOWERS.join('|');

  for (const name of castNames) {
    const words = name.trim().split(/\s+/).filter(Boolean);
    if (words.length !== 2) continue;
    const [prefix, title] = words;
    const prefixKey = normalizePhrase(prefix);
    if (!HONORIFIC_PREFIXES.has(prefixKey) || !TITLE_WORDS.has(normalizePhrase(title))) continue;

    const re = new RegExp(
      `\\b${escapeRegExp(prefix)}(['’]s?)?\\b(?!\\s+(?:${followers})\\b)`,
      'g'
    );
    out = out.replace(re, (_match, possessive: string | undefined) =>
      `${prefix} ${title}${possessive ? "'s" : ''}`
    );
  }

  return out;
}

/**
 * The model drops the apostrophe on possessives ("Anrans hand"). That hides the
 * name from the reveal gate and TTS reads it as a plural. Repair single-word
 * possessives only, and never a title ("the Masters" stays plural).
 */
function repairPossessives(text: string, castNames: string[]): string {
  if (!text) return text;
  let out = text;
  const names = castNames
    .map((name) => name.trim())
    .filter((name) => /^[A-Za-z][A-Za-z'-]+$/.test(name))
    .filter((name) => name.length >= 3 && !/s$/i.test(name))
    .filter((name) => !isTitleLikeName(name) && !TITLE_WORDS.has(normalizePhrase(name)))
    .sort((a, b) => b.length - a.length);

  for (const name of names) {
    const re = new RegExp(`\\b${escapeRegExp(name)}s\\b`, 'g');
    out = out.replace(re, `${name}'s`);
  }

  return out;
}

export interface NamePolicyOptions {
  revealIndex: Map<string, number | null>;
  protagonistNames: string[];
  protagonistHandles: string[];
  castNames: string[];
  epithetNames?: string[];
  /** Stable per-character descriptor ("the bully") for pre-reveal side cast. */
  characterHandles?: Map<string, string>;
}

export interface NamePolicyResult {
  lines: DoctorScene[];
  warnings: string[];
}

/**
 * Enforces the on-page reveal rule:
 *   - before the reveal panel the name is replaced by a handle
 *   - at the reveal panel it may appear once
 *   - after that, the protagonist's name is replaced again for eight scenes
 *   - epithets are never a subject
 */
export function enforceNamePolicy(
  lines: DoctorScene[],
  opts: NamePolicyOptions
): NamePolicyResult {
  const warnings: string[] = [];
  const handles = opts.protagonistHandles.length > 0
    ? opts.protagonistHandles
    : ['he'];
  // A pre-reveal reference must not be the name itself. The handle list now
  // leads with the real name (names are used for emphasis), so pick the first
  // entry that is not one of the protagonist's names.
  const protagonistKeys = new Set(opts.protagonistNames.map(normalizePhrase).filter(Boolean));

  const epithets = (opts.epithetNames && opts.epithetNames.length > 0
    ? opts.epithetNames
    : opts.castNames.filter(isEpithetName)
  ).sort((a, b) => b.length - a.length);

  const out = lines.map((line, index) => {
    let text = line.narration || '';
    // Repair address forms and apostrophes before the reveal gate looks at the
    // line: a shortened "Young" would otherwise read as a separate character.
    text = restoreHonorificTitles(text, opts.castNames);
    text = repairPossessives(text, opts.castNames);
    const charactersKey = normalizePhrase((line.characters || []).join(' '));
    const lineIsProtagonist = (line.characters || []).some((c) =>
      protagonistKeys.has(normalizePhrase(c))
    );
    const handle = index < 3 ? handles[0] : handles[index % handles.length];

    // Canonicalise a drifting label against the panel's own cast list. This runs
    // here, after the model passes, so a polished line cannot reintroduce "Bro"
    // for a man the panel already called the bully.
    if (opts.characterHandles && opts.characterHandles.size > 0) {
      const sideHandles = Array.from(new Set(
        (line.characters || [])
          .map((raw) => {
            const key = normalizePhrase(raw);
            if (!key) return null;
            const match = Array.from(opts.characterHandles!.keys()).find((name) => {
              const nameKey = normalizePhrase(name);
              return nameKey === key || (nameKey.length >= 3 && (key.includes(nameKey) || nameKey.includes(key)));
            });
            return match ? opts.characterHandles!.get(match) : null;
          })
          .filter((value): value is string => !!value)
      ));
      const sideOnly = sideHandles.filter((h) => !protagonistKeys.has(normalizePhrase(h)));
      if (sideOnly.length === 1) text = canonicalizeSideSubject(text, sideOnly[0]);
    }

    // Names are never suppressed. A name printed on the page is the character's
    // name from the moment the reader sees it; replacing an early mention with
    // "the classmate" hid the lead from his own story and read as a spoiler
    // guard the viewer never asked for. Names are used for clarity, pronouns
    // in between.

    for (const epithet of epithets) {
      const key = normalizePhrase(epithet);
      if (!containsPhrase(normalizePhrase(text), key)) continue;
      const refersToHero = /unawakened|protagonist|hero|main/i.test(epithet) ||
        lineIsProtagonist ||
        (charactersKey.includes('unawakened'));
      text = replacePhrase(text, epithet, refersToHero ? handle : 'the guy');
      warnings.push(`Scene ${line.id + 1}: epithet "${epithet}" used as a name - replaced.`);
    }

    // A name the chapter prints much later is a spoiler here. In the Sword Saint
    // chapter the lead's opponent introduces himself 100 panels in, yet scene 1
    // said "David Euro opens the golden gateway" before the page had named
    // anyone. Keep the character's handle until the reveal panel; a name that is
    // never printed in this chapter is left alone so series knowledge survives.
    // A name printed within the opening beats is a reveal the writer may lean on
    // immediately (the old scripts used the lead's name from panel one), so only
    // a jump of more than a few panels counts as a spoiler.
    const REVEAL_GRACE_PANELS = 3;
    for (const [name, reveal] of opts.revealIndex) {
      if (typeof reveal !== 'number' || reveal <= line.id + REVEAL_GRACE_PANELS) continue;
      if (!containsPhrase(normalizePhrase(text), normalizePhrase(name))) continue;
      const isProtagonist = protagonistKeys.has(normalizePhrase(name));
      const replacement = isProtagonist
        ? handle
        : (opts.characterHandles?.get(name) || 'the man');
      text = replaceOutsideQuotes(text, name, replacement);
      warnings.push(`Scene ${line.id + 1}: "${name}" used before its reveal (scene ${reveal + 1}) - replaced.`);
    }

    return { ...line, narration: capitalizeSentenceStarts(repairNarrationText(text)) };
  });

  return { lines: out, warnings };
}

/**
 * "Our boy swings. Our boy misses." -> the second subject collapses to "He".
 * Continuous scenes should not re-introduce the character every panel.
 */
export function enforceSubjectPersistence(
  lines: DoctorScene[],
  subjects: string[]
): DoctorScene[] {
  const known = new Set(subjects.map(normalizePhrase).filter(Boolean));
  let previousSubject: string | null = null;

  return lines.map((line) => {
    let text = line.narration || '';
    const words = text.split(/\s+/).filter(Boolean);
    const firstThree = normalizePhrase(words.slice(0, 3).join(' '));
    const firstTwo = normalizePhrase(words.slice(0, 2).join(' '));
    const firstOne = normalizePhrase(words[0] || '');

    let leadingSubject: string | null = null;
    for (const candidate of [firstThree, firstTwo, firstOne]) {
      if (known.has(candidate)) {
        leadingSubject = candidate;
        break;
      }
    }

    if (leadingSubject && previousSubject === leadingSubject) {
      const subjectWords = leadingSubject.split(' ').length;
      const rest = words.slice(subjectWords).join(' ');
      if (rest) {
        // "The short guy" + "in the brown suit" is one noun phrase. Collapsing
        // it to "He" produced "He in the brown suit"; a role noun keeps the
        // modifier grammatical while still avoiding the re-introduction. The
        // same applies to a relative clause ("The man who threw the can").
        const needsNoun = /^(?:in|with|wearing|from|of)\s+(?:the|a|an|his|her|their)\b|^(?:who|that|which)\b/i.test(rest);
        text = needsNoun ? `The man ${rest}` : `He ${rest}`;
      }
    }

    previousSubject = leadingSubject;
    return { ...line, narration: text };
  });
}

// ---------------------------------------------------------------------------
// Case + hook
// ---------------------------------------------------------------------------

const CAPS_ALLOW = new Set([
  'AI', 'TV', 'CCTV', 'ID', 'DNA', 'OK', 'USA', 'UK', 'NPC', 'XP', 'HP', 'MP',
  'CEO', 'FBI', 'CIA', 'GPS', 'UFO', 'II', 'III', 'IV', 'VI', 'VII', 'VIII'
]);

/** `TAEHYUN` -> `Taehyun`, `THE KING` -> `The king`, mid-sentence `The` -> `the`. */
export function normalizeNarrationCase(text: string): string {
  let out = text || '';
  const words = out.split(/\s+/).filter((word) => /[A-Za-z]/.test(word));
  const capsWords = words.filter((word) => {
    const letters = word.replace(/[^A-Za-z]/g, '');
    return letters.length >= 2 && word === word.toUpperCase();
  });

  if (words.length > 0 && capsWords.length / words.length >= 0.6) {
    // The whole line was shouted. Restore normal sentence case instead of
    // Title-Casing Every Word, which reads like a headline to both eye and TTS.
    out = out.toLowerCase();
    out = out.replace(/^([^a-z0-9]*)([a-z])/, (_m, lead: string, first: string) =>
      `${lead}${first.toUpperCase()}`
    );
    out = out.replace(/\bi\b/g, 'I');
  } else {
    out = out.replace(/\b[A-Z][A-Z0-9'’-]{3,}\b/g, (token) => {
      if (CAPS_ALLOW.has(token)) return token;
      if (/\d/.test(token)) return token;
      return token.toLowerCase();
    });
  }

  out = out.replace(/([a-z,;:]\s)The\b/g, '$1the');
  return out;
}

/**
 * Legacy helper: strips a leading bridge from a cached line. The bridge is
 * retired, so new output never contains one; kept for old saved scripts and the
 * regression harness.
 */
export function stripLeadingBridge(text: string): string {
  return (text || '')
    .replace(/^\s*(?:but\s+)?it\s+(?:all\s+)?started\s+with\s+this[.!?]?\s*/i, '')
    .trim();
}

/**
 * Context blocks are joined with " | ". A model occasionally copies the
 * separator (or a bullet / label) into the narration, where it is read aloud as
 * a pause and looks like a typo. Strip leading punctuation noise only.
 */
export function stripLeadingNoise(text: string): string {
  return (text || '')
    .replace(/^[\s|¦•·*]+/, '')
    .replace(/^\s*(?:narration|line|scene)\s*\d*\s*[:：-]\s*/i, '')
    .trim();
}

/**
 * The bridge is retired everywhere: it was a cold-open device, and any copy of
 * it — leading or trailing — is now a stray sentence. Remove it entirely.
 */
export function stripBridgeEverywhere(text: string): string {
  return (text || '')
    .replace(/\s*(?:but\s+)?it\s+(?:all\s+)?started\s+with\s+this[.!?]?/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const HOOK_CHANGE_VERB = /\b(?:dies|died|kills|killed|wakes|woke|loses|lost|wins|won|falls|fell|returns?|returned|becomes?|became|survives?|survived|steals?|stole|breaks?|broke|saves?|saved|takes|took|ends?|ended|starts?|started|turns?|turned|escapes?|escaped|sacrifices?|sacrificed|chases?|chased|attacks?|attacked|hits?|threatens?|threatened|bullies|bullied|beats?|beaten|forces?|forced|corners?|cornered|kneels?|kneeling|bleeds?|bleeding|humiliates?|humiliated|faces?|faced|confronts?|confronted|challenges?|challenged|dares?|dared)\b/i;

const HOOK_MOOD_PATTERN = /\b(?:world ending|shadow falls|darkness|chaos|everything changes|nothing will ever|hope is gone|fate calls)\b/i;

/** An abstract theme ("need for validation") is not a concrete opening event. */
const HOOK_THEME_PATTERN = /\b(?:need for|desire for|longing for|search for|struggle for|validation|belonging|identity crisis|adolescence|coming of age|internal (?:state|need|turmoil|conflict)|self-worth|sense of acceptance)\b/i;

/** "The chapter premise: ..." is an essay opener, not a story hook. */
const HOOK_META_PATTERN = /^(?:the\s+(?:chapter|story|premise|series|manhwa|manhua)|this\s+(?:chapter|story)|in\s+this\s+chapter|the\s+opening\s+scene)\b/i;

/** Pipeline talk ("synopsis pass", "panel by panel below") is never a hook. */
const META_SYNOPSIS_PATTERN =
  /\b(?:synopsis pass|panel by panel below|synopsis (?:is )?(?:missing|unavailable|failed)|no (?:usable )?synopsis|the synopsis pass did not return|the chapter of\b[^.!?]{0,80}\bis read panel by panel)\b/i;

export function isMetaSynopsisText(line: string): boolean {
  const text = (line || '').replace(/\s+/g, ' ').trim();
  if (!text) return false;
  if (HOOK_META_PATTERN.test(text)) return true;
  return META_SYNOPSIS_PATTERN.test(text);
}

/**
 * A vague condition ("left in distress") is not a concrete promise. "He faces a
 * threat he cannot run from" is the same defect wearing a verb: it names no
 * person, no action and no consequence, so it can open any chapter ever written.
 */
const HOOK_VAGUE_PATTERN = /\b(?:left in distress|in distress|left alone|is left|the protagonist|the lead|questioning why|wonders? why|faces? a threat|a threat he|threat he cannot|cannot run from|unseen threat|danger he (?:cannot|can't) see)\b/i;

/**
 * Internal context blocks are joined with " | ". A fallback hook must treat
 * each block as its own candidate, never narrate the separator or run two
 * facets together ("Really become a strong hunter | standing among bodies |").
 */
function expandHookSources(lines: string[]): string[] {
  return lines
    .flatMap((line) => String(line || '').split(/\s*[|¦•]\s*/))
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** Validates the cold-open hook against rule 1: premise, not mood. */
export function validateHook(
  line: string,
  castNames: string[]
): { ok: boolean; reason: string } {
  // The bridge is retired. If a cached rewrite still carries it, judge the
  // premise that remains instead of rejecting the whole line.
  const first = stripBridgeEverywhere(line).trim();
  if (!first) return { ok: false, reason: 'no hook sentence' };
  if (isMetaSynopsisText(first)) {
    return { ok: false, reason: 'hook is a meta summary, not a scene' };
  }
  if (HOOK_THEME_PATTERN.test(first)) {
    return { ok: false, reason: 'hook is a theme, not a concrete event' };
  }
  if (isSceneryCaption(first)) {
    return { ok: false, reason: 'hook is a scenery caption' };
  }

  const words = first.replace(/[.!?]+$/, '').split(/\s+/).filter(Boolean);
  if (words.length > 12) return { ok: false, reason: `hook is ${words.length} words (max 12)` };

  const normalized = normalizePhrase(first);
  const hasName = castNames.some((name) => {
    if (isTitleLikeName(name) || isEpithetName(name)) return false;
    const key = normalizePhrase(name);
    return key.length >= 3 && containsPhrase(normalized, key);
  });

  if (POSTURE_VERB.test(first) && !hasName) {
    return { ok: false, reason: 'hook describes a pose' };
  }
  if (HOOK_MOOD_PATTERN.test(first)) {
    return { ok: false, reason: 'hook states a mood, not the premise' };
  }
  if (HOOK_VAGUE_PATTERN.test(first)) {
    return { ok: false, reason: 'hook states a vague condition, not a concrete event' };
  }
  if (!hasName && !HOOK_CHANGE_VERB.test(first)) {
    return { ok: false, reason: 'hook contains no name and no change' };
  }
  return { ok: true, reason: '' };
}

const HOOK_SYSTEM_PROMPT = `You write the cold open for a YouTube manhua recap.
The first line is the chapter's most concrete inciting event: who this is and the turn they take or the harm that lands, in twelve words or fewer. Use the STORY CONTEXT. It is NOT a theme, a mood, an image, a camera caption, or a pose. Do not summarise the chapter and do not use "But it started with this." — the hook stands alone and the next scene continues from it.
Return strictly valid JSON: {"narration":"..."}`;

/** One focused rewrite for the hook. Falls back to a deterministic line. */
export async function rewriteHook(
  currentLine: string,
  firstPanelContext: string,
  chat: LLMChatFn,
  opts: { castNames: string[]; heroHandle: string; extraContext?: string }
): Promise<string> {
  const prompt = `STORY CONTEXT (the concrete event to promise): ${firstPanelContext.slice(0, 300)}
OPENING PANEL (what the viewer sees first): ${opts.extraContext || 'unknown'}
CURRENT OPENING LINE: ${currentLine}
PROTAGONIST HANDLE (only if no name is available): ${opts.heroHandle}
CAST NAMES YOU MAY USE: ${opts.castNames.join(', ') || '(none — use the handle)'}
Write the hook now.`;

  try {
    const raw = await chat([
      { role: 'system', content: HOOK_SYSTEM_PROMPT },
      { role: 'user', content: prompt }
    ]);
    const parsed = parseJsonLoose(raw || '');
    const candidate = typeof parsed?.narration === 'string'
      ? parsed.narration
      : typeof parsed === 'string'
        ? parsed
        : '';
    const line = stripLeadingNoise(candidate);
    const clean = stripBridgeEverywhere(line);
    if (clean && validateHook(clean, opts.castNames).ok) {
      return clean;
    }
  } catch (err: any) {
    console.warn('[ScriptDoctor] hook rewrite failed:', err?.message || err);
  }

  return buildFallbackHook(
    [firstPanelContext, opts.extraContext || '', currentLine].filter(Boolean),
    opts.heroHandle
  );
}

/** Deterministic last resort: the clearest clause of the payoff, in 12 words. */
export function buildFallbackHook(payoffLines: string[], heroHandle: string): string {
  const BRIDGE = /but it (?:all )?started with this\.?/i;
  // A line that is only the bridge has no premise to reuse. Feeding it back in
  // produced "But it started with this. But it started with this.", which the
  // scene cleaner deduped to the bridge alone — a cold open with no story.
  // Scenery captions and theme lines are rejected: "Close-up of a brick
  // building" is not a promise, and a recap that opens on a sign has no hook.
  const expanded = expandHookSources(payoffLines);
  const usable = expanded
    .map((line) => stripLeadingNoise(line || '')
      .replace(/\bthe protagonist\b/gi, 'he')
      .replace(/\bthe lead\b/gi, 'he')
      .replace(BRIDGE, ' ')
      .replace(/\s+/g, ' ')
      .trim())
    .filter((line) => {
      if (line.length < 12) return false;
      if (isMetaSynopsisText(line) || BRIDGE.test(line)) return false;
      if (HOOK_THEME_PATTERN.test(line)) return false;
      if (HOOK_VAGUE_PATTERN.test(line)) return false;
      if (isSceneryCaption(line)) return false;
      return line.split(/\s+/).filter(Boolean).length >= 3;
    });
  // Prefer a line that states a change; otherwise take the first concrete beat.
  let source = usable.find((line) => HOOK_CHANGE_VERB.test(line)) || usable[0] || '';
  // Nothing usable: take the raw first beat rather than a cliché that fits any
  // chapter ("He faces a threat he cannot run from"). A real panel is specific
  // even when it is only an establishing action.
  if (!source) {
    source = stripLeadingNoise(expanded.find((line) => line && !BRIDGE.test(line) && !isMetaSynopsisText(line)) || '')
      .replace(BRIDGE, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  const clauses = source.split(/(?<=[.!?;,—–])\s+/).filter(Boolean);
  const clause = clauses.find((part) => HOOK_CHANGE_VERB.test(part)) || clauses[0] || source;
  const words = clause
    .replace(BRIDGE, '')
    .replace(/[.!?]+$/, '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 12);
  const sentence = stripLeadingNoise(words.join(' ').replace(/[,;:—–-]+$/, '').trim());
  const cased = normalizeNarrationCase(sentence)
    .replace(/([a-z,;:]\s+)A\b(?=\s+[a-z])/g, '$1a')
    .replace(/^([^A-Za-z0-9]*)([a-z])/, (_m, lead: string, first: string) => `${lead}${first.toUpperCase()}`);
  // No usable source means there is no grounded hook to write. Never inject a
  // stock line ("X starts the worst day of his life") that fits every chapter;
  // callers hold the frame or let the printed setup voice it instead.
  if (words.length < 4) return '';
  const premise = cased;
  return /[.!?]$/.test(premise) ? premise : `${premise}.`;
}

/** A replacement handle at the start of a sentence must read like a sentence. */
function capitalizeSentenceStarts(text: string): string {
  return (text || '').replace(/(^|[.!?]\s+)([a-z])/g, (_match, lead: string, first: string) =>
    `${lead}${first.toUpperCase()}`
  );
}

/**
 * The name policy swaps a name for a handle after the article was already
 * written: "The Protagonist ..." became "The our boy ...". A handle that already
 * includes its article ("the bully") must not collect a second one.
 *
 * It is also the last line of defence against the old slang handles. The prompt
 * no longer offers "our boy", "bro" or "my guy", but a cached rewrite can still
 * contain them, and they read as a placeholder rather than a character.
 */
/**
 * "he" or "him" depending on the words immediately before the pronoun. A
 * replacement sits where a name sat, so the sentence position decides the case:
 * "shoved toward him", not "shoved toward he".
 */
function objectPositionPronoun(prefix: string): 'he' | 'him' {
  const tail = (prefix || '').slice(-52);
  if (/\b(?:at|to|toward|towards|for|with|on|of|from|into|onto|over|about|around|behind|beside|near|after|before|against|like|than|by)\s+$/i.test(tail)) {
    return 'him';
  }
  if (/\b(?:[a-z]{3,}ed|[a-z]{4,}ing|saw|met|hit|told|asked|helped|called|watched|found|left|kept|made|took|gave|threw|shoved|shoves|pushed|pushes|grabbed|grabs|pulled|pulls|stopped|stops|thanked|thanks|kicked|kicks|punched|punches|slapped|slaps|hugged|hugs|confronted|confronts|threatened|threatens|chased|chases|dragged|drags|held|holds|carried|carries|caught|catches|struck|strikes|attacked|attacks|defended|defends|saved|saves|protected|protects|followed|follows|led|leads|brought|brings|sent|sends|showed|shows|taught|teaches|warned|warns|mocked|mocks|insulted|insults|blamed|blames|accused|accuses|ignored|ignores|greeted|greets|kissed|kisses|loved|loves|hated|hates|feared|fears|respected|respects|betrayed|betrays|killed|kills|wounded|wounds|beat|beats|defeated|defeats|pinned|pins|tackled|tackles|forces|force|questions|question|orders|order|demands|demand|invites|invite|tells|tell|asks|ask|meets|meet|stops?|picks?|chooses?|chose|drops?|kicks?|hits?|slams?|dumps?|pours?|smears?|drags?|yanks?|shakes?|shoved?|punch(?:es|ed)?|slap(?:s|ped)?|kick(?:s|ed)?)\s+$/i.test(tail)) {
    return 'him';
  }
  // Regular -s / -ed verbs that the fixed list misses ("the bullies taunt he").
  if (/\b(?:taunts?|taunted|teases?|teased|provokes?|provoked|surrounds?|surrounded|challenges?|challenged|approaches|approached|blocks?|blocked|shoves?|pushed?|pulls?|pulled|drags?|dragged|stops?|stopped|mocks?|mocked|insults?|insulted|blames?|blamed|accuses?|accused|ignores?|ignored|greets?|greeted|respects?|respected|betrays?|betrayed|wounds?|wounded|defeats?|defeated|pins?|pinned|tackles?|tackled|forces?|forced|questions?|questioned|orders?|ordered|demands?|demanded|invites?|invited|tells?|told|asks?|asked|meets?|met|picks?|picked|chooses?|chose|drops?|dropped|slams?|slammed|dumps?|dumped|pours?|poured|smears?|smeared|yanks?|yanked|shakes?|shook)\s+$/i.test(tail)) {
    return 'him';
  }
  return 'he';
}

/**
 * "He in the brown suit" is not English: a pronoun cannot head a noun phrase's
 * modifier. The name policy and subject collapse can both leave this shape, so
 * repair it to a role noun ("The man in the brown suit").
 */
export function repairPronounModifiers(text: string): string {
  return (text || '').replace(
    /\b(he|she|they)\s+(in|with|wearing|from|of)\s+(the|a|an|his|her|their)\b/gi,
    (match: string, pronoun: string, prep: string, article: string) => {
      const lower = pronoun.toLowerCase();
      const noun = lower === 'she' ? 'woman' : lower === 'they' ? 'people' : 'man';
      const phrase = `the ${noun} ${prep.toLowerCase()} ${article.toLowerCase()}`;
      return /^[A-Z]/.test(pronoun) ? phrase.charAt(0).toUpperCase() + phrase.slice(1) : phrase;
    }
  );
}

/** "the the dark-haired guy" / "a the man" -> one article. */
export function repairDuplicateArticles(text: string): string {
  return (text || '').replace(/\b(a|an|the)\s+(a|an|the)\b/gi,
    (_match, first: string, second: string) =>
      second.toLowerCase() === 'the' ? 'The' : first
  );
}

/** "He the boss, realizes..." -> "The boss realizes..." (a handle, not a pronoun). */
export function repairPronounArticle(text: string): string {
  return (text || '').replace(/\b(he|she|they)\s+the\b/gi,
    (_match, pronoun: string) => (/^[A-Z]/.test(pronoun) ? 'The' : 'the')
  );
}

/**
 * The inverse shape: a handle replaced by a pronoun after its article was
 * already written ("The he takes a punch", "The his hand rests"). The article
 * belongs to a noun, so drop it and keep the pronoun/possessive.
 */
export function repairArticlePronoun(text: string): string {
  return (text || '').replace(/\b(the)\s+(he|she|they|him|her|his|their)\b/gi,
    (_match, article: string, pronoun: string) => {
      const isSentenceStart = /^[A-Z]/.test(article);
      return isSentenceStart ? pronoun.charAt(0).toUpperCase() + pronoun.slice(1) : pronoun;
    }
  );
}

/**
 * A provider that runs out of tokens leaves a clause hanging: "..., preferring
 * to." or "perceived as an.". Drop the incomplete tail so the line ends on a
 * real word instead of being read aloud as a fragment.
 */
 const PHRASAL_PARTICLE_PREPS = new Set([
  'in', 'on', 'over', 'under', 'off', 'down', 'up', 'out', 'back', 'around', 'past', 'about'
 ]);

const BASE_PHRASAL_HOSTS = new Set([
  'give', 'go', 'come', 'get', 'take', 'make', 'put', 'turn', 'move', 'wake', 'fall',
  'hold', 'look', 'figure', 'settle', 'calm', 'slow', 'back', 'step', 'walk', 'run',
  'push', 'pull', 'drive', 'shut', 'cut', 'let', 'set', 'break', 'keep', 'bring',
  'carry', 'pick', 'drop', 'hang', 'pass', 'check', 'work', 'spread', 'roll', 'reach',
  'slide', 'slip', 'clear', 'clean', 'wash', 'wear', 'tie', 'close', 'open', 'lock',
  'hand', 'send', 'throw', 'blow', 'ride', 'show', 'spread', 'stand', 'sit', 'lie',
  'rush', 'barge', 'storm', 'march', 'crawl', 'creep', 'sneak', 'burst', 'pour',
  'flood', 'stream', 'file', 'pile', 'crowd', 'gather', 'stare', 'glare', 'gaze'
]);

/** True when a word before a particle looks like the host of a phrasal verb ("gives up"). */
function looksLikePhrasalHost(word: string): boolean {
  const w = (word || '').toLowerCase().replace(/[^a-z'’-]/g, '');
  if (!w) return false;
  if (BASE_PHRASAL_HOSTS.has(w)) return true;
  if (w.length > 3 && /(?:s|ed|ing)$/.test(w)) return true;
  if (IRREGULAR_FINITE.test(w)) return true;
  return false;
}

/** Strip a trailing dangling preposition after a noun phrase ("a blonde woman in."). */
export function repairDanglingTail(text: string): string {
  let out = (text || '').trim();
  out = out.replace(
    /,\s*(?:preferring|trying|wanting|hoping|deciding|beginning|starting|seeming|appearing|attempting|struggling|about)\s+to\s*([.!?])$/i,
    '$1'
  );
  // "He delivers a chilling threat. So he..." — the model started a new clause
  // and ran out of tokens.
  out = out.replace(/[,;]?\s*(?:so|then|and|but)\s+(?:he|she|they)\s*[.!?]*$/i, '.');
  out = out.replace(/\.\s*\.+$/g, '.');
  // A trailing participle with no object: "snaps his head back violently, leaving."
  out = out.replace(
    /,\s*(?:leaving|slamming|sending|snapping|forcing|knocking|crashing|shattering|breaking|making|letting|showing|revealing)\s*[.!?]$/i,
    '.'
  );
  let previous = '';
  while (previous !== out) {
    previous = out;
    // Dangling function words at the very end ("perceived as an.", "made of.")
    // are cut-off phrases. Possessive/object pronouns are NOT in this list:
    // "He looks at her." and "the water closes over her." are complete.
    out = out.replace(
      /\s+(?:as|like|than|of|for|with|to|and|or|but|by|from|at|into|that|which|who|when|while)\s*([.!?])$/i,
      '$1'
    );
    // A trailing lowercase article is a cut-off phrase; an uppercase "A" is a
    // class/rank code ("follow him to class A.") and stays.
    out = out.replace(/\s+(?:the|a|an)\s*([.!?])$/, '$1');
    // A trailing preposition after a noun phrase ("...a blonde woman in.") is
    // a cut-off phrase, unless the word before it hosts a phrasal verb
    // ("...before she gives in.", "...guards rush in.") or the preposition is
    // really a noun after a possessive ("...behind her back.").
    const trailing = out.match(/\s+([A-Za-z'’-]+)\s+([a-z]+)\s*([.!?])$/);
    if (
      trailing &&
      PHRASAL_PARTICLE_PREPS.has(trailing[2].toLowerCase()) &&
      !/^(?:the|a|an|this|that|these|those|his|her|their|its|my|your|our)$/i.test(trailing[1]) &&
      !looksLikePhrasalHost(trailing[1])
    ) {
      out = out.replace(/\s+[a-z]+\s*([.!?])$/i, '$1');
    }
  }
  return out;
}

/**
 * "The blond figure (the blonde student) is knocked out in a single punch." A
 * bracketed aside is the writer hedging between two labels; a voice track cannot
 * read a bracket, and unwrapping it produces a run-on ("Zhou his palm glowing
 * raises a hand"). The parenthetical is dropped and the sentence keeps its
 * clause.
 */
export function repairParentheticalAlias(text: string): string {
  return (text || '')
    .replace(/\s*\([^)]{1,80}\)/g, '')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** All deterministic text repairs that must run after the model passes. */
export function repairNarrationText(text: string, leadPronoun: 'he' | 'she' = 'he'): string {
  let out = text || '';
  const hasFemale = /\b(?:she|her|hers|herself)\b/i.test(out);
  const hasMale = /\b(?:he|him|his|himself)\b/i.test(out);
  const sentencePronoun = hasFemale && !hasMale ? 'she' : leadPronoun;
  // A placeholder subject is never narration.
  out = out.replace(/\bthe protagonist\b/gi, sentencePronoun);
  // Fix mismatched "He <verb> ... she/her ..." when the sentence has no male object ("him"/"his").
  if (/^He\s+[a-z]+\b/.test(out) && hasFemale && !/\b(?:him|his|himself)\b/i.test(out)) {
    out = out.replace(/^He\b/, 'She');
  }
  out = repairParentheticalAlias(out);
  // "the injured the figure" — a doubled determiner after a condition word.
  out = out.replace(/\b(injured|wounded|beaten|bruised|bloodied|unconscious)\s+the\s+(?=[A-Za-z])/gi, '$1 ');
  out = repairFaceCaption(out);
  out = repairBrokenSubject(out);
  out = repairObjectPronoun(out);
  out = repairPronounModifiers(out);
  out = repairDuplicateArticles(out);
  out = repairPronounArticle(out);
  out = repairArticlePronoun(out);
  out = repairCriticTail(out);
  out = repairDanglingTail(out);
  out = repairMissingPossessive(out);
  out = repairInterjectionNoise(out);
  // "entered the—— mythical era" — a model that hesitates mid-sentence leaves a
  // dash where the article's object belongs. The article plus a word is a
  // clean phrase; a real em dash ("he stopped—then ran") is never article-led.
  out = out.replace(/\b(the|a|an)\s*[—–]{1,3}\s*(?=[A-Za-z])/gi, '$1 ');
  out = out.replace(/\bcannot run([.!?])$/i, 'cannot run from$1');
  out = out.replace(/,\s*a decision he\s*([.!?])$/i, '$1');
  out = out.replace(/,\s*([.!?])/g, '$1');
  return out;
}

/**
 * "His face confirms panic as he faces..." reads the artwork. Drop the face
 * clause and let the action stand.
 */
export function repairFaceCaption(text: string): string {
  return (text || '').replace(
    /^(?:his|her|their) face (?:confirms|shows|reveals|betrays)\b[^.!?]*?\bas\s+/i,
    ''
  );
}

/** "He and furious, he stares..." / "He bruised..., stares..." */
export function repairBrokenSubject(text: string): string {
  let out = (text || '').trim();
  const adjectives = 'furious|defiant|injured|bruised|bloodied|angry|silent|determined|exhausted|wounded|tired|shaken|beaten';
  out = out.replace(
    new RegExp(`^(he|she|they)\\s+and\\s+(${adjectives}),\\s+(he|she|they)\\b`, 'i'),
    (_m, _p, adj: string, pronoun: string) =>
      `${adj.charAt(0).toUpperCase()}${adj.slice(1)}, ${pronoun.toLowerCase()}`
  );
  out = out.replace(
    new RegExp(`^(he|she|they)\\s+and\\s+(${adjectives})\\b`, 'i'),
    (_m, pronoun: string, adj: string) => `${pronoun} stands ${adj}`
  );
  // "He bruised and crying, is threatened..." -> "Bruised and crying, he is..."
  out = out.replace(
    /^(he|she|they)\s+((?:[a-z]+ed|crying|bleeding|bruised|bloodied|injured|wounded|tired|shaken|beaten|furious|angry|silent|determined|exhausted)(?:\s+and\s+[a-z-]+)?),\s*(is|was|are|were|has|had|stands?|sits?|waits?|stares?)\b/i,
    (_m, pronoun: string, desc: string, verb: string) =>
      `${desc.charAt(0).toUpperCase()}${desc.slice(1)}, ${pronoun.toLowerCase()} ${verb}`
  );
  out = out.replace(
    /^(he|she|they)\s+((?:[a-z]+ed|bruised|bloodied|injured|wounded|tired|shaken|beaten)(?: and [a-z-]+)? in (?:his|her|their) [^,]+),\s*/i,
    (_m, pronoun: string, desc: string) =>
      `${desc.charAt(0).toUpperCase()}${desc.slice(1)}, ${pronoun.toLowerCase()} `
  );
  // "He students walking past." is a pronoun glued to a plural noun, an OCR /
  // merge artifact from the legacy beat path. The plural noun is the subject.
  out = out.replace(
    /^(he|she|they)\s+(?=(?:students?|men|women|people|crowd|guards?|soldiers?|kids?|children|civilians?|monsters?|figures?|villagers?|workers?|officials?)\b)/i,
    ''
  );
  return out;
}

/** "daring he" -> "daring him"; "claiming him only fights" -> "claiming he only fights". */
export function repairObjectPronoun(text: string): string {
  let out = text || '';
  out = out.replace(
    /\b(daring|asking|telling|warning|reminding|ordering|forcing|challenging|inviting|teaching|helping|allowing|begging|urging)\s+he\b/gi,
    '$1 him'
  );
  // Any verb that takes a person as its object takes "him", not "he":
  // "He forces he to his knees", "threatening he with death".
  out = out.replace(
    /\b(forces?|forced|threatens?|threatened|warns?|warned|tells?|told|asks?|asked|orders?|ordered|demands?|demanded|hits?|hit|pushes?|pushed|grabs?|grabbed|pulls?|pulled|drags?|dragged|kicks?|kicked|punches?|punched|slaps?|slapped|chokes?|choked|holds?|held|stops?|stopped|saves?|saved|helps?|helped|watches?|watched|sends?|sent|brings?|brought|shows?|showed|teaches?|taught|invites?|invited|dares?|dared|challenges?|challenged)\s+he\b/gi,
    '$1 him'
  );
  out = out.replace(
    /\b(claiming|saying|knowing|believing|thinking|realizing|noting|admitting|insisting|denying)\s+him\s+(?=(?:only|always|never|still|already|just)\b)/gi,
    '$1 he '
  );
  return out;
}

/** A critic's tail after a comma: ", establishing the power imbalance." */
export function repairCriticTail(text: string): string {
  return (text || '').replace(
    /,\s*(?:establishing|signaling|hinting at|creating|building)\b[^.!?]*[.!?]?$/i,
    '.'
  );
}

// A raw laugh track / transcribed chuckle ("hahahaah", "hehe", "kekeke",
// "BWAHAHA", "HA HA HA") is never narration prose.
const RAW_LAUGHTER_RE =
  /\b(?:(?:bwa?[\s-]*)?ha(?:[\s-]*ha)+[ha]*|he(?:[\s-]*he)+[he]*|ke(?:[\s-]*ke)+k*|h(?:a[\s-]*){3,}h?|lol|lmao|lmfao|rofl|pfft|pshh+)\b/i;

export function hasRawLaughter(text: string): boolean {
  return RAW_LAUGHTER_RE.test(text || '');
}

/** A generic stand-in ("the figure", "the one in the center") is not a name. */
const PLACEHOLDER_REFERENCE_RE =
  /\b(?:the\s+(?:figure|person|individual|character|protagonist|antagonist|villain|hero|heroine|lead)|the\s+one\s+(?:in|on|at|with|who|that|whose|wearing|holding|standing|sitting|looking|facing|beside|behind|near|from|across|by))\b/i;

export function findPlaceholderReference(text: string): string | null {
  const match = (text || '').match(PLACEHOLDER_REFERENCE_RE);
  return match ? match[0] : null;
}

export function hasPlaceholderReference(text: string): boolean {
  return findPlaceholderReference(text) !== null;
}

const VAGUE_NARRATION_PATTERNS: RegExp[] = [
  /\b(?:the\s+)?resolution is fragile\b/i,
  /\b(?:the\s+)?resolve (?:cracks?|shatters?|snaps?|frays?)\b/i,
  /\b(?:the\s+)?confrontation (?:lands?|hits?|erupts?)\b/i,
  /\bdriv(?:ing|es|e) (?:her|him|them)\s+to\s+(?:tearful|angry|furious|silent)\s+(?:outrage|rage|sorrow|despair)\b/i,
  /\b(?:his|her|their)\s+voice\s+(?:shatter(?:s|ing)|break(?:s|ing)?|crack(?:s|ing)?)\s+(?:her|his|their)\s+composure\b/i,
  /\bimpact burst\b/i,
  /\bvoice fading beneath the (?:bubbles|water|waves)\b/i,
  /\bletting the quiet settle around (?:her|him|them)\b/i,
  /\breality sinks in\b/i,
  /\b(?:a|the)\s+(?:wave|storm|mix|rush|flood|tidal wave)\s+of\s+(?:emotions?|feelings?|regret|sadness|anger|fear|relief|guilt|shame|confusion)\b/i,
  /\btension is palpable\b/i,
  /\bweight of the moment\b/i,
  /\bsomething (?:shifts?|changes?|passes?) between (?:them|the two|him and her|her and him)\b/i,
  /\b(?:the\s+)?air (?:is|feels) (?:thick|heavy) with\b/i,
  /\bunspoken (?:words?|feelings?|tension)\b/i,
  /\beyes? (?:speak|say) volumes\b/i
];

export function findVagueNarration(text: string): string | null {
  const raw = text || '';
  for (const pattern of VAGUE_NARRATION_PATTERNS) {
    const match = raw.match(pattern);
    if (match) return match[0];
  }
  return null;
}

export function detectVagueNarration(text: string): boolean {
  return findVagueNarration(text) !== null;
}

// Plural possessors the writer drops the apostrophe from ("classmates cruel
// whispers"). Only person nouns followed by an obvious possessed noun/adjective
// phrase are matched, so "students gather" is never touched.
const PLURAL_POSSESSOR =
  '(?:classmates|students|friends|parents|teachers|enemies|rivals|adults|children|people|men|women|girls|boys|guards|soldiers|civilians|villagers|workers|officials|siblings|brothers|sisters|neighbors|neighbours|strangers|onlookers|bystanders|members|elders|ancestors|gods|demons|monsters|warriors|players|users|others|critics|nobles|servants|followers)';
const POSSESSED_PHRASE =
  '(?:(?:cruel|harsh|unkind|cold|sharp|bitter|angry|jealous|false|vicious|nasty|silent|hostile|sneering)\\s+)?(?:cruelty|kindness|harshness|unkindness|whispers?|gossip|words?|remarks?|comments?|taunts?|scorn|contempt|judg(?:e)?ments?|expectations?|opinions?|voices?|laughter|betrayal|lies?|secrets?|lives?|families|homes?|fates?|future|dreams?|fears?|pain|suffering|support|approval|attention|gaze|eyes|faces?|hands?|bodies|belongings?|clothes?|things?|places?|names?|backs?|sides?|world)';
const MISSING_PLURAL_POSSESSIVE_RE = new RegExp(
  `\\b(${PLURAL_POSSESSOR})\\s+(?=${POSSESSED_PHRASE}\\b)`,
  'gi'
);

/** "classmates cruel whispers" -> "classmates' cruel whispers". */
export function repairMissingPossessive(text: string): string {
  return (text || '').replace(MISSING_PLURAL_POSSESSIVE_RE, (_match, noun: string) => `${noun}' `);
}

/** Deterministic grammar defects that a narration sentence must not ship with. */
export function detectGrammarIssue(text: string): boolean {
  const line = (text || '').trim();
  if (!line) return false;
  if (repairMissingPossessive(line) !== line) return true;
  // Doubled articles / doubled determiners.
  if (/\b(?:the|a|an)\s+(?:the|a|an)\b/i.test(line)) return true;
  // "the injured the figure" — determiner stacked after a condition word.
  if (/\b(?:injured|wounded|beaten|bruised|bloodied|unconscious)\s+the\s+[A-Za-z]/i.test(line)) return true;
  // Doubled prepositions / conjunctions ("of of", "to to", "and and").
  if (/\b(of|to|in|on|at|for|from|with|and|but|or)\s+\1\b/i.test(line)) return true;
  // Article directly before a possessive ("the his hand").
  if (/\b(?:the|a|an)\s+(?:his|her|their|its|my|your|our)\b/i.test(line)) return true;
  return false;
}

/**
 * A transcribed scream or grunt ("...falls backward screaming aaaah?.") has no
 * spelling a narrator can read. The interjection is dropped and the clause is
 * left as prose; if nothing readable remains the gate holds the frame silent.
 */
export function repairInterjectionNoise(text: string): string {
  const original = (text || '').trim();
  if (!original) return '';
  const cleaned = original
    .replace(/\s*\b(?:a{3,}h+|a+rgh+|u+gh+|gah+)\b\s*[?!.]*/gi, ' ')
    .replace(new RegExp(`\\s*(?:${RAW_LAUGHTER_RE.source})\\s*[?!.]*`, 'gi'), ' ')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return '';
  // Dropping the interjection can also drop the sentence's terminal mark
  // ("...falls backward screaming aaaah?."), so restore one.
  return /[.!?…]$/.test(cleaned) ? cleaned : `${cleaned}.`;
}

/** "Kill it!" / "Watch out?" — a two-word exclamation is a complete spoken beat. */
function isTwoWordExclamation(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!/[!?]["”']?$/.test(trimmed)) return false;
  const bare = trimmed.replace(/["”']+$/, '').replace(/[.!?…]+$/, '').trim();
  return bare.split(/\s+/).filter(Boolean).length === 2;
}

/** A line with no usable beat ("Then.", "S already swallowed.", "Does he even?") is skipped rather than voiced. */
export function isNarrationFragment(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return true;
  if (/^ing\b/i.test(trimmed)) return true;
  if (/^[B-HJ-Z]\s+[a-z]/.test(trimmed)) return true;
  if (/^(?:Does|Can|Will|Would|Did|Is|Are)\s+(?:he|she|they|it)\s+even\??$/i.test(trimmed)) return true;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length < 3) return !isTwoWordExclamation(trimmed);
  return false;
}

const AUXILIARY_VERB =
  /\b(?:am|is|are|was|were|be|been|being|has|have|had|do|does|did|will|would|shall|should|can|could|may|might|must)\b/i;

// Common irregular past-tense verbs. Without these, hasFiniteVerb treats a
// perfectly ordinary sentence ("Decades ago the world underwent a strange
// transformation.") as verbless and silences it.
const IRREGULAR_FINITE =
  /\b(?:went|come|comes|came|become|becomes|became|begin|begins|began|begun|underwent|undergone|rise|rises|rose|risen|fall|falls|fell|fallen|stand|stands|stood|take|takes|took|taken|give|gives|gave|given|see|sees|saw|seen|grow|grows|grew|grown|know|knows|knew|known|throw|throws|threw|thrown|fly|flies|flew|flown|break|breaks|broke|broken|speak|speaks|spoke|spoken|drive|drives|drove|driven|write|writes|wrote|written|choose|chooses|chose|chosen|freeze|freezes|froze|frozen|steal|steals|stole|stolen|wake|wakes|woke|woken|hide|hides|hid|hidden|bite|bites|bit|bitten|run|runs|ran|win|wins|won|beat|beats|held|hold|holds|kept|keep|keeps|left|leave|leaves|met|meet|meets|paid|pay|pays|sent|send|sends|spent|spend|spends|built|build|builds|felt|feel|feels|found|find|finds|got|get|gets|gotten|heard|hear|hears|made|make|makes|meant|mean|means|said|say|says|told|tell|tells|thought|think|thinks|brought|bring|brings|bought|buy|buys|caught|catch|catches|taught|teach|teaches|fought|fight|fights|sought|seek|seeks|lost|lose|loses|shot|shoot|shoots|slept|sleep|sleeps|understood|understand|understands|wore|wear|wears|worn|tore|tear|tears|torn|swore|swear|swears|sworn)\b/i;

/**
 * True when the clause has a finite verb: an auxiliary, a common irregular
 * past tense, or a word that reads as a past-tense / third-person verb. A verb
 * dictionary would be exact but huge; the fragments this catches ("Holding a
 * staff.", "Airborne and tumbling backward.", "A long staff ready to strike.")
 * contain none of them.
 */
export function hasFiniteVerb(text: string): boolean {
  if (AUXILIARY_VERB.test(text)) return true;
  if (IRREGULAR_FINITE.test(text)) return true;
  for (const match of text.matchAll(/\b([a-z]{2,}(?:ed|s))\b/gi)) {
    const word = match[1].toLowerCase();
    if (/(?:ss|us|is|ous|ness)$/.test(word)) continue;
    return true;
  }
  return false;
}

// Common participial adjectives that end in "-ed" but are not finite past-tense
// verbs on their own ("looking annoyed" is not a sentence).
const ED_ADJECTIVES = new Set([
  'annoyed', 'tired', 'surprised', 'confused', 'scared', 'worried', 'excited',
  'satisfied', 'relieved', 'embarrassed', 'determined', 'exhausted', 'injured',
  'wounded', 'bruised', 'bloodied', 'unconscious', 'married', 'dressed', 'covered',
  'surrounded', 'filled', 'trapped', 'cornered', 'panicked', 'devastated', 'shocked',
  'stunned', 'frozen', 'torn', 'broken', 'shaken', 'moved', 'touched', 'amused',
  'bored', 'interested', 'pleased', 'disappointed', 'frustrated', 'angered',
  'enraged', 'terrified', 'horrified', 'seated', 'used', 'supposed', 'talented',
  'gifted', 'experienced', 'exhausted', 'embarrassed', 'confused', 'satisfied'
]);

const NON_VERB_BEFORE_NOUN = new Set([
  'the', 'a', 'an', 'his', 'her', 'their', 'its', 'my', 'your', 'our', 'this', 'that',
  'these', 'those', 'and', 'or', 'of', 'in', 'on', 'at', 'by', 'with', 'from', 'for',
  'to', 'as', 'while', 'when', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'feels', 'feel', 'felt', 'looks', 'look', 'looked', 'seems', 'seem', 'seemed',
  'appears', 'appear', 'appeared', 'remains', 'remain', 'remained', 'stays', 'stay',
  'stayed', 'keeps', 'keep', 'kept', 'leaves', 'leave', 'left', 'holds', 'hold',
  'held', 'finds', 'find', 'found', 'sees', 'see', 'saw', 'red', 'blue', 'green',
  'white', 'black', 'dark', 'bright', 'pale', 'young', 'old', 'other', 'many', 'few',
  'several', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'some', 'all', 'both', 'no', 'every', 'each'
]);

const COMMON_PLURAL_NOUNS = new Set([
  'students', 'girls', 'boys', 'women', 'men', 'people', 'guards', 'soldiers',
  'classmates', 'others', 'friends', 'enemies', 'parents', 'teachers', 'children',
  'whispers', 'steps', 'stars', 'tears', 'hands', 'eyes', 'faces', 'arms', 'words',
  'flowers', 'petals', 'roses', 'clothes', 'stairs', 'doors', 'windows', 'lights',
  'shadows', 'sounds', 'voices', 'looks', 'glances', 'smiles', 'frowns'
]);

const FINITE_AUX =
  /^(?:am|is|are|was|were|has|have|had|do|does|did|will|would|shall|should|can|could|may|might|must)$/i;

// Base-form verbs are invisible to the "-s/-ed" suffix heuristic above, so a
// subordinate clause like "while the guards drag her away" would otherwise read
// as verbless. A clause that contains one of these is treated as predicated.
const COMMON_BASE_VERB =
  /\b(?:be|have|do|say|tell|ask|reply|answer|speak|talk|whisper|mutter|shout|yell|scream|cry|laugh|smile|grin|smirk|frown|glare|scowl|gasp|sigh|watch|stare|look|see|notice|spot|find|grab|hold|grip|seize|take|give|push|pull|drag|shove|lift|raise|lower|drop|throw|toss|catch|carry|wear|draw|aim|fire|shoot|strike|hit|punch|kick|slash|slice|stab|pierce|cut|crush|block|dodge|parry|swing|spin|twirl|charge|rush|run|walk|step|move|march|stride|climb|jump|leap|land|fall|rise|stand|sit|lie|kneel|crouch|bend|lean|turn|twist|reach|extend|open|close|slam|lock|seal|break|shatter|crack|burn|glow|shine|flash|blaze|swirl|flow|pour|burst|explode|erupt|float|fly|hover|hang|appear|vanish|disappear|emerge|arrive|enter|leave|exit|follow|chase|flee|escape|fight|defend|protect|save|kill|die|bleed|heal|wait|stop|freeze|begin|start|continue|try|attempt|struggle|force|press|squeeze|tear|rip|bite|claw|roar|growl|hiss|transform|change|gather|scatter|spread|surround|circle|loom|tower|guard|guide|lead|call|order|command|warn|threaten|promise|swear|demand|refuse|accept|agree|decide|choose|realize|understand|know|think|feel|want|need|wish|hope|remember|forget|trust|believe|doubt|fear|chant|cheer|murmur|babble|ramble|explain|announce|declare|claim|insist|admit|confess|complain|wonder|question)\b/i;

/**
 * Slightly smarter finite-predicate read used by the new broken-sentence
 * checks. It skips "-ing" participles, participial adjectives, and plural
 * nouns that merely end in "-s", so "the girl standing by the window looks at
 * him" still has its main verb while "calling her arrogant and questioning her
 * looks" has none.
 */
export function hasFinitePredicate(text: string): boolean {
  const clause = (text || '').replace(/[.!?…]+$/g, '').trim();
  if (!clause) return false;
  const tokens = clause.split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    const raw = tokens[i].replace(/^[^A-Za-z0-9'’-]+|[^A-Za-z0-9'’-]+$/g, '');
    if (!raw) continue;
    const word = raw.toLowerCase();
    const prev = (tokens[i - 1] || '').replace(/^[^A-Za-z'’-]+|[^A-Za-z'’-]+$/g, '').toLowerCase();
    const prev2 = (tokens[i - 2] || '').replace(/^[^A-Za-z'’-]+|[^A-Za-z'’-]+$/g, '').toLowerCase();
    if (!/[a-z]/.test(word)) continue;
    if (FINITE_AUX.test(word)) {
      if (prev === 'to' && /^(?:be|have|do)$/.test(word)) continue;
      return true;
    }
    if (/(?:ing)$/.test(word) && word.length > 4) continue;
    if (ED_ADJECTIVES.has(word)) continue;
    if (/ed$/.test(word) && word.length > 3) {
      if (/(?:ss|us|is|ous|ness)$/.test(word)) continue;
      if (NON_VERB_BEFORE_NOUN.has(prev) || /(?:ly)$/.test(prev)) continue;
      return true;
    }
    if (word.length > 2 && /s$/.test(word) && !/(?:ss|us|is|ous|ness|less)$/.test(word)) {
      if (COMMON_PLURAL_NOUNS.has(word)) continue;
      if (NON_VERB_BEFORE_NOUN.has(prev)) continue;
      if (/\d/.test(prev) || /(?:many|several|few|two|three|four|five|six|seven|eight|nine|ten)$/.test(prev2)) continue;
      // A plural noun sits after an adjective far more often than a finite
      // verb sits after one ("cruel whispers" vs "she whispers").
      if (i > 0 && /(?:ful|ous|ive|al|ic|ish|ary|ory|ant|ent|cruel|kind|harsh|cold|sharp|bitter)$/.test(prev)) continue;
      return true;
    }
  }
  return false;
}

/** True when text after a participle still has a main-clause predicate. */
function hasOuterPredicate(tail: string): boolean {
  let clause = (tail || '').trim();
  if (!clause) return false;
  // A trailing finite subordinate or relative clause is not the main clause.
  const sub = clause.search(
    /\b(?:while|as|when|whenever|because|though|although|since|until|unless|if|where|whereas|that|which|who|whom|whose)\b/i
  );
  if (sub === 0) return false;
  if (sub > 0) clause = clause.slice(0, sub).trim();
  // "a lifeline no one else offers" — the verb belongs to an embedded subject
  // phrase after the object, not to the main clause.
  const embedded = clause.search(
    /\b(?:no\s+one|someone|anyone|everyone|nobody|nothing|something|anything|everything|others?|people)\b/i
  );
  if (embedded > 0) clause = clause.slice(0, embedded).trim();
  if (!clause) return false;
  return hasFinitePredicate(clause);
}

// Local stop-word list for narration similarity. Kept here so scriptDoctor
// stays dependency-free (scriptRules -> scriptDoctor -> nothing).
const SIMILARITY_STOP_WORDS = new Set(
  (
    'the a an and or but if then so as while for to of in on at by with from into onto over under about after ' +
    'before again still just only very much more most some such no not nor own same too can will would could ' +
    'should may might must shall have has had do does did doing done be been being am is are was were ' +
    'his her their its him them he she they it this that these those there here who whom whose which what ' +
    'when where why how all any both each few other another than up down out off also even ever never ' +
    'always once now away'
  ).split(/\s+/)
);

const SIMILARITY_STOP_SET = SIMILARITY_STOP_WORDS;

function similarityContentWords(text: string): Set<string> {
  const words = (text || '').toLowerCase().match(/[a-z']+/g) || [];
  return new Set(words.filter((word) => word.length >= 3 && !SIMILARITY_STOP_SET.has(word)));
}

export interface NarrationSimilarity {
  shared: number;
  jaccard: number;
  overlap: number;
  sharedDistinctiveBigram: boolean;
}

/** Shared content words + shared non-name bigrams between two narration lines. */
export function narrationSimilarity(a: string, b: string): NarrationSimilarity {
  const aWords = similarityContentWords(a);
  const bWords = similarityContentWords(b);
  let shared = 0;
  for (const word of aWords) if (bWords.has(word)) shared += 1;
  const union = aWords.size + bWords.size - shared;
  const jaccard = union > 0 ? shared / union : 0;
  const overlap = aWords.size > 0 && bWords.size > 0 ? shared / Math.min(aWords.size, bWords.size) : 0;
  const sharedDistinctiveBigram = hasSharedDistinctiveBigram(a, b);
  return { shared, jaccard, overlap, sharedDistinctiveBigram };
}

/**
 * Raw-token bigrams shared by two lines. A bigram counts only when it carries
 * at least one non-stopword and is not just a proper name ("Fang Zhou"), so
 * two valid lines about the same protagonist are not treated as duplicates.
 */
function hasSharedDistinctiveBigram(a: string, b: string): boolean {
  const bigramsOf = (text: string): Map<string, boolean> => {
    const out = new Map<string, boolean>();
    const tokens = (text || '').match(/[A-Za-z0-9'’-]+/g) || [];
    for (let i = 0; i < tokens.length - 1; i += 1) {
      const left = tokens[i].replace(/^['’-]+|['’-]+$/g, '');
      const right = tokens[i + 1].replace(/^['’-]+|['’-]+$/g, '');
      if (!left || !right) continue;
      const lw = left.toLowerCase();
      const rw = right.toLowerCase();
      const key = `${lw} ${rw}`;
      const isStop = (token: string, lower: string): boolean =>
        SIMILARITY_STOP_SET.has(lower) ||
        /^(?:he|she|they|it|we|you|i|me|my|your|our|him|her|his|their|its|them|us|am|is|are|was|were|be|been|being|has|have|had|do|does|did|will|would|could|should|can|may|might|must)$/.test(lower) ||
        token.length <= 2;
      const hasContent = !isStop(left, lw) || !isStop(right, rw);
      if (!hasContent) continue;
      const leftProper = /^[A-Z]/.test(left) && !SIMILARITY_STOP_SET.has(lw);
      const rightProper = /^[A-Z]/.test(right) && !SIMILARITY_STOP_SET.has(rw);
      const properOnly = leftProper && rightProper;
      const prior = out.get(key);
      // If any occurrence is non-proper, the bigram counts.
      out.set(key, prior === true ? true : !properOnly);
    }
    return out;
  };
  const aBigrams = bigramsOf(a);
  const bBigrams = bigramsOf(b);
  for (const [gram, distinctive] of aBigrams) {
    if (distinctive && bBigrams.has(gram)) return true;
  }
  return false;
}

/**
 * Near-duplicate narration check for two lines. Thresholds are deliberate:
 * two lines about the same beat are duplicates when they share enough content
 * words and at least one distinctive phrase, but a clean rewrite reusing the
 * protagonist's name is not.
 */
export function isNearDuplicateNarration(a: string, b: string): boolean {
  const sim = narrationSimilarity(a, b);
  if (sim.shared < 3) return false;
  if (sim.jaccard >= 0.5) return true;
  if (sim.overlap >= 0.55) return true;
  if (sim.overlap >= 0.3 && sim.sharedDistinctiveBigram) return true;
  if (sim.shared >= 4 && sim.jaccard >= 0.35) return true;
  return false;
}

export interface NearDuplicateMatch {
  /** Index inside the previousLines array. */
  index: number;
  line: string;
  similarity: NarrationSimilarity;
}

/** Find a near-duplicate of `text` among the previous `window` lines. */
export function findNearDuplicateNarration(
  text: string,
  previousLines: string[],
  window = 5
): NearDuplicateMatch | null {
  if (!text || !Array.isArray(previousLines) || previousLines.length === 0) return null;
  const safeWindow = Math.max(1, Math.floor(window));
  const start = Math.max(0, previousLines.length - safeWindow);
  for (let index = previousLines.length - 1; index >= start; index -= 1) {
    const line = previousLines[index] || '';
    if (!line) continue;
    if (isNearDuplicateNarration(text, line)) {
      return { index, line, similarity: narrationSimilarity(text, line) };
    }
  }
  return null;
}

/** True when a sentence after a comma only hangs participles and has no main verb. */
function hasParticipleOnlyMainClause(afterComma: string): boolean {
  const clause = (afterComma || '').trim();
  if (!clause) return false;
  if (!/^[a-z]+ing\b/i.test(clause)) return false;
  return !hasFinitePredicate(clause);
}

/**
 * A line that is not a sentence, or is a sentence cut off from the paragraph it
 * belonged to.
 *
 * The legacy beat writer and the per-panel fallback produce these by the dozen:
 * "Holding a staff.", "As Zhou extends his hand...", "Of a martyr with...",
 * "And wonder what class he will awaken.", "Lu Renjia lying on the ground...".
 * Each one reads as a broken caption on the voice track, so it is held silent.
 */
export function isBrokenNarration(
  text: string,
  options: { requireFiniteVerb?: boolean } = {}
): boolean {
  const raw = (text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return false;
  if (!/[A-Za-z]/.test(raw)) return true;
  if (hasRawLaughter(raw)) return true;

  // A line that ends on a dangling hyphenated attribute ("...relentless white-haired.") is incomplete.
  if (/\b(?:white|black|red|blue|green|gold|silver|dark|light|tall|short|young|old|pale|blade|horned)-[a-z]+[.!?…]["”')]*$/i.test(raw)) {
    return true;
  }

  // A line starting with an adverb/sequence connector followed by a verb with no subject
  // ("Then draws a sword...", "Suddenly falls to the ground...") is subjectless.
  if (/^(?:then|suddenly|meanwhile|next|finally|thus|thereupon)\s+(?:draws|stands|leaps|strikes|slashes|stabs|runs|falls|breaks|shatters|explodes|launches|swings|grabs|attacks|defends|kneels|rises|opens|closes|reveals|shows|turns|gazes|looks|watches|casts|summons|charges|rushes)\b/i.test(raw)) {
    return true;
  }

  const sentences = raw.split(/(?<=[.!?…])\s+/).filter(Boolean);
  // Every sentence needs at least three words, except a two-word exclamation
  // ("Kill it!" / "Last one left!"), which is a complete spoken beat.
  if (sentences.some((sentence) => {
    const bare = sentence.replace(/["”']+$/, '').replace(/[.!?…]+$/, '').trim();
    const count = bare.split(/\s+/).filter(Boolean).length;
    if (count >= 3) return false;
    return !(count === 2 && /[!?]["”']?$/.test(sentence.trim()));
  })) return true;

  const first = sentences[0].replace(/[.!?…]+$/, '').trim();
  // A sentence whose final word is a dangling preposition after a noun phrase
  // ("...embraces a blonde woman in.") has been cut off mid-phrase.
  const lastSentence = sentences[sentences.length - 1] || `${first}.`;
  if (repairDanglingTail(lastSentence) !== lastSentence) return true;

  // A line that ends on a subordinator has lost the clause it was introducing
  // ("...is mocked by other hunters before.", "...will be revoked unless he.").
  {
    const lastBare = lastSentence.replace(/[.!?…]+$/, '').trim();
    if (
      /\b(?:unless|until|although|though|because|since|whereas|whether|wherever|whenever|if)(?:\s+(?:he|she|they|it|we|you|i|his|her|their|its|the|a|an|this|that)){0,2}\s*$/i.test(lastBare)
    ) {
      return true;
    }
    const temporal = lastBare.match(/\b(before|after)$/i);
    if (temporal && temporal.index && temporal.index > 0) {
      const stem = lastBare.slice(0, temporal.index).trim();
      const prev = (stem.match(/([A-Za-z'’-]+)$/) || [])[1] || '';
      const prevLower = prev.toLowerCase();
      // "He had never seen it before." / "She arrived shortly after." are
      // ordinary adverbial endings; a bare clause + "before" is a cut-off
      // subordinator ("...mocked by other hunters before.").
      const ordinaryAdverbial =
        /^(?:soon|shortly|just|right|long|ever|never|not|once|twice|before|after|years?|days?|weeks?|months?|hours?|minutes?|seconds?|times?|him|her|me|us|them|it|this|that|here|there|things?)$/.test(prevLower) ||
        /\b(?:had|has|have|never|ever|once|already|just|recently|previously|before|after|seen|met|done|been|felt|tried|known|heard|said|told|thought|worked|fought|visited|happened|occurred|looked|checked)\b/i.test(stem);
      if (!ordinaryAdverbial) return true;
    }
  }

  // A locative fragment ("Somewhere in the suburbs.") has no finite predicate;
  // a comma + main clause keeps it ("Somewhere in the suburbs, a door opens.").
  if (
    /^(?:Somewhere|Elsewhere|Anywhere|Nowhere)\b/i.test(first) &&
    !first.includes(',') &&
    !hasFinitePredicate(first)
  ) {
    return true;
  }

  // A token-limit cut-off can leave a lone lowercase letter at the end
  // ("...dismisses t."). The only one-letter lowercase word is the article "a"
  // (the pronoun is capital "I"), so any other bare lowercase letter is a
  // broken word, not a beat. Capital-letter codes ("class A", "Plan B") are kept.
  if (/\s(?!a$)[a-z]$/.test(first)) return true;

  // A short second sentence that is only a place phrase ("Down in a ruined
  // city.") is a fragment appended to an otherwise complete line, not a second
  // beat.
  if (
    sentences.slice(1).some((sentence) => {
      const bare = sentence.replace(/[.!?…]+$/, '').trim();
      return (
        bare.split(/\s+/).filter(Boolean).length <= 6 &&
        !bare.includes(',') &&
        /^(?:Of|With|Without|Down|Up|Inside|Outside|Above|Below|Beneath|Along|Across|Through|Into|Onto|Near|Around|Beyond|Behind)\b/i.test(bare)
      );
    })
  ) {
    return true;
  }

  // A bare gerund or participle opener is a caption ("Emerging from darkness.",
  // "Holding a staff.", "Flying monster horde."). A participial clause that
  // closes with a comma and a full main clause is ordinary narration ("Seeing
  // the display of power, the students can hardly believe what they witness.")
  // and must not be silenced.
  if (
    /^(?:[A-Z][a-z]+ing|[A-Z][a-z]+ed)\b/.test(first) &&
    !/^(?:Nothing|Something|Everything|Morning|Evening|Warning|Feeling|Building|Meeting|Wedding|Ceiling|Offering|Painting|Clothing|Beginning)\b/.test(first)
  ) {
    const comma = first.indexOf(',');
    const mainClause = comma >= 0 ? first.slice(comma + 1).trim() : '';
    const mainWords = mainClause.split(/\s+/).filter(Boolean);
    // A short main clause is fine when it is a pronoun subject + verb
    // ("...he charges."), but a bare noun phrase tail ("...red eyes.") is still
    // a caption. Longer tails must also carry a finite verb.
    const pronounClause =
      mainWords.length >= 2 &&
      /^(?:he|she|it|they|we|i|you)\b/i.test(mainClause) &&
      hasFiniteVerb(mainClause);
    if (!mainClause || (!pronounClause && (mainWords.length < 4 || !hasFiniteVerb(mainClause)))) {
      return true;
    }
  }

  // A preposition, subordinator or relative opener with no comma is a clause
  // cut off from the previous line.
  if (
    /^(?:Of|With|Without|As|Where|When|While|Because|Though|Although|Since|Until|Before|After|For|In|On|At|By|From|To|Only|Like|That|Which|Who|Whom|Whose)\b/i.test(first) &&
    !first.includes(',')
  ) {
    return true;
  }

  // A determiner-led noun phrase followed by a participle and then no main
  // predicate of its own is a caption, even when the gap between the
  // determiner and the participle is a few words long:
  // "The one in the center looking annoyed while the others smile..."
  // A sentence that does supply a real verb after the modifier ("The girl
  // standing by the window looks at him.") is kept.
  {
    const determinerParticiple = first.match(
      /^(?:The|A|An)\s+(?:\S+\s+){0,5}?(?:handing|offering|giving|taking|carrying|wearing|holding|looking|staring|standing|sitting|lying|walking|running|falling|rising|glowing|shining|facing|watching|reaching|raising|swinging|striking|slamming|lunging|charging|tied|dressed|covered|filled|surrounded|clad|wrapped|painted|stained|bathed)\s+(.+)$/i
    );
    if (
      determinerParticiple &&
      !first.includes(',') &&
      !hasOuterPredicate(determinerParticiple[1] || '')
    ) {
      return true;
    }
  }

  // A subordinator + comma + a main clause that is only a participle phrase
  // is not a sentence: "When they turn to Hwayeong herself, calling her
  // arrogant and questioning her looks."
  {
    const subordinateThenParticiple = first.match(
      /^(?:When|Whenever|As|While|After|Before|Once|If|Though|Although|Because|Since|Until|Unless|Wherever)\b[^,]*,\s*(.+)$/i
    );
    if (subordinateThenParticiple && hasParticipleOnlyMainClause(subordinateThenParticiple[1] || '')) {
      return true;
    }
  }

  // A coordinating conjunction must join a clause. "And red spiky shoulder
  // pads, looking exactly like a bad decision made visible." hangs a participle
  // off a bare noun phrase, so the sentence has no subject-verb core.
  if (/^(?:And|But|So|Yet|Or)\s+[^,]{1,44},\s+(?:[a-z]+ing|[a-z]+ed)\b/i.test(first)) {
    return true;
  }

  // An adverb opener followed straight by a verb has no subject: "Then decides
  // the numbers do not matter.", "Then holds up a glowing rectangle.", "Then
  // crouches clutching his head." A noun after the adverb is a subject and is
  // kept ("Then darkness falls.", "Then three students stand.", "Then guards
  // rush in."), so the verb form alone is not enough: the next word must be a
  // particle ("holds up", "stares with") or a participle ("crouches clutching")
  // unless the verb is on the known list.
  {
    const adverb = first.match(/^(?:Then|Now|Suddenly|Still|Instead|Meanwhile)\s+([A-Za-z'’-]+)(?:\s+([A-Za-z'’-]+))?/);
    if (adverb) {
      const word = adverb[1];
      const next = adverb[2] || '';
      const verbListed =
        /^(?:decides?|turns?|starts?|steps?|walks?|runs?|looks?|stares?|glances?|glares?|gazes?|watches?|sees?|finds?|takes?|makes?|gives?|moves?|leaves?|raises?|reaches?|pulls?|pushes?|attacks?|strikes?|lands?|falls?|rises?|stands?|sits?|waits?|smiles?|laughs?|shouts?|asks?|tells?|says?|knows?|thinks?|realizes?|notices?|discovers?|awakens?|summons?|holds?|grabs?|crouches?|lunges?|charges?|dives?|throws?|catches?|forces?|presses?|snaps?|erupts?|bursts?|launches?|stops?|halts?|freezes?|gasps?|flinches?|winces?|stiffens?|tenses?|pauses?|wavers?|falters?|trembles?|shudders?|shivers?|retreats?|recoils?|cringes?|hesitates?|collapses?|staggers?|stumbles?|kneels?|sighs?)$/i.test(word);
      const verbForm = /^[a-z][a-z'’-]*(?:ed|s|ing)$/i.test(word) && !/(?:ss|us|is|ous|ness)$/i.test(word);
      const particle = /^(?:up|down|in|out|on|off|over|under|back|forward|away|aside|through|into|onto|toward|towards|at|to|with|from|across|around|past|against|beside|behind|before|after)$/i.test(next);
      const participle = /^[a-z][a-z'’-]*(?:ing|ed)$/i.test(next);
      const resultative = /^(?:cold|still|silent|quiet|motionless|rigid|stiff|upright|steady|firm|pale|white|red|blue|dark|empty|clear|blank|numb|dead|limp|weak|breathless|speechless)$/i.test(next);
      if (verbListed || (verbForm && (particle || participle || resultative))) return true;
    }
  }

  // An adverb plus a participle is a dangling modifier, not a sentence:
  // "Clearly amused that the dark thing answers his call." The clause has no
  // subject of its own.
  if (/^(?:Clearly|Obviously|Evidently|Apparently|Seemingly|Visibly)\s+[a-z]+ed\b/i.test(first)) {
    return true;
  }

  // A line that opens on a bare third-person verb has no subject:
  // "Stands firm while the blond figure crashes into the grass." The normal
  // caption shapes start with a noun or a pronoun; a verb at position one is
  // always a clipped fragment. "Stands" and "rises" are also plurals ("Stands
  // of trees"), so the verb must be followed by a word that cannot be its object.
  if (
    /^(?:Stands?|Sits?|Stares?|Waits?|Holds?|Grips?|Looks?|Walks?|Runs?|Turns?|Raises?|Reaches?|Grabs?|Swings?|Strikes?|Charges?|Falls?|Rises?|Slams?|Throws?|Catches?|Drives?|Kicks?|Punches?|Pauses?|Hesitates?|Nods?|Smiles?|Frowns?|Glares?|Smirks?|Steps?|Moves?|Leans?|Kneels?|Shrugs?|Sighs?|Snaps?|Shoves?|Pulls?|Pushes?|Drags?|Lifts?|Drops?|Presses?|Blocks?|Dodges?|Leaps?|Lands?|Crouches?|Shouts?|Whispers?|Mutters?|Declares?|Says?|Asks?|Begins?|Continues?|Stops?|Freezes?|Blinks?|Gasps?|Screams?|Laughs?|Cries?|Trembles?|Shudders?|Extends?|Lowers?|Places?|Crosses?)\s+(?:firm|still|silent|steady|tall|upright|low|close|ready|forward|back|aside|up|down|in|out|on|off|over|under|toward|towards|at|to|with|from|through|into|onto|across|around|past|against|beside|behind|before|after|while|as|and|amid|among|the|a|an|his|her|their|its|my|your|our)\b/i.test(
      first
    )
  ) {
    return true;
  }

  // A relative clause that ends on a transitive verb has lost its object, so the
  // sentence stops mid-thought ("...in a massive impact that leaves."). The
  // listed verbs need something after them; "that matters" / "that shatters" are
  // intransitive and stay.
  if (
    /\b(?:that|which|who)\s+(?:leaves?|sends?|makes?|takes?|gives?|brings?|shows?|creates?|causes?|holds?|grabs?|strikes?|hits?|throws?|cuts?|drives?|pulls?|pushes?|keeps?|finds?|gets?|puts?|sets?|grants?|marks?|reveals?|leaves?|tears?|breaks?|opens?|seals?|closes?)\s*[.!?…]?$/i.test(
      first
    )
  ) {
    return true;
  }

  // A transcribed scream or grunt is not narration ("...screaming aaaah?.").
  if (/\b(?:a{3,}h+|a+rgh+|u+gh+|gah+)\b/i.test(first)) {
    return true;
  }

  // "And wonder what class..." / "And summon the avatar..." — a conjunction
  // followed by a bare verb has no subject.
  if (
    /^(?:And|But|So|Yet|Or)\s+(?:be|been|being|is|are|was|were|has|have|had|will|would|shall|should|can|could|may|might|must|do|does|did|wonder|wonders|summon|summons|coexist|coexists|follow|follows|leave|leaves|show|shows|reveal|reveals|become|becomes|turn|turns|seem|seems|drive|drives|hold|holds|grip|grips|send|sends|knock|knocks|catch|catches|throw|throws|punch|punches|kick|kicks|slam|slams|stab|stabs|cut|cuts|fire|fires|aim|aims|jump|jumps|dive|dives|dodge|dodges|block|blocks|grab|grabs|drag|drags|pull|pulls|push|pushes|burst|bursts|erupt|erupts|explode|explodes|shatter|shatters|crack|cracks|snap|snaps|bind|binds|pierce|pierces|slice|slices|crush|crushes|stomp|stomps|tackle|tackles|charge|charges|rush|rushes|sprint|sprints|strike|strikes|land|lands|step|steps|walk|walks|run|runs|raise|raises|reach|reaches|attack|attacks|leap|leaps|lunge|lunges|swing|swings)\b/i.test(first)
  ) {
    return true;
  }

  // A subject held in a state by an adverb plus a participle has no finite verb:
  // "Fang Zhou still standing upright, arms at sides." The auxiliary ("is
  // standing") is what makes it a sentence, and it is missing here.
  if (
    /^(?:[A-Z][\w'’-]*(?:\s+[A-Z][\w'’-]*)?)\s+(?:still|quietly|silently|slowly|calmly|absently|impassively|barely)\s+[a-z]+ing\b/.test(
      first
    ) &&
    !AUXILIARY_VERB.test(first)
  ) {
    return true;
  }

  // A body part or carried object named between the subject and a bare
  // participle is an absolute phrase: "Skeletal Avatar head turned to the side."
  // A real clause keeps its verb next to the subject ("Fang Zhou turned away").
  if (
    /^(?:[A-Z][\w'’-]+\s+){1,2}(?:head|face|eyes|gaze|arms|hands|body|blade|sword|stance|expression|shoulders)\s+(?:turned|raised|lowered|fixed|closed|bared|bent|angled|tilted|swung|clenched|set)\b/.test(
      first
    ) &&
    !AUXILIARY_VERB.test(first)
  ) {
    return true;
  }

  // A name followed by a participle ("Lu Renjia lying...", "Fang Zhou charging
  // fist...", "Lu Renjia being slammed...") has no finite verb of its own.
  if (
    /^(?:[A-Z][\w'-]+\s+){1,2}(?:lying|standing|sitting|kneeling|holding|walking|running|looking|staring|wearing|getting|being|charging|snarling|summoning|slamming|slashing|reaching|raising)\b/.test(first)
  ) {
    return true;
  }

  // A relative clause that ends on the particle of a phrasal verb has lost its
  // complement: "…he already knows what he woke up." The sentence stops one word
  // short of what it means, so the voice track would hang on it.
  if (/\bwhat (?:he|she|they|it|we|you) \w+ (?:up|out|off|down|in|on|back)\s*[.!?…]?$/i.test(first)) {
    return true;
  }

  // A "while/as" clause that ends on a bare noun phrase has lost its verb:
  // "Zhou raises his arm amid swirling dark green energy as a horde of skeletal
  // warriors." The subordinate clause never says what the horde does. Only a
  // creature noun can end the tail, so "as a horde of skeletons charges." is not
  // mistaken for a truncation.
  if (
    /\b(?:while|as)\s+(?:a|an|the|his|her|their)\s+(?:\w+\s+){0,4}(?:warriors?|monsters?|ghosts?|skeletons?|soldiers?|guards?|students?|creatures?|beasts?|figures?|people|men|women|undead|demons?|wolves|hounds?|shadows?)\s*[.!?…]?$/i.test(
      first
    )
  ) {
    return true;
  }

  // A "while/as" clause with a subject noun phrase but no predicate at all is
  // a dangling caption: "Defeated monsters burn on the dungeon floor in magenta
  // fire while the last creature, a pale monster with blade-like arms." The
  // suffix-based reader misses base-form verbs ("while the guards drag her
  // away"), so a plain verb in the tail keeps the sentence. A comma-led "as"
  // clause is the only "as" shape judged here; "as" without a comma is usually
  // an ordinary temporal phrase ("reels backward as hunters surround it").
  for (const match of first.matchAll(/\b(?:while|as)\b/gi)) {
    const word = match[0].toLowerCase();
    const index = match.index ?? 0;
    const lead = first.slice(0, index).trim();
    const tail = first.slice(index + match[0].length).trim();
    if (!tail) continue;
    if (word === 'as' && (!/[,;]$/.test(lead) || /^(?:a|an)\b/i.test(tail))) continue;
    if (
      !/^(?:the|a|an|this|that|these|those|his|her|their|its|my|your|our|he|she|they|it|we|i|you|someone|somebody|everyone|everybody|nobody|no one|[A-Z][a-z]+)\b/.test(
        tail
      ) ||
      /^[a-z]+ing\b/i.test(tail)
    ) {
      continue;
    }
    if (hasFinitePredicate(tail) || COMMON_BASE_VERB.test(tail)) continue;
    return true;
  }

  // An adverb opener followed by a base-form verb has no subject either:
  // "Really become a strong hunter." is the tail of a clipped caption. A comma
  // marks an ordinary participial opener ("Now standing over the body, he
  // smiles."), so only comma-free lines are judged.
  if (
    !first.includes(',') &&
    /^(?:Really|Just|Simply|Only|Even|Truly|Actually|Finally|Suddenly|Then|Now|Still|Quietly|Silently|Slowly|Calmly|Gently|Firmly|Softly)\s+(?:[a-z]+ing\b|become|be|have|do|make|take|get|go|come|see|know|think|want|need|feel|find|give|keep|let|leave|put|seem|tell|ask|work|call|try|use|move|turn|start|stop|show|hear|play|run|walk|look|watch|stand|sit|wait|speak|talk|read|write|learn|grow|fight|win|lose|live|die|kill|save|open|close|hold|grab|pull|push|throw|catch|fall|rise|attack|defend)\b/i.test(
      first
    )
  ) {
    return true;
  }

  // A name followed by a comma-separated list of participles is a caption:
  // "Fang Zhou screaming, fleeing, being thrown back." No clause has a subject
  // and a finite verb of its own. The participle must follow the name directly,
  // so a real sentence ("He is screaming, running") never matches.
  if (
    /^[A-Z][\w'’-]*(?:\s+[A-Z][\w'’-]*)?\s+[a-z]+ing\b[^.!?]*,\s*[a-z]+ing\b/.test(first)
  ) {
    return true;
  }

  // A possessive/determiner + noun + participle/adjective is an absolute
  // phrase, not a sentence: "Their hearts set on.", "Its sharp teeth bared as
  // the dark ranks wait for a sign." The only verb in the line is inside a
  // trailing clause, so the line never says what its subject does.
  if (
    /^(?:The|A|An|Its|His|Her|Their|My|Your|Our)\s+(?:\S+\s+){1,2}(?:set|shut|tight|bared|bare|clenched|gritted|narrowed|fixed|raised|lowered|open|closed)\b/i.test(first) &&
    !AUXILIARY_VERB.test(first) &&
    !IRREGULAR_FINITE.test(first)
  ) {
    return true;
  }

  // A possessive + noun + "-ing" participle closed by a place phrase is the same
  // verbless caption: "Its green hand crackling with power." There is no comma
  // and no finite verb before the tail, so nothing in the line is predicated.
  if (
    /^(?:Its|His|Her|Their|My|Your|Our)\s+(?:\S+\s+){0,3}\w+ing\s+(?:with|in|on|at|around|across|over|under|behind|beside|near|from|by|toward|towards)\b/i.test(
      first
    ) &&
    !first.includes(',') &&
    !AUXILIARY_VERB.test(first) &&
    !IRREGULAR_FINITE.test(first)
  ) {
    return true;
  }

  // An adjective hung on an infinitive is a fragment, not a sentence: "Ready to
  // prove that looks do not excuse power." The main clause never gets a subject.
  // A comma means the adjective is an adverbial ("Determined to win, Fang Zhou
  // charges."), and those are complete.
  if (
    /^(?:Ready|Unable|Determined|Desperate|Furious|Silent|Alone|Barely|Helpless|Powerless|Outmatched|Cornered|Eager|Willing|Prepared|Forced|Able)\s+to\b/i.test(
      first
    ) &&
    !first.includes(',')
  ) {
    return true;
  }

  // A capitalised pronoun in the middle of a sentence is a splice: the writer
  // glued a second clause onto the first without a sentence break ("…as the
  // system declares He grips a black spiky object."). No English sentence
  // capitalises "He" or "Their" after a lowercase word.
  if (/\b[a-z]{2,}\s+(?:He|She|It|They|His|Her|Their|Him|Them)\b/.test(first)) {
    return true;
  }

  // A possessive + noun + "-ing" participle followed by "while/as" leaves the
  // main clause without a predicate: "His eyes turning red as the power locks."
  // The subordinate clause carries the only verb, so the line is a caption.
  {
    const beforeSubordinate = first.split(/\s+(?:while|as)\s+/i)[0];
    if (
      beforeSubordinate !== first &&
      /^(?:Its|His|Her|Their|My|Your|Our)\s+(?:\S+\s+){0,3}\w+ing\b/i.test(beforeSubordinate) &&
      !AUXILIARY_VERB.test(beforeSubordinate) &&
      !IRREGULAR_FINITE.test(beforeSubordinate)
    ) {
      return true;
    }
  }

  // A naming phrase set loose after its subject has no verb: "The skeleton
  // avatar his strongest summon as it looms behind him." The appositive took
  // the place of the predicate, so only the subordinate clause can act. A word
  // that ends in "-s"/"-ed" between the determiner and the possessive is the
  // real predicate ("The system acknowledges his request."), so those are kept.
  {
    const appositive = first.match(
      /^(?:The|A|An)\s+((?:\S+\s+){0,2}?)(?:his|her|their|its|my|your)\s+\S+/i
    );
    if (appositive) {
      const middle = (appositive[1] || '').trim().split(/\s+/).filter(Boolean);
      const hasPredicate = middle.some((word) => word.length > 3 && /(?:s|ed)$/i.test(word));
      if (!hasPredicate && !first.includes(',') && !AUXILIARY_VERB.test(first)) {
        return true;
      }
    }
  }

  // Two progression phrases in a row with no punctuation between them is a
  // lettered status row, not a sentence: "And the words advance in rank
  // increase strength!" The card lists two upgrades; nothing in the line says
  // who gained them.
  {
    const progression =
      /\b(?:advance in rank|increase strength|level(?:ing)? up|rank(?:ing)? up|stat(?:s)? (?:points?|increase)|skill points?|experience points?|attack power|defense power)\b/gi;
    const hits = new Set((first.match(progression) || []).map((hit) => hit.toLowerCase()));
    if (hits.size >= 2 && !/[.;]/.test(first)) return true;
  }

  // A bare plural subject plus an adjective/participle has no verb of its own:
  // "Eyes shut tight.", "Fists clenched."
  if (
    /^[A-Z][a-z]+s\s+(?:shut|set|tight|open|closed|narrowed|bare|bared|fixed|clenched)\b/.test(first) &&
    !AUXILIARY_VERB.test(first) &&
    !IRREGULAR_FINITE.test(first)
  ) {
    return true;
  }

  // A capitalised noun followed by a participle is a caption, not a sentence:
  // "Power rolling off him like a storm trapped in a school uniform." The finite
  // verb sits in the relative clause and never becomes the line's predicate.
  if (
    /^[A-Z][a-z]+\s+[a-z]+ing\b/.test(first) &&
    !first.includes(',') &&
    !/^(?:He|She|They|It|We|You|I|Someone|Everyone|Nothing|Something|Everything|Morning|Evening)\b/.test(first)
  ) {
    return true;
  }

  // A preposition followed straight by "and" is a dropped word, not a sentence:
  // "with a shriek of and his head snaps back".
  if (/\b(?:of|with|from|by|in|on|at|to|for)\s+and\b/i.test(first)) {
    return true;
  }

  // A prepositional absolute with a comma needs a main clause after it:
  // "With red cracked patterns dark armor, and a red cape." is the armour list,
  // not a sentence. The tail has no verb, so nothing happens after the comma.
  if (
    /^(?:With|Without)\b/i.test(first) &&
    first.includes(',') &&
    !hasFiniteVerb(first.slice(first.lastIndexOf(',') + 1))
  ) {
    return true;
  }

  // A conjunction plus a short noun phrase is a fragment, not a second beat:
  // "And a tattered cape." The finite-verb heuristic reads "-ed" adjectives
  // ("tattered") as verbs, so this shape needs its own test.
  if (
    /^(?:And|But|So|Yet|Or)\s+(?:a|an|the)\s+/i.test(first) &&
    first.split(/\s+/).filter(Boolean).length <= 6 &&
    !AUXILIARY_VERB.test(first) &&
    !IRREGULAR_FINITE.test(first)
  ) {
    return true;
  }

  // "One of them cutting off mid-sentence..." — a partitive subject followed by
  // a participle never becomes a predicate.
  if (
    /^(?:One|Some|Each|None|All|Most)\s+of\s+(?:them|the|his|her|their|us|you)\b/i.test(first) &&
    /\b[a-z]+ing\b/i.test(first) &&
    !AUXILIARY_VERB.test(first) &&
    !IRREGULAR_FINITE.test(first)
  ) {
    return true;
  }

  // A scenery noun phrase joined to a clause by "while/as" is a caption: the
  // main clause is missing and only the subordinate clause has a verb:
  // "Rocky landscape while a skeletal figure faces a monster in the dark."
  {
    const beforeSubordinate = first.split(/\s+(?:while|as)\s+/i)[0];
    if (
      beforeSubordinate !== first &&
      beforeSubordinate.split(/\s+/).filter(Boolean).length <= 5 &&
      !hasFiniteVerb(beforeSubordinate)
    ) {
      return true;
    }
  }

  // A sentence that trails off into a subordinate clause with no verb at all:
  // "students hope to awaken their desired classes while Fang Zhou." The name
  // is dangling, so the line is truncated and cannot be read aloud.
  {
    const tail = first.match(/\b(?:while|as|when)\s+((?:[A-Z][\w'’-]+\s*){1,3})[.!?…]?$/);
    if (tail && !hasFiniteVerb(tail[1])) {
      return true;
    }
  }

  // A state adjective hung on a "while/as" clause is an absolute construction:
  // the subject never gets a predicate, so the sentence is a caption on the
  // picture ("His dark coat and turtleneck visible while he focuses on a skeletal
  // figure.", "The green energy lines still visible around his body as he closes
  // the distance."). Verbs that take an object complement are excluded, so a
  // real sentence ("He keeps his eyes open as the crowd watches.") survives.
  {
    const beforeSubordinate = first.split(/\s+(?:while|as)\s+/i)[0];
    const stateTail =
      /\b(?:visible|torn|open|closed|bare|drawn|lowered|empty|broken|bloodied|bloody|silent|pale|missing|unmoving)\b(?:\s+(?:in|on|at|around|across|behind|beside|near|over|under|above|below|with|from|by)\b[^,]*)?$/i;
    if (
      beforeSubordinate !== first &&
      stateTail.test(beforeSubordinate.replace(/[,\s]+$/, '')) &&
      !AUXILIARY_VERB.test(beforeSubordinate) &&
      !/\b[a-z]{3,}ed\b/i.test(beforeSubordinate) &&
      !/\b(?:keeps?|holds?|leaves?|makes?|finds?|sees?|gets?|stays?|remains?|stands?|sits?|lies?|hangs?|appears?|looks?)\b/i.test(
        beforeSubordinate
      )
    ) {
      return true;
    }
  }

  // A state adjective joined by "and" to a noun with a bare participle is the
  // same verbless caption: "The blonde man's white shirt torn and blood
  // splattering from his head as green energy lines swirl around a clenched."
  if (/\b(?:torn|open|bare|broken|bloodied|covered)\s+and\s+[a-z]+\s+[a-z]+ing\b/i.test(first)) {
    return true;
  }

  // A name written without its possessive before a possessed noun: "Fang Zhou
  // magical energy swirls around his chest." Every correct form keeps the
  // apostrophe ("Fang Zhou's energy"), so this is a writer slip, not a noun.
  // Colour and energy words are excluded so "Green energy swirls" is untouched.
  {
    const energyLead = first.match(
      /^((?:[A-Z][A-Za-z'’-]+\s+){1,2})(?:(?:magical|dark|green|black|white|blue|red|golden|purple|inner|silent)\s+)?(?:energy|power|aura|flames?)\s+(?:swirls?|surges?|pools?|crackles?|spills?|radiates?|erupts?|flares?|wraps?|coils?|bursts?)\b/
    );
    if (
      energyLead &&
      !/['’]s$/.test(energyLead[1].trim()) &&
      !/^(?:The|A|An|This|That|These|Those|His|Her|Their|Its|Green|Dark|Black|White|Blue|Red|Golden|Silver|Purple|Pink|Grey|Gray)$/.test(energyLead[1].trim())
    ) {
      return true;
    }
  }

  // No finite verb at all: an absolute phrase or a noun label, not a sentence.
  // A planner beat event may use a plural present verb ("the students gather",
  // "the rivals clash") that this heuristic cannot recognise, so the beat
  // narrator opts out of this one check.
  if (options.requireFiniteVerb !== false && !hasFiniteVerb(first)) return true;

  // Unquoted dialogue glued into the sentence ("cuts in with you guys are just
  // jealous of his good looks").
  if (
    /\b(?:with|that|says|asks|tells|demands|wonders?)\s+(?:you|i|he|she|we|they)\s+(?:guys|are|is|was|were|will|would|can|could|do|did|does|have|has|had|just|really)\b/i.test(first)
  ) {
    return true;
  }

  return false;
}

/**
 * A raw speech bubble pasted into the script. Manhwa dialogue is usually
 * lettered in all caps, so a writer that quotes it and then loses the quotes
 * leaves a line like "A HUSBAND... AN EXCUSE." on the voice track. That is a
 * transcript fragment: it has no speaker, action or consequence, and a viewer
 * who missed the previous panel cannot follow it. It is not a narratable beat.
 */
export function isShoutedTranscript(text: string): boolean {
  const cleaned = (text || '').replace(/[\s"'“”‘’…—–.!?,;:\-]/g, '');
  if (cleaned.length < 12) return false;
  const letters = cleaned.replace(/[^A-Za-z]/g, '');
  if (letters.length < 10) return false;
  return letters === letters.toUpperCase();
}

/**
 * Stock recap filler works once and sounds machine-written by the third use.
 * A prompt can ask for restraint but cannot enforce it across a whole chapter,
 * so each phrase is capped at one use. Later occurrences are cut and the
 * sentence is repaired instead of dropping the line: the beat still has its
 * event, it just loses the cliché.
 */
const STOCK_PHRASE_BODIES: Array<{ label: string; body: string }> = [
  { label: 'little did he know', body: String.raw`(?:and\s+)?little did (?:he|she|they|[a-z]+) (?:know|realize|realise)` },
  { label: 'to his surprise', body: String.raw`to (?:his|her|their|its) surprise` },
  { label: 'at that moment', body: String.raw`(?:and\s+)?at (?:that|this) (?:moment|instant)` },
  { label: 'suddenly', body: String.raw`(?:and\s+)?suddenly` },
  { label: 'without wasting any time', body: String.raw`without wasting (?:any )?time` },
  { label: 'before he could even react', body: String.raw`before (?:he|she|they|[a-z]+) could even react` },
  { label: 'what happened next', body: String.raw`what happened next` },
  { label: "and that's when", body: String.raw`(?:and\s+)?that(?:'s| is| was) when` }
];

const STOCK_PHRASES = STOCK_PHRASE_BODIES.map(({ label, body }) => ({
  label,
  // Two shapes: a parenthetical ("He was, to his surprise, alive") must lose
  // both commas, while a leading clause ("To his surprise, the door opened")
  // keeps its sentence and is re-capitalised after the cut.
  pattern: new RegExp(
    String.raw`(,\s*)(?:${body})(\s*,)|(?:${body})[,\s]*`,
    'gi'
  )
}));

/**
 * Caps each stock recap phrase at one use across the chapter.
 *
 * Returns one entry per input text, in order. A line that was nothing but a
 * cliché becomes empty (the beat stays silent) rather than voicing a fragment.
 */
export function capChapterStockPhrases(
  texts: string[],
  onTrim?: (index: number, label: string) => void
): string[] {
  const seen = new Set<string>();
  return texts.map((text, index) => {
    let out = text || '';
    for (const { label, pattern } of STOCK_PHRASES) {
      out = out.replace(pattern, (match: string) => {
        if (!seen.has(label)) {
          seen.add(label);
          return match;
        }
        onTrim?.(index, label);
        return ' ';
      });
    }
    if (!/[A-Za-z]/.test(out)) return '';
    return out
      .replace(/\s+/g, ' ')
      .replace(/\s+([,.;:!?])/g, '$1')
      .replace(/([,;:])\s*\1+/g, '$1')
      .replace(/[,;:]\s*([.!?])/g, '$1')
      .replace(/(^|[.!?]\s*)[,;:]+\s*/g, '$1')
      .replace(/(?<!\.)\.{2}(?!\.)/g, '.')
      .replace(/([!?])\1+/g, '$1')
      .trim()
      .split(/(?<=[.!?])\s+/)
      .filter((sentence) => /[A-Za-z]/.test(sentence))
      .join(' ')
      .replace(/(^|[.!?]\s+)([a-z])/g, (_m, lead: string, letter: string) => lead + letter.toUpperCase())
      .trim();
  });
}

/** A theme sentence ("...need for validation...") with no event in it. */
export function isThemeOnlyLine(text: string): boolean {
  const line = (text || '').trim();
  if (!line) return false;
  if (!HOOK_THEME_PATTERN.test(line)) return false;
  return !/\b(?:walks?|runs?|stands?|sits?|looks?|sees?|watches?|holds?|picks?|opens?|closes?|enters?|leaves?|arrives?|turns?|moves?|steps?|reaches?|grabs?|throws?|hits?|kicks?|punches?|slaps?|pushes?|pulls?|orders?|demands?|asks?|tells?|says?|warns?|offers?|refuses?|accepts?|decides?|realizes?|learns?|finds?|loses?|wins?|dies?|kills?|fights?|attacks?|escapes?|flees?|chases?|rides?|drives?|jumps?|falls?|lands?|crashes?|smashes?|breaks?|bleeds?|cries?|screams?|laughs?|smiles?|stares?|glares?|kneels?|endures?|takes?|gives?|brings?|sends?|shows?|hides?|waits?|returns?|follows?|leads?|stops?|starts?|begins?|continues?)\b/i.test(line);
}

function cleanHandleArticles(text: string, leadReference = 'he'): string {
  const quoted = (text || '')
    .split(/("[^"]*"|“[^”]*”)/g)
    .map((segment, index) => {
      if (index % 2 === 1) return segment; // keep spoken dialogue as written
      return segment
        .replace(/\b(?:[Tt]he|[Aa]n?)\s+(?:our boy|bro|my guy)\b/g, leadReference)
        .replace(/\b(?:our boy|my guy|bro)(?:['’]s)?\b/gi, (match, offset: number, whole: string) => {
          if (/['’]s$/i.test(match)) {
            return leadReference.toLowerCase() === 'he' ? 'his' : `${leadReference}'s`;
          }
          if (leadReference.toLowerCase() === 'he') return objectPositionPronoun(whole.slice(0, offset));
          return leadReference;
        });
    })
    .join('');

  return quoted.replace(/\b[Tt]he\s+(?:the\s+)+(bully|father|brother|boss|man|kid|boy|student|teacher|guard|king)\b/g,
    (_match, noun: string) => `the ${noun}`);
}

/**
 * Full deterministic lint: case -> name policy -> subject persistence -> cap.
 * Runs after the model passes so the prompt is a request and this is the law.
 */
export function lintScriptLines(
  lines: DoctorScene[],
  opts: {
    revealIndex: Map<string, number | null>;
    protagonistNames: string[];
    protagonistHandles: string[];
    castNames: string[];
    epithetNames?: string[];
    characterHandles?: Map<string, string>;
  }
): { lines: DoctorScene[]; warnings: string[] } {
  const cased = lines.map((line) => ({
    ...line,
    narration: normalizeNarrationCase(
      stripLeadingNoise(stripBridgeEverywhere(line.narration))
    )
  }));

  const nameResult = enforceNamePolicy(cased, {
    revealIndex: opts.revealIndex,
    protagonistNames: opts.protagonistNames,
    protagonistHandles: opts.protagonistHandles,
    castNames: opts.castNames,
    epithetNames: opts.epithetNames,
    characterHandles: opts.characterHandles
  });

  const persistent = enforceSubjectPersistence(nameResult.lines, [
    ...opts.protagonistHandles,
    ...opts.protagonistNames,
    ...opts.castNames,
    ...Array.from(opts.characterHandles?.values() || []),
    // Common visible roles the model writes on its own. Two consecutive scenes
    // that both open with "The boss ..." are the same person; the second should
    // be "He ...", not a re-introduction.
    'the man', 'the boy', 'the kid', 'the boss', 'the bully', 'the father',
    'the brother', 'the student', 'the teacher', 'the guard', 'the king'
  ]);

  const femaleScore = persistent.reduce((acc, l) => acc + (l.narration.match(/\b(?:she|her|hers)\b/gi)?.length || 0), 0);
  const maleScore = persistent.reduce((acc, l) => acc + (l.narration.match(/\b(?:he|him|his)\b/gi)?.length || 0), 0);
  const inferredPronoun: 'he' | 'she' = femaleScore > maleScore * 1.5 && femaleScore >= 3 ? 'she' : 'he';

  const finalLines = persistent.map((line) => ({
    ...line,
    narration: capitalizeSentenceStarts(normalizeNarrationCase(capWords(cleanHandleArticles(scrubCaptionWords(repairNarrationText(line.narration, inferredPronoun)), inferredPronoun), 22)))
  }));

  const warnings = [...nameResult.warnings];
  for (const line of finalLines) {
    if (detectAnalysisVoice(line.narration)) {
      warnings.push(`Scene ${line.id + 1}: analysis voice left in the line — "${line.narration.slice(0, 90)}"`);
    }
  }

  return { lines: finalLines, warnings };
}
