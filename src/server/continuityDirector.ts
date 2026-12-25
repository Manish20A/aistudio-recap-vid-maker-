/**
 * Continuity director.
 *
 * The planner reads a window of panels and returns a beat sheet. Each beat is
 * local: it knows what changes inside itself, not how it links to the beat
 * before or after. That is where a recap starts to read like a list of moments
 * ("he raises his arm", "the other boy falls") instead of a fight.
 *
 * This is a bounded, structured pass, not an agent. It sees the whole beat sheet
 * in windows, and for each beat it fills four pieces of state that the writer
 * needs and the planner cannot know alone:
 *
 *   action     - the physical action that opens the beat
 *   change     - the state before -> after
 *   intent     - what the actor is trying to do, when the panels show it
 *   transition - what changed between this beat and the one before it
 *
 * It also states the chapter's scene contract once (goal / obstacle / stake).
 *
 * It only ever adds or confirms state. It never rewrites a beat's event, never
 * invents a fact the beats do not contain, and if a window fails the plan is
 * used unchanged. The writer's task is what changes: it now writes the span of
 * a beat against a state that has been made explicit.
 */
import type { LLMChatFn } from './aiCharacterLearner.js';
import type { EditorBeat, EditorCastEntry, SceneContract } from './storyEditor.js';

export interface DirectedBeat {
  /** Zero-based position in the full beat list. */
  index: number;
  action?: string;
  change?: string;
  intent?: string;
  transition?: string;
}

export interface DirectorResult {
  sceneContract?: SceneContract;
  beats: DirectedBeat[];
}

export interface DirectChapterParams {
  beats: EditorBeat[];
  cast: EditorCastEntry[];
  location?: string;
  premise?: string;
  sceneContract?: SceneContract;
  tone?: string;
}

const DIRECTOR_SYSTEM_PROMPT = `You are the continuity director for a YouTube manhwa recap. You do not write narration. You read a beat sheet and make the state between beats explicit so a writer can tell one continuous story.

RULES:
- A beat is a change in scene state: goal -> obstacle -> decision -> consequence.
- For each beat, report the physical ACTION that opens it, taken from the beat's own event/dialogue. Leave it empty when the beat shows no action.
- CHANGE is the state across the beat: "X was true, now Y is true". One sentence.
- INTENT is what the actor is trying to do, only when the beat's evidence shows it. Leave it empty otherwise.
- TRANSITION is what changed between this beat and the beat before it. For the first beat, describe the opening state.
- Never invent an event, ability, name, motive, dialogue, emotion or outcome that the beats do not contain. Describe only actions supported by the beats' evidence.
- Keep the same person on the same beat. Do not move an action to a different character.
- Character names stay locked to the cast; never use placeholders such as "the figure", "the person", "the protagonist" or "the one in ...", and never merge or swap two people.
- A camera transition (zoom, pan, cut, angle change, repeated pose) is not a beat change. CHANGE is a story-state change, not a new angle.
- Write complete, grammatical sentences. No fragments, dangling clauses or unexplained "Then/And/So/When" openers.
- Compare each beat with the previous five: never repeat an action or emotional reaction; state only the new development.
- The scene contract is the spine: goal (what the lead wants), obstacle (what blocks it), stake (what failing costs). State it once, from the beats.

Return JSON only, no markdown:
{
  "sceneContract": {"goal": "", "obstacle": "", "stake": ""},
  "beats": [
    {"beat": 1, "action": "", "change": "", "intent": "", "transition": ""}
  ]
}`;

function parseJsonLoose(raw: string): any | null {
  if (!raw) return null;
  const text = raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(text);
  } catch {}
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(text.slice(first, last + 1));
    } catch {}
  }
  return null;
}

function cleanText(value: unknown, max = 220): string {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().slice(0, max)
    : '';
}

function normalizeSceneContract(raw: any): SceneContract | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const goal = cleanText(raw.goal, 180);
  const obstacle = cleanText(raw.obstacle, 180);
  const stake = cleanText(raw.stake, 180);
  if (!goal && !obstacle && !stake) return undefined;
  return {
    goal: goal || undefined,
    obstacle: obstacle || undefined,
    stake: stake || undefined
  };
}

