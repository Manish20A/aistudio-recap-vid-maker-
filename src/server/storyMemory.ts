/**
 * Story memory for the recap writer.
 *
 * The writer is called in batches of ten scenes. Without state, scene 40 has no
 * idea that the lead is bleeding, that the bully already threatened him, or who
 * is still standing in the hallway — so every batch restarts the story. This
 * module keeps a small, structured memory that travels with each batch.
 *
 * Two rules keep it honest:
 *  - the planner may only order facts the panels already show;
 *  - after the planner, updates are deterministic (no model, no invention).
 */
import type { LLMChatFn } from './aiCharacterLearner.js';
import type { StoryMemoryState } from '../types/recap.js';

export interface MemoryPanel {
  index: number;
  visual: string;
  ocr: string;
  characters: string[];
}

export function emptyStoryMemory(): StoryMemoryState {
  return {
    location: '',
    present: [],
    lastAction: '',
    injuries: [],
    openThreads: [],
    nextMustContinueFrom: '',
    treatmentSummary: ''
  };
}

const LOCATIONS: Array<[RegExp, string]> = [
  [/locker/i, 'the locker room'],
  [/rooftop|roof\b/i, 'the rooftop'],
  [/hallway|corridor/i, 'the hallway'],
  [/classroom/i, 'the classroom'],
  [/warehouse/i, 'the warehouse'],
  [/dungeon/i, 'the dungeon'],
  [/cave/i, 'the cave'],
  [/alley/i, 'the alley'],
  [/hillside|hill\b|slope/i, 'the hillside'],
  [/street|road|pavement/i, 'the street'],
  [/cafeteria|lunch/i, 'the cafeteria'],
  [/entrance|gate/i, 'the entrance'],
  [/motorcycle|bike/i, 'the road'],
  [/field|grass/i, 'the open field']
];

export const INJURY_PATTERN = /\b(blood|bleeding|bloodied|bruis\w*|broken|fractur\w*|wound\w*|limp\w*|cracked|swollen|unconscious|knocked out)\b/i;

export function detectLocation(text: string): string {
  for (const [test, label] of LOCATIONS) {
    if (test.test(text)) return label;
  }
  return '';
}

