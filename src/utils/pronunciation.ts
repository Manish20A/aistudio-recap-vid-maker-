/**
 * Spoken-form normalisation for the cloned Kokoro voice.
 *
 * The narrator reads the narration string almost verbatim, so anything the
 * script does for visual effect (ALL-CAPS names, `WH-WHAT THE?!`, `m..`) is read
 * out loud. Kokoro spells all-caps tokens letter by letter and stops on
 * stammer fragments, which is why "TAEHYUN" came out as "T-A-E-H-Y-U-N".
 *
 * Two layers:
 *   1. deterministic clean-up (caps, punctuation, stammer dashes)
 *   2. an explicit display -> spoken map ("Taehyun" -> "Tay-hyun")
 *
 * Display text is never mutated; only the string handed to TTS.
 */

const KEEP_CAPS = new Set([
  'AI', 'TV', 'CCTV', 'ID', 'DNA', 'OK', 'USA', 'UK', 'NPC', 'XP', 'HP', 'MP',
  'CEO', 'FBI', 'CIA', 'GPS', 'UFO', 'II', 'III', 'IV', 'VI', 'VII', 'VIII'
]);

/** Every spoken respelling we seed automatically, longest syllable first. */
const KOREAN_SYLLABLES = [
  'hyun', 'kyung', 'jung', 'sung', 'yeon', 'young', 'hoon', 'woo', 'won',
  'yong', 'dong', 'sang', 'hwan', 'chul', 'shin', 'guk', 'nam', 'bok', 'jin',
  'min', 'jun', 'seo', 'tae', 'jae', 'dae', 'ji', 'ha', 'na', 'ra', 'mi',
  'su', 'soo', 'hee', 'eun', 'yun', 'ri', 'sa', 'gu', 'do', 'bo', 'go',
  'no', 'mo', 'ho', 'yo', 'ah', 'uh', 'ok', 'il', 'im', 'an', 'in', 'on',
  'un', 'gyu', 'kyu', 'hyo', 'hye', 'hwa', 'hwi', 'hae', 'sae', 'bum',
  'beom', 'gil', 'pil', 'sik', 'tak', 'chan', 'bin', 'sol', 'ram', 'rang',
  'byul', 'seok', 'jong', 'kwon', 'moon', 'soon', 'suk', 'joo', 'kyo', 'rae',
  'seung', 'jeong', 'jeon', 'choi', 'kang', 'park', 'yoo', 'lim', 'han'
];

/** English-friendly vowel tweaks for the first syllable of a name. */
const SYLLABLE_TWEAK: Record<string, string> = {
  tae: 'tay',
  jae: 'jay',
  dae: 'day',
  seo: 'suh',
  hyun: 'hyun'
};

function decomposeKorean(name: string): string[] | null {
  const key = name.toLowerCase().replace(/[^a-z]/g, '');
  if (key.length < 6 || key.length > 14) return null;

  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < key.length) {
    const match = KOREAN_SYLLABLES.find((s) => key.startsWith(s, cursor));
    if (!match) return null;
    chunks.push(match);
    cursor += match.length;
  }
  // A single chunk means the name is not actually syllable-built.
  if (chunks.length < 2) return null;
  return chunks;
}

/**
 * Seeds likely respellings for the cast. Only names we can decompose cleanly are
 * touched, so "Kal" and "Hana" keep their normal spelling. Every entry can be
 * overridden in the project settings.
 */