function castBlock(cast: EditorCastEntry[]): string {
  if (cast.length === 0) return '(no confirmed cast)';
  return cast
    .map((entry) => `- ${entry.name || entry.epithet || 'unknown'}${entry.role === 'protagonist' ? ' (the lead)' : ''}`)
    .join('\n');
}

// A window is a bounded unit of work, not a chapter limit. A 12-hour chapter is
// directed in as many windows as it needs. The overlap gives the model the last
// two beats as context so the transition at a window seam is still real.
const WINDOW_BEATS = 24;
const WINDOW_OVERLAP = 2;

/**
 * Directs the whole beat sheet. Returns null when no window could be read, so
 * the caller keeps the planner's beats unchanged.
 */
export async function directChapter(
  chat: LLMChatFn,
  params: DirectChapterParams
): Promise<DirectorResult | null> {
  const { beats } = params;
  if (beats.length === 0) return null;

  const updates = new Map<number, DirectedBeat>();
  let sceneContract: SceneContract | undefined = params.sceneContract;

  const step = Math.max(1, WINDOW_BEATS - WINDOW_OVERLAP);
  for (let start = 0; start < beats.length; start += step) {
    const windowBeats = beats.slice(start, start + WINDOW_BEATS);
    if (windowBeats.length === 0) break;

    const previousBeats = start > 0 ? beats.slice(Math.max(0, start - 2), start) : [];
    const previousBlock = previousBeats.length > 0
      ? previousBeats.map((beat, i) => `BEAT ${start - previousBeats.length + i + 1}: ${beat.event}`).join('\n')
      : '(this is the opening)';

    const beatBlock = windowBeats.map((beat, i) => {
      const lines = [
        `BEAT ${start + i + 1}`,
        `  EVENT: ${beat.event}`
      ];
      if (beat.dialogue) lines.push(`  DIALOGUE: ${beat.dialogue}`);
      if (beat.why) lines.push(`  WHY: ${beat.why}`);
      return lines.join('\n');
    }).join('\n\n');

    const contract = sceneContract;
    const contractBlock = contract && (contract.goal || contract.obstacle || contract.stake)
      ? `SCENE CONTRACT SO FAR:
GOAL: ${contract.goal || 'unknown'}
OBSTACLE: ${contract.obstacle || 'unknown'}
STAKE: ${contract.stake || 'unknown'}`
      : '';

    const userPrompt = `PREMISE: ${params.premise || 'unknown'}
LOCATION: ${params.location || 'unknown'}
TONE: ${params.tone || 'auto'}
${contractBlock ? `\n${contractBlock}\n` : ''}
CAST:
${castBlock(params.cast)}

BEATS BEFORE THIS WINDOW:
${previousBlock}

BEAT SHEET:
${beatBlock}

Return one entry for every BEAT number above. Use the same BEAT number in "beat".`;

    let parsed: any = null;
    try {
      const raw = await chat([
        { role: 'system', content: DIRECTOR_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt }
      ]);
      parsed = parseJsonLoose(raw || '');
    } catch {
      parsed = null;
    }
    if (!parsed) continue;

    if (!sceneContract || (!sceneContract.goal && !sceneContract.obstacle && !sceneContract.stake)) {
      const incoming = normalizeSceneContract(parsed.sceneContract);
      if (incoming) sceneContract = incoming;
    }

    if (!Array.isArray(parsed.beats)) continue;
    for (const item of parsed.beats) {
      if (!item || typeof item !== 'object') continue;
      const beatNumber = Number(item.beat ?? item.index);
      if (!Number.isFinite(beatNumber)) continue;
      const index = Math.trunc(beatNumber) - 1;
      if (index < start || index >= start + windowBeats.length) continue;

      const action = cleanText(item.action, 180);
      const change = cleanText(item.change, 220);
      const intent = cleanText(item.intent, 180);
      const transition = cleanText(item.transition, 200);
      if (!action && !change && !intent && !transition) continue;

      updates.set(index, {
        index,
        action: action || undefined,
        change: change || undefined,
        intent: intent || undefined,
        transition: transition || undefined
      });
    }
  }

  if (updates.size === 0 && !sceneContract) return null;
  return {
    sceneContract,
    beats: [...updates.values()].sort((a, b) => a.index - b.index)
  };
}
