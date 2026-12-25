/**
 * Project integrity gate — shared by the Agent Mode server (finalize, reopen,
 * session project) and the Studio client (Import Project, autosave load).
 *
 * A recap project is only viewable in the Studio when every scene still carries
 * its panel image and timing, and when the narration is actual story prose.
 * Template / placeholder text ("Leo S002 scene narration words filler here.")
 * is rejected everywhere so it can never be finalized or imported again.
 *
 * This module is dependency-free on purpose: it is imported by both the Node
 * server and the browser bundle.
 */

export type ProjectIntegrityIssueCode =
  | 'not_an_object'
  | 'no_scenes'
  | 'missing_scene_id'
  | 'duplicate_scene_id'
  | 'missing_image_url'
  | 'invalid_duration'
  | 'invalid_narration'
  | 'placeholder_narration'
  | 'chapter_marker_mismatch';

export interface ProjectIntegrityIssue {
  code: ProjectIntegrityIssueCode;
  detail: string;
  sceneIndex?: number;
  sceneId?: string;
}

export interface ProjectIntegrityReport {
  ok: boolean;
  errorCount: number;
  scenes: number;
  narrated: number;
  silent: number;
  placeholderCount: number;
  errors: ProjectIntegrityIssue[];
}

const PLACEHOLDER_PATTERNS: RegExp[] = [
  /\bscene\s+narration\b/i,
  /\bnarration\s+words?\b/i,
  /\bwords?\s+filler\b/i,
  /\bfiller\s+(?:here|text|words?)\b/i,
  /\bplaceholder\s+(?:text|here|line|narration)?\b/i,
  /\blorem\s+ipsum\b/i,
  /\binsert\s+(?:narration|text|line|script|story)\s+here\b/i,
  /\b(?:todo|tbd)\b/i,
  /\b(?:narration|recap)\s+(?:goes\s+)?here\b/i,
  /\bs\d{2,4}\s+narration\b/i,
  /^(?:leo|narration)\s+s\d{2,4}\b.*\bnarration\b/i,
  /^\s*xxx+\s*$/i
];

/**
 * True when a narration line is template / placeholder text instead of story
 * prose. Deliberately conservative so real recap lines are never caught.
 */
export function isPlaceholderNarration(text: unknown): boolean {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return false;
  if (PLACEHOLDER_PATTERNS.some((re) => re.test(raw))) return true;

  // "filler filler filler filler filler" — a line built from one repeated token.
  const tokens = raw.toLowerCase().match(/[a-z0-9']+/g) || [];
  if (tokens.length >= 5) {
    const unique = new Set(tokens);
    if (unique.size <= 2 && tokens.some((t) => t === 'filler' || t === 'placeholder' || t === 'words')) return true;
  }
  return false;
}

/** Narration entries that are allowed to be blank in a finished project. */
function sceneNarration(scene: any): string {
  return typeof scene?.narration === 'string' ? scene.narration.trim() : '';
}

/**
 * Validate the parts of a RecapProject the Studio needs in order to open and
 * play it. Returns grouped, human-readable errors (empty when the project is
 * safe to load).
 */
export function validateProjectIntegrity(raw: unknown): ProjectIntegrityReport {
  const errors: ProjectIntegrityIssue[] = [];
  const fail = (code: ProjectIntegrityIssueCode, detail: string, sceneIndex?: number, sceneId?: string) => {
    errors.push({ code, detail, ...(sceneIndex !== undefined ? { sceneIndex } : {}), ...(sceneId ? { sceneId } : {}) });
  };

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('not_an_object', 'Project file is not a JSON object.');
    return { ok: false, errorCount: 1, scenes: 0, narrated: 0, silent: 0, placeholderCount: 0, errors };
  }

  const project = raw as Record<string, any>;
  const scenes: unknown[] = Array.isArray(project.scenes) ? project.scenes : [];
  if (scenes.length === 0) {
    fail('no_scenes', 'Project has no scenes. It was probably built from an empty script or corrupt file.');
    return { ok: false, errorCount: 1, scenes: 0, narrated: 0, silent: 0, placeholderCount: 0, errors };
  }

  const seenIds = new Set<string>();
  let narrated = 0;
  let silent = 0;
  let placeholderCount = 0;
  const placeholderSamples: string[] = [];

  scenes.forEach((value, index) => {
    const scene = (value && typeof value === 'object' ? value : {}) as Record<string, any>;
    const id = typeof scene.id === 'string' ? scene.id.trim() : '';
    if (!id) {
      fail('missing_scene_id', `Scene #${index + 1} has no id.`, index);
    } else if (seenIds.has(id)) {
      fail('duplicate_scene_id', `Scene id "${id}" appears more than once.`, index, id);
    } else {
      seenIds.add(id);
    }

    const imageUrl = typeof scene.imageUrl === 'string' ? scene.imageUrl.trim() : '';
    if (!imageUrl) {
      fail('missing_image_url', `Scene #${index + 1}${id ? ` (${id})` : ''} has no panel image (imageUrl is empty).`, index, id);
    }

    const duration = Number(scene.duration);
    if (!Number.isFinite(duration) || duration <= 0) {
      fail('invalid_duration', `Scene #${index + 1}${id ? ` (${id})` : ''} has an invalid duration (${String(scene.duration)}).`, index, id);
    }

    if (scene.narration !== undefined && scene.narration !== null && typeof scene.narration !== 'string') {
      fail('invalid_narration', `Scene #${index + 1} narration is not text.`, index, id);
    }

    const narration = sceneNarration(scene);
    if (!narration) {
      silent++;
    } else if (isPlaceholderNarration(narration)) {
      placeholderCount++;
      if (placeholderSamples.length < 3) placeholderSamples.push(`#${index + 1}${id ? ` ${id}` : ''}: "${narration.slice(0, 90)}"`);
      fail('placeholder_narration', `Scene #${index + 1}${id ? ` (${id})` : ''} contains placeholder narration, not story text.`, index, id);
    } else {
      narrated++;
    }
  });

  if (placeholderCount > 0) {
    // The individual errors above already list every scene; keep count accurate.
  }

  const errorCount = errors.length;
  return { ok: errorCount === 0, errorCount, scenes: scenes.length, narrated, silent, placeholderCount, errors };
}

/** Compact one-line summary for CLI output and error banners. */
export function formatProjectIntegrityError(report: ProjectIntegrityReport, maxDetails = 3): string {
  const first = report.errors.slice(0, maxDetails).map((e) => e.detail);
  const more = report.errors.length > first.length ? ` (+${report.errors.length - first.length} more)` : '';
  return `Project failed integrity check (${report.errorCount} issue${report.errorCount === 1 ? '' : 's'}): ${first.join(' ')}${more}`;
}
