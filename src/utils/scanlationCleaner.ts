import { RecapScene } from '../types/recap';
import { isImageUrlFillerOrEmpty, isImageUrlSeveredBubble, loadImage } from './panelSlicer';
import { detectSmartCameraMotion } from './cameraMotionDetector';
import { isPrintedSetupLine, isPrintedSetupMarker } from './printedSetup';


/**
 * Scanlation and Promotional Text Cleaner
 * Detects, filters, and purges real-world scanlation group credits, piracy watermarks,
 * donation links, discord invites, and YouTube outro call-to-actions.
 */

export const SCANLATION_PROMO_PATTERNS = [
  /stay\s+ahead\s+of\s+the\s+curve/i,
  /support\s+(?:the\s+)?(?:artists?|authors?|creators?|original|team|group|scanlators?|translators?)/i,
  /support\s+our\s+(?:website|site)/i,
  /visit\s+(?:the\s+|our\s+)?(?:scanlation|website|site)/i,
  /early\s+(?:access|chapter\s+releases?)/i,
  /latest\s+chapters?\s+directly/i,
  /link\s+provided\s+on\s+screen/i,
  /link\s+(?:in\s+description|below|in\s+bio|on\s+screen)/i,
  /check\s+out\s+(?:the\s+)?latest\s+chapters?/i,
  /don'?t\s+miss\s+a\s+single\s+beat/i,
  /read\s+(?:ahead|first|exclusively|more|at)\s+(?:at|on|the)?/i,
  /join\s+(?:our\s+)?(?:discord|server|community|telegram)/i,
  /discord(?:\.gg|\s*gg|\s+server)?/i,
  /discord\.gg\/[a-z0-9_-]+/i,
  /patreon/i,
  /ko-?fi/i,
  /paypal/i,
  /buy\s+us\s+a\s+coffee/i,
  /scanlation\s+(?:team|group|website|site)/i,
  /scanlations?/i,
  /translated\s+(?:by|for)\s+(?:the\s+)?(?:scanlation|team|group|scans)/i,
  // Role words only count as credits in a credit line ("Cleaner & Redrawer",
  // "Translator: Kyo"). A story can say "the cleaner", "the guild" or
  // "Shinigami" without being a scanlation card, so the bare words are gone.
  /cleaner\s*(?:&|\+|\band\b)\s*redrawer/i,
  /redrawer\s*:/i,
  /typesett(?:er|ing)\s*:/i,
  /proofreader\s*:/i,
  /quality\s*checker\s*:/i,
  /raws?\s*provider/i,
  /we\s+are\s+hiring/i,
  /recruiting/i,
  /donation/i,
  /end\s+of\s+chapter/i,
  /to\s+be\s+continued\s+on\s+our\s+site/i,
  /subscribe\s+for\s+more/i,
  /like\s+and\s+subscribe/i,
  /hit\s+the\s+(?:notification\s+)?bell/i,
  // Group names need their "Scans/Comic" suffix; the bare name is often a
  // story character (a reaper, a flame spirit) and must not purge the beat.
  /reaper\s*(?:scans|comic)/i,
  /asura\s*(?:scans|comic)/i,
  /flame\s*(?:scans|comic)/i,
  /void\s*scans/i,
  /luminous\s*scans/i,
  /cosmic\s*scans/i,
  /zero\s*scans/i,
  /\bsss\b\s*(?:scans|comic|group)/i,
  /surya\s*scans/i,
  /night\s*comic/i,
  /manhwa\s*clan/i,
  /scanlation\s*guild/i,
  /mangadex/i,
  /webtoon\.com/i,
  /tapas\.io/i,
  /tappytoon/i,
  /read\s+on\s*[:\.]/i,
  /read\s+only\s+on/i,
  /tresdaos/i,
  /en\.tresdaos\.com/i,
  /tresdaos\.com/i,
  /pay\s+our\s+staff/i,
  /payourstaff/i,
  /support\s+us\s+and\s+help/i,
  /to\s+support\s+us/i,
  /help\s+us\s+pay\s+our\s+staff/i,
  /our\s+staff/i,
  /warning!*?\s*read\s+only/i,
  /patreon\.com/i,
  // Anti-scraper, Aggregator Watermarks & Website Detection Warnings
  /reader\s+(?:that\s+)?does\s+not\s+support/i,
  /website\s+has\s+been\s+detected/i,
  /not\s+support\s+our\s+website/i,
  /this\s+(?:chapter|comic|manhwa)\s+(?:was\s+)?stolen/i,
  /stolen\s+from/i,
  /unauthorized\s+(?:reader|mirror|domain|site|aggregator)/i,
  /scraper\s+detected/i,
  /anti-?(?:bot|scraper|piracy)/i,
  // Content Warnings & Age Ratings (not comic story scenes)
  /not\s+sui?table\s+for\s+(?:any\s+)?age/i,
  /not\s+sui?table\s+for\s+(?:minors|children|kids)/i,
  /content\s+warning/i,
  /viewer\s+discretion\s+(?:is\s+)?advised/i,
  /mature\s+content/i,
  /age\s+rating/i,
  /rated\s+(?:18\+|15\+|r|mature)/i,
  /trigger\s+warning/i,
  // Aggregator promo cards seen in the wild (roliascan, etc.)
  /find\s+all\s+chapters\s+(?:exclusively\s+)?(?:at|on)\s+(?:our|the)\s+website/i,
  /exclusively\s+on\s+(?:our|the)\s+website/i,
  /chapters?\s+exclusively\s+(?:at|on)\s+(?:our|the)\s+(?:site|website)/i,
  /en-?thunder\s*scans?/i,
  /en-?thunderscans?/i,
  /ou?bwebsite/i
];

/**
 * Returns true if text contains scanlation group promotion, credit card text, or channel CTA
 */