export function seedPronunciations(names: Array<string | undefined | null>): Record<string, string> {
  const map: Record<string, string> = {};
  for (const raw of names) {
    const name = (raw || '').trim();
    if (!name || /\s/.test(name)) continue;
    if (!/^[A-Za-z][A-Za-z'-]{4,}$/.test(name)) continue;
    const chunks = decomposeKorean(name);
    if (!chunks) continue;
    const spoken = chunks
      .map((chunk, i) => SYLLABLE_TWEAK[chunk] || (i === 0 ? chunk : chunk))
      .join('-');
    if (spoken.toLowerCase() !== name.toLowerCase()) {
      map[name] = spoken.charAt(0).toUpperCase() + spoken.slice(1);
    }
  }
  return map;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Replaces display names with their spoken respelling (case-insensitive). */
export function applyPronunciations(
  text: string,
  pronunciations?: Record<string, string>
): string {
  if (!pronunciations) return text;
  const entries = Object.entries(pronunciations)
    .filter(([display, spoken]) => display.trim() && spoken.trim())
    .sort((a, b) => b[0].length - a[0].length);

  let out = text;
  for (const [display, spoken] of entries) {
    const pattern = new RegExp(`\\b${escapeRegExp(display.trim())}\\b`, 'gi');
    out = out.replace(pattern, spoken.trim());
  }
  return out;
}

/** `TAEHYUN` -> `Taehyun`, `BLOCKS THE PUNCH` -> `blocks the punch`. */
export function sentenceCaseCaps(text: string): string {
  const words = text.split(/\s+/).filter((word) => /[A-Za-z]/.test(word));
  const capsWords = words.filter((word) => {
    const letters = word.replace(/[^A-Za-z]/g, '');
    return letters.length >= 2 && word === word.toUpperCase();
  });

  if (words.length > 0 && capsWords.length / words.length >= 0.6) {
    let out = text.toLowerCase();
    out = out.replace(/^([^a-z0-9]*)([a-z])/, (_m, lead: string, first: string) =>
      `${lead}${first.toUpperCase()}`
    );
    out = out.replace(/\bi\b/g, 'I');
    return out;
  }

  return text.replace(/\b[A-Z][A-Z0-9'’-]{3,}\b/g, (token) => {
    if (KEEP_CAPS.has(token)) return token;
    if (/\d/.test(token)) return token;
    return token.toLowerCase();
  });
}

/** Removes the punctuation patterns a TTS engine reads literally. */
export function collapseSpeechPunctuation(text: string): string {
  return text
    .replace(/[“”]/g, '')
    .replace(/\b([A-Z]{1,3}-)+(?=[A-Z])/g, '') // WH-WHAT -> WHAT
    .replace(/([!?])\1+/g, '$1')
    .replace(/!\?|\?!/g, '?')
    .replace(/\.{3,}/g, '.')
    .replace(/\s*--+\s*/g, ', ')
    .replace(/^[-\s]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Strips a sentence that is only an onomatopoeia or a stammer
 * ("HAHAHA!!", "m.. m..!", "WH-WHAT THE?!"). Real narration has a subject and a
 * change verb, so this only removes the noise.
 */
export function dropInterjectionSentences(text: string): string {
  return text
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => {
      const letters = sentence.replace(/[^A-Za-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!letters) return false;
      const words = letters.toLowerCase().split(' ').filter(Boolean);
      if (words.length > 6) return true;
      const interjection = /^(?:ha|hah|haha|hahaha|wh|hm|ah|oh|uh|mm|er|eh|tsk|tch|gah|argh|ugh|oof|ack|grr|huh|what|the|you|mother|no|wait|stop|why)$/;
      return !words.every((word) => interjection.test(word));
    })
    .join(' ');
}

/**
 * The full TTS input transform. Order matters: pronunciation first, because the
 * map is keyed on the display spelling ("Taehyun"), which sentence-casing is
 * about to normalise from "TAEHYUN".
 */
export function toSpokenText(
  text: string,
  pronunciations?: Record<string, string>
): string {
  const base = (text || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();

  if (!base) return '';

  let out = applyPronunciations(base, pronunciations);
  out = dropInterjectionSentences(out);
  out = collapseSpeechPunctuation(out);
  out = sentenceCaseCaps(out);
  return out.replace(/\s+/g, ' ').trim();
}
