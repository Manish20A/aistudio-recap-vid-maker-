/**
 * Printed setup detection.
 *
 * A chapter can open on a page that has nobody on it: a legend box, a time-skip
 * card, or a world-exposition caption. Those lines are the page's own narrator
 * and are safe to voice; they are not a character's line and not a frame
 * description. The same line also has to survive three different gates:
 *
 *   - the client text-card gate (a low-colour caption card is still story),
 *   - the script server's legend / budget passes (the card is a real beat),
 *   - the treatment's faithful-opening pass (do not invent a lead over it).
 *
 * Keeping one detector here is what stops those three from disagreeing about
 * what "a printed setup page" means.
 *
 * The module is intentionally dependency-free: the client imports it, and it
 * must not drag image/canvas code into the script path.
 */

/** A legend / time-skip opening: "ONCE…", "DECADES AGO…", "THE WORLD…". */
const SETUP_OPENER_RE =
  /^(?:there\s+(?:was|were|once)|once\b|long\s+ago|decades?\s+ago|years?\s+ago|centuries?\s+ago|millenni(?:a|um)\s+ago|ages?\s+ago|in\s+the\s+(?:wars|days|old\s+days|age|past|beginning|time)|legends?\s+(?:say|tell|speak)|it\s+is\s+said|a\s+legend|the\s+legend|the\s+prophecy|when\s+the\s+world|the\s+world)\b/i;

/**
 * Wording that describes the setting rather than a person. A world caption
 * ("MALICIOUS GHOSTS INVADED THE WORLD, AND HUMANITY ENTERED THE MYTHICAL ERA")
 * does not start with a time-skip opener, so it is recognised by the density of
 * these signals instead.
 */
const WORLD_SETUP_RE =
  /\b(?:the\s+world|the\s+earth|humanity|humankind|mankind|all\s+of\s+mankind|the\s+continent|the\s+realm|the\s+land|the\s+heavens|the\s+gods|monsters?|demons?|ghosts?|spirits?|beasts?|calamit(?:y|ies)|cataclysm|apocalypse|transformation|mythical\s+era|new\s+era|era\s+of|age\s+of|gates?\s+(?:opened|appeared)|towers?\s+(?:appeared|descended)|dungeons?\s+(?:appeared|opened)|invaded|descended)\b/gi;

/** First person / quotes / a question: a speaker, not the page's narrator. */
const DIALOGUE_TELL_RE =
  /["“”]|^\s*[-–—]\s*|\?\s*$|^(?:i|i['’]m|i['’]ve|i['’]ll|my|me|we|we['’]re|our|you|your)\b/i;

/**
 * Scanlation recruitment / group-merger / site-banner wording.
 *
 * Manhwa pages often glue one of these strips above the real caption box, and
 * OCR returns both as a single block ("... JOINED FORCES ... 3: 1z DECADES AGO
 * THE WORLD SUDDENLY UNDERWENT ..."). The block carries enough world words to
 * look like a setup caption, so the promo wording has to be rejected before the
 * setup test and stripped when a real caption follows it. None of it may ever
 * be spoken by the recap's narrator.
 */
const PROMO_JUNK_RE =
  /\b(?:scanlations?|scanlation\s+(?:team|group|website|site)|night\s*scans?|aurora\s*scans?|quantum\s*scans?|leviathan\s*scans?|qi\s*scans?|flame\s*scans?|reaper\s*scans?|asura\s*scans?|void\s*scans?|luminous\s*scans?|cosmic\s*scans?|zero\s*scans?|surya\s*scans?|merger\s+announcement|bic\s+news|joined\s+forces|chapter\s+drops?|mind-blowing\s+new\s+stories|explosive\s+chapter|discord|patreon|ko-?fi|paypal|qimanhwa|rolia\s*scan|roliascan|read\s+(?:more|ahead|exclusively)\s+(?:at|on)|support\s+(?:us|our)|premium\s+quality|subscribe|translator|proofreader|typesetter|redrawer)\b|https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|org|net|io)\b/i;

/**
 * Where a real caption can begin inside a block that also carries promo
 * wording or OCR debris. Leftmost match wins; the tail is validated before use.
 */