export function isScanlationOrPromoText(text: string, sceneIndex?: number): boolean {
  if (!text || typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (isScanlationCreditPage(trimmed, sceneIndex)) return true;
  return SCANLATION_PROMO_PATTERNS.some(regex => regex.test(trimmed));
}

/**
 * Detects scanlation credits pages by keyword density and role attributes
 */
export function isScanlationCreditPage(ocrText: string, sceneIndex?: number): boolean {
  if (!ocrText || typeof ocrText !== 'string') return false;
  const text = ocrText.toLowerCase();

  // Explicit promo phrases & aggregator warnings
  if (
    text.includes('discord.gg') ||
    text.includes('raws provider') ||
    text.includes('raw provider') ||
    text.includes('quality checker') ||
    text.includes('cleaner & redrawer') ||
    text.includes('cleaner and redrawer') ||
    text.includes('typesetting') ||
    text.includes('writers guild') ||
    text.includes('guild presents') ||
    text.includes('read only on') ||
    text.includes('tresdaos') ||
    text.includes('payourstaff') ||
    text.includes('pay our staff') ||
    text.includes('support us') ||
    text.includes('our staff') ||
    text.includes('reader that does not support') ||
    text.includes('website has been detected') ||
    text.includes('not suitable for any age') ||
    text.includes('not suitable for') ||
    text.includes('support our website') ||
    text.includes('support our site') ||
    text.includes('stolen from') ||
    text.includes('content warning') ||
    text.includes('viewer discretion')
  ) {
    return true;
  }

  // Role credit tokens. The old two-hit rule counted "guild" + "presents" as a
  // credits page, which purged ordinary fantasy dialogue ("the guild presents
  // the reward"). Weak words now need a real role word beside them.
  const strongRoleTokens = [
    'raws', 'raw provider', 'translator', 'translation', 'redrawer',
    'typesetter', 'typesetting', 'proofreader', 'proofread',
    'scanlation', 'scanlator', 'recruitment', 'recruiting', 'hiring'
  ];
  const weakRoleTokens = ['cleaner', 'qc', 'pr', 'tl', 'cl', 'discord', 'guild', 'presents', 'staff'];
  const has = (token: string) => new RegExp(`\\b${token.replace(/\s+/g, '\\s+')}\\b`, 'i').test(text);

  const strong = strongRoleTokens.filter(has).length;
  const weak = weakRoleTokens.filter(has).length;

  // Two concrete production roles, or one role plus the surrounding credit
  // furniture, is a credits card. A lone "guild", "staff" or "presents" is not.
  if (strong >= 2) return true;
  if (strong >= 1 && weak >= 1) return true;
  if (weak >= 3) return true;

  return false;
}

/**
 * Cleans extracted OCR dialogue text.
 * Strips scanlation promos, translator notes, discord links, or returns empty if the whole quote is promo.
 */
export function sanitizeOcrText(ocrText: string): string {
  if (!ocrText || typeof ocrText !== 'string') return '';
  let cleaned = ocrText.trim();

  // If the entire text is a promo/credit line, purge it completely
  if (isScanlationOrPromoText(cleaned)) {
    return '';
  }

  // Otherwise remove individual promotional sentences or fragments
  for (const pattern of SCANLATION_PROMO_PATTERNS) {
    cleaned = cleaned.replace(new RegExp(`[^.!?\\n]*${pattern.source}[^.!?\\n]*[.!?]?`, 'gi'), '');
  }

  return cleaned.trim().replace(/\s{2,}/g, ' ');
}

/**
 * Checks if an image URL or filename is likely a scanlation credit, end card, or promo banner
 */
export function isScanlationCreditImage(url: string, altText?: string): boolean {
  const target = `${url || ''} ${altText || ''}`.toLowerCase();
  const suspiciousKeywords = [
    'credit', 'credits', 'discord', 'patreon', 'promo', 'watermark',
    'recruit', 'hiring', 'donation', 'donate', 'endcard', 'end-card',
    'end_page', 'support_us', 'outro', 'announcement', '000_credit',
    'z_credit', 'zz_credit', 'cover_credit', 'advertisement', 'banner_ad'
  ];
  return suspiciousKeywords.some(kw => target.includes(kw));
}

/**
 * Checks if a string is a meta title label (e.g. "Chapter Prologue", "Title Card", "Prologue / Title Card")
 * rather than genuine story lore or chapter subtitle.
 */
export function isMetaTitleString(text: string): boolean {
  if (!text || typeof text !== 'string') return true;
  const t = text.trim();
  if (t.length < 2) return true;
  if (/^(chapter\s*)?(prologue|title|cover|intro|card|screen)(\s*[\/\-:]\s*(chapter\s*)?(prologue|title|cover|intro|card|screen))*$/i.test(t)) return true;
  if (/^(title\s*card|chapter\s*card|prologue\s*card|end\s*card|blank|none|n\/a)$/i.test(t)) return true;
  if (/\b(?:title\s*card|chapter\s*prologue)\b/i.test(t) && t.length < 50) return true;
  return false;
}

/**
 * Checks if text is garbled OCR noise or non-English gibberish (e.g. "beedme my fodd.")
 */
export function isGarbledText(text: string): boolean {
  if (!text || typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;

  const alphaChars = trimmed.replace(/[^a-zA-Z]/g, '').length;
  if (alphaChars < 3) return true;
  if (alphaChars / trimmed.length < 0.5) return true;

  const words = trimmed.split(/\s+/).filter(w => w.length > 0);
  const vowels = /[aeiouy]/i;
  let invalidWordCount = 0;
  for (const w of words) {
    const cleanW = w.replace(/[^a-zA-Z]/g, '');
    if (cleanW.length >= 3 && !vowels.test(cleanW)) {
      invalidWordCount++;
    }
  }
  if (words.length > 0 && invalidWordCount / words.length > 0.4) {
    return true;
  }
  return false;
}

/**
 * Cleans visual description, stripping OCR noise, dialogue leakage, and meta keywords.
 */
export function cleanAndValidateVisualDescription(desc: string, maxLen = 120): string {
  if (!desc || typeof desc !== 'string') return '';
  
  let cleaned = desc
    .replace(/^(?:panel|scene|image)\s*(?:depicting|depicts?|showing|shows?|featuring|features?|containing|contains?)\s*/i, '')
    .replace(/^ing\s+characters/i, 'Characters')
    .replace(/story action progression and focus on scene\s*#?\d+/gi, 'intense confrontation')
    .replace(/focus on scene\s*#?\d+/gi, 'the escalating battle')
    .replace(/story action progression/gi, 'dynamic combat action')
    .replace(/action sequence|dramatic story progression|artwork panel sequence|dramatic artwork panel|suspense builds[.]?/gi, '')
    .replace(/\b(?:chapter\s*prologue|title\s*card)\b/gi, '')
    .replace(/[{}"`]/g, '')
    .trim();

  // Clean dialogue prefix labels if present
  cleaned = cleaned.replace(/characters?\s+(?:in\s+conversation|speaking|in\s+focused\s+dialogue):\s*/i, 'Dialogue: ');

  if (!cleaned || cleaned.length < 5) return '';
  if (isScanlationOrPromoText(cleaned)) return '';
  if (isGarbledText(cleaned)) return '';

  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).replace(/\s+\S*$/, '...') : cleaned;
}

/**
 * Pass 3: Transmutes direct speech bubbles, quotes, and audiobook tags into high-retention 3rd-person recap prose.
 */
export function transmuteDialogueToRecapProse(
  text: string,
  context?: {
    hero?: string;
    antagonist?: string;
    ocrText?: string;
    isLandscapeOrEstablishing?: boolean;
    isAntagonistScene?: boolean;
    isHeroPresent?: boolean;
  }
): string {
  let cleaned = (text || '').trim();
  const hero = context?.hero || 'our protagonist';
  const antagonist = context?.antagonist || 'his adversary';
  const ocr = (context?.ocrText || '').trim();

  // 1. Replace generic "the Protagonist" / "our protagonist" with actual hero name if known
  if (hero && hero !== 'our protagonist') {
    cleaned = cleaned.replace(/\bthe\s+protagonists?\b/gi, `${hero}'s`);
    cleaned = cleaned.replace(/\bour\s+protagonist\b/gi, hero);
    cleaned = cleaned.replace(/\bthe\s+protagonist\b/gi, hero);
    cleaned = cleaned.replace(/\bthe\s+hero\b/gi, hero);
    cleaned = cleaned.replace(new RegExp(`${hero}'ss`, 'gi'), `${hero}'s`);
  }
  if (antagonist && antagonist !== 'his adversary') {
    cleaned = cleaned.replace(/\bhis\s+adversary\b/gi, antagonist);
    cleaned = cleaned.replace(/\bthe\s+adversary\b/gi, antagonist);
  }

  // 2. Strip audiobook sound effects / snorts / dialogue lead-in clichés
  cleaned = cleaned.replace(/^(?:a\s+cold\s+snort[.,;:\s]*)/i, '');
  cleaned = cleaned.replace(/^(?:hmph;?\s*|tch;?\s*|gah;?\s*|ha;?\s*|haha;?\s*|what\?!\s*)/i, '');
  cleaned = cleaned.replace(/^(?:a\s+flicker\s+of\s+doubt\s+crosses\s+[a-z'\s]+face[.,;:\s]*)/i, '');

  // 3. Detect known verbatim dialogue strings and transmute into pure recap prose.
  //
  //    These templates exist to translate a *verbatim manhwa dialogue line* into
  //    prose, so they only run when there is dialogue to translate. Firing them
  //    off a single word in already-written narration replaced whole scenes with
  //    an unrelated stock rant — a chapter about a brother got the "adopted
  //    outsider / sister's betrayal" speech because one line said "outsider".
  const effectiveAntagonist = antagonist !== 'his adversary' ? antagonist : 'the adversary';
  const effectiveHero = hero !== 'our protagonist' ? hero : 'the protagonist';

  if (ocr) {
    if (/(?:adopted\s+son|call\s+yourself\s+my\s+brother|covet\s+this\s+power|our\s+parents|never\s+truly\s+one\s+of\s+us|just\s+a\s+pawn|outsider)/i.test(ocr)) {
      cleaned = `With pure disdain in her eyes, ${effectiveAntagonist} sneered down at ${effectiveHero}, making it brutally clear that as an adopted outsider, he was never true family-only a disposable pawn whose usefulness had run out.`;
    } else if (/why.*betray\s*(?:me|us)/i.test(ocr)) {
      cleaned = `Collapsing onto his knees, a storm of agony and shock washed over ${effectiveHero} as he realized the fatal spear had come from the sister he trusted with his life.`;
    } else if (/(?:lifespan\s+a\s+hundred\s+times|ruins\s+of\s+the\s+ancient\s+gods.*artifact)/i.test(ocr)) {
      cleaned = `Standing amidst the shattered pillars of the ancient ruins, the massive beast finally collapsed, leaving the coveted Sun Artifact vulnerable.`;
    }
  }
  if (/^[\w\s'.]*\b(?:dong|bang|boom|clash|thud)\b[.]?$/i.test(cleaned) && cleaned.split(/\s+/).length <= 8) {
    cleaned = cleaned.replace(/\s*\b(?:dong|bang|boom|clash|thud)\b[.]?/gi, '').trim();
    if (!cleaned || cleaned.length < 10) {
      cleaned = `A heavy, resonant impact reverberated through the ruins as the tension reached a boiling point.`;
    }
  }

  // Post-transmute hero/antagonist replacement in case any generic terms were introduced
  if (hero && hero !== 'our protagonist') {
    cleaned = cleaned.replace(/\bour\s+protagonist\b/gi, hero);
    cleaned = cleaned.replace(/\bthe\s+protagonist\b/gi, hero);
  }
  if (antagonist && antagonist !== 'his adversary') {
    cleaned = cleaned.replace(/\bhis\s+adversary\b/gi, antagonist);
    cleaned = cleaned.replace(/\bthe\s+adversary\b/gi, antagonist);
  }

  // 4. Clean dialogue speaker tags like 'His voice, a desperate plea in the storm, echoes: ...'
  cleaned = cleaned.replace(/(?:his|her|their)\s+voice[a-z,\s]+echoes:?\s*/gi, '');
  cleaned = cleaned.replace(/(?:she|he|they)\s*(?:spits?|says?|declares?|whispers?|remarks?|shouts?)[^.:]*[:.]?\s*/gi, '');

  // 5. Strip quotation marks, but keep apostrophes inside words.
  //    Blanket-stripping every quote turned "Kaito's glasses" into "Kaitos
  //    glasses" and "Ren's gang" into "Rens gang" in every narration line.
  cleaned = cleaned
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/"/g, '');
  // Drop an apostrophe only when it is not flanked by letters/digits, i.e. a
  // quotation mark around dialogue rather than a possessive or contraction.
  cleaned = cleaned.replace(/(?<![\p{L}\p{N}])'|'(?![\p{L}\p{N}])/gu, '');

  // 6. Check if Scene 1 landscape shot accidentally talks about hero crouching
  if (context?.isLandscapeOrEstablishing) {
    if (/stands\s+in\s+a\s+(?:tense\s+)?crouch|muscles\s+coiled|ready\s+to\s+strike|leaps\s+into\s+the\s+fray/i.test(cleaned)) {
      cleaned = `Lightning ripped across the storm-drenched ruins of the ancient gods, illuminating a desolate wasteland where only the strongest survived.`;
    }
  }

  // 7. Check if female antagonist scene accidentally says "The protagonist leaps with fists"
  if (context?.isAntagonistScene && !context?.isHeroPresent) {
    if (/fists\s+ready\s+to\s+strike|he\s+leaps|his\s+form\s+shifts/i.test(cleaned)) {
      cleaned = `Stepping out from the shadows, ${antagonist} watched in cold satisfaction as the sacred relic rings glowed with terrifying arcane power.`;
    }
  }

  // Clean trailing punctuation and whitespace
  cleaned = cleaned.replace(/[,;:\-\s]+$/g, '').replace(/\s{2,}/g, ' ').trim();
  if (cleaned.length > 0) {
    cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
    if (!/[.!?]$/.test(cleaned)) cleaned += '.';
  }

  return cleaned;
}

/**
 * Sanitizes recap narration line.
 * Strips promotional text, meta-narrator phrases, audiobook dialogue tags ("the protagonist declares, '...'"),
 * and meta title card tags ("Chapter Prologue / Title Card").
 */
export function sanitizeRecapNarration(
  narration: string,
  index: number,
  total: number,
  fallbackContext?: { hero?: string; villain?: string; antagonist?: string; title?: string; ocrText?: string; isLandscapeOrEstablishing?: boolean; isAntagonistScene?: boolean; isHeroPresent?: boolean }
): string {
  if (!narration || typeof narration !== 'string') {
    return generateCleanStoryLine(index, total, fallbackContext);
  }

  // Run through Pass 3 dialogue transmuter first
  let text = transmuteDialogueToRecapProse(narration, {
    hero: fallbackContext?.hero,
    antagonist: fallbackContext?.antagonist || fallbackContext?.villain,
    ocrText: fallbackContext?.ocrText,
    isLandscapeOrEstablishing: fallbackContext?.isLandscapeOrEstablishing,
    isAntagonistScene: fallbackContext?.isAntagonistScene,
    isHeroPresent: fallbackContext?.isHeroPresent
  });

  // 1. Remove duplicate adjacent sentences
  const sentences = text.split(/(?<=[.?!])\s+/).filter(Boolean);
  const uniqueSentences: string[] = [];
  for (const s of sentences) {
    const trimmedS = s.trim();
    if (uniqueSentences.length === 0 || uniqueSentences[uniqueSentences.length - 1].toLowerCase() !== trimmedS.toLowerCase()) {
      uniqueSentences.push(trimmedS);
    }
  }
  text = uniqueSentences.join(' ');

  // 2. Check if the narration contains any scanlation / promo strings
  if (isScanlationOrPromoText(text)) {
    const cleanSentences = uniqueSentences.filter(s => !isScanlationOrPromoText(s));
    text = cleanSentences.join(' ').trim();
  }

  // 3. Purge Meta Title Tags (e.g. "Chapter Prologue / Title Card", "Title Card")
  text = text.replace(/\bChapter Prologue(?:\s*[\/\-]\s*Title Card)?[.]?/gi, '');
  text = text.replace(/\bPrologue\s*[\/\-]\s*Title Card[.]?/gi, '');
  text = text.replace(/\bTitle Card[.]?/gi, '');
  text = text.replace(/\bChapter Title[.]?/gi, '');
  text = text.replace(/\bcharacters\s+speaking:?\s*/gi, '');
  // Purge pipeline metadata prefixes (e.g. "None | ...", "Scene 1: ...")
  text = text.replace(/^(?:None|Null|N\/A|Scene\s*#?\d+)\s*[|:\-]\s*/i, '');
  // Fix double punctuation (e.g. "?." -> "?", "!." -> "!")
  text = text.replace(/([?!])\./g, '$1');
  // Fix common OCR glued-word typos
  text = text.replace(/\bletis\b/gi, "let's").replace(/\bIwould\b/g, 'I would');
  // Normalize erratic OCR mixed-case (e.g. "Since The ETERNAL Night; RANDOM GhosTs HAVE BEEn APPEArinG")
  const letters = text.replace(/[^a-zA-Z]/g, '');
  const upperCount = (letters.match(/[A-Z]/g) || []).length;
  const hasMidWordCaps = /\b[a-z]+[A-Z]+[a-zA-Z]*\b/.test(text);
  if (letters.length > 10 && (upperCount / letters.length > 0.45 || hasMidWordCaps)) {
    text = text.toLowerCase().replace(/(^\s*[a-z]|[.!?]\s+[a-z])/g, (m) => m.toUpperCase());
    text = text.replace(/\bi\b/g, 'I');
  }
  // Convert unquoted first-person internal monologue leaks to third-person recap narration
  if (!/^["']/.test(text.trim())) {
    text = text
      .replace(/^I\s+(remember|wonder|realize|think|know|feel)\b/i, 'He $1s')
      .replace(/^If\s+I\b/i, 'If he')
      .replace(/\bmy\s+previous\s+life\b/gi, 'his previous life')
      .replace(/\bcan\s+I\s+survive\b/gi, 'can he survive')
      .replace(/\bin\s+my\s+actions\b/gi, 'in his actions');
  }
  // Fix "The <verb>" missing-subject artifact (e.g. "The appears there...")
  text = text.replace(/\bThe\s+(appears|remains|stands|looks|waits|smiles|gasps|turns|walks|moves|steps|reaches|falls|drops|sits|lies|holds|points|stares)\b/g, 'They $1');
  // Fix "the <ProperName>" artifact (e.g. "the Ariel")
  if (fallbackContext?.hero) {
    const heroEsc = fallbackContext.hero.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`\\bthe\\s+${heroEsc}\\b`, 'gi'), fallbackContext.hero);
  }
  if (fallbackContext?.antagonist || fallbackContext?.villain) {
    const ant = (fallbackContext.antagonist || fallbackContext.villain)!;
    const antEsc = ant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`\\bthe\\s+${antEsc}\\b`, 'gi'), ant);
  }

  // Purge accidental chapter number lead-in headings (e.g. "Chapter fourteen: ...", "Chapter 14: ...")
  text = text.replace(/^(?:chapter|episode|season|act)\s*(?:[a-z]+|\d+):?\s*/gi, '');
  // Purge legacy Solo Leveling / Jin-Woo template hallucinations
  text = text.replace(/\bthe\s+guild\s+master\b/gi, 'his adversary');
  text = text.replace(/\bguild\s+master\b/gi, 'adversary');
  text = text.replace(/\b(?:as\s+the\s+gates\s+(?:crumble|shatter)|the\s+gates\s+(?:crumble|shatter),?)\s*/gi, '');

  // Purge any residual corrupted fallback templates with OCR noise
  if (/\b(?:the confrontation deepens as|laying bare the lethal stakes ahead|revealing the true danger ahead)\b/i.test(text) && /\b(?:characters speaking|beedme|fodd|speaking:)\b/i.test(text)) {
    return generateCleanStoryLine(index, total, fallbackContext);
  }

  // 4. Purge Audiobook dialogue lead-in tags
  const AUDIOBOOK_LEAD_IN_PATTERNS = [
    /^(?:with\s+(?:a\s+)?[a-z\s]+(?:look|glare|expression|smile|smirk|grimace|gaze|stare),?\s*)?(?:the\s+)?(?:protagonist|hero|character|enemy|adversary|he|she|they|[a-z]+)\s+(?:declares?|states?|says?|yells?|screams?|shouts?|whispers?|mumbles?|exclaims?|remarks?|speaks?|cries?),?\s*['"]?/i,
    /^(?:with\s+(?:a\s+)?[a-z\s]+(?:look|glare|expression|smile|smirk|grimace|gaze|stare),?\s*)/i,
    /^(?:as\s+)?(?:the\s+)?(?:protagonist|hero|adversary|[a-z]+)\s+(?:declares?|states?|says?|remarks?|speaks?):?\s*['"]?/i,
    /^(?:the\s+)?(?:words?|voice)\s+(?:ring|rings|cut|cuts)\s+through:?\s*['"]?/i,
    /^(?:a\s+voice\s+(?:echoes|cuts\s+through):?\s*['"]?)/i
  ];

  for (const pattern of AUDIOBOOK_LEAD_IN_PATTERNS) {
    text = text.replace(pattern, '');
  }

  // 5. Strip unnatural camera meta-talk and technical director tags (keep viral micro-hooks intact!)
  const META_NARRATIVE_PATTERNS = [
    /^(the\s+)?scene\s+cuts\s+to\s+(a\s+|the\s+)?/i,
    /^(the\s+)?scene\s+shifts\s+to\s+(a\s+|the\s+)?/i,
    /^(the\s+)?scene\s+changes\s+to\s+(a\s+|the\s+)?/i,
    /^in\s+this\s+scene,?\s*/i,
    /^in\s+the\s+next\s+scene,?\s*/i,
    /^in\s+this\s+panel,?\s*/i,
    /^in\s+the\s+next\s+panel,?\s*/i,
    /^(the\s+)?panel\s+shows\s+(a\s+|the\s+)?/i,
    /^(the\s+)?camera\s+pans\s+to\s+(a\s+|the\s+)?/i,
    /^(the\s+)?camera\s+zooms\s+in\s+on\s+(a\s+|the\s+)?/i,
    /^we\s+see\s+(that\s+)?/i,
    /^the\s+image\s+depicts\s+/i,
    /^moving\s+to\s+the\s+next\s+scene,?\s*/i,
    /^as\s+the\s+scene\s+unfolds,?\s*/i,
    /^as\s+we\s+cut\s+to\s+/i,
    /^(?:as\s+)?(?:the\s+)?(?:words|voice)\s+(?:cut|cuts|ring|rings)\s+through:?\s*/i,
    /^(?:punctuated|accompanied)\s+by\s+(?:the\s+)?words:?\s*/i,
    /^(?:the\s+)?declaration\s+echoes:?\s*/i,
    /^(?:a\s+)?crucial\s+moment\s+unfolds\s+with\s+(?:the\s+)?words:?\s*/i,
    /\b(?:suspense\s+builds|action\s+sequence|story\s+action\s+sequence)\b[.]?/gi
  ];

  for (const pattern of META_NARRATIVE_PATTERNS) {
    text = text.replace(pattern, '');
  }

  // 6. Strip any trailing JSON metadata tags (e.g. "sfx: none, cameraMotion: pan-down...")
  text = text.replace(/,?\s*(sfx|cameramotion|transition|intensity)\s*:\s*[^,.]+/gi, '').trim();

  // 6b. Repair OCR and typographic artifacts that survived the earlier passes.
  //     Scanlations use non-breaking hyphens, the linter can leave "..!!" or
  //     "…!", decimals arrive split ("3. 5"), and a cap cut on a function word
  //     leaves "…turns the lobby into a.". None of these should reach TTS.
  text = text
    .replace(/[\u2010\u2011]/g, '-')
    .replace(/\u00A0/g, ' ')
    .replace(/\.{2,}\s*([!?])/g, '$1')
    .replace(/\u2026\s*([!?])/g, '$1')
    .replace(/(\d)\.\s+(?=\d)/g, '$1.')
    // Decorative flourishes add mood instead of story: "the moon even throws in
    // glitter for effect" is staging, not a beat.
    .replace(/,?\s*(?:and\s+)?(?:the\s+)?(?:moon|sun|sky|stars?|wind|universe|world)\s+(?:even\s+)?[^.!?]{0,70}?\bfor\s+(?:dramatic\s+|comic\s+)?effect\b[.!?]?/gi, '')
    .replace(/,?\s*for\s+(?:dramatic\s+|comic\s+)?effect\b[.!?]?/gi, '')
    // A quote that was stripped can leave its lead-in dangling before a new
    // sentence: "with a flat He leans closer." Split before the pronoun.
    .replace(/\b(?:with|in|through)\s+an?\s+(?:flat|clipped|quiet|hard|sharp|steady|low|soft)\s+(?=(?:He|She|They|It)\b)/g, '. ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/([,;:])\s*[,;:]+/g, '$1')
    .replace(/[!?]{2,}/g, (run) => run[0])
    // A line that ends on an article/conjunction is a cut fragment, not a
    // sentence. Only words that cannot legitimately close a line are dropped
    // ("in", "to" and "for" can end a phrasal verb, so they are left alone).
    .replace(/\s+(?:(?:a|an|the|and|or|but|nor|of|with|from|into|onto|over|under|as|while|because|that|which|who|whose|when|than|so|yet|about)\s*)+(?:[.!?])?\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  // 7. Strip quotation marks (spoken voiceover should be pure prose, never
  //    quotes) — but keep apostrophes that belong to a word, otherwise every
  //    possessive becomes "Kaitos", "Rens", "wont".
  text = text
    .replace(/[“”]/g, '"')
    .replace(/[‘’`]/g, "'")
    .replace(/"/g, '')
    .replace(/(?<![\p{L}\p{N}])'|'(?![\p{L}\p{N}])/gu, '')
    .trim();

  // Clean trailing punctuation artifacts
  text = text.replace(/[,;:\-\s]+$/g, '').trim();

  // Ensure capitalized first letter after stripping
  if (text.length > 0) {
    text = text.charAt(0).toUpperCase() + text.slice(1);
    if (!/[.!?]$/.test(text)) {
      text += '.';
    }
  }

  // 8. Reject the stock fantasy sentence wherever it shows up.
  //
  //    "Anticipating the attack by a split second, our protagonist dodges with
  //    lethal focus as kinetic energy shatters the air." is the old fallback
  //    template. It survived the fallback removal because the model itself can
  //    emit it, and it then landed on two consecutive panels (#18/#19) of a
  //    school-hallway chapter. Any line that is one of the known templates, or
  //    that contains a banned fantasy trope, is dropped so the caller grounds
  //    the beat in the panel's own description instead.
  const BANNED_TEMPLATES = [
    'kinetic energy shatters the air',
    'decisive counter-strike',
    'channels latent power',
    'shockwaves rip through the area',
    'chilling revelation leaves everyone speechless',
    'lethal focus',
    'refusing to back down',
    'high-stakes clash',
    'heart-stopping cliffhanger'
  ];
  const lower8 = text.toLowerCase();
  if (BANNED_TEMPLATES.some((t) => lower8.includes(t))) {
    return '';
  }
  if (/\b(mana|magic|spell|cultivat|relic|dungeon|shadow monarch|forbidden technique|sigil|prophecy|awaken(?:ed|ing)? (?:a|an)?)\b/i.test(text)
      && !/\b(combat club|club|school|hallway|university|locker)\b/i.test(lower8)) {
    return '';
  }

  if (!text || isScanlationOrPromoText(text)) {
    return '';
  }

  // A one- or two-word line is never narration. It is a bubble the client
  // fallback read from OCR ("Yes!", "DIE!") or a cut-off fragment; the writer's
  // own lines are always sentences. Naming a beat is the caller's job — a silent
  // panel is better than a shout on the voice track.
  if (text.split(/\s+/).filter(Boolean).length < 3) {
    return '';
  }

  return text;
}

function generateCleanStoryLine(
  index: number,
  total: number,
  ctx?: { hero?: string; villain?: string; title?: string }
): string {
  // DEAD CODE. This used to emit the stock fantasy sentence. It is kept only as
  // a typed stub so callers that still reference it keep compiling; every call
  // path now returns '' from sanitizeRecapNarration instead.
  return '';
}


/**
 * Detects if an image is a standalone text-only panel/card (e.g. solid black screen with white text,
 * solid white screen with dark text, or isolated title/system notification on plain background).
 */
export async function isStandaloneTextCard(
  imageUrl: string,
  ocrText?: string,
  visualDescription?: string
): Promise<{ isCard: boolean; title: string; isPromo?: boolean }> {
  const ocr = (ocrText || '').trim();
  const visual = (visualDescription || '').toLowerCase().trim();

  // A legend / time-skip / world caption is the page's own narrator, not a
  // title or promo card, even when it is white text on a black background.
  if (isPrintedSetupMarker(ocr)) return { isCard: false, title: '', isPromo: false };

  // 1. Scanlation promo / credits / anti-scraper check in OCR or visual description
  if (
    isScanlationOrPromoText(ocr) ||
    isScanlationOrPromoText(visual) ||
    /reader.*support|website.*detected|not\s*suitable\s*for|content\s*warning|age\s*rating|scraper|anti-?bot|stolen/i.test(ocr + ' ' + visual)
  ) {
    return { isCard: true, title: '', isPromo: true };
  }

  // 2. DIALOGUE SAFETY GUARD: Genuine dialogue is NEVER a standalone title card!
  // In manga/manhwa, speech bubbles are almost universally lettered in ALL-CAPS.
  // Conversational pronouns, question marks, speech quotes, or sentence structures identify dialogue.
  // CRITICAL: Words containing website/warning/reader/suitable must NEVER be flagged as genuine dialogue!
  const isProtectedPromoWord = /website|reader|support\s*our|detected|scraper|suitable|warning|scans|discord|patreon/i.test(ocr);
  const isDialogue = !isProtectedPromoWord && (
    (/[?!"“”]/.test(ocr) && ocr.length < 80) ||
    /\b(i|you|me|we|us|he|she|they|them|my|your|our|his|her|their)\b/i.test(ocr) ||
    /\b(don'?t|can'?t|won'?t|what|why|who|how|where|when|please|stop|wait|listen|look|die|kill|fight|attack|help)\b/i.test(ocr) ||
    ocr.split(/\s+/).length > 8
  );

  if (isDialogue) {
    return { isCard: false, title: '', isPromo: false };
  }

  // 3. Strict standalone Chapter / Episode / Title pattern (e.g. "Chapter 1", "Prologue", "Episode 14: The Return")
  const isStrictTitleFormat = (
    (/^\s*(?:chapter|episode|ch\.?|ep\.?|season|act|part)\s*\d+/i.test(ocr) ||
     /^\s*(?:prologue|epilogue)(?:\s*[:\-–]\s*[\w\s]{0,35})?$/i.test(ocr)) &&
    ocr.split(/\s+/).length <= 6
  );

  // 4. Standalone System Notification card (e.g. "[SYSTEM: Quest Complete]", "[ALERT: Dungeon Boss]")
  const isSystemCard = (
    /^\[\s*(?:system|quest|alert|notice|status|skill)\s*[:\]]/i.test(ocr) &&
    ocr.split(/\s+/).length <= 8
  );

  // Explicit visual description hints from VLM
  const explicitCardDesc = (
    visual.includes('title card') ||
    visual.includes('chapter title') ||
    visual.includes('text only on black') ||
    visual.includes('white text on black background') ||
    visual.includes('system notification on black') ||
    visual.includes('promo banner')
  );

  // Inspect image pixels for solid background dominance
  try {
    const img = await loadImage(imageUrl);
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return { isCard: false, title: '' };

    const canvas = document.createElement('canvas');
    canvas.width = Math.min(w, 120);
    canvas.height = Math.min(h, 120);
    const ctx = canvas.getContext('2d');
    if (!ctx) return { isCard: false, title: '' };

    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const totalPixels = canvas.width * canvas.height;

    let yellowBannerPixels = 0;
    let neonGreenPixels = 0;
    let redWarningPixels = 0;
    let darkBgPixels = 0;
    const colorBins = new Map<number, number>();

    for (let i = 0; i < totalPixels; i++) {
      const r = data[i * 4];
      const g = data[i * 4 + 1];
      const b = data[i * 4 + 2];
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC - minC;

      // Yellow/gold scanlator banner check (e.g. SSS Scans, Reaper, Asura promo cards)
      if (r > 175 && g > 140 && b < 85 && sat > 75) yellowBannerPixels++;

      // Neon-green scanlator promo text check (e.g. EN.TRESDAOS.COM, "TO SUPPORT US AND HELP US PAY OUR STAFF")
      if (g > 130 && g > r * 1.3 && g > b * 1.3) neonGreenPixels++;

      // Red warning text / banner check (e.g. "READER THAT DOES NOT SUPPORT OUR WEBSITE HAS BEEN DETECTED!")
      if (r > 120 && g < 50 && b < 50 && sat > 70) redWarningPixels++;

      // Dark background pixel check (pitch black or dark grey canvas)
      if (r < 50 && g < 50 && b < 50) darkBgPixels++;

      const qr = r >> 4;
      const qg = g >> 4;
      const qb = b >> 4;
      const key = (qr << 8) | (qg << 4) | qb;
      colorBins.set(key, (colorBins.get(key) || 0) + 1);
    }

    // 1. Scanlator solid color banner (e.g. SSS Scans yellow banner)
    const isScanlatorBanner = (yellowBannerPixels / totalPixels) >= 0.16;
    if (isScanlatorBanner) {
      return { isCard: true, title: 'Scanlator Promo Banner', isPromo: true };
    }

    // 1b. Neon green scanlator promo banner on dark background (e.g. EN.TRESDAOS.COM, PAY OUR STAFF)
    const greenRatio = neonGreenPixels / totalPixels;
    const darkRatio = darkBgPixels / totalPixels;
    if (greenRatio >= 0.012 && darkRatio >= 0.45) {
      return { isCard: true, title: 'Scanlator Promo Banner (Tresdaos)', isPromo: true };
    }

    // 1c. Red warning banner on dark background (e.g. Anti-scraper warning cards)
    const redRatio = redWarningPixels / totalPixels;
    if (redRatio >= 0.010 && darkRatio >= 0.35) {
      return { isCard: true, title: 'Anti-Scraper / Warning Banner', isPromo: true };
    }

    // 1d. Direct OCR or visual promo match
    if (isScanlationOrPromoText(ocr) || isScanlationOrPromoText(visual) || /tresdaos|pay\s*our\s*staff|support\s*us|website|reader|not\s*suitable/i.test(ocr + ' ' + visual)) {
      return { isCard: true, title: 'Scanlator Promo Card', isPromo: true };
    }

    // Find dominant color cluster
    let maxBinKey = 0;
    let maxBinCount = 0;
    for (const [key, count] of colorBins.entries()) {
      if (count > maxBinCount) {
        maxBinCount = count;
        maxBinKey = key;
      }
    }

    const domR = (maxBinKey >> 8) & 0x0f;
    const domG = (maxBinKey >> 4) & 0x0f;
    const domB = maxBinKey & 0x0f;
    let clusterCount = 0;
    for (const [key, count] of colorBins.entries()) {
      const kr = (key >> 8) & 0x0f;
      const kg = (key >> 4) & 0x0f;
      const kb = key & 0x0f;
      if (Math.abs(kr - domR) <= 1 && Math.abs(kg - domG) <= 1 && Math.abs(kb - domB) <= 1) {
        clusterCount += count;
      }
    }

    const uniformBgRatio = clusterCount / totalPixels;
    const isSolidCardBackground = uniformBgRatio >= 0.82; // Strictly uniform background (cards/title screens only)

    // Only classify as a standalone card if:
    // (A) Strict title card on solid background OR with explicit card description
    // (B) Strict system notification on solid background
    // NEVER classify normal story action scenes as cards!
    if ((isStrictTitleFormat || isSystemCard) && (isSolidCardBackground || explicitCardDesc)) {
      const realText = ocr.trim();
      const isMeaningful = realText.length >= 3 && !isMetaTitleString(realText);
      const detectedTitle = isMeaningful ? realText : '';
      return { isCard: true, title: detectedTitle, isPromo: false };
    }

    if (explicitCardDesc && isSolidCardBackground && ocr.length >= 3 && ocr.split(/\s+/).length <= 6) {
      const realText = ocr.trim();
      const isMeaningful = realText.length >= 3 && !isMetaTitleString(realText);
      return { isCard: true, title: isMeaningful ? realText : '', isPromo: false };
    }
  } catch {
    if ((isStrictTitleFormat || isSystemCard) && explicitCardDesc) {
      const realText = ocr.trim();
      const isMeaningful = realText.length >= 3 && !isMetaTitleString(realText);
      return { isCard: true, title: isMeaningful ? realText : '', isPromo: false };
    }
  }

  return { isCard: false, title: '', isPromo: false };
}

/**
 * Auto-prunes filler/blank/scanlation scenes and removes standalone text cards,
 * folding their title/system notification context into the following scene
 * so the AI explains it naturally as part of the action.
 */
export async function autoPruneAndFormatScenes(
  scenes: RecapScene[]
): Promise<{ prunedScenes: RecapScene[]; prunedCount: number }> {
  const result: RecapScene[] = [];
  let prunedCount = 0;

  for (let i = 0; i < scenes.length; i++) {
    const scene = scenes[i];
    const ocr = (scene.ocrText || '').trim();
    const visual = (scene.visualDescription || '').trim();

    // 0. Wide frames are no longer pruned. The aspect gate became a warning:
    // a wide close-up can still carry the beat, and the renderer crops it. Only
    // real content failures (promo, blank, text-card) remove a frame.

    // 1. Scanlation promo / credits / anti-scraper / content warning check
    const isEarlyScene = i < 6;
    const hasPromoKeyword = isScanlationCreditPage(ocr, i) ||
      isScanlationOrPromoText(ocr, i) ||
      isScanlationOrPromoText(visual, i) ||
      /reader.*support|website.*detected|not\s*suitable\s*for|content\s*warning|age\s*rating|stolen\s*from|scraper|anti-?bot/i.test(ocr + ' ' + visual) ||
      (isEarlyScene && /tresdaos|staff|pay|donate|patreon|discord|\.com\b|\.net\b|scans/i.test(ocr + ' ' + visual));

    if (
      isScanlationCreditImage(scene.imageUrl) ||
      (scene.originalImageUrl && isScanlationCreditImage(scene.originalImageUrl)) ||
      (scene.uncleanedImageUrl && isScanlationCreditImage(scene.uncleanedImageUrl)) ||
      hasPromoKeyword ||
      scene.flagReason?.toLowerCase().includes('promo') ||
      scene.flagReason?.toLowerCase().includes('credit')
    ) {
      prunedCount++;
      continue;
    }

    // 2. Blank / void filler image check. Only an empty frame with no text and
    //    no description is safe to delete; image heuristics alone used to throw
    //    away real story panels before any model had seen them.
    const isVoid = await isImageUrlFillerOrEmpty(scene.imageUrl);
    const hasStoryText = ocr.length >= 2 || (visual.length >= 8 && !/^(story action panel|panel|scene)\b/i.test(visual));
    if ((isVoid && !hasStoryText) || scene.flagReason?.toLowerCase().includes('blank')) {
      prunedCount++;
      continue;
    }

    // 2b. A slice measured as near-pure paper carries no artwork. Blank frames
    //     are removed outright, never folded forward: the frame itself is the
    //     dead air. Dialogue-bearing slices are protected by the OCR check.
    if (scene.isNearBlank === true && ocr.length < 3) {
      prunedCount++;
      continue;
    }

    // 2c. A severed bubble is no longer deleted. It still carries dialogue that
    //     the vision pass can narrate, and folding its text forward while
    //     dropping the frame is exactly how beats went missing.


    // 3. Standalone text card / title card / system screen check (e.g., "SUPER COOL SYSTEM" on black background)
    const cardCheck = await isStandaloneTextCard(scene.imageUrl, ocr, visual);
    if (cardCheck.isPromo) {
      prunedCount++;
      continue;
    }

    const isFlaggedCard = scene.isFlaggedForDeletion && (
      scene.flagReason?.toLowerCase().includes('text') ||
      scene.flagReason?.toLowerCase().includes('title') ||
      scene.flagReason?.toLowerCase().includes('transition')
    );

    if (cardCheck.isCard || isFlaggedCard) {
      // Remove this scene from the video player timeline AND from the script.
      // A title/credits/end card is not story content, so its text is never
      // folded into a neighbouring beat either.
      prunedCount++;
      continue;
    }

    // 4. Assign smart camera motion & transition based on aspect ratio + visual cues
    let ar = scene.aspectRatio || 1.0;
    try {
      const img = await loadImage(scene.imageUrl);
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (w && h) ar = w / h;
    } catch {
      // fallback
    }

    const smartMotion = detectSmartCameraMotion({
      aspectRatio: ar,
      visualDescription: visual,
      ocrText: ocr,
      sceneIndex: result.length,
      totalScenes: scenes.length,
      previousMotion: result[result.length - 1]?.cameraMotion
    });

    result.push({
      ...scene,
      ocrText: ocr, // PURE DIALOGUE - NEVER INJECT TITLE CARDS INTO SPEECH BUBBLES
      // Card text is removed from the video and script, so no folded title/lore
      // string is carried forward on a story scene.
      titleFoldedText: undefined,
      aspectRatio: ar,
      cameraMotion: smartMotion.cameraMotion,
      transition: smartMotion.transition,
      sfx: scene.sfx || 'none'
    });
  }

  return {
    prunedScenes: result.length > 0 ? result : scenes,
    prunedCount
  };
}

const STRICT_TITLE_TEXT_RE =
  /^\s*(?:chapter|episode|ch\.?|ep\.?|season|act|part|prologue|epilogue)\s*(?:[0-9]+|[ivxlcdm]+|[a-z]+)\b/i;
const END_CARD_TEXT_RE =
  /\b(?:to\s+be\s+continued|end\s+of\s+(?:chapter|episode|season|volume)|next\s+chapter|next\s+episode|see\s+you\s+next|thanks?\s+for\s+reading|thank\s+you\s+for\s+reading)\b/i;

/**
 * True when the text looks like a short title/cover line written in a non-Latin
 * script (e.g. the Korean cover text "할녀의 정의" over a romance illustration).
 *
 * Kept separate from the English title gate: a translated manhwa can keep
 * untranslated sound effects or signage inside real story panels, so this
 * helper is only applied to the opening frame or when the scene itself carries
 * an explicit title / cover signal.
 */
export function isNonLatinTitleText(text: string): boolean {
  if (!text || typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (trimmed.length < 2 || trimmed.length > 64) return false;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 12) return false;
  // Any Latin letter means it is not a pure non-Latin title (mixed signage,
  // English dialogue, scanlation footers).
  if ((trimmed.match(/\p{Script=Latin}/gu) || []).length > 0) return false;
  const letters = (trimmed.match(/\p{L}/gu) || []).length;
  return letters >= 2;
}

/** Drops aggregator suffixes such as " | Read Manhwa Online at roliascan.com". */
function stripSiteSuffix(value: string): string {
  return ((value || '').split(/\s*[|｜]\s*/)[0] || '').trim();
}

function normalizeTitleKey(value: string): string {
  return (value || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "Chapter 1 - What It Takes to Be a Villainess" -> "What It Takes to Be a Villainess". */
function stripLeadingChapterLabel(value: string): string {
  return (value || '')
    .replace(
      /^\s*(?:chapter|episode|ch\.?|ep\.?|season|act|part)\s*(?:[0-9]+|[ivxlcdm]+|[a-z]+)\s*[-–—:|·]\s*/i,
      ''
    )
    .trim();
}

export interface CardSceneContext {
  /** Where the scene sits in the chapter sequence. */
  position?: 'opening' | 'closing' | 'interior';
  /** Autosave chapter title, possibly with a site suffix and chapter prefix. */
  chapterTitle?: string;
  /** Series title ("Manga Recap", or the real series name). */
  seriesTitle?: string;
}

function titleMatchKeys(context?: CardSceneContext): string[] {
  if (!context) return [];
  const out = new Set<string>();
  for (const raw of [context.chapterTitle, context.seriesTitle]) {
    const clean = stripSiteSuffix(raw || '');
    if (!clean) continue;
    for (const candidate of [clean, stripLeadingChapterLabel(clean)]) {
      const key = normalizeTitleKey(candidate);
      if (key && (key.match(/\p{L}/gu) || []).length >= 3) out.add(key);
    }
  }
  return Array.from(out);
}

function isKnownTitleText(ocr: string, context?: CardSceneContext): boolean {
  const keys = titleMatchKeys(context);
  if (keys.length === 0) return false;
  const clean = stripSiteSuffix(ocr || '');
  const candidates = [normalizeTitleKey(clean), normalizeTitleKey(stripLeadingChapterLabel(clean))];
  return candidates.some((candidate) => candidate.length > 0 && keys.includes(candidate));
}

/**
 * True when a scene is a title / credits / end / promo card rather than story.
 *
 * Used for the opening/closing guard: the first and last frame the viewer sees
 * must be story content, never a synthetic-looking card. `context` lets the
 * opening cover be detected from non-Latin title OCR and chapter/series titles
 * without deleting interior panels that merely keep untranslated lettering.
 */
export function isCardLikeScene(
  scene: {
    ocrText?: string;
    visualDescription?: string;
    titleFoldedText?: string;
    flagReason?: string;
    qualityVerdict?: string;
  },
  context: CardSceneContext = {}
): boolean {
  if (!scene) return false;
  // Printed setup pages are story narration. A black card that says "decades
  // ago the world changed" is the chapter's opening, not a title card.
  if (isPrintedSetupLine(scene.ocrText)) return false;
  if (
    scene.qualityVerdict &&
    scene.qualityVerdict !== 'keep' &&
    scene.qualityVerdict !== 'duplicate'
  ) {
    return true;
  }
  const ocr = (scene.ocrText || '').trim();
  const visual = (scene.visualDescription || '').toLowerCase();
  const flag = (scene.flagReason || '').toLowerCase();
  const folded = (scene.titleFoldedText || '').toLowerCase();
  const all = `${ocr} ${visual} ${folded} ${flag}`.trim();
  if (!all) return false;

  if (isScanlationOrPromoText(ocr) || isScanlationOrPromoText(visual)) return true;
  if (
    /\b(?:title\s*card|credits?\s*(?:page|card)|end\s*card|outro|intro\s*card|cover\s*(?:page|card|art|image|title|illustration)|(?:chapter|series|manga|manhwa)\s+cover|scanlation\s*(?:team|group|credits?)|promo(?:tional)?\s*(?:card|page))\b/i.test(
      all
    )
  ) {
    return true;
  }
  // An explicit cover flag from the vision pass or folded-title metadata is
  // enough context to trust a short non-Latin title line as a cover even when
  // the position is not known. A visual description "takes cover" is not.
  const explicitCoverContext =
    /\b(?:title\s*card|cover|credits?|end\s*card|promo(?:tional)?\s*(?:card|page))\b/i.test(
      `${flag} ${folded}`.trim()
    ) ||
    /\b(?:cover\s*(?:page|card|art|image|illustration)|(?:chapter|series|manga|manhwa)\s+cover)\b/i.test(
      visual
    );
  if (ocr) {
    if (STRICT_TITLE_TEXT_RE.test(ocr) && ocr.split(/\s+/).length <= 6) return true;
    if (END_CARD_TEXT_RE.test(ocr) && ocr.length <= 120) return true;
    if (isMetaTitleString(ocr)) return true;
    if (isKnownTitleText(ocr, context)) return true;
    if (isNonLatinTitleText(ocr) && (context.position === 'opening' || explicitCoverContext)) {
      return true;
    }
  }
  if (
    /blank panel|empty panel|blank gutter|black screen|all[- ]black (?:panel|frame)|all[- ]white (?:panel|frame)|no artwork|credits card|title card|promo card/i.test(
      visual
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Removes a title / end / promo sentence that a writer or fallback may still
 * have narrated. Story sentences around it are untouched.
 */
export function stripCardTextFromNarration(narration: string): string {
  const raw = (narration || '').trim();
  if (!raw) return '';
  const sentences = raw.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [raw];
  const kept = sentences.filter((sentence) => {
    const value = sentence.trim();
    if (!value) return false;
    if (isScanlationOrPromoText(value)) return false;
    if (END_CARD_TEXT_RE.test(value) && value.length <= 140) return false;
    if (STRICT_TITLE_TEXT_RE.test(value) && value.split(/\s+/).length <= 6 && !/[.!?].+/.test(value)) {
      return false;
    }
    return true;
  });
  return kept.join(' ').replace(/\s{2,}/g, ' ').trim();
}

/**
 * Removes a thin scanlation watermark band from the very top or bottom edge.
 *
 * Aggregators print "EN-THUNDERSCANS.COM" on a solid strip at the edge of the
 * art. Cropping it would change the video framing, so the band is instead filled
 * from the nearest clean row: dimensions and aspect ratio stay identical.
 *
 * The detector is deliberately strict — a solid strip no taller than 5% of the
 * frame that contains a little text-like contrast and is separated from the art
 * behind it. A normal panel (or a large caption box) never matches and is
 * returned untouched.
 */
export async function removeWatermarkBand(
  imageSource: string | HTMLImageElement
): Promise<string> {
  const original = typeof imageSource === 'string' ? imageSource : imageSource.src;
  let img: HTMLImageElement;
  try {
    img = typeof imageSource === 'string' ? await loadImage(imageSource) : imageSource;
  } catch {
    return original;
  }

  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  if (!width || !height) return original;

  const sw = Math.min(220, width);
  const sh = Math.max(1, Math.round(height * (sw / width)));
  const sample = document.createElement('canvas');
  sample.width = sw;
  sample.height = sh;
  const sctx = sample.getContext('2d');
  if (!sctx) return original;
  sctx.drawImage(img, 0, 0, sw, sh);

  let data: Uint8ClampedArray;
  try {
    data = sctx.getImageData(0, 0, sw, sh).data;
  } catch {
    return original;
  }

  const luminance = (index: number) =>
    0.299 * data[index * 4] + 0.587 * data[index * 4 + 1] + 0.114 * data[index * 4 + 2];
  const maxBandRows = Math.max(3, Math.round(sh * 0.05));

  const evaluate = (edge: 'top' | 'bottom', rows: number) => {
    let mean = 0;
    let count = 0;
    for (let y = 0; y < rows; y++) {
      const row = edge === 'top' ? y : sh - 1 - y;
      for (let x = 0; x < sw; x++) {
        mean += luminance(row * sw + x);
        count++;
      }
    }
    mean = count > 0 ? mean / count : 0;

    let far = 0;
    for (let y = 0; y < rows; y++) {
      const row = edge === 'top' ? y : sh - 1 - y;
      for (let x = 0; x < sw; x++) {
        if (Math.abs(luminance(row * sw + x) - mean) > 55) far++;
      }
    }

    const innerRow = edge === 'top' ? rows : sh - 1 - rows;
    let innerMean = mean;
    if (innerRow >= 0 && innerRow < sh) {
      let sum = 0;
      for (let x = 0; x < sw; x++) sum += luminance(innerRow * sw + x);
      innerMean = sum / sw;
    }

    return { mean, farRatio: count > 0 ? far / count : 0, innerMean };
  };

  let chosen: { edge: 'top' | 'bottom'; rows: number } | null = null;
  for (const edge of ['top', 'bottom'] as const) {
    for (let rows = 3; rows <= maxBandRows; rows++) {
      const { mean, farRatio, innerMean } = evaluate(edge, rows);
      const solid = mean > 205 || mean < 55;
      const textish = farRatio >= 0.004 && farRatio <= 0.22;
      const separated = Math.abs(innerMean - mean) > 18;
      if (solid && textish && separated) {
        chosen = { edge, rows };
        break;
      }
    }
    if (chosen) break;
  }

  if (!chosen) return original;

  const band = Math.max(2, Math.round((chosen.rows / sh) * height));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return original;
  ctx.drawImage(img, 0, 0);

  try {
    if (chosen.edge === 'top') {
      const srcY = Math.min(height - 1, band);
      ctx.drawImage(canvas, 0, srcY, width, 1, 0, 0, width, band);
    } else {
      const srcY = Math.max(0, height - band - 1);
      ctx.drawImage(canvas, 0, srcY, width, 1, 0, height - band, width, band);
    }
    return canvas.toDataURL('image/jpeg', 0.94);
  } catch {
    return original;
  }
}
