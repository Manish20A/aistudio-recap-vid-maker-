/**
 * YouTube packaging (viral titles, description, tags) — pure builders and
 * normalizers shared by the server (Gemini/OpenRouter prompt + fallback) and
 * the Studio (timeline, best-title pick, thumbnail preparation).
 *
 * Design rules:
 *   - Every title, timestamp and claim must be grounded in the chapter's own
 *     narration timeline — no invented betrayals, systems or fake timestamps.
 *   - Titles are front-loaded hooks (<= 100 chars, sweet spot 45-80).
 *   - The description opens with a scroll-stopping 2-line hook, then a synopsis,
 *     real timestamps, a CTA and hashtags.
 *   - The non-AI fallback is built from the real series/chapter/script so the
 *     upload never falls back to an unrelated stock story.
 */
import type { YouTubePackaging } from '../types/recap';

export interface PackagingTimelinePoint {
  /** Seconds from the start of the video. */
  seconds: number;
  narration: string;
}

export interface PackagingInput {
  seriesTitle: string;
  chapterTitle?: string;
  scenesSummary: string;
  timeline?: PackagingTimelinePoint[];
  durationSeconds?: number;
  /** Titles from a previous generation that the new set should not repeat. */
  avoidTitles?: string[];
}

export const MAX_TITLE_CHARS = 100;
export const MAX_DESCRIPTION_CHARS = 5000;
export const MAX_TAG_CHARS = 40;
export const MAX_TAGS = 18;
export const MAX_TAGS_TOTAL_CHARS = 480;
export const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;
export const MAX_TIMELINE_POINTS = 60;
export const MAX_SUMMARY_CHARS = 6000;