const SETUP_ANCHOR_RE =
  /(?:there\s+(?:was|were|once)|\bonce\b|\blong\s+ago\b|\bdecades?\s+ago\b|\byears?\s+ago\b|\bcenturies?\s+ago\b|\bmillenni(?:a|um)\s+ago\b|\bages?\s+ago\b|\bin\s+the\s+(?:wars|days|old\s+days|age|past|beginning|time)\b|\blegends?\s+(?:say|tell|speak)\b|\bit\s+is\s+said\b|\ba\s+legend\b|\bthe\s+legend\b|\bthe\s+prophecy\b|\bwhen\s+the\s+world\b|\bthe\s+world\b|\bhumanity\b|\bhumankind\b|\bmankind\b|\bmalicious\s+ghosts?\b|\bghosts?\b|\bmonsters?\b|\bdemons?\b|\bbeasts?\b|\bcalamit(?:y|ies)\b|\bcataclysm\b|\bapocalypse\b)/gi;

/** A line that ends on one of these is cut off and unsafe to voice. */
const DANGLING_TAIL_RE =
  /\b(?:and|or|but|like|that|the|a|an|of|to|for|with|in|on|at|as|while|when|if|because|whose|which|who|from|by|into|onto|over|under)\s*$/i;

/**
 * A transitive verb with no object means the caption box continues on the next
 * line ("THE WORLD SUDDENLY UNDERWENT" / "A STRANGE TRANSFORMATION"). Voicing it
 * as-is reads a broken sentence, so it is left for the panel that has the object.
 */
const TRANSITIVE_TAIL_RE =
  /\b(?:underwent|entered|invaded|consumed|awakened|transformed|destroyed|reached|brought|created|took|found|held|lost)\s*$/i;

const WORDS = (text: string): string[] => text.split(/\s+/).filter(Boolean);