function uniqueStrings(values: string[], limit: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const key = value.toLowerCase().trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(value.trim());
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Keeps a long arc summary inside the memory budget without losing the ending.
 * The first sentence states the chapter's premise; the tail states where the
 * characters actually are. Truncating the front of the string used to drop the
 * ending, so the next chapter never saw the current state.
 */
export function condenseSummary(summary: string, maxChars = 1200): string {
  const text = (summary || '').replace(/\s+/g, ' ').trim();
  if (text.length <= maxChars) return text;
  const sentences = text.match(/[^.!?]+[.!?]+["'”’)]*|[^.!?]+$/g) || [text];
  const head = (sentences[0] || '').trim();
  const tail: string[] = [];
  let used = head.length + 3;
  for (let index = sentences.length - 1; index >= 1; index--) {
    const sentence = sentences[index].trim();
    if (used + sentence.length + 1 > maxChars) break;
    tail.unshift(sentence);
    used += sentence.length + 1;
  }
  return `${head} … ${tail.join(' ')}`.replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

/** Compact block injected into every batch prompt. */
export function renderStoryMemory(memory: StoryMemoryState): string {
  const lines: string[] = [];
  if (memory.location) lines.push(`- Where: ${memory.location}`);
  if (memory.present.length > 0) lines.push(`- In the scene: ${memory.present.join(', ')}`);
  if (memory.lastAction) lines.push(`- Just happened: ${memory.lastAction}`);
  if (memory.injuries.length > 0) lines.push(`- Condition: ${memory.injuries.join('; ')}`);
  if (memory.openThreads.length > 0) lines.push(`- Still unresolved: ${memory.openThreads.join('; ')}`);
  if (memory.treatmentSummary) {
    lines.push(`- Story so far: ${memory.treatmentSummary.slice(0, 1200)}`);
  }
  if (memory.nextMustContinueFrom) {
    lines.push(`- The next line must continue from: "${memory.nextMustContinueFrom}"`);
  }
  if (lines.length === 0) return '';
  return `STORY MEMORY (never contradict this; never re-introduce a person already here):\n${lines.join('\n')}`;
}

/**
 * Deterministic update after each batch. Everything here is copied from the
 * panels or the line that was just written, so the memory cannot drift.
 */
export function updateStoryMemory(
  memory: StoryMemoryState,
  params: { line: string; characters?: string[]; visual?: string; ocr?: string }
): StoryMemoryState {
  const line = (params.line || '').trim();
  const sceneText = `${params.visual || ''} ${params.ocr || ''} ${line}`;
  const location = detectLocation(sceneText) || memory.location;
  const present = uniqueStrings(
    [...(params.characters || []).map((c) => c.trim()), ...memory.present],
    6
  );
  const injuries = INJURY_PATTERN.test(line)
    ? uniqueStrings([...memory.injuries, line.replace(/^[A-Z][a-z]+\s+/, '').slice(0, 90)], 4)
    : memory.injuries;

  return {
    location,
    present,
    lastAction: line || memory.lastAction,
    injuries,
    openThreads: memory.openThreads,
    nextMustContinueFrom: line || memory.nextMustContinueFrom,
    treatmentSummary: memory.treatmentSummary || ''
  };
}

function extractJson(raw: string): any {
  const text = (raw || '').trim();
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

const PLANNER_PROMPT = `You are the continuity manager for a manhwa recap series.

Read the chapter's panels in order and plan the story, not the artwork.
Do NOT write narration.

Rules:
- Only use events the panels actually show. Never invent a name, ability, motive or outcome.
- A character who appears in a later panel is not a new character.
- Track who is present, where they are, what is unresolved, and who is hurt.

Return strictly valid JSON:
{"beats":["..."],"memory":{"location":"...","present":["..."],"lastAction":"...","injuries":["..."],"openThreads":["..."],"nextMustContinueFrom":"..."}}

8 to 12 beats. Each beat is one sentence: who does what, and what changes.`;

export async function planChapterStory(
  chat: LLMChatFn,
  panels: MemoryPanel[],
  castBlock: string,
  _chapterPayoff: string
): Promise<{ beats: string[]; memory: StoryMemoryState }> {
  const fallback: StoryMemoryState = panels[0]
    ? {
        location: detectLocation(`${panels[0].visual} ${panels[0].ocr}`),
        present: uniqueStrings(panels[0].characters || [], 4),
        lastAction: '',
        injuries: [],
        openThreads: [],
        nextMustContinueFrom: ''
      }
    : emptyStoryMemory();

  if (panels.length === 0) return { beats: [], memory: fallback };

  // Keep the prompt bounded: every panel up to 60, then every other one.
  const step = panels.length > 60 ? Math.ceil(panels.length / 60) : 1;
  const sampled = panels.filter((_p, i) => i % step === 0).slice(0, 60);
  const panelBlock = sampled
    .map((p) => `#${p.index + 1}${p.characters?.length ? ` [${p.characters.join(', ')}]` : ''}: ${(p.visual || '').slice(0, 150)}${p.ocr ? ` | "${p.ocr.slice(0, 90)}"` : ''}`)
    .join('\n');

  const prompt = `CAST: ${castBlock || '(no cast confirmed)'}

PANELS:
${panelBlock}

Plan the chapter now. JSON only.`;

  try {
    const raw = await chat([
      { role: 'system', content: PLANNER_PROMPT },
      { role: 'user', content: prompt }
    ]);
    const parsed = extractJson(raw || '');
    // The fallback plan must scale with the chapter too: a 12-hour chapter
    // cannot be summarised in twelve beats. One per ~6 panels, floor of 12.
    const beatCap = Math.max(12, Math.ceil(panels.length / 6));
    const beats = Array.isArray(parsed?.beats)
      ? parsed.beats.filter((b: unknown): b is string => typeof b === 'string' && b.trim().length > 0).slice(0, beatCap)
      : [];
    const memory = parsed?.memory && typeof parsed.memory === 'object'
      ? {
          location: typeof parsed.memory.location === 'string' ? parsed.memory.location.slice(0, 80) : fallback.location,
          present: Array.isArray(parsed.memory.present) ? uniqueStrings(parsed.memory.present.map(String), 6) : fallback.present,
          lastAction: typeof parsed.memory.lastAction === 'string' ? parsed.memory.lastAction.slice(0, 160) : '',
          injuries: Array.isArray(parsed.memory.injuries) ? uniqueStrings(parsed.memory.injuries.map(String), 4) : [],
          openThreads: Array.isArray(parsed.memory.openThreads) ? uniqueStrings(parsed.memory.openThreads.map(String), 5) : [],
          nextMustContinueFrom: typeof parsed.memory.nextMustContinueFrom === 'string' ? parsed.memory.nextMustContinueFrom.slice(0, 160) : ''
        }
      : fallback;
    return { beats, memory };
  } catch (err: any) {
    console.warn('[StoryMemory] planner failed:', err?.message || err);
    return { beats: [], memory: fallback };
  }
}

const REFRESH_PROMPT = `You update a recap's story memory. You may only restate facts already present in the memory or the recent lines. Never add a new event, name or injury.

Return strictly valid JSON with the same keys: {"location":"","present":[],"lastAction":"","injuries":[],"openThreads":[],"nextMustContinueFrom":""}`;

/** One refresh at the middle of a long chapter; deterministic updates otherwise. */
export async function refreshStoryMemory(
  chat: LLMChatFn,
  memory: StoryMemoryState,
  recentLines: string[]
): Promise<StoryMemoryState> {
  if (recentLines.length === 0) return memory;
  try {
    const raw = await chat([
      { role: 'system', content: REFRESH_PROMPT },
      {
        role: 'user',
        content: `CURRENT MEMORY:\n${JSON.stringify(memory)}\n\nRECENT LINES:\n${recentLines.slice(-6).map((l) => `- ${l}`).join('\n')}`
      }
    ]);
    const parsed = extractJson(raw || '');
    if (!parsed || typeof parsed !== 'object') return memory;
    return {
      location: typeof parsed.location === 'string' && parsed.location ? parsed.location : memory.location,
      present: Array.isArray(parsed.present) ? uniqueStrings(parsed.present.map(String), 6) : memory.present,
      lastAction: typeof parsed.lastAction === 'string' && parsed.lastAction ? parsed.lastAction.slice(0, 160) : memory.lastAction,
      injuries: Array.isArray(parsed.injuries) ? uniqueStrings(parsed.injuries.map(String), 4) : memory.injuries,
      openThreads: Array.isArray(parsed.openThreads) ? uniqueStrings(parsed.openThreads.map(String), 5) : memory.openThreads,
      nextMustContinueFrom: typeof parsed.nextMustContinueFrom === 'string' && parsed.nextMustContinueFrom
        ? parsed.nextMustContinueFrom.slice(0, 160)
        : memory.nextMustContinueFrom,
      treatmentSummary: memory.treatmentSummary || ''
    };
  } catch {
    return memory;
  }
}
