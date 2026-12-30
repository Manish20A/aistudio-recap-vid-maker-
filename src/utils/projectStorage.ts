import { RecapProject } from '../types/recap';
import { saveProjectToIDB, loadProjectFromIDB } from './indexedDbStorage';
import { formatProjectIntegrityError, validateProjectIntegrity } from './projectIntegrity';

/** Default Channel Watermark text ("Branded text watermark in top corner"). */
export const DEFAULT_WATERMARK_TEXT = 'Manwah-Recap-Kun';
/** Legacy shipped default; migrated to DEFAULT_WATERMARK_TEXT on load. */
const LEGACY_WATERMARK_TEXT = 'MANGA RECAPS';

const STORAGE_KEY = 'manga_recap_studio_current_project';
// A second copy of the last non-empty project. Two full runs were lost when a
// reload found an empty IndexedDB, booted the default project, and autosaved
// that blank project over the only copy. This key is only written when a save
// would otherwise erase a chapter, and load() falls back to it.
const BACKUP_KEY = 'manga_recap_studio_project_backup';

export function createDefaultProject(): RecapProject {
  return {
    id: 'project-' + Date.now(),
    seriesTitle: '',
    chapterTitle: '',
    scenes: [],
    tone: 'auto',
    storyDensity: 0.86,
    targetMinutes: 9,
    narrationWpm: 160,
    settings: {
      voice: 'cloned_voice',
      voiceSpeed: 1.0,
      voicePitch: 0,
      bgmTheme: 'epic_action',
      bgmVolume: 0.25,
      sfxVolume: 0.6,
      duckingAmount: 0.22,
      backgroundBlur: 20,
      darkOverlayOpacity: 0.4,
      kenBurnsIntensity: 1.08,
      subtitlesEnabled: false, // default OFF per user instruction
      subtitleStyle: 'word-highlight',
      watermarkEnabled: false, // default OFF per user instruction
      watermarkText: DEFAULT_WATERMARK_TEXT,
      watermarkOpacity: 0.5,
      aspectRatio: '16:9',
      framingMode: 'fit-blur', // Default to discrete one-by-one scene display
      aiProvider: 'cloud',
      automation: {
        autoUploadEnabled: false, // default OFF
        autoGenerateThumbnail: false, // default OFF
        autoPublishPrivacy: 'unlisted', // default unlisted
        autoSelectBestTitle: false // default OFF
      }
    },
    updatedAt: Date.now()
  };
}

function stripHeavyFields(project: RecapProject): RecapProject {
  return {
    ...project,
    scenes: project.scenes.map(s => ({
      ...s,
      // Omit huge base64 strings from localStorage to strictly avoid 5MB
      // quota errors. IndexedDB keeps the real bytes; the stripped copy is
      // only a startup hint and must never overwrite the IDB project.
      imageUrl: s.imageUrl?.startsWith('data:') ? '' : s.imageUrl,
      uncleanedImageUrl: s.uncleanedImageUrl?.startsWith('data:') ? '' : s.uncleanedImageUrl,
      originalImageUrl: s.originalImageUrl?.startsWith('data:') ? '' : s.originalImageUrl,
      audioUrl: s.audioUrl?.startsWith('data:') ? '' : s.audioUrl
    })),
    // Trimmed panels keep their ids/order in the hint, never their bytes:
    // spreading the full pool here blew the 5MB localStorage quota.
    prunedPanels: project.prunedPanels?.map(s => ({
      ...s,
      imageUrl: s.imageUrl?.startsWith('data:') ? '' : s.imageUrl,
      uncleanedImageUrl: s.uncleanedImageUrl?.startsWith('data:') ? '' : s.uncleanedImageUrl,
      originalImageUrl: s.originalImageUrl?.startsWith('data:') ? '' : s.originalImageUrl,
      audioUrl: undefined
    })),
    updatedAt: Date.now()
  };
}

export function saveProjectToStorage(project: RecapProject): void {
  // An empty project is never an edit: it is what a failed hydration looks
  // like. Keep the previous chapter in the backup slot and leave storage alone
  // so a reload can still find the real work.
  if ((project.scenes?.length || 0) === 0) {
    try {
      const previous = localStorage.getItem(STORAGE_KEY);
      if (previous) {
        const parsed = JSON.parse(previous) as RecapProject;
        if ((parsed?.scenes?.length || 0) > 0) {
          localStorage.setItem(BACKUP_KEY, previous);
          return;
        }
      }
    } catch {}
  }

  // 1. Asynchronously persist complete high-resolution project with artwork & audio in IndexedDB
  saveProjectToIDB(project).catch(() => {});

  // 1b. Disk snapshot. The origin can be wiped by a renderer crash and the
  // error screen's reset button; the server copy survives both.
  queueProjectSnapshot(project);

  // 2. Persist lightweight metadata in localStorage without multi-megabyte base64 strings
  try {
    const lightweightProject = stripHeavyFields(project);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(lightweightProject));
    if ((project.scenes?.length || 0) > 0) localStorage.removeItem(BACKUP_KEY);
  } catch (e) {
    // Gracefully handle any quota error without logging repetitive errors
  }
}