function normalize(text: string | undefined): string {
  return (text || '')
    // Caption cards are often lettered with decorative brackets ("【MYTHICAL
    // ERA】", "[MYTHICAL ERA]"). Strip them so they are not read aloud.
    .replace(/[【】\[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * OCR frequently returns a mostly-uppercase line with one or two failed letters
 * ("DECADES AGo THE WORLD…"). Treating that as mixed case preserves the noise,
 * so a line that is at least ~70% uppercase is reduced to sentence case.
 */
function mostlyCaps(text: string): boolean {
  const letters = text.replace(/[^A-Za-z]/g, '');
  if (!letters) return false;
  const upper = letters.replace(/[^A-Z]/g, '').length;
  return upper / letters.length >= 0.7;
}

function worldSignalCount(text: string): number {
  const seen = new Set<string>();
  const matches = text.match(WORLD_SETUP_RE) || [];
  for (const match of matches) seen.add(match.toLowerCase().replace(/\s+/g, ' '));
  return seen.size;
}

function endsDangling(text: string): boolean {
  const tail = text.replace(/[.!?]+$/, '').trim();
  return DANGLING_TAIL_RE.test(tail) || TRANSITIVE_TAIL_RE.test(tail);
}

/**
 * "DECADES AGO", "LONG AGO", "CENTURIES AGO" are complete time-skip cards even
 * though they are only two words. Anything else needs a full clause.
 */
function isBareTimeSkip(text: string): boolean {
  return /^(?:long|decades?|years?|centuries?|millenni(?:a|um)|ages?)\s+ago$/i.test(
    text.replace(/[.!?]+$/, '').trim()
  );
}

function isValidSetupCore(raw: string): boolean {
  const words = WORDS(raw);
  if (words.length < 2) return false;
  if (DIALOGUE_TELL_RE.test(raw)) return false;

  const opener = SETUP_OPENER_RE.test(raw);
  const worldSignals = worldSignalCount(raw);
  // A world caption needs several setting words; one ("the world") is noise.
  const isWorldSetup = worldSignals >= 2 && words.length >= 5;
  if (!opener && !isWorldSetup) return false;

  if (isBareTimeSkip(raw)) return true;

  // A cut-off box ("IN THE WARS OF OLD, HEROES LIKE THAT") is left for the next
  // panel instead of being voiced as a fragment.
  if (words.length < 4) return false;
  if (endsDangling(raw)) return false;
  return true;
}

/**
 * True for the junk that can sit in front of a real caption inside the same OCR
 * block: promo wording, or OCR debris with no real word ("3: 1z", "| 12").
 * Ordinary prose ("He said that") is not a noise prefix, and a plain number
 * ("3") is kept because it can belong to the caption ("3 years ago").
 */
function isNoisePrefix(prefix: string): boolean {
  const trimmed = prefix.trim();
  if (!trimmed) return true;
  if (PROMO_JUNK_RE.test(trimmed)) return true;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  return tokens.every((token) => {
    const letters = (token.match(/[A-Za-z]/g) || []).length;
    const digits = (token.match(/\d/g) || []).length;
    const punctuation = token.replace(/[A-Za-z0-9]/g, '');
    // A plain number can be part of the caption ("3 years ago"); punctuation or
    // a digit/letter fragment ("3:", "1z") is OCR debris.
    if (letters === 0 && digits > 0 && !punctuation) return false;
    return letters <= 2;
  });
}

/**
 * The leftmost caption tail whose prefix is promo wording or OCR debris, or
 * null when the block has no such anchor.
 */
function noisePrefixedAnchor(raw: string): string | null {
  SETUP_ANCHOR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SETUP_ANCHOR_RE.exec(raw))) {
    const index = match.index;
    if (index === 0) continue;
    if (!isNoisePrefix(raw.slice(0, index))) continue;
    const tail = raw.slice(index).trim();
    if (!tail || PROMO_JUNK_RE.test(tail)) continue;
    if (!isValidSetupCore(tail)) continue;
    return tail;
  }
  return null;
}

/**
 * The caption portion of a printed block, or '' when there is none.
 *
 * Clean captions pass through whole. A block carrying promo wording or OCR
 * debris only keeps the tail that starts at its setup anchor and is itself
 * promo-free.
 */
function setupCaption(text: string | undefined): string {
  const raw = normalize(text);
  if (!raw) return '';
  if (WORDS(raw).length < 2) return '';
  const junk = PROMO_JUNK_RE.test(raw);
  // Even a block that reads as a valid world caption can carry a debris run in
  // front of it ("3: 1z DECADES AGO…"), so try the anchored tail first.
  const anchored = noisePrefixedAnchor(raw);
  if (anchored) return anchored;
  if (!junk && isValidSetupCore(raw)) return raw;
  return '';
}

/**
 * True when a printed line is the page's own narrator: a legend, a time skip or
 * a world-setup caption. It is deliberately conservative — a bare mention of
 * "the world" in an ordinary sentence is not enough — and it rejects dialogue
 * shapes (quotes, questions, first person), so a character's line is never
 * mistaken for a setup card. A promo strip glued onto the same block is never
 * part of the caption; a block that carries nothing but promo is rejected.
 */
export function isPrintedSetupLine(text: string | undefined): boolean {
  return setupCaption(text) !== '';
}

/**
 * The cleaned, voice-ready form of a printed setup line, or '' when the line is
 * not a setup or is cut off.
 *
 * A promo strip or OCR debris in front of the caption is removed first. All-caps
 * OCR is reduced to sentence case; mixed case is left alone. The result always
 * ends in terminal punctuation.
 */
export function printedSetupText(text: string | undefined): string {
  const raw = setupCaption(text);
  if (!raw) return '';
  const lower = mostlyCaps(raw) ? raw.toLowerCase() : raw;
  const cased = lower.charAt(0).toUpperCase() + lower.slice(1);
  // "entered the—— mythical era": stripping the decorative brackets can leave
  // the dash that sat between the article and its object. A dash after an
  // article is always that artifact; a real em dash is never article-led.
  const deDashed = cased.replace(/\b(the|a|an)\s*[—–]{1,3}\s*(?=[A-Za-z])/gi, '$1 ');
  // Any other dash on a printed card is an OCR line-break artifact too ("WITHOUT
  // A DOUBT—— MYTHICAL ERA"). The voice track cannot say it, so it becomes a
  // space rather than a stutter.
  const clean = deDashed.replace(/\s*[—–]{1,3}\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
  // OCR regularly drops the article on a world caption ("THE WORLD SUDDENLY
  // UNDERWENT STRANGE TRANSFORMATION"). Restoring it keeps the page's narrator
  // grammatical; it adds no content.
  const withArticle = clean.replace(
    /\b(underwent|entered|experienced|witnessed|faced)\s+(?!(?:a|an|the)\b)(?=[a-z])/gi,
    '$1 a '
  );
  return /[.!?][""'”’)\]]?$/.test(withArticle) ? withArticle : `${withArticle}.`;
}

/**
 * Looser check used by selection gates: a short time-skip / legend marker that
 * is worth keeping in the video even before its full caption is known.
 */
export function isPrintedSetupMarker(text: string | undefined): boolean {
  const raw = normalize(text);
  if (!raw) return false;
  if (isPrintedSetupLine(raw)) return true;
  if (PROMO_JUNK_RE.test(raw)) return false;
  if (DIALOGUE_TELL_RE.test(raw)) return false;
  if (!SETUP_OPENER_RE.test(raw)) return false;
  return WORDS(raw).length >= 2;
}