export function formatTimestamp(totalSeconds: number): string {
  const s = Math.max(0, Math.round(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function collapse(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/**
 * Walks the project's scenes and returns real video start times (using the same
 * `max(0.5, scene.duration)` rule as the renderer) for every narrated scene.
 */
export function buildPackagingTimeline(
  scenes: Array<{ narration?: string; duration?: number }>
): { timeline: PackagingTimelinePoint[]; durationSeconds: number } {
  let elapsed = 0;
  const timeline: PackagingTimelinePoint[] = [];
  for (const scene of scenes || []) {
    const narration = collapse(scene?.narration);
    const duration = Math.max(0.5, Number(scene?.duration) || 0.5);
    if (narration) {
      timeline.push({ seconds: Math.round(elapsed), narration: narration.slice(0, 180) });
    }
    elapsed += duration;
  }
  return { timeline, durationSeconds: Math.round(elapsed) };
}

/** Keeps at most `max` points, always including first and last, evenly spaced. */
export function sampleTimeline(
  timeline: PackagingTimelinePoint[] | undefined,
  max = MAX_TIMELINE_POINTS
): PackagingTimelinePoint[] {
  const clean = (timeline || [])
    .filter((p) => p && Number.isFinite(Number(p.seconds)) && collapse(p.narration))
    .map((p) => ({ seconds: Math.max(0, Math.round(Number(p.seconds))), narration: collapse(p.narration).slice(0, 180) }))
    .sort((a, b) => a.seconds - b.seconds);
  if (clean.length <= max) return clean;
  const out: PackagingTimelinePoint[] = [];
  const step = (clean.length - 1) / (max - 1);
  for (let i = 0; i < max; i++) out.push(clean[Math.round(i * step)]);
  return out;
}

/**
 * The viral packaging prompt. Fed the real script timeline so titles/description
 * are about THIS chapter, and the model is told to use only real timestamps.
 */
export function buildPackagingPrompt(input: PackagingInput): string {
  const series = collapse(input.seriesTitle) || 'this manga';
  const chapter = collapse(input.chapterTitle);
  const summary = collapse(input.scenesSummary).slice(0, MAX_SUMMARY_CHARS) || '(script summary unavailable)';
  const timeline = sampleTimeline(input.timeline);
  // YouTube chapters must start at 00:00; a silent opening scene is folded in.
  if (timeline.length > 0 && timeline[0].seconds > 0) {
    timeline.unshift({ seconds: 0, narration: timeline[0].narration });
  }
  const duration = input.durationSeconds && input.durationSeconds > 0 ? formatTimestamp(input.durationSeconds) : '';
  const avoid = (input.avoidTitles || []).map(collapse).filter(Boolean).slice(0, 10);
  const timelineBlock = timeline.length
    ? timeline.map((p) => `[${formatTimestamp(p.seconds)}] ${p.narration}`).join('\n')
    : '(no timestamps available — omit the TIMESTAMPS section instead of inventing times)';

  return `You are a top YouTube growth editor who writes packaging for viral manga/manhwa recap videos. You are given the ACTUAL recap script of one chapter. Write packaging that makes a viewer stop scrolling and click — honestly.

SERIES: "${series}"${chapter ? `\nCHAPTER: "${chapter}"` : ''}${duration ? `\nVIDEO LENGTH: ${duration}` : ''}

RECAP SCRIPT (ground truth — do not contradict, do not invent anything not supported here):
${summary}

REAL VIDEO TIMELINE (timestamp -> narration at that moment):
${timelineBlock}
${
  avoid.length
    ? `\nPREVIOUS TITLES (write fresh angles; do not reuse these):\n${avoid.map((t) => `- ${t}`).join('\n')}\n`
    : ''
}
WHAT TO WRITE

1) titles — 5 high-CTR hooks, each a DIFFERENT angle (e.g. the core betrayal/underdog turn; the power reveal; the revenge/comeback; the mystery/open loop; the emotional stake). Rules:
   - 45–80 characters when possible, hard limit 100 characters. Front-load the hook: the curiosity gap must land in the first ~40 characters.
   - Present tense, concrete nouns and stakes, aimed at a recap viewer. Use "He/She/They" or the protagonist's name from the script.
   - Lead with the most shocking TRUE turn of this chapter, not a generic summary. Title must be paid off by the chapter.
   - No invented events, powers, numbers, betrayals or fake claims. If the chapter is a quiet setup, hook with the real tension or the question it raises.
   - No emojis, no hashtags, no "You won't believe", no "This manhwa will...", no "Wait for it", no clickbait that lies. Do not write any word in ALL CAPS (normal acronyms are fine). At most one "!" or "?" per title.
   - hookScore: honest 80–99 CTR estimate; distinct titles must have distinct scores.
   - angle: 2–4 word label of the hook used.

2) description — a full YouTube description (max 5000 characters):
   - FIRST 2 LINES (~120–150 characters total): a scroll-stopping hook a viewer sees before "…more". Draw it from the chapter's strongest moment or question. Never open with "Welcome back", "In this video", "Today we dive into" or the channel name.
   - Then a grounded synopsis: 3–5 punchy sentences (~80–140 words) naming the protagonist/antagonist as the script names them, the goal, the obstacle, the escalation, and a tease of the final turn (do not spell out the last beat completely).
   - Then a "⏱ TIMESTAMPS" block with 5–8 entries. Use ONLY timestamps that appear in REAL VIDEO TIMELINE above, in ascending order, starting at 00:00 with a hook label (e.g. "00:00 The Betrayal"). Never invent or estimate a timestamp. If no timeline is available, omit the whole TIMESTAMPS block.
   - Then a short "🔔" call to action (like, subscribe, next chapter) and 4–6 hashtags at the very end on one line (e.g. #manhwa #mangarecap #webtoon plus a series-specific tag without spaces).
   - At most 8 emojis total. Plain text lines, no markdown headers/bold. No links to other sites.

3) tags — 12–18 lowercase YouTube search tags, comma-separated in JSON. Mix: broad ("manhwa recap", "manga recap", "anime recap"), series name, chapter/arc words, protagonist/trope words that are actually in the script. No "#", each tag <= 40 characters, total under 450 characters.

4) thumbnailBanners — 5 punchy 2–4 word thumbnail overlay texts in ALL CAPS drawn from this chapter (curiosity + stakes, no lies). <= 24 characters each.

Return STRICTLY valid JSON with this exact shape and no extra commentary:
{
  "titles": [
    { "title": "…", "hookScore": 98, "angle": "…" },
    { "title": "…", "hookScore": 95, "angle": "…" },
    { "title": "…", "hookScore": 93, "angle": "…" },
    { "title": "…", "hookScore": 91, "angle": "…" },
    { "title": "…", "hookScore": 89, "angle": "…" }
  ],
  "description": "…",
  "tags": ["…"],
  "thumbnailBanners": ["…", "…", "…", "…", "…"]
}`;
}

function clampScore(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(100, Math.round(n)));
}

function normalizeTags(raw: unknown): string[] {
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const tag = collapse(item).replace(/^#+/, '').replace(/^["']|["']$/g, '').trim().toLowerCase();
    if (!tag || tag.length > MAX_TAG_CHARS) continue;
    if (seen.has(tag)) continue;
    if (total + tag.length + 1 > MAX_TAGS_TOTAL_CHARS) break;
    seen.add(tag);
    out.push(tag);
    total += tag.length + 1;
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

/** Truncates on a word boundary so a title never ends mid-word. */
function clampTitle(value: string, max = MAX_TITLE_CHARS): string {
  const clean = collapse(value).replace(/^["'“”]+|["'“”]+$/g, '').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

/**
 * Validates and sanitizes an LLM's packaging JSON. Returns null when the core
 * (titles + description) is unusable, so the caller can try another provider.
 */
export function normalizePackaging(raw: unknown, input: PackagingInput): YouTubePackaging | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.titles)) return null;

  const titles: YouTubePackaging['titles'] = [];
  const seenTitles = new Set<string>();
  const list = obj.titles as unknown[];
  for (let i = 0; i < list.length && titles.length < 5; i++) {
    const item = list[i];
    const rawTitle = typeof item === 'string' ? item : (item as any)?.title;
    const title = clampTitle(typeof rawTitle === 'string' ? rawTitle : '');
    if (title.length < 8) continue;
    const key = title.toLowerCase();
    if (seenTitles.has(key)) continue;
    seenTitles.add(key);
    const score = clampScore(typeof item === 'object' ? (item as any)?.hookScore : undefined, 95 - titles.length * 3);
    const angle = collapse(typeof item === 'object' ? (item as any)?.angle : '') || 'Story Hook';
    titles.push({ title, hookScore: score, angle: angle.slice(0, 40) });
  }
  if (titles.length === 0) return null;

  const description = typeof obj.description === 'string'
    ? obj.description.replace(/\r\n/g, '\n').trim().slice(0, MAX_DESCRIPTION_CHARS)
    : '';
  if (description.length < 40) return null;

  const tags = normalizeTags(obj.tags);
  const bannersRaw = Array.isArray(obj.thumbnailBanners) ? obj.thumbnailBanners : [];
  const thumbnailBanners: string[] = [];
  for (const b of bannersRaw) {
    const text = collapse(b).toUpperCase().slice(0, 24);
    if (text && !thumbnailBanners.includes(text)) thumbnailBanners.push(text);
    if (thumbnailBanners.length >= 5) break;
  }

  return {
    titles,
    description,
    tags: tags.length > 0 ? tags : normalizeTags(fallbackTagSeeds(input)),
    thumbnailBanners
  };
}

function fallbackTagSeeds(input: PackagingInput): string[] {
  const seeds = ['manhwa recap', 'manga recap', 'anime recap', 'webtoon', 'manhwa'];
  const series = collapse(input.seriesTitle).toLowerCase();
  const chapter = collapse(input.chapterTitle).toLowerCase();
  if (series) seeds.unshift(series, `${series} recap`);
  if (chapter) seeds.push(chapter, `${series || 'manga'} ${chapter}`.trim());
  seeds.push('manhwa edit', 'manga edit', 'webtoon recap', 'action manhwa');
  return seeds;
}

/** First sentence-ish excerpt of the script, used only when AI is unavailable. */
function scriptExcerpt(summary: string, max = 320): string {
  const clean = collapse(summary);
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const lastPeriod = cut.lastIndexOf('.');
  return lastPeriod > max * 0.5 ? cut.slice(0, lastPeriod + 1) : `${cut.trim()}…`;
}

/**
 * Grounded fallback used only when every AI provider fails. Built from the real
 * series, chapter, script and timeline — never an unrelated stock story.
 */
export function buildFallbackPackaging(input: PackagingInput): YouTubePackaging {
  const series = collapse(input.seriesTitle) || 'Manga Recap';
  const chapter = collapse(input.chapterTitle);
  const label = chapter ? `${series} ${chapter}` : series;
  const tagName = series.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const timeline = sampleTimeline(input.timeline, 8);

  const titleCandidates = [
    `${label} — Full Chapter Recap`,
    `${series}: The Turning Point in ${chapter || 'This Chapter'}`,
    `${label} | Full Story Breakdown`,
    `What Really Happens in ${label}`,
    `${series} Recap${chapter ? `: ${chapter}` : ''} — Every Major Beat`
  ];
  const seen = new Set<string>();
  const titles: YouTubePackaging['titles'] = [];
  titleCandidates.forEach((candidate, index) => {
    const title = clampTitle(candidate);
    if (!title || seen.has(title.toLowerCase())) return;
    seen.add(title.toLowerCase());
    titles.push({ title, hookScore: Math.max(70, 90 - index * 3), angle: 'Chapter Recap' });
  });

  const excerpt = scriptExcerpt(input.scenesSummary);
  const lines: string[] = [];
  lines.push(`${label} — the full chapter recap.`);
  if (excerpt) lines.push('', excerpt);
  if (timeline.length > 0) {
    lines.push('', '⏱ TIMESTAMPS');
    if (timeline[0].seconds > 0) lines.push('00:00 Intro');
    for (const point of timeline) {
      const words = point.narration.split(' ').slice(0, 7).join(' ').replace(/[.,;:!?]+$/, '');
      lines.push(`${formatTimestamp(point.seconds)} ${words}`);
    }
  }
  const hash = (s: string) => `#${s.replace(/[^a-z0-9]/gi, '')}`;
  const hashtags = ['#manhwa', '#mangarecap', '#webtoon', hash(series), hash(chapter || 'recap')].filter(
    (h, i, arr) => h.length > 1 && arr.indexOf(h) === i
  );
  lines.push('', '🔔 Like and subscribe for the next chapter recap.', '', hashtags.join(' '));
  const description = lines.join('\n').slice(0, MAX_DESCRIPTION_CHARS);

  const tags = normalizeTags([
    tagName,
    `${series.toLowerCase()} recap`,
    chapter ? `${series.toLowerCase()} ${chapter.toLowerCase()}` : '',
    ...fallbackTagSeeds(input)
  ]);

  return {
    titles,
    description,
    tags,
    thumbnailBanners: ['FULL RECAP', 'THE TURNING POINT', 'CHAPTER RECAP', 'WATCH NOW', 'THE STORY SO FAR']
  };
}

/** Highest hookScore wins; ties keep the earliest title. */
export function pickBestTitle(titles: YouTubePackaging['titles'] | undefined | null): { title: string; hookScore: number; angle: string } | null {
  if (!Array.isArray(titles) || titles.length === 0) return null;
  let best = titles[0];
  for (const t of titles) {
    if ((Number(t.hookScore) || 0) > (Number(best.hookScore) || 0)) best = t;
  }
  return best;
}

/** Request body -> validated timeline (drops junk, sorts, caps count). */
export function sanitizeTimelinePayload(raw: unknown): PackagingTimelinePoint[] {
  if (!Array.isArray(raw)) return [];
  const points = raw
    .map((p: any) => ({
      seconds: Number(p?.seconds),
      narration: collapse(p?.narration).slice(0, 180)
    }))
    .filter((p) => Number.isFinite(p.seconds) && p.seconds >= 0 && p.narration.length > 0);
  return sampleTimeline(points, 200);
}

function dataUrlByteLength(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return 0;
  const payload = dataUrl.slice(comma + 1);
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

/**
 * Browser helper: returns a YouTube-safe thumbnail data URL (JPEG/PNG/WebP,
 * <= 2 MB), converting oversized PNGs to JPEG on a canvas. Returns null when
 * there is no usable data-URL thumbnail (remote/blob URLs are skipped).
 */
export async function prepareYouTubeThumbnail(url: string | undefined | null): Promise<string | null> {
  const src = typeof url === 'string' ? url.trim() : '';
  if (!src.startsWith('data:image/')) return null;
  const match = /^data:(image\/(?:png|jpeg|jpg|webp));base64,/i.exec(src);
  if (!match) return null;
  if (dataUrlByteLength(src) <= MAX_THUMBNAIL_BYTES) return src;
  if (typeof document === 'undefined' || typeof Image === 'undefined') return null;
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('thumbnail decode failed'));
      image.src = src;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || 1280;
    canvas.height = img.naturalHeight || 720;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.9, 0.8, 0.7, 0.6]) {
      const jpeg = canvas.toDataURL('image/jpeg', quality);
      if (dataUrlByteLength(jpeg) <= MAX_THUMBNAIL_BYTES) return jpeg;
    }
    return null;
  } catch {
    return null;
  }
}