/** Explicit "New Project": drop both copies instead of relying on a save. */
export function clearProjectStorage(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(BACKUP_KEY);
  } catch {}
}

let snapshotTimer: ReturnType<typeof setTimeout> | null = null;
let snapshotInFlight = false;
let snapshotPending: RecapProject | null = null;

/**
 * Posts the project to the server so the work survives a wiped origin. Debounced
 * because slicing 137 panels triggers a save per panel, and the snapshot carries
 * artwork.
 */
export function queueProjectSnapshot(project: RecapProject): void {
  snapshotPending = project;
  if (snapshotTimer || snapshotInFlight) return;
  snapshotTimer = setTimeout(() => {
    snapshotTimer = null;
    void flushProjectSnapshot();
  }, 4000);
}

async function flushProjectSnapshot(): Promise<void> {
  const project = snapshotPending;
  if (!project) return;
  snapshotPending = null;
  if ((project.scenes?.length || 0) === 0) return;
  snapshotInFlight = true;
  // Bounded request: a hung POST used to leave snapshotInFlight=true forever,
  // silently freezing the disk snapshot (the browser copy kept advancing while
  // the server/IDB fallback stayed minutes behind). Abort and retry instead.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  let delivered = false;
  try {
    const res = await fetch('/api/project-autosave', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project }),
      signal: controller.signal
    });
    delivered = res.ok;
  } catch {
    // Offline, aborted or a dev-server restart: the next save tries again.
  } finally {
    clearTimeout(timer);
    snapshotInFlight = false;
    if (!delivered && !snapshotPending) snapshotPending = project;
    if (snapshotPending) {
      // Retry soon (not instantly) after a failed/flaky delivery.
      if (snapshotTimer) {
        clearTimeout(snapshotTimer);
        snapshotTimer = null;
      }
      snapshotTimer = setTimeout(() => {
        snapshotTimer = null;
        void flushProjectSnapshot();
      }, delivered ? 100 : 3000);
    }
  }
}

/** Reads the disk snapshot when the browser has nothing usable left. */
export async function loadProjectSnapshot(): Promise<RecapProject | null> {
  try {
    // `no-store` plus a cache-busting query: the dev server answers with an
    // ETag, and a revalidated 304 would hand back the previous snapshot body.
    const res = await fetch(`/api/project-autosave?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json();
    const project = data?.project;
    if (!project || !Array.isArray(project.scenes) || project.scenes.length === 0) return null;
    return applyProjectMigrations(project);
  } catch {
    return null;
  }
}

/**
 * Non-destructive migrations for projects saved by earlier builds. Only
 * shipped default values are rewritten; anything the user customised stays.
 */
export function applyProjectMigrations<T extends RecapProject>(project: T): T {
  if (project?.settings) {
    // Older saves (and the shipped reference project) pin an Edge neural voice
    // like "en-US-ChristopherNeural". The studio only renders the cloned voice,
    // so anything else is coerced here instead of surfacing as a dead option.
    if (project.settings.voice !== 'cloned_voice') {
      project.settings.voice = 'cloned_voice';
    }
    // 30px/32px were the old backdrop defaults; they read as a heavy smear behind
    // the panel. Move them to the current 20px default unless the value was
    // deliberately set to something else.
    if (project.settings.backgroundBlur === 30 || project.settings.backgroundBlur === 32) {
      project.settings.backgroundBlur = 20;
    }
    // Channel Watermark: the old shipped default was 'MANGA RECAPS'. Projects
    // still on that default pick up the new channel name; custom names and the
    // on/off toggle are left exactly as the user saved them.
    if (project.settings.watermarkText === LEGACY_WATERMARK_TEXT) {
      project.settings.watermarkText = DEFAULT_WATERMARK_TEXT;
    }
  }
  return project;
}

export function loadProjectFromStorage(): RecapProject | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY) || localStorage.getItem(BACKUP_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as RecapProject;
    return applyProjectMigrations(parsed);
  } catch {
    return null;
  }
}

export { loadProjectFromIDB };

export function exportProjectToFile(project: RecapProject): void {
  const data = JSON.stringify(project, null, 2);
  const blob = new Blob([data], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const safeName = (project.seriesTitle || 'manga_recap').replace(/[^a-z0-9]/gi, '_').toLowerCase();
  a.download = `${safeName}_project.recap.json`;
  a.click();
  URL.revokeObjectURL(url);
}

export function importProjectFromFile(file: File): Promise<RecapProject> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(e.target?.result as string);
      } catch (err) {
        reject(new Error('Failed to parse JSON project file'));
        return;
      }
      // Refuse to load an empty / artwork-less / placeholder project: loading it
      // would silently replace a good timeline with a blank or fake one.
      const integrity = validateProjectIntegrity(parsed);
      if (!integrity.ok) {
        reject(new Error(formatProjectIntegrityError(integrity, 4)));
        return;
      }
      resolve(applyProjectMigrations(parsed as RecapProject));
    };
    reader.onerror = () => reject(new Error('Error reading file'));
    reader.readAsText(file);
  });
}
