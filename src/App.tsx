import React, { useState, useEffect, useRef, useCallback, Suspense, lazy, Profiler } from 'react';
import { NavigationStepper, AppStep } from './components/NavigationStepper';
const Step1Upload = lazy(() => import('./components/steps/Step1Upload').then(m => ({ default: m.Step1Upload })));
const Step2ChapterSelect = lazy(() => import('./components/steps/Step2ChapterSelect').then(m => ({ default: m.Step2ChapterSelect })));
const Step3PanelSlicing = lazy(() => import('./components/steps/Step3PanelSlicing').then(m => ({ default: m.Step3PanelSlicing })));
const Step4Scripting = lazy(() => import('./components/steps/Step4Scripting').then(m => ({ default: m.Step4Scripting })));
const Step5Export = lazy(() => import('./components/steps/Step5Export').then(m => ({ default: m.Step5Export })));
import { GlobalSettingsDrawer } from './components/GlobalSettingsDrawer';
import { RecapProject, RecapScene, YouTubePackaging, CameraMotion, SceneTransition, SfxType, SceneLedgerItem, AutoPipelineState } from './types/recap';
import type { PageTextMap } from './types/recap';
import { 
  createDefaultProject, 
  clearProjectStorage,
  loadProjectSnapshot,
  queueProjectSnapshot,
  saveProjectToStorage, 
  loadProjectFromStorage, 
  loadProjectFromIDB,
  exportProjectToFile, 
  importProjectFromFile 
} from './utils/projectStorage';
import { 
  processAndSliceImages, 
  splitSceneAtPoint, 
  mergeConsecutiveScenes,
  isImageUrlFillerOrEmpty,
  autoSliceAllProjectStrips
} from './utils/panelSlicer';
import { cleanAndCropScenePanel, trimPanelMargins, trimBlankDialogueEdges } from './utils/speechBubbleCleaner';
import { persistBatchAsset, BUBBLE_BATCH_VERSION, isBubbleBatchDone } from './utils/batchAssets';
import { clearProjectFromIDB, saveProjectToIDB } from './utils/indexedDbStorage';
import { findNearDuplicatePanels } from './utils/panelDedupe';
import { 
  isScanlationCreditImage, 
  isScanlationOrPromoText, 
  autoPruneAndFormatScenes,
  sanitizeOcrText,
  sanitizeRecapNarration,
  removeWatermarkBand
} from './utils/scanlationCleaner';
import { createAllStoryboardComposites } from './utils/storyboardGrid';
import { buildPageTextRequests, fetchPageTextMaps, mergePageTextMaps, buildPageTextPayload, pageTextCoverageWarnings, pageTextMapsNeedRefresh, pageTextRequestUrls, setupTextFromOrphanLines } from './utils/pageTextMapClient';
import { isPrintedSetupMarker, printedSetupText } from './utils/printedSetup';
import { studioAudio } from './utils/audioSynthesizer';
import { detectSmartCameraMotion } from './utils/cameraMotionDetector';
import { upgradeLegacyTransitions, sceneNeedsTransitionUpgrade } from './utils/transitionDirector';
import { seedPronunciations } from './utils/pronunciation';
import { resilientFetch } from './utils/resilientFetch';
import { buildPackagingTimeline } from './utils/packaging';
import { discoverAndTrackCharacters } from './server/aiCharacterLearner.js';
import { renderReadyChunks, renderDebug, markStudioActivity } from './utils/videoRenderer';
import type { BackgroundRenderProgress } from './utils/videoRenderer';
import { CheckCircle2, Bell, Sparkles, MonitorOff } from 'lucide-react';
import { BlackScreenOverlay } from './components/BlackScreenOverlay';
import { ProgressTimerBadge } from './components/ProgressTimerBadge';

// Keys come from localStorage (user-entered in settings) or from environment variables.
// No credentials are embedded in source — set RECAP_OPENROUTER_KEY / RECAP_GEMINI_KEY / RECAP_NVIDIA_KEY in your shell.
const USER_OPENROUTER_KEY = (typeof process !== 'undefined' && process.env?.RECAP_OPENROUTER_KEY) || '';
const USER_GEMINI_KEY = (typeof process !== 'undefined' && process.env?.RECAP_GEMINI_KEY) || '';
const USER_NVIDIA_KEY = (typeof process !== 'undefined' && process.env?.RECAP_NVIDIA_KEY) || '';

/**
 * Stable series identity from the source URL slug.
 *
 * https://roliascan.com/read/bad-business/ch1-152532/ -> "bad-business"
 *
 * Every chapter of a series shares the slug; a new manhwa changes it. The page
 * title ("Manga Recap") is not an identity: using it merged every import into
 * one series and carried the wrong cast into the next manhwa.
 */
function seriesKeyFromUrl(value?: string): string {
  const raw = (value || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    // Images arrive through /api/proxy-image?url=<real source>. The route word
    // ("api") is never a series identity, so unwrap the real URL first. Without
    // this every proxied manhwa shared the key "api" and inherited the previous
    // series' cast and unresolved threads (Johnny's car key in a sword-saint
    // chapter).
    const embedded = parsed.searchParams.get('url');
    let source = parsed;
    if (embedded) {
      try {
        source = new URL(embedded);
      } catch {
        source = parsed;
      }
    }

    const routeWords = new Set([
      'api', 'proxy-image', 'storage', 'chapters', 'chapter', 'images', 'img',
      'uploads', 'static', 'content', 'read', 'series', 'manhwa', 'manga',
      'comic', 'comics', 'viewer', 'reader'
    ]);
    const parts = source.pathname
      .split('/')
      .filter(Boolean)
      .map((part) => part.toLowerCase());

    let slug = '';
    // Reader layout: /read/<slug>/chapter-1 or /series/<slug>/...
    const readIdx = parts.findIndex((part) =>
      ['read', 'series', 'manhwa', 'manga', 'comic', 'comics'].includes(part)
    );
    if (readIdx >= 0 && parts[readIdx + 1]) slug = parts[readIdx + 1];
    // Roliascan layout: /storage/chapters/manhwa_320636_1/0001.webp. The folder
    // is chapter-scoped, so strip the trailing chapter number to keep one key
    // for the whole series.
    if (!slug) {
      const chaptersIdx = parts.findIndex((part) => part === 'chapters');
      if (chaptersIdx >= 0 && parts[chaptersIdx + 1]) {
        slug = parts[chaptersIdx + 1].replace(/_\d+$/, '');
      }
    }
    if (!slug) slug = parts.find((part) => part && !routeWords.has(part)) || '';

    const key = (slug || '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    // These are route words, not series identities. Treating them as a slug
    // merged every import under one key and carried the wrong cast forward.
    if (!key || routeWords.has(key) || isGenericSeriesKey(key)) return '';
    return key;
  } catch {
    return '';
  }
}

const GENERIC_SERIES_KEYS = new Set([
  '', 'read', 'series', 'manga', 'manhwa', 'manga recap', 'recap', 'comic', 'comics',
  'chapter', 'ch', 'unknown', 'untitled', 'default project', 'project'
]);

function isGenericSeriesKey(value?: string): boolean {
  return GENERIC_SERIES_KEYS.has((value || '').toLowerCase().replace(/\s+/g, ' ').trim());
}

/**
 * Downsamples high-resolution panel images to lightweight 512px JPEGs (~30KB)
 * Prevents network timeouts, payload-too-large errors, and speeds up local vision models.
 */
async function downsampleImageForVision(imageUrl: string, maxDim = 512): Promise<string> {
  if (!imageUrl || !imageUrl.startsWith('data:image')) return imageUrl;
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const canvas = document.createElement('canvas');
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      const scale = Math.min(1.0, maxDim / Math.max(w, h));
      canvas.width = Math.max(32, Math.round(w * scale));
      canvas.height = Math.max(32, Math.round(h * scale));
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.8));
      } else {
        resolve(imageUrl);
      }
    };
    img.onerror = () => resolve(imageUrl);
    img.src = imageUrl;
  });
}

type DetectedSceneType =
  | 'intense'
  | 'emotional'
  | 'suspense'
  | 'comedy'
  | 'action'
  | 'dramatic'
  | 'normal';

/**
 * Pick a delivery style from the narration text. This only drives the prosody
 * hints forwarded to the TTS service (speed/pitch emphasis per scene) - the
 * actual voice and processing chain are fixed to the approved cloned voice.
 */
function detectSceneTypeFromNarration(narration: string): DetectedSceneType {
  const s = (narration || '').toLowerCase();
  if (s.includes('shock') || s.includes('surpris') || s.includes('realiz') || s.includes('reveal')) return 'suspense';
  if (s.includes('sad') || s.includes('tear') || s.includes('emotion')) return 'emotional';
  if (s.includes('fight') || s.includes('charge') || s.includes('attack') || s.includes('slash')) return 'action';
  if (s.includes('laugh') || s.includes('smiles')) return 'comedy';
  if (s.includes('intense') || s.includes('final') || s.includes('peak') || s.includes('climax')) return 'intense';
  if (s.includes('struggles') || s.includes('conflict') || s.includes('battle') || s.includes('dramatic')) return 'dramatic';
  return 'normal';
}

/** Audio produced for one scene by the cloned-voice server. */
interface SynthResult {
  sceneId: string;
  audioUrl: string;
  duration: number;
  wordTimings?: RecapScene['wordTimings'];
  voiceUsed?: string;
  /**
   * Fingerprint of the exact text that was rendered. Audio is valid only for the
   * words it was made from; editing a line must not reuse the old take.
   */
  narrationHash: string;
}

/** Small stable string hash — enough to tell "same line" from "edited line". */
function narrationHash(text?: string): string {
  const s = (text || '').replace(/\s+/g, ' ').trim();
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return `${h}:${s.length}`;
}

interface SynthOutcome {
  rendered: SynthResult[];
  failed: string[];
  fallback: string[];
  /** True when the run never really started (voice server offline, or died mid-run). */
  blocked: boolean;
  reason: string;
}

/** Per-image watchdog for the bubble-clean pass. */
const CLEAN_TIMEOUT_MS = 25_000;

/**
 * Resolves with `fallback` if the promise neither resolves nor rejects in time.
 * The clean pass has hung for hours on a non-settling promise; a timeout keeps
 * a single bad panel from taking the whole chapter with it.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, ms);
    promise
      .then((value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      });
  });
}

export default function App() {
  // Step Navigation: 1 (Upload) -> 2 (Chapters) -> 3 (Slice & Edit) -> 4 (Script & Voice) -> 5 (Export & YouTube)
  const [currentStep, setCurrentStep] = useState<AppStep>(() => {
    try {
      const savedStep = localStorage.getItem('recap_current_step');
      if (savedStep) {
        const parsed = parseInt(savedStep, 10);
        if (parsed >= 1 && parsed <= 5) return parsed as AppStep;
      }
    } catch {}
    return 1;
  });

  useEffect(() => {
    try {
      localStorage.setItem('recap_current_step', String(currentStep));
    } catch {}
  }, [currentStep]);

  // Main Project State: clean blank slate initially (no template dummy story)
  const [project, setProject] = useState<RecapProject>(() => {
    const saved = loadProjectFromStorage();
    if (saved && saved.scenes && saved.scenes.length > 0) {
      // Discard any legacy demo data
      const isLegacyDemo = saved.scenes.some(s => s.imageUrl?.includes('unsplash.com')) ||
                           saved.seriesTitle?.toLowerCase().includes('divine monarch') ||
                           saved.seriesTitle?.toLowerCase().includes('solo leveling');
      if (!isLegacyDemo) {
        return {
          ...saved,
          scenes: saved.scenes.map(s => ({ ...s, sfx: 'none' as const }))
        };
      }
    }
    return createDefaultProject();
  });

  // Handlers that start a long pipeline read the freshest project through this
  // ref: a reload boots from the stripped localStorage mirror and the artwork
  // only lands after IndexedDB / the disk snapshot is read.
  const projectRef = useRef(project);
  /** Trailing flush + timestamp for the rate-limited React publication in commitProject. */
  const projectPublishTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const projectLastPublishAtRef = useRef(0);
  /** Resolves once the IndexedDB / disk-snapshot restore has finished. */
  const hydrationPromiseRef = useRef<Promise<void>>(Promise.resolve());
  /** Guards the hydration wait so a double click cannot start two script runs. */
  const scriptStartInFlightRef = useRef(false);
  /** Guards the resumable bubble-clean batch against a double click. */
  const bubbleBatchRunningRef = useRef(false);
  /** Guards the one-click "Run Everything" pipeline against a double click. */
  const autoPipelineRunningRef = useRef(false);

  // Restore the saved project. Two copies exist: IndexedDB in the browser and
  // the crash-proof disk snapshot on the server (written on every commit). Both
  // are read and the one with MORE finished work wins — an async IndexedDB write
  // cut short by a reload/restart can lag dozens of voiced/blanked scenes behind
  // the disk copy, and adopting that stale copy used to make finished panels look
  // unvoiced again (and re-render them).
  const [projectHydrated, setProjectHydrated] = useState(false);
  useEffect(() => {
    const run = (async () => {
      try {
        const [idbProj, snapshot] = await Promise.all([
          loadProjectFromIDB().catch(() => null),
          loadProjectSnapshot().catch(() => null)
        ]);
        const usable = (p: RecapProject | null | undefined): p is RecapProject =>
          !!p && Array.isArray(p.scenes) && p.scenes.length > 0;
        // Completed work = voiced scenes + blanked panels. Higher is more progress;
        // ties fall back to the newer updatedAt, then to the IndexedDB copy.
        const progress = (p: RecapProject) => {
          let done = 0;
          for (const s of p.scenes) {
            if (s.audioUrl) done += 1;
            if (s.bubbleBatchVersion === BUBBLE_BATCH_VERSION) done += 1;
          }
          return {
            done,
            updatedAt: Number(p.updatedAt) || 0,
            artwork: p.scenes.filter((s) => !!s.imageUrl).length
          };
        };
        let localArtwork = 0;
        try {
          localArtwork = (loadProjectFromStorage()?.scenes || []).filter((s) => !!s.imageUrl).length;
        } catch {}

        let chosen: RecapProject | null = null;
        let fromDisk = false;
        let diskNeedsSync = false;
        if (usable(idbProj) && usable(snapshot)) {
          const a = progress(idbProj);
          const b = progress(snapshot);
          const diskMoreProgress =
            b.done > a.done || (b.done === a.done && b.updatedAt > a.updatedAt);
          // Never adopt a copy with no artwork when the other one has some and
          // the localStorage mirror is stripped (it can't substitute artwork).
          const idbHasNoArtwork = a.artwork === 0 && localArtwork === 0 && b.artwork > 0;
          if (diskMoreProgress || idbHasNoArtwork) {
            chosen = snapshot;
            fromDisk = true;
          } else {
            chosen = idbProj;
            // Browser copy is ahead (e.g. an earlier snapshot POST failed):
            // push it to the server snapshot so the crash copy catches up.
            diskNeedsSync = a.done > b.done || a.updatedAt > b.updatedAt;
          }
        } else if (usable(idbProj)) {
          const a = progress(idbProj);
          // Only adopt the IndexedDB copy when it actually holds artwork. The
          // localStorage mirror strips data URLs, so a stripped copy must never
          // overwrite scenes that still have their images.
          if (a.artwork > 0 || localArtwork === 0) chosen = idbProj;
        } else if (usable(snapshot)) {
          // Browser store is empty (renderer crash, error-screen reset, fresh
          // profile): the disk snapshot still holds artwork and script.
          chosen = snapshot;
          fromDisk = true;
        }

        if (chosen) {
          const hydrated: RecapProject = {
            ...chosen,
            scenes: chosen.scenes.map((s) => ({ ...s, sfx: 'none' as const }))
          };
          // Publish through the ref before the awaited promise resolves: React
          // state lands on a later render, so a handler waiting on hydration
          // would otherwise still read the stripped pre-hydration project.
          projectRef.current = hydrated;
          setProject(hydrated);
          if (hydrated.youtubePackaging) setPackaging(hydrated.youtubePackaging);
          const savedStep = localStorage.getItem('recap_current_step');
          if (!savedStep && hydrated.scenes.some((s) => s.narration)) {
            setCurrentStep(4);
          }
          if (fromDisk) {
            setStatusMessage('Restored the most complete saved chapter from the disk snapshot.');
            // Bring the browser copy up to date so the next load has the same state.
            saveProjectToIDB(hydrated).catch(() => {});
          } else if (diskNeedsSync) {
            queueProjectSnapshot(hydrated);
          }
        }
      } catch {
      } finally {
        // Release the autosave guard on every path. The old `return` above
        // skipped this line, so after a successful IndexedDB hydration the
        // guard stayed closed and no later change (page text, re-slicing, an
        // edit) was ever saved.
        setProjectHydrated(true);
      }
    })();
    hydrationPromiseRef.current = run;
  }, []);

  // Keep the ref in step with every state update so long async handlers see the
  // freshest project. While a throttled commit is waiting to be published the
  // ref is already ahead of state, so an older render must not clobber it.
  useEffect(() => {
    if (!projectPublishTimerRef.current) projectRef.current = project;
  }, [project]);

  // Multi-chapter queue
  const [detectedChapters, setDetectedChapters] = useState<{ title: string; url: string }[]>([]);
  const [rawScrapedImages, setRawScrapedImages] = useState<string[]>([]);

  // AI Provider Status
  const [aiProviderStatus, setAiProviderStatus] = useState<{
    gemini: boolean;
    nvidia: boolean;
    openrouter: boolean;
    checking: boolean;
  }>({ gemini: false, nvidia: false, openrouter: false, checking: true });

  // Check AI provider status
  useEffect(() => {
    const checkStatus = async () => {
      try {
        const res = await fetch('/api/ai-status');
        if (res.ok) {
          const data = await res.json();
          setAiProviderStatus({
            gemini: data.hasAvailable || data.providers?.some((p: any) => p.name === 'gemini' && p.healthy),
            nvidia: data.hasAvailable || data.providers?.some((p: any) => p.name === 'nvidia' && p.healthy),
            openrouter: data.hasAvailable || data.providers?.some((p: any) => p.name === 'openrouter' && p.healthy),
            checking: false
          });
        }
      } catch {
        // Silent fail - providers may just be unavailable
      }
    };
    checkStatus();
    const interval = setInterval(checkStatus, 30000); // Check every 30s
    return () => clearInterval(interval);
  }, []);

  // Processing & Status states
  const [isProcessing, setIsProcessing] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isGeneratingTTS, setIsGeneratingTTS] = useState(false);
  const [isGeneratingPackaging, setIsGeneratingPackaging] = useState(false);
  /** True only while the resumable "Blank All Speech Bubbles" batch is running. */
  const [isCleaningBubbles, setIsCleaningBubbles] = useState(false);
  /** True while the one-click "Run Everything" prep (blank + voice in parallel) is running. */
  const [isAutoPipelineRunning, setIsAutoPipelineRunning] = useState(false);
  /** Live progress of the background chunk renderer that overlaps prep. */
  const [bgRenderInfo, setBgRenderInfo] = useState<BackgroundRenderProgress | null>(null);
  const bgRenderInfoRef = useRef<BackgroundRenderProgress | null>(null);
  bgRenderInfoRef.current = bgRenderInfo;

  // Dynamic Progress Timer & Estimated Time Remaining
  const [processingTimer, setProcessingTimer] = useState<{
    startTime: number;
    current: number;
    total: number;
    taskName: string;
  } | null>(null);

  // Completion Toast Notification
  const [toastNotification, setToastNotification] = useState<{
    id: string;
    title: string;
    message: string;
    type: 'success' | 'info';
  } | null>(null);

  // Packaging & AI Settings. The generated packaging is persisted on the
  // project (`youtubePackaging`) so titles/description survive a reload and are
  // what gets uploaded to YouTube.
  const [packaging, setPackaging] = useState<YouTubePackaging | null>(() => project.youtubePackaging ?? null);
  const packagingRef = useRef<YouTubePackaging | null>(packaging);
  useEffect(() => {
    packagingRef.current = packaging;
  }, [packaging]);
  const [openRouterKey, setOpenRouterKey] = useState<string>(() => {
    return localStorage.getItem('recap_openrouter_key') || USER_OPENROUTER_KEY;
  });
  const [geminiKey, setGeminiKey] = useState<string>(() => {
    return localStorage.getItem('recap_gemini_key') || USER_GEMINI_KEY;
  });
  const [nvidiaKey, setNvidiaKey] = useState<string>(() => {
    return localStorage.getItem('recap_nvidia_key') || USER_NVIDIA_KEY;
  });
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  // Overnight "Black Screen" mode: a full-screen black overlay that keeps the
  // tab visible/awake so background rendering keeps running with the display
  // dark. Esc / double-click exits.
  const [isBlackScreen, setIsBlackScreen] = useState(false);
  const exitBlackScreen = useCallback(() => setIsBlackScreen(false), []);

  // Clear the progress timer when nothing is running. The visible elapsed/ETA
  // tick lives in <ProgressTimerBadge> itself: re-rendering the whole Studio
  // every 500 ms just to tick a clock starved the background render encoder.
  useEffect(() => {
    if (!isProcessing && !isGeneratingTTS && !isGeneratingPackaging) {
      setProcessingTimer(null);
    }
  }, [isProcessing, isGeneratingTTS, isGeneratingPackaging]);

  // Completion alert trigger (Audio Chime + Toast + Browser Notification)
  const triggerCompletionNotification = (title: string, message: string) => {
    try {
      studioAudio.playSuccessChime();
    } catch {}

    setToastNotification({
      id: String(Date.now()),
      title,
      message,
      type: 'success'
    });
    setTimeout(() => setToastNotification(null), 5000);

    if (typeof window !== 'undefined' && 'Notification' in window) {
      if (Notification.permission === 'granted') {
        new Notification(title, { body: message });
      } else if (Notification.permission === 'default') {
        Notification.requestPermission().then(perm => {
          if (perm === 'granted') {
            new Notification(title, { body: message });
          }
        }).catch(() => {});
      }
    }
  };

  // ---------------------------------------------------------------------------
  // Voice synthesis plumbing
  //
  // Every scene audio request funnels through `synthesizeScenes`, which runs a
  // 6-worker pool: each worker claims the next still-missing scene from a shared
  // counter and immediately moves on when its line finishes (the cloned-voice
  // server keeps one Kokoro inference at a time, but overlaps up to 2 ffmpeg
  // preset chains and all network/save tails). Two refs matter here:
  //   • projectRef        - freshest project inside long async loops
  //   • renderedVoiceRef  - audio that is done but not yet committed to state
  //                         (React state updates land later than the await)
  // ---------------------------------------------------------------------------
  const renderedVoiceRef = useRef<Map<string, SynthResult>>(new Map());
  const synthQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const ttsRunRef = useRef(0);
  const pageTextRunRef = useRef(false);
  /**
   * The in-flight page-text read. A second caller (vision import background run
   * vs. the script pass) awaits the same promise instead of getting a stale,
   * half-filled map back.
   */
  const pageTextPromiseRef = useRef<Promise<PageTextMap[]> | null>(null);

  const beginTts = () => {
    ttsRunRef.current += 1;
    setIsGeneratingTTS(true);
  };

  const endTts = (quiet = false) => {
    ttsRunRef.current = Math.max(0, ttsRunRef.current - 1);
    if (ttsRunRef.current === 0) {
      setIsGeneratingTTS(false);
      // A quiet run (Run Everything pipeline) lets the orchestrator own the
      // banner: the bubble pass may still be using it.
      if (!quiet) {
        setStatusMessage('');
        setProcessingTimer(null);
      }
    }
  };

  /**
   * Apply a mutation against the freshest project (projectRef) and publish it
   * to React state. The ref is updated synchronously on every call so parallel
   * batch loops (blanking + voicing) always build on each other's progress and
   * the background renderer sees finished panels immediately.
   *
   * React publication (and therefore the full Studio re-render + autosave) is
   * rate-limited to roughly once per PUBLISH_MIN_MS with a trailing flush:
   * during prep, panels finish several times per second and publishing each one
   * kept the main thread busy re-rendering Studio, starving the background
   * encoder's output callbacks. The final state is always published.
   */
  const PUBLISH_MIN_MS = 750;
  const commitProject = (mutator: (prev: RecapProject) => RecapProject): RecapProject => {
    const prev = projectRef.current;
    const next = mutator(prev);
    if (!next || next === prev) return prev;
    projectRef.current = next;
    const now = Date.now();
    const elapsed = now - projectLastPublishAtRef.current;
    if (elapsed >= PUBLISH_MIN_MS) {
      if (projectPublishTimerRef.current) {
        clearTimeout(projectPublishTimerRef.current);
        projectPublishTimerRef.current = null;
      }
      projectLastPublishAtRef.current = now;
      setProject(next);
    } else if (!projectPublishTimerRef.current) {
      projectPublishTimerRef.current = setTimeout(() => {
        projectPublishTimerRef.current = null;
        projectLastPublishAtRef.current = Date.now();
        setProject(projectRef.current);
      }, PUBLISH_MIN_MS - elapsed);
    }
    return next;
  };


  /**
   * Synthesize narration audio for scenes using the cloned voice.
   *
   * Runs behind a promise queue so that concurrent callers (the background
   * pass after scripting, "Voice All Panels", and the export gate) never
   * double-render the same line or fight over progress state. Inside one run a
   * small worker pool overlaps the voice server's ffmpeg / upload / save tail
   * of one line with the next line's inference (inference itself is still
   * serialised in the voice server, so RAM use does not grow).
   *
   * Returns the scenes rendered in this run, plus the ids that failed and any
   * that came back from the Edge fallback because the clone server was down.
   */
  const synthesizeScenes = async (
    options: {
      force?: boolean;
      sceneIds?: string[];
      label?: string;
      /** Explicit scene snapshot. Required when state has not committed yet. */
      scenes?: RecapScene[];
      /** Skip the global status/timer/error writes (Run Everything owns them). */
      quiet?: boolean;
      /** Called after each scene that finished rendering this run. */
      onSceneDone?: (sceneId: string, doneInRun: number, totalInRun: number) => void;
    } = {}
  ): Promise<SynthOutcome> => {
    const execute = async (): Promise<SynthOutcome> => {
      const { force = false, sceneIds, label = 'Voice synthesis', quiet = false, onSceneDone } = options;
      const scenes = options.scenes ?? projectRef.current.scenes;
      const settings = projectRef.current.settings;
      const pronunciations = projectRef.current.pronunciations;

      const targets = (sceneIds ?? scenes.map((s) => s.id))
        .map((id) => scenes.find((s) => s.id === id))
        .filter((s): s is RecapScene => !!s && !!(s.narration || '').trim())
        .filter((s) => {
          if (force) return true;
          // Only a scene that actually carries audio is skipped. A matching
          // in-memory pending render WITHOUT an audioUrl means its earlier
          // commit failed; re-requesting it is safe (the voice server answers
          // from cache in milliseconds) and lets it commit on this pass instead
          // of being skipped forever.
          return !s.audioUrl;
        });

      const rendered: SynthResult[] = [];
      const failed: string[] = [];
      const fallback: string[] = [];

      if (targets.length === 0) {
        return { rendered, failed, fallback, blocked: false, reason: '' };
      }

      const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

      // Two probes with a small gap: a single slow status reply while the host is
      // under memory pressure must not be mistaken for a dead voice server and
      // hard-stop a healthy run.
      const isVoiceServerOnline = async (): Promise<boolean> => {
        for (let probe = 0; probe < 2; probe++) {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 4000);
          try {
            const res = await fetch(`/api/local-tts/status?t=${Date.now()}`, {
              signal: controller.signal,
              cache: 'no-store'
            });
            const status = res.ok ? await res.json() : null;
            if (status?.online) return true;
          } catch {
            // try once more below
          } finally {
            clearTimeout(timeoutId);
          }
          if (probe === 0) await sleep(800);
        }
        return false;
      };

      // Hard gate: never start against a dead voice server. The old path silently
      // substituted Edge TTS and then the browser's own voice, so a broken server
      // looked like a working render until you heard it.
      if (!(await isVoiceServerOnline())) {
        const reason =
          'The cloned-voice server is offline on port 8880. Start it in a second terminal with "npm run tts:voice" (or run "npm run dev:local", which starts the studio and the voice server together), then generate again.';
        if (!quiet) setErrorMessage(reason);
        return { rendered, failed: targets.map((t) => t.id), fallback, blocked: true, reason };
      }

      if (!quiet) {
        setProcessingTimer({
          startTime: Date.now(),
          current: 0,
          total: targets.length,
          taskName: label
        });
      }

      // Lines in flight at once. The voice server holds a lock only around
      // model inference; the ffmpeg chain, HTTP and save tail run outside it.
      // 6 workers keep the inference lock fed even through slow lines / OOM
      // hiccups, while peak memory stays flat (still one inference at a time;
      // the queued requests just wait their turn in the server's lock queue).
      // They also cover for other chapters' slow tails. Lower it (1 = strict
      // one-line-at-a-time) if the queue wait ever feels too long.
      const concurrency = Math.max(1, Math.min(6, 6));

      // A single line can flake (transient 500 / host OOM, reset connection, a
      // lost upload response) while the server is healthy. Each scene therefore
      // gets 3 attempts, and whatever still failed is re-swept after the queue
      // has drained while the voice server keeps answering.
      const MAX_ATTEMPTS = 3;
      // A paused run should mean the voice server is really gone, not that a few
      // lines hit a transient host-memory spike. Only a server that is offline,
      // or one that stays online but finishes nothing at all for this long,
      // hard-stops the batch. Everything else is retried with a shared cooldown.
      const STALL_MS = 8 * 60 * 1000;
      const COOLDOWNS_MS = [0, 2000, 5000, 10000, 20000, 30000];

      let consecutiveFailures = 0;
      let cooldownLevel = 0;
      let cooldownUntil = 0;
      let lastProgressAt = Date.now();
      let completed = 0;
      let blockedReason = '';
      const failedTargets = new Map<string, RecapScene>();

      // Workers share a cooldown: when a burst of failures hits a still-healthy
      // server, everyone backs off together instead of hammering it.
      const waitForCooldown = async () => {
        while (!blockedReason) {
          const left = cooldownUntil - Date.now();
          if (left <= 0) return;
          await sleep(Math.min(left, 1000));
        }
      };

      const synthesizeOne = async (scene: RecapScene): Promise<SynthResult | null> => {
        const sceneText = (scene.narration || '').trim();
        const words = sceneText.split(/\s+/).filter(Boolean);
        const preview = words.slice(0, 7).join(' ');
        const n = targets.indexOf(scene);
        if (!quiet) {
          setStatusMessage(
            `${label}: scene ${n + 1} of ${targets.length} — “${preview}${words.length > 7 ? '…' : ''}”`
          );
        }

        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
          try {
            const controller = new AbortController();
            // Kokoro on CPU runs near realtime and the server adds the preset
            // chain + loudness pass on top, so a long line needs a real budget.
            // With 5 lines possibly queued ahead behind the inference lock
            // (~5 × 8s) plus this line's own render, keep generous headroom.
            const timeoutId = setTimeout(() => controller.abort(), 140000);
            try {
              const sceneType = detectSceneTypeFromNarration(sceneText);
              const res = await fetch('/api/generate-tts', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: controller.signal,
                body: JSON.stringify({
                  text: sceneText,
                  voice: settings.voice,
                  speed: settings.voiceSpeed,
                  pitch: settings.voicePitch,
                  sceneType,
                  pronunciations,
                  emphasis: sceneType === 'suspense' || sceneType === 'intense' ? 'strong' : 'moderate'
                })
              });

              if (!res.ok) {
                const detail = await res.json().catch(() => ({} as any));
                throw new Error(detail?.error || `HTTP ${res.status}`);
              }

              const data = await res.json();
              if (!data?.audioDataUri) throw new Error('No audio returned');

              // Persist the clip as a server file before committing anything:
              // the scene stores a durable URL (not a huge inline data URI) so
              // the finished voice survives a refresh and is skipped on resume.
              const persistedAudioUrl = await persistBatchAsset(
                projectRef.current.id || 'project',
                'audio',
                scene.id,
                data.audioDataUri
              );

              return {
                sceneId: scene.id,
                audioUrl: persistedAudioUrl,
                // The clip already ends with ~0.3s of silence from the voice
                // chain, so the extra gap is kept small: one breath between
                // shots. 0.2s on top keeps a 160 wpm read from dragging.
                duration: Math.max(2.5, (Number(data.duration) || 4.5) + 0.2),
                wordTimings: data.wordTimings,
                voiceUsed: data.voiceUsed,
                narrationHash: narrationHash(sceneText)
              };
            } finally {
              clearTimeout(timeoutId);
            }
          } catch (err: any) {
            if (attempt < MAX_ATTEMPTS - 1) {
              await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
            } else {
              console.warn(
                `[TTS] Scene ${n + 1} (${scene.id}) failed after ${MAX_ATTEMPTS} attempts:`,
                err?.message || err
              );
            }
          }
        }
        return null;
      };

      const runPool = async (queue: RecapScene[]) => {
        let nextIndex = 0;
        const worker = async () => {
          while (!blockedReason) {
            await waitForCooldown();
            if (blockedReason) return;
            const n = nextIndex++;
            if (n >= queue.length) return;
            const scene = queue[n];
            const result = await synthesizeOne(scene);

            if (!result) {
              failedTargets.set(scene.id, scene);
              consecutiveFailures += 1;
              if (consecutiveFailures >= 3 && !blockedReason) {
                const now = Date.now();
                const online = await isVoiceServerOnline();
                if (!online) {
                  blockedReason =
                    'Voice synthesis stopped: three scenes in a row failed and the cloned-voice server on port 8880 is not responding. Start it with "npm run tts:voice", then click Continue.';
                } else if (now - lastProgressAt >= STALL_MS) {
                  blockedReason =
                    'Voice synthesis stopped: the cloned-voice server on port 8880 is online but no scene has finished for over 8 minutes. Finished panels are saved — check the voice server, then click Continue.';
                } else {
                  // Healthy server, transient failure burst (e.g. host OOM while
                  // rendering): back off for everyone and keep going. No pause,
                  // no lost progress — each finished scene is committed already.
                  cooldownLevel = Math.min(cooldownLevel + 1, COOLDOWNS_MS.length - 1);
                  cooldownUntil = Date.now() + COOLDOWNS_MS[cooldownLevel];
                  consecutiveFailures = 0;
                }
              }
              continue;
            }

            consecutiveFailures = 0;
            cooldownLevel = 0;
            cooldownUntil = 0;
            lastProgressAt = Date.now();
            failedTargets.delete(scene.id);
            rendered.push(result);
            renderedVoiceRef.current.set(scene.id, result);

            // Commit per scene (through the synchronous ref) so every finished
            // clip is autosaved right away and a refresh resumes at the next one.
            // A bookkeeping/UI-callback error must never reject the worker: that
            // would reject Promise.all and abort the whole batch (every other
            // in-flight line would be dropped even though TTS already rendered
            // it). Treat it as a failed scene instead; the straggler sweep then
            // re-commits it from the voice server's cache.
            try {
              commitProject((prev) => {
                const scs = [...prev.scenes];
                const idx = scs.findIndex((s) => s.id === scene.id);
                if (idx >= 0) {
                  scs[idx] = {
                    ...scs[idx],
                    audioUrl: result.audioUrl,
                    duration: result.duration,
                    wordTimings: result.wordTimings
                  };
                }
                return { ...prev, scenes: scs, updatedAt: Date.now() };
              });
              onSceneDone?.(scene.id, rendered.length, targets.length);
            } catch (commitErr) {
              console.warn(
                `[TTS] Saving the finished line for scene ${scene.id} failed; it stays pending and will be retried:`,
                commitErr
              );
              // Do not leave the uncommitted render in the pending cache: a
              // later run would mistake it for finished audio and skip the
              // scene, even though the scene still has no audioUrl.
              renderedVoiceRef.current.delete(scene.id);
              const ri = rendered.findIndex((r) => r.sceneId === scene.id);
              if (ri >= 0) rendered.splice(ri, 1);
              failedTargets.set(scene.id, scene);
              continue;
            }

            completed += 1;
            if (!quiet) {
              try {
                setProcessingTimer((prev) =>
                  prev ? { ...prev, current: Math.min(completed, targets.length) } : null
                );
              } catch {}
            }
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(concurrency, queue.length) }, () => worker())
        );
      };

      await runPool(targets);

      // Straggler sweeps after the queue has drained: re-run every scene that
      // still has no audio, as long as the server keeps answering. A line that
      // already rendered on the server comes back from its cache in
      // milliseconds, so recovering a flaky panel is nearly free. We stop after
      // three sweeps that recover nothing (so one permanently broken line can
      // never loop forever) or when the server goes offline / stalls.
      let drySweeps = 0;
      while (!blockedReason && failedTargets.size > 0 && drySweeps < 3) {
        if (Date.now() - lastProgressAt >= STALL_MS) {
          if (!(await isVoiceServerOnline())) {
            blockedReason =
              'Voice synthesis stopped: the cloned-voice server on port 8880 is not responding. Start it with "npm run tts:voice", then click Continue.';
          } else {
            blockedReason =
              'Voice synthesis stopped: the cloned-voice server on port 8880 is online but no scene has finished for over 8 minutes. Finished panels are saved — check the voice server, then click Continue.';
          }
          break;
        }
        const before = failedTargets.size;
        await sleep(COOLDOWNS_MS[Math.min(drySweeps + 1, COOLDOWNS_MS.length - 1)]);
        consecutiveFailures = 0;
        cooldownLevel = 0;
        cooldownUntil = 0;
        await runPool([...failedTargets.values()]);
        if (blockedReason) break;
        if (failedTargets.size >= before) drySweeps += 1;
        else drySweeps = 0;
      }

      if (blockedReason) {
        // Anything that never finished is reported as failed so callers keep
        // the resume banner accurate.
        const renderedIds = new Set(rendered.map((r) => r.sceneId));
        targets.forEach((t) => {
          if (!renderedIds.has(t.id)) failedTargets.set(t.id, t);
        });
        if (!quiet) setErrorMessage(blockedReason);
      }

      failedTargets.forEach((_, id) => failed.push(id));
      return { rendered, failed, fallback, blocked: !!blockedReason, reason: blockedReason };
    };

    // Serialise runs. A rejected run must not poison the queue for the next one.
    const run = synthQueueRef.current.then(execute, execute);
    synthQueueRef.current = run.then(() => undefined, () => undefined);
    return run as ReturnType<typeof execute>;
  };

  /**
   * Render any narration audio that is still missing. Used by the export gate
   * and the "generate missing audio" action on the export screen.
   */
  const handleEnsureAudio = async () => {
    beginTts();
    try {
      const { failed, blocked } = await synthesizeScenes({ label: 'Generating narration audio' });
      if (blocked) return;
      if (failed.length > 0) {
        setErrorMessage(
          `Narration audio is still missing for ${failed.length} scene${failed.length === 1 ? '' : 's'}. ` +
          `Check that the cloned-voice server is running (npm run tts:voice, port 8880) and try again.`
        );
      } else {
        triggerCompletionNotification('Narration Audio Ready', 'Every narrated scene now has cloned-voice audio.');
      }
    } finally {
      endTts();
    }
  };

  // Auto-save project whenever it changes. Skipped until IndexedDB hydration
  // finishes, otherwise the stripped localStorage copy is written over the
  // full copy and every panel image is lost.
  useEffect(() => {
    if (!projectHydrated) return;
    markStudioActivity('persist', true);
    try {
      saveProjectToStorage(project);
    } finally {
      markStudioActivity('persist', false);
    }
  }, [project, projectHydrated]);

  // Background incremental rendering. While Run Everything is in its prep
  // stage (blanking bubbles + voicing panels), every content-keyed chunk whose
  // scenes are already prepared (blanked panel + final voice clip, plus the
  // next chunk's first scene for the transition tail) is rendered on the GPU
  // and stored on the Studio server as soon as it becomes ready — so the long
  // render overlaps prep instead of starting only after it. Chunks are keyed
  // by their own content, so a refresh keeps every finished chunk and this
  // loop simply continues with the next missing ready one. It never finalizes;
  // the normal export joins the chunks once the whole timeline is ready.
  const bgRenderStage = project.autoPipeline?.stage;
  const bgRenderProjectId = project.id;
  useEffect(() => {
    if (!projectHydrated || bgRenderStage !== 'prep') return;
    const live = projectRef.current;
    if (!live || !Array.isArray(live.scenes) || live.scenes.length === 0) return;
    let cancelled = false;
    let restartTimer: ReturnType<typeof setTimeout> | null = null;
    setBgRenderInfo(null);
    // The loop is supposed to run until cancelled; if it ever settles early
    // (unexpected error), restart it instead of silently leaving rendering off.
    const start = () => {
      if (cancelled) return;
      renderReadyChunks(() => projectRef.current, 30, {
        isCancelled: () => cancelled,
        onProgress: (info) => {
          if (!cancelled) setBgRenderInfo(info);
        }
      })
        .catch(() => {
          // Background rendering is best-effort: the export at the render stage
          // renders anything that is still missing.
        })
        .finally(() => {
          if (cancelled) return;
          restartTimer = setTimeout(start, 5000);
        });
    };
    start();
    return () => {
      cancelled = true;
      if (restartTimer) clearTimeout(restartTimer);
      setBgRenderInfo(null);
    };
  }, [projectHydrated, bgRenderStage, bgRenderProjectId]);

  const handleUpdateOpenRouterKey = (key: string) => {
    setOpenRouterKey(key);
    localStorage.setItem('recap_openrouter_key', key);
  };

  const handleUpdateGeminiKey = (key: string) => {
    setGeminiKey(key);
    localStorage.setItem('recap_gemini_key', key);
  };

  const handleUpdateNvidiaKey = (key: string) => {
    setNvidiaKey(key);
    localStorage.setItem('recap_nvidia_key', key);
  };

  // Compute maximum step the user can jump to based on pipeline progress
  const getMaxAccessibleStep = (): AppStep => {
    if (project.scenes.length > 0 && project.scenes.some(s => s.narration)) return 5;
    if (project.scenes.length > 0) return 4;
    if (detectedChapters.length > 0) return 2;
    return 1;
  };

  /**
   * STEP 1 -> STEP 2: Scrapes initial URL to discover chapters & artwork
   */
  const handleProcessUrl = async (url: string) => {
    setIsProcessing(true);
    setErrorMessage(null);
    setStatusMessage('Connecting to manga source and analyzing chapters...');

    try {
      const scrapeRes = await fetch('/api/scrape', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url })
      });

      const rawText = await scrapeRes.text();
      let scraped: any;
      try {
        scraped = JSON.parse(rawText);
      } catch {
        throw new Error('Could not parse response from server. Check that the server is running and try again.');
      }

      if (!scrapeRes.ok) {
        const code = (scraped as any)?.code;
        let friendlyMsg = scraped.error || 'Failed to extract content from link';
        if (code === 'CLOUDFLARE_BLOCK') {
          friendlyMsg = 'Cloudflare protection detected. Upload chapter images directly instead.';
        } else if (code === 'BOT_PROTECTION') {
          friendlyMsg = 'Site blocks automated access. Try uploading chapter images directly.';
        } else if (code === 'NO_IMAGES_EXTRACTED') {
          friendlyMsg = 'No chapter images found. Try a different manga source or upload images manually.';
        }
        throw new Error(friendlyMsg);
      }

      const sTitle = scraped.seriesTitle || 'Manga Recap';
      const cTitle = scraped.chapterTitle || 'Chapter 1';

      setProject(prev => ({
        ...prev,
        seriesTitle: sTitle,
        chapterTitle: cTitle,
        sourceUrl: url
      }));

      // Cache raw scraped images if available
      if (scraped.imageUrls && scraped.imageUrls.length > 0) {
        setRawScrapedImages(scraped.imageUrls);
      }

      // Always route to Step 2 so the user is asked whether to Auto-Generate or Manual Edit
      if (scraped.allChapters && scraped.allChapters.length > 0) {
        setDetectedChapters(scraped.allChapters);
        setCurrentStep(2);
      } else if (scraped.imageUrls && scraped.imageUrls.length > 0) {
        setDetectedChapters([{ title: cTitle, url }]);
        setCurrentStep(2);
      } else {
        throw new Error('No chapter images could be extracted from this page. Try another link or upload image files directly.');
      }
    } catch (err: any) {
      console.error('Scraping Error:', err);
      setErrorMessage(err?.message || 'Unable to extract chapters from this link.');
    } finally {
      setIsProcessing(false);
      setStatusMessage('');
    }
  };

  /**
   * Failsafe: Batch direct upload of local images or unzipped comic panels
   */
  const handleBatchUploadFiles = async (files: File[]) => {
    setIsProcessing(true);
    setStatusMessage(`Loading ${files.length} comic panels...`);

    try {
      const dataUrls: string[] = [];
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const dataUrl = await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = (e) => resolve(e.target?.result as string);
          reader.readAsDataURL(f);
        });
        dataUrls.push(dataUrl);
      }

      const inferredTitle = files[0].name.replace(/\.[^/.]+$/, '').replace(/[-_]/g, ' ');
      setProject(prev => ({
        ...prev,
        seriesTitle: inferredTitle,
        chapterTitle: 'Uploaded Chapter'
      }));

      await executeSlicing(dataUrls, inferredTitle, 'Uploaded Chapter');
    } catch (e: any) {
      setErrorMessage(`Upload error: ${e.message}`);
    } finally {
      setIsProcessing(false);
      setStatusMessage('');
    }
  };

  /**
   * AI Agent Mode -> Step 4: opens a finalized agent session's validated project.
   * Panel images stay on the session routes (/api/agent/sessions/<id>/panels/…)
   * so the project JSON is tiny; autosave persists it like any other project.
   */
  const handleLoadAgentProject = async (sessionId: string): Promise<boolean> => {
    setErrorMessage(null);
    try {
      const res = await fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}/project`, {
        cache: 'no-store'
      });
      const raw = await res.text();
      let data: any = null;
      try {
        data = raw ? JSON.parse(raw) : null;
      } catch {
        data = null;
      }
      if (!res.ok) {
        if (data?.error === 'not_finalized') {
          throw new Error(
            'That agent session is not finalized yet. Have the agent validate and finalize it, then press Load in Studio.'
          );
        }
        if (data?.error === 'session_not_found') {
          throw new Error('That agent session no longer exists on disk.');
        }
        throw new Error(data?.message || data?.error || `Could not load the agent project (HTTP ${res.status}).`);
      }
      if (!data || !Array.isArray(data.scenes) || data.scenes.length === 0) {
        throw new Error('The finalized agent project has no scenes to load.');
      }

      // Let startup hydration finish first so a late IndexedDB restore cannot
      // overwrite the project we publish below.
      await hydrationPromiseRef.current;

      const loaded: RecapProject = {
        ...data,
        seriesTitle: data.seriesTitle || 'Manga Recap',
        chapterTitle: data.chapterTitle || 'Chapter 1',
        settings: { ...createDefaultProject().settings, ...(data.settings || {}) },
        scenes: data.scenes.map((s: RecapScene) => ({ ...s, sfx: s.sfx || 'none' })),
        updatedAt: Date.now()
      };

      projectRef.current = loaded;
      setProject(loaded);
      setDetectedChapters([]);
      setRawScrapedImages([]);
      setCurrentStep(4);
      return true;
    } catch (err: any) {
      setErrorMessage(err?.message || 'Could not load the agent project.');
      return false;
    }
  };

  /**
   * STEP 2 -> STEP 3 (or STEP 4 directly if autoGenerateScript is true): Multi-chapter selection confirmed
   */
  const handleConfirmChapters = async (selectedUrls: string[], autoGenerateScript: boolean = false) => {
    setIsProcessing(true);
    setErrorMessage(null);
    setStatusMessage(`Retrieving artwork across ${selectedUrls.length} chapters...`);

    try {
      const allImageUrls: string[] = [];
      let finalSeriesTitle = project.seriesTitle || 'Manga Recap';

      // Fast-path: If user only selected 1 chapter and we already scraped images for it in Step 1
      const isCachedInitialChapter = selectedUrls.length === 1 && (
        selectedUrls[0] === project.sourceUrl || 
        (detectedChapters.length === 1 && detectedChapters[0].url === selectedUrls[0])
      );
      if (isCachedInitialChapter && rawScrapedImages.length > 0) {
        allImageUrls.push(...rawScrapedImages);
      } else {
        for (let i = 0; i < selectedUrls.length; i++) {
          setStatusMessage(`Scraping chapter ${i + 1} of ${selectedUrls.length}...`);
          try {
            const res = await fetch('/api/scrape', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ url: selectedUrls[i] })
            });
            if (res.ok) {
              const data = await res.json();
              if (data.seriesTitle) finalSeriesTitle = data.seriesTitle;
              if (data.imageUrls && data.imageUrls.length > 0) {
                allImageUrls.push(...data.imageUrls);
              }
            }
          } catch (fetchErr) {
            console.warn(`Scrape error on chapter ${i + 1}:`, fetchErr);
          }
        }
      }

      // If network scrape didn't return images, check if rawScrapedImages can be used
      if (allImageUrls.length === 0 && rawScrapedImages.length > 0) {
        allImageUrls.push(...rawScrapedImages);
      }

      if (allImageUrls.length === 0) {
        throw new Error('No artwork images could be retrieved from the selected chapter(s).');
      }

      await executeSlicing(
        allImageUrls,
        finalSeriesTitle,
        selectedUrls.length > 1 ? `${selectedUrls.length} Chapters Merged` : project.chapterTitle,
        autoGenerateScript
      );
    } catch (e: any) {
      console.error('Chapter confirmation error:', e);
      setErrorMessage(`Could not proceed to slicing: ${e.message}`);
    } finally {
      setIsProcessing(false);
      setStatusMessage('');
    }
  };

  /**
   * Panel Slicing Execution:
   * Analyzes raw chapter screens with AI Vision BEFORE slicing, then slices vertical strips into panels
   */
  const executeSlicing = async (imageUrls: string[], seriesTitle: string, chapterTitle: string, autoGenerateScript: boolean = false) => {
    // 1. AI Pre-Slicing Analysis: Evaluate all screens across the chapter
    setStatusMessage('AI Pre-Slicing: Analyzing all chapter screens, character roster & story arc...');
    let detectedArc: any = project.chapterStoryArc || null;
    try {
      const pagesPayload = imageUrls.map((url, idx) => ({ index: idx, imageUrl: url }));
      const arcRes = await resilientFetch('/api/analyze-chapter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pages: pagesPayload,
          seriesTitle: seriesTitle || project.seriesTitle,
          openRouterKey,
          geminiKey
        })
      }, { onStatus: (message) => setStatusMessage(message) });
      if (arcRes.ok) {
        detectedArc = await arcRes.json();
      }
    } catch (arcErr) {
      console.warn('Pre-slicing chapter analysis warning:', arcErr);
    }

    // 2. Panel Slicing Execution
    const sliceStartTime = Date.now();
    setProcessingTimer({ startTime: sliceStartTime, current: 0, total: imageUrls.length, taskName: 'Slicing Panels' });
    setStatusMessage('Slicing comic panels and preparing visual canvas...');
    
    let sliced;
    try {
      sliced = await processAndSliceImages(imageUrls, (cur, tot, msg) => {
        setProcessingTimer(prev => prev ? { ...prev, current: cur, total: tot } : { startTime: sliceStartTime, current: cur, total: tot, taskName: 'Slicing Panels' });
        setStatusMessage(msg);
      });
    } catch (err) {
      console.warn('Panel slicing process warning:', err);
    }

    const rawPanels = (sliced && sliced.panels && sliced.panels.length > 0)
      ? sliced.panels
      : imageUrls.map((url, idx) => ({
          id: 'panel-' + idx + '-' + Math.random().toString(36).substring(2, 7),
          originalUrl: url,
          proxiedUrl: url,
          width: 1080,
          height: 1920,
          aspectRatio: 9 / 16,
          isVerticalStrip: true
        }));

    // Wide frames are kept. The old gate deleted any panel at/about the
    // operator's 2.38:1 reference before it could reach the story; the slicer
    // now keeps such a source as one panel and records an `aspectWarning`, and
    // the renderer crops it like any other frame.

    // 3. Automated Curation: Automatically purge scanlation promo slides and empty void fillers
    setStatusMessage('Auto-curating panels: Purging promo slides and empty void fillers...');
    const candidatePanels = [];
    const nonCreditPanels = rawPanels.filter(p => !isScanlationCreditImage(p.proxiedUrl || p.originalUrl));
    
    // Concurrently verify void/empty panels in fast batches
    const CHECK_BATCH = 8;
    for (let i = 0; i < nonCreditPanels.length; i += CHECK_BATCH) {
      const chunk = nonCreditPanels.slice(i, i + CHECK_BATCH);
      const results = await Promise.all(chunk.map(async p => {
        try {
          const isVoid = await isImageUrlFillerOrEmpty(p.proxiedUrl || p.originalUrl);
          return isVoid ? null : p;
        } catch {
          return p;
        }
      }));
      for (const res of results) {
        if (res) candidatePanels.push(res);
      }
    }
    const filteredPanels = candidatePanels.length > 0 ? candidatePanels : rawPanels;

    // 4. Automated Trimming & Margin Curation in concurrent chunks
    setStatusMessage(`Trimming margins for ${filteredPanels.length} panels...`);
    const initialScenes: RecapScene[] = [];
    const CLEAN_BATCH = 8;

    for (let i = 0; i < filteredPanels.length; i += CLEAN_BATCH) {
      const chunk = filteredPanels.slice(i, i + CLEAN_BATCH);
      const chunkResults = await Promise.all(chunk.map(async (panel, offset) => {
        const idx = i + offset;
        const original = panel.originalUrl || panel.proxiedUrl;
        let finalUrl = panel.proxiedUrl;

        try {
          finalUrl = await trimPanelMargins(panel.proxiedUrl);
        } catch {
          finalUrl = panel.proxiedUrl;
        }

        const panelCount = filteredPanels.length;
        // Arc panel summaries are indexed against whatever images the analysis
        // was shown. When the count does not match the real slices, the text
        // belongs to a different panel, so it is not attached (it was painting
        // hallway dialogue onto title cards).
        const summariesUsable =
          Array.isArray(detectedArc?.panelSummaries) &&
          detectedArc.panelSummaries.length === panelCount;
        const summary = summariesUsable
          ? detectedArc.panelSummaries.find((s: any) => s.panelIndex === idx)
          : undefined;
        return {
          id: 'scene-' + idx + '-' + Math.random().toString(36).substring(2, 6),
          panelId: panel.id,
          panelIndex: idx,
          sourceIndex: idx,
          imageUrl: finalUrl,
          originalImageUrl: finalUrl,
          uncleanedImageUrl: finalUrl,
          fullStripSourceUrl: original,
          sourcePageUrl: panel.sourcePageUrl || original,
          sourcePageUrls: panel.sourcePageUrls || (original ? [original] : undefined),
          sourcePageOffsets: panel.sourcePageOffsets,
          sliceTop: panel.sliceTop,
          sliceBottom: panel.sliceBottom,
          width: panel.width,
          height: panel.height,
          aspectRatio: panel.aspectRatio,
          isSpeechBubbleCleaned: false,
          isMarginsTrimmed: true,
          narration: '', // will be generated in Step 4 matching this specific scene
          duration: 4.5,
          cameraMotion: 'zoom-in' as const,
          // `auto` resolves to a beat-aware, anti-repetition move at draw time.
          transition: 'auto' as const,
          sfx: 'none' as const,
          ocrText: summary?.ocrText || '',
          visualDescription: summary?.visualDescription || '',
          charactersPresent: summary?.characters || [],
          inkRatio: panel.inkRatio,
          isNearBlank: panel.isNearBlank,
          artDensity: panel.artDensity,
          blankHoleRatio: panel.blankHoleRatio,
          colorBins: panel.colorBins,
          qualityVerdict: panel.qualityVerdict,
          qualityReason: panel.qualityReason,
          bubbleOnly: panel.bubbleOnly,
          aspectWarning: panel.aspectWarning
        };
      }));

      initialScenes.push(...chunkResults);
    }

    const nextSeriesTitle = detectedArc?.seriesTitle || seriesTitle || project.seriesTitle;
    // Memory is per series, not per project. Importing chapter 2 of the same
    // manhwa keeps the locked cast; importing a different manhwa starts clean.
    // The key comes from the source URL slug ("bad-business"), not the page
    // title: every chapter of a series lives under the same slug, and a new
    // manhwa always changes it.
    const normalizeSeries = (value?: string) =>
      (value || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const rawSeriesKey = seriesKeyFromUrl(project.sourceUrl) || normalizeSeries(nextSeriesTitle);
    // A generic title is not an identity. Without a real slug the import starts
    // fresh rather than inheriting an unrelated series' cast.
    const nextSeriesKey = isGenericSeriesKey(rawSeriesKey) ? '' : rawSeriesKey;
    const sameSeries = !!project.characterRegistry && !!nextSeriesKey && (
      project.seriesKey === nextSeriesKey ||
      (!project.seriesKey && normalizeSeries(project.seriesTitle) === normalizeSeries(nextSeriesTitle))
    );

    setProject(prev => ({
      ...prev,
      seriesTitle: nextSeriesTitle,
      chapterTitle: chapterTitle || prev.chapterTitle,
      chapterStoryArc: detectedArc || prev.chapterStoryArc,
      scenes: initialScenes,
      // A new import is a new panel pool. Keeping the previous chapter's trimmed
      // panels would splice them back into this video on the next script pass.
      prunedPanels: [],
      removedPanelIds: [],
      slicedPanelCount: filteredPanels.length,
      // Page text is chapter-scoped: a new import must never inherit the last
      // chapter's page map, even when the series memory is kept.
      pageTextMaps: [],
      pageTextGeneratedAt: undefined,
      seriesKey: sameSeries ? (prev.seriesKey || nextSeriesKey) : nextSeriesKey,
      characterRegistry: sameSeries ? prev.characterRegistry : undefined,
      storyMemory: sameSeries ? prev.storyMemory : undefined,
      characterBible: sameSeries ? prev.characterBible : undefined,
      characterReferenceReport: sameSeries ? prev.characterReferenceReport : undefined,
      settings: {
        ...prev.settings,
        framingMode: prev.settings?.framingMode || 'fit-blur'
      },
      updatedAt: Date.now()
    }));

    if (autoGenerateScript) {
      await handleProceedToScripting(initialScenes);
    } else {
      const sliceDuration = ((Date.now() - sliceStartTime) / 1000).toFixed(1);
      triggerCompletionNotification(
        'Slicing & Import Done',
        `Successfully sliced ${initialScenes.length} scenes in ${sliceDuration}s.`
      );
      // Transition directly to Step 3 (Panel Slicing & Scene Editing)
      setCurrentStep(3);
      // Immediately start background vision scan so speech & actions are loaded while user reviews
      setTimeout(() => {
        handleExtractScenesVision(initialScenes);
      }, 100);
    }
  };

  /**
   * Re-analyzes chapter screens on demand
   */
  const handleReanalyzeChapterArc = async () => {
    const rawImages = rawScrapedImages.length > 0
      ? rawScrapedImages
      : project.scenes.map(s => s.fullStripSourceUrl || s.imageUrl);

    if (rawImages.length === 0) return;

    setIsProcessing(true);
    setStatusMessage('Re-analyzing chapter screens & characters with AI Vision...');
    try {
      const pagesPayload = rawImages.map((url, idx) => ({ index: idx, imageUrl: url }));
      const arcRes = await resilientFetch('/api/analyze-chapter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pages: pagesPayload,
          seriesTitle: project.seriesTitle,
          openRouterKey,
          geminiKey
        })
      }, { onStatus: (message) => setStatusMessage(message) });
      const response = await arcRes.json();
      if (arcRes.ok) {
        setProject(prev => ({
          ...prev,
          chapterStoryArc: response,
          seriesTitle: response.seriesTitle || prev.seriesTitle
        }));
      } else {
        let msg = response.error || 'Chapter analysis failed.';
        if (response.code === 'ANALYSIS_ERROR' && !response.hasProvider) {
          msg += ' All AI providers may be exhausted. Add Gemini/OpenRouter keys in Settings.';
        }
        setErrorMessage(msg);
      }
    } catch (e: any) {
      setErrorMessage(`Chapter analysis error: ${e.message}. Check AI provider settings if all fail.`);
    } finally {
      setIsProcessing(false);
      setStatusMessage('');
    }
  };

  /**
   * Builds the page-level text sidecar after vision/OCR.
   *
   * The crop OCR above only sees what survived slicing. This reads each full
   * page once, assigns printed lines to the crop that contains them, and keeps
   * lines that fell outside every crop as orphan context. It is intentionally
   * fire-and-forget: the first cold run reads 19 tall pages and must not block
   * the rest of the studio.
   */
  const refreshPageTextMaps = async (
    scenes: RecapScene[],
    force = false,
    options?: { silent?: boolean }
  ): Promise<PageTextMap[]> => {
    // Join the read already in flight rather than returning its half-built
    // result. The old early return is exactly how the script pass started with
    // zero page text while the cold read was still running.
    if (pageTextPromiseRef.current) return pageTextPromiseRef.current;
    const requests = buildPageTextRequests(scenes);
    if (!requests.length) return projectRef.current.pageTextMaps || [];

    pageTextRunRef.current = true;
    const runChapter = projectRef.current.chapterTitle;
    const runSeries = projectRef.current.seriesKey;
    const run = (async (): Promise<PageTextMap[]> => {
      try {
        if (!options?.silent) {
          setStatusMessage(
            `Page text map: reading ${requests.length} full page(s). First run is slow; results are cached per page.`
          );
        }
        const maps = await fetchPageTextMaps(requests, { force });
        const keepUrls = pageTextRequestUrls(requests);
        // Prune maps from a previous chapter. The old merge kept every URL it
        // had ever seen, so a re-imported project sent the script another
        // chapter's dialogue and never the current chapter's captions.
        const merged = mergePageTextMaps(projectRef.current.pageTextMaps, maps, { keepUrls });
        const orphans = maps.reduce((sum, map) => sum + (map.stats?.orphans || 0), 0);
        setProject(prev => {
          // A chapter import may finish while the OCR run is in flight. Do not
          // merge the old chapter's page text into the new chapter.
          if (prev.chapterTitle !== runChapter || prev.seriesKey !== runSeries) {
            return prev;
          }
          return {
            ...prev,
            pageTextMaps: mergePageTextMaps(prev.pageTextMaps, maps, { keepUrls }),
            pageTextGeneratedAt: Date.now(),
            updatedAt: Date.now()
          };
        });
        if (!options?.silent) {
          setStatusMessage(`Page text map ready: ${maps.length} page(s), ${orphans} orphan line(s).`);
          setTimeout(() => setStatusMessage(''), 6000);
        }
        return merged;
      } catch (e: any) {
        console.warn('Page text map error:', e);
        if (!options?.silent) {
          setStatusMessage(`Page text map warning: ${e.message}`);
          setTimeout(() => setStatusMessage(''), 6000);
        }
        return projectRef.current.pageTextMaps || [];
      } finally {
        pageTextRunRef.current = false;
        pageTextPromiseRef.current = null;
      }
    })();
    pageTextPromiseRef.current = run;
    return run;
  };

  /**
   * Makes page text available for the script pass. It waits for the complete
   * read (joining an in-flight one) instead of racing a fixed timer: a partial
   * map silently lost the dialogue on the pages that had not been read yet.
   * Page results are cached, so this only costs real time on the first chapter.
   */
  const ensurePageTextMaps = async (scenes: RecapScene[]): Promise<PageTextMap[]> => {
    if (pageTextPromiseRef.current) return pageTextPromiseRef.current;
    const requests = buildPageTextRequests(scenes);
    const existing = projectRef.current.pageTextMaps || [];
    // Old code returned any stored maps, even ones read for a different chapter.
    // Check the URLs (and age) before trusting the cache.
    if (existing.length && !pageTextMapsNeedRefresh(existing, requests)) return existing;
    return await refreshPageTextMaps(scenes, false, { silent: true });
  };

  /**
   * Runs AI Vision and OCR across active scenes to extract dialogue & actions.
   * Preserves speech bubbles & dialogue on panels so AI and user can inspect context.
   */
  const handleExtractScenesVision = async (scenesInput?: RecapScene[]) => {
    const targetScenes = scenesInput || project.scenes;
    if (!targetScenes || targetScenes.length === 0) return;
    const visionStartTime = Date.now();
    const totalCount = targetScenes.length;
    setProcessingTimer({ startTime: visionStartTime, current: 1, total: totalCount, taskName: 'AI Vision OCR Scan' });
    setIsProcessing(true);
    setStatusMessage('Stitching numbered contact sheets for fast AI Computer Vision...');

    try {
      // 1. Rapid Local OCR Extraction via EasyOCR (populates speech bubbles & dialogue in real-time)
      setStatusMessage('Extracting readable speech bubbles & dialogue via local OCR...');
      try {
        const ocrRes = await resilientFetch('/api/ocr-batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            panels: targetScenes.map((s, idx) => ({
              index: idx,
              imageUrl: s.uncleanedImageUrl || s.imageUrl || s.originalImageUrl
            }))
          })
        }, { onStatus: (message) => setStatusMessage(message) });
        if (ocrRes.ok) {
          const ocrData = await ocrRes.json();
          if (Array.isArray(ocrData.results)) {
            setProject(prev => ({
              ...prev,
              scenes: prev.scenes.map((sc, idx) => {
                const match = ocrData.results.find((r: any) => r.index === idx);
                if (match && match.text) {
                  return { ...sc, ocrText: match.text, ocrScanned: true };
                }
                return { ...sc, ocrScanned: true };
              })
            }));
          }
        }
      } catch (ocrErr) {
        console.warn('Fast local OCR error in handleExtractScenesVision:', ocrErr);
      }

      let storyboardBatches: any[] = [];
      try {
        storyboardBatches = await createAllStoryboardComposites(
          targetScenes.map((s, idx) => ({
            index: idx,
            imageUrl: s.imageUrl,
            uncleanedImageUrl: s.uncleanedImageUrl || s.imageUrl,
            bubbleOnly: s.bubbleOnly
          })),
          4,
          (cur, tot, msg) => {
            setProcessingTimer(prev => prev ? { ...prev, current: cur, total: tot } : null);
            setStatusMessage(msg);
          }
        );
      } catch (sbErr) {
        console.warn('Storyboard composite warning for vision scan:', sbErr);
      }

      if (storyboardBatches.length > 0) {
        setStatusMessage('AI Vision scanning contact sheets (reading dialogue & actions)...');
        const res = await resilientFetch('/api/extract-storyboard-vision', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            storyboards: storyboardBatches,
            openRouterKey,
            geminiKey
          })
        }, {
          onStatus: (message) => setStatusMessage(message)
        });

        if (res.ok) {
          const data = await res.json();
          if (data.scenes && Array.isArray(data.scenes)) {
            setProject(prev => {
              const baseScenes = scenesInput || prev.scenes;
              const updated = baseScenes.map((sc, idx) => {
                const vision = data.scenes.find((v: any) => v.panelIndex === idx || v.sceneNumber === (idx + 1) || v.index === idx);
                if (vision) {
                  return {
                    ...sc,
                    // Local pixel OCR is literal; the contact-sheet model reads
                    // a 420px cell and sometimes paraphrases. Prefer the OCR
                    // text and only fall back to the model's transcription.
                    ocrText: sc.ocrText || vision.ocrText,
                    visualDescription: vision.visualDescription || sc.visualDescription,
                    charactersPresent: vision.characters || vision.charactersPresent || sc.charactersPresent,
                    isFlaggedForDeletion: vision.keep === false,
                    flagReason: vision.flagReason || sc.flagReason
                  };
                }
                return sc;
              });
              return {
                ...prev,
                scenes: updated,
                updatedAt: Date.now()
              };
            });
          }
        }
      }

      const scanDuration = ((Date.now() - visionStartTime) / 1000).toFixed(1);
      triggerCompletionNotification(
        'AI Vision Scan Done',
        `Analyzed dialogue & actions for ${totalCount} scenes in ${scanDuration}s.`
      );

      // Page text is a sidecar: scan it in the background so the 20-25 minute
      // cold read never blocks scripting. Cached pages return immediately.
      void refreshPageTextMaps(scenesInput || project.scenes);

      setStatusMessage('AI Vision extracted! Dialogue, actions & characters accurately detected.');
      setTimeout(() => setStatusMessage(''), 4000);
    } catch (e: any) {
      setErrorMessage(`Vision extraction error: ${e.message}`);
    } finally {
      setIsProcessing(false);
      setStatusMessage('');
      setProcessingTimer(null);
    }
  };

  /**
   * STEP 3 -> STEP 4: Generate AI Recap Script (Contact-Sheet Vision + Narrative Text Folding)
   */
  const handleProceedToScripting = async (scenesOverride?: RecapScene[] | any) => {
    // On a reload React boots from the stripped localStorage mirror (data URLs
    // blanked) while the real artwork is still being read from IndexedDB or the
    // disk snapshot. Pressing the script button in that window sent 127 of 128
    // panels to the contact-sheet builder with an empty imageUrl, so only the
    // one http crop survived the vision pass. Wait for the restore to finish and
    // work from the freshly hydrated project, not the pre-hydration closure.
    if (scriptStartInFlightRef.current) return;
    scriptStartInFlightRef.current = true;
    if (!projectHydrated) {
      setStatusMessage('Restoring project artwork before scripting...');
      await hydrationPromiseRef.current;
    }
    const project = projectRef.current;
    // Build the panel pool. A previous script pass moved the beats it trimmed
    // into `prunedPanels`; without merging them back, every re-run pruned an
    // already-pruned timeline and the chapter shrank on each press.
    const sourceIndex = (s: RecapScene) =>
      typeof s.sourceIndex === 'number' ? s.sourceIndex
        : typeof s.panelIndex === 'number' ? s.panelIndex : 0;
    const buildPanelPool = (): RecapScene[] => {
      const removed = new Set(project.removedPanelIds || []);
      const byId = new Map<string, RecapScene>();
      for (const s of [...project.scenes, ...(project.prunedPanels || [])]) {
        if (!s || !s.id || removed.has(s.id) || byId.has(s.id)) continue;
        byId.set(s.id, s);
      }
      return [...byId.values()]
        .sort((a, b) => sourceIndex(a) - sourceIndex(b))
        .map((s, i) => ({ ...s, sourceIndex: typeof s.sourceIndex === 'number' ? s.sourceIndex : i }));
    };
    const currentScenes = Array.isArray(scenesOverride) ? scenesOverride : buildPanelPool();
    if (!currentScenes || !Array.isArray(currentScenes) || currentScenes.length === 0) {
      scriptStartInFlightRef.current = false;
      return;
    }

    const scriptStartTime = Date.now();
    setProcessingTimer({ startTime: scriptStartTime, current: 1, total: currentScenes.length, taskName: 'AI Script & Narration' });
    setIsProcessing(true);
    setErrorMessage(null);
    setStatusMessage('Reviewing scenes: auto-pruning blanks & preparing contact sheets...');

    try {
      const isLocalAI = project.settings.aiProvider !== 'cloud';
      let scriptData: any = null;

      // Sanitize chapter story arc to ensure no legacy Jin-Woo / Solo Leveling template remains
      let cleanArc = project.chapterStoryArc;
      if (cleanArc) {
        const arcStr = JSON.stringify(cleanArc).toLowerCase();
        if (arcStr.includes('jin-woo') || arcStr.includes('s-rank') || arcStr.includes('shadow monarch') || arcStr.includes('divine monarch')) {
          cleanArc = undefined;
        }
      }

      // 0. OCR FIRST. Character discovery reads dialogue bubbles, so running it
      //    before OCR meant it only ever saw empty strings. This block used to
      //    sit after Pass 0, which is why the dossier was full of role labels.
      const pendingOcr = currentScenes
        .map((s, idx) => ({ s, idx }))
        .filter(({ s }) => !s.ocrScanned && !s.ocrText);
      if (pendingOcr.length > 0) {
        setStatusMessage(`Pass 1: Extracting readable dialogue from ${pendingOcr.length} panel${pendingOcr.length === 1 ? '' : 's'}...`);
        try {
          const ocrRes = await resilientFetch('/api/ocr-batch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              panels: pendingOcr.map(({ s, idx }) => ({
                index: idx,
                imageUrl: s.uncleanedImageUrl || s.imageUrl || s.originalImageUrl
              }))
            })
          }, { onStatus: (message) => setStatusMessage(message) });
          if (ocrRes.ok) {
            const ocrData = await ocrRes.json();
            if (Array.isArray(ocrData.results)) {
              ocrData.results.forEach((r: any) => {
                const target = currentScenes[r.index];
                if (target) {
                  target.ocrScanned = true;
                  if (r.text) target.ocrText = r.text;
                }
              });
            }
          }
        } catch (ocrErr) {
          console.warn('OCR batch extraction note in handleProceedToScripting:', ocrErr);
        }
      }

      // ─────────────────────────────────────────────────────────────────────
      // PASS 0: Auto Character Discovery (runs BEFORE scene pruning & scripting)
      // Purges any stale fantasy legacy dossier, discovers real characters from panels.
      // ─────────────────────────────────────────────────────────────────────
      setStatusMessage('Pass 0: Auto-scanning panels for characters — purging stale dossier...');
      let autoDiscoveredDossier = project.characterDossier || [];
      // Shared with the script payload below: the same complete page read must
      // feed both character discovery and the ledger, so no page is half-read.
      let scriptPageMaps: PageTextMap[] = projectRef.current.pageTextMaps || [];
      try {
        // Purge any stale legacy characters (Qin Feng, Jin-Woo, Xiaoyou, etc.) from localStorage
        const staleKeys = ['recap_character_dossier', 'characterDossier'];
        for (const key of staleKeys) {
          try {
            const raw = localStorage.getItem(key);
            if (raw) {
              const parsed = JSON.parse(raw);
              const hasLegacy = Array.isArray(parsed) && parsed.some((c: any) =>
                /jin.woo|qin.feng|xiaoyou|shadow.monarch|divine.monarch|sung.jin/i.test(
                  JSON.stringify(c).toLowerCase()
                )
              );
              if (hasLegacy) localStorage.removeItem(key);
            }
          } catch { /* ignore */ }
        }

        // Run discovery from current scenes (uses OCR + visual descriptions already extracted)
        // Shortcut: run discovery AFTER OCR so dialogue text is populated — and route it
        // through the server with the user's cloud keys so the LLM synthesis path
        // (which is what actually finds multiple characters) is used instead of pure regex.
        //
        // Full-page text gives discovery names a crop cut off. The read is
        // awaited in full (joining the background read started after vision), so
        // discovery and the script ledger see every page, not a partial map.
        setStatusMessage('Pass 0: Reading every page for printed dialogue (first run is slow; results are cached)...');
        scriptPageMaps = await ensurePageTextMaps(currentScenes);

        const discoveryPanels = currentScenes.map((s, idx) => ({
          panelIndex: idx,
          ocrText: s.ocrText || '',
          visualDescription: s.visualDescription || '',
          characters: s.charactersPresent || [],
          aspectRatio: s.aspectRatio
        }));

        // Printed names from the uncropped pages. This is what rescues a cast
        // member whose name bubble a crop cut off ("Violet" in chapter 1).
        const discoveryPageText = buildPageTextPayload(currentScenes, scriptPageMaps);

        const discoveryRes = await resilientFetch('/api/detect-characters', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            panels: discoveryPanels,
            seriesTitle: project.seriesTitle || 'Manhwa Series',
            openRouterKey,
            geminiKey,
            printedNames: discoveryPageText.printedNames
          })
        }, { onStatus: (message) => setStatusMessage(message) });
        const discoveryResult = discoveryRes.ok ? await discoveryRes.json() : null;

        if (discoveryResult.characterDossier && discoveryResult.characterDossier.length > 0) {
          autoDiscoveredDossier = discoveryResult.characterDossier;
          setStatusMessage(`Pass 0 complete: Discovered ${autoDiscoveredDossier.length} character(s) — ${autoDiscoveredDossier.map(c => c.name).join(', ')}`);
        }
      } catch (discoveryErr) {
        console.warn('[Auto Character Discovery] Notice (non-fatal):', discoveryErr);
      }

      // 1. Pass 1: Fast auto-prune blank, filler, and scanlation scenes & fold title card text
      setStatusMessage('Pass 1: Purging scanlation promos, blanks & folding title cards...');
      const { prunedScenes, prunedCount } = await autoPruneAndFormatScenes(currentScenes);
      let scenesToScript = prunedScenes.length > 0 ? prunedScenes : currentScenes;
      // 1a2. Belt-and-braces blank gate. Auto-prune can fall back to the raw
      // list when every scene looks blank; a slice measured as near-pure paper
      // without dialogue is never a scene, so it leaves here as well.
      const beforeBlankGate = scenesToScript.length;
      scenesToScript = scenesToScript.filter(
        (s) => !(s.isNearBlank === true && (s.ocrText || '').trim().length < 3)
      );
      if (scenesToScript.length < beforeBlankGate) {
        console.log(`[BlankGate] Dropped ${beforeBlankGate - scenesToScript.length} near-blank slice(s).`);
      }

      // 1a3. Text-card / white-gutter gate. A slice whose only content is a
      // bubble outline, a caption box or a blanked balloon is a broken frame,
      // not a scene. Fresh imports are filtered by the slicing quality gate;
      // this catches projects built before it (and any panel the gate rescued).
      // The panel is dropped whole — its OCR is never merged into a neighbour.
      //
      // A printed setup card (a legend, a time skip or a world-exposition
      // caption) is the exception: it has almost no colour and no line detail,
      // so the pixel signature looks like a text card, but it is the page's own
      // narrator and the chapter's opening depends on it. Keep it when either
      // the crop OCR or the page-level read carries such a line.
      const scriptPageByUrl = new Map<string, PageTextMap>();
      for (const pageMap of scriptPageMaps) {
        if (pageMap?.sourcePageUrl) scriptPageByUrl.set(pageMap.sourcePageUrl, pageMap);
      }
      const printedPageTextForScene = (scene: RecapScene, allowOrphanSetup = false): string => {
        const urls =
          scene.sourcePageUrls && scene.sourcePageUrls.length
            ? scene.sourcePageUrls
            : scene.sourcePageUrl
              ? [scene.sourcePageUrl]
              : [];
        for (const url of urls) {
          const map = scriptPageByUrl.get(url);
          // New maps key panels by the chapter-wide unique `sourceIndex`;
          // legacy maps keyed them by the batch `panelIndex`.
          const key = String(
            map?.keyScheme === 'sourceIndex' && typeof scene.sourceIndex === 'number'
              ? scene.sourceIndex
              : typeof scene.panelIndex === 'number'
                ? scene.panelIndex
                : scene.sourceIndex ?? ''
          );
          const text = map?.panelText?.[key];
          if (text) return text;
          if (allowOrphanSetup) {
            const stranded = setupTextFromOrphanLines(map);
            if (stranded) return stranded;
          }
        }
        return '';
      };
      const beforeTextGate = scenesToScript.length;
      let setupKept = 0;
      scenesToScript = scenesToScript.filter((s) => {
        const verdict = s.qualityVerdict;
        if (verdict && verdict !== 'keep' && verdict !== 'duplicate') return false;
        const printedSetup =
          isPrintedSetupMarker(s.ocrText) || isPrintedSetupMarker(printedPageTextForScene(s));
        if (printedSetup) setupKept++;
        const art = typeof s.artDensity === 'number' ? s.artDensity : undefined;
        const ink = typeof s.inkRatio === 'number' ? s.inkRatio : undefined;
        const bins = typeof s.colorBins === 'number' ? s.colorBins : undefined;
        const hole = typeof s.blankHoleRatio === 'number' ? s.blankHoleRatio : undefined;
        const ocrLen = (s.ocrText || '').trim().length;
        // A near-white frame carrying a full caption is a text card even when
        // its OCR makes it look readable.
        if (art !== undefined && art < 0.1 && ocrLen >= 20 && !printedSetup) return false;
        if (art === undefined && ink !== undefined && ink < 0.09 && ocrLen >= 20 && !printedSetup) return false;
        // Pixel signature of a balloon / caption card: a handful of colours with
        // almost no line detail. Real art measured 130-330 bins; these cards sit
        // at 15-74. This is the check that catches a panel whose bubble outline
        // inflated `artDensity`, which is why the older gate let them through.
        if (bins !== undefined && bins <= 40 && !printedSetup) return false;
        // A single balloon owning a fifth of the frame is a text panel even when
        // it has some colour. Drop the whole slice; never merge its OCR.
        if (hole !== undefined && hole >= 0.2 && bins !== undefined && bins <= 100 && !printedSetup) return false;
        return true;
      });
      if (scenesToScript.length < beforeTextGate) {
        console.log(
          `[TextCardGate] Dropped ${beforeTextGate - scenesToScript.length} text-card / white-gutter slice(s).`
        );
      }
      if (setupKept > 0) {
        console.log(`[TextCardGate] Kept ${setupKept} printed setup card(s) as story narration.`);
      }

      if (prunedCount > 0) {
        setStatusMessage(`Auto-pruned ${prunedCount} unnecessary/blank/promo scenes for cleaner recap flow.`);
      }

      // 1b. Near-duplicate purge on the real crops. Both the picture and the
      // text have to match, so two frames of the same punch with different
      // dialogue both survive. This is selection, never merging.
      try {
        setStatusMessage('Checking panels for near-duplicate frames...');
        const dedupe = await findNearDuplicatePanels(
          scenesToScript.map((s) => ({
            imageUrl: s.imageUrl,
            ocrText: s.ocrText,
            visualDescription: s.visualDescription
          }))
        );
        if (dedupe.duplicateIndices.length > 0) {
          const duplicateSet = new Set(dedupe.duplicateIndices);
          scenesToScript = scenesToScript.filter((_, idx) => !duplicateSet.has(idx));
          console.log(
            `[Dedupe] Dropped ${dedupe.duplicateIndices.length} near-duplicate panel(s): ` +
            dedupe.duplicateIndices.map((i) => `#${i + 1}`).join(', ')
          );
        }
      } catch (dedupeErr) {
        console.warn('Near-duplicate check skipped:', dedupeErr);
      }

      // 1c. Dropped scenes. Every panel that was pruned, gated or deduped off
      // the video timeline is recorded here so its printed dialogue can still
      // reach the writer as continuity context. Text retention is never tied to
      // whether the frame survived visually.
      const keptSceneIds = new Set(scenesToScript.map((s) => s.id));
      const keptSceneRefs = new Set(scenesToScript);
      const droppedScenes = currentScenes.filter(
        (s) => !keptSceneRefs.has(s) && !(s.id && keptSceneIds.has(s.id))
      );
      if (droppedScenes.length > 0) {
        console.log(
          `[TextLedger] Keeping text from ${droppedScenes.length} dropped frame(s) as continuity context.`
        );
      }


      // 3. Fast & Context-Aware Vision: Stitch sequential panels into contact sheets
      setStatusMessage('Pass 3: Preparing visual contact sheets & chapter memory...');
      let storyboardBatches: any[] = [];
      try {
        storyboardBatches = await createAllStoryboardComposites(
          scenesToScript.map((s, idx) => ({
            index: idx,
            imageUrl: s.imageUrl,
            uncleanedImageUrl: s.uncleanedImageUrl || s.imageUrl,
            ocrText: s.ocrText,
            visualDescription: s.visualDescription,
            charactersPresent: s.charactersPresent,
            actionRead: s.actionRead,
            bubbleOnly: s.bubbleOnly
          })),
          4,
          (cur, tot, msg) => {
            setProcessingTimer(prev => prev ? { ...prev, current: cur, total: tot } : null);
            setStatusMessage(msg);
          }
        );
      } catch (sbErr) {
        console.warn('Storyboard composite warning, will fallback to standard generation:', sbErr);
      }

      // A failed composite means those panels were never shown to the script
      // engine, so their dialogue cannot become a beat. Keep their text as
      // continuity context instead of letting the image failure erase it.
      const storyboardSceneIndices = new Set<number>(
        storyboardBatches.flatMap((b: any) =>
          Array.isArray(b?.sceneIndices) ? b.sceneIndices : []
        )
      );
      const missedByStoryboard = scenesToScript.filter(
        (_scene, idx) => !storyboardSceneIndices.has(idx)
      );
      const droppedScenesForPayload = missedByStoryboard.length
        ? [...droppedScenes, ...missedByStoryboard]
        : droppedScenes;
      if (missedByStoryboard.length > 0) {
        console.warn(
          `[TextLedger] ${missedByStoryboard.length} panel(s) were not in a storyboard; keeping their text as context.`
        );
      }

      // 4. Call Storyboard Recap Script Generator (Local Ollama or Cloud Gemini)
      const castRoster = (autoDiscoveredDossier || []).map((c: any) => ({
        name: c.canonicalName || c.name,
        role: c.role,
        aliases: c.aliases || [],
        // Visual identifiers let the scriptwriter recognise the same person
        // across panels instead of inventing a new role label each batch.
        visualIdentifiers: [
          c.baseVisuals?.hair,
          c.baseVisuals?.clothingDescription,
          ...(c.baseVisuals?.keyIdentifiers || [])
        ].filter((v: any): v is string => typeof v === 'string' && v.trim().length > 0)
      }));
      // Give the non-storyboard fallback the same cast memory.
      const arcWithCast = cleanArc
        ? {
            ...cleanArc,
            characters:
              cleanArc.characters && cleanArc.characters.length > 0
                ? cleanArc.characters
                : castRoster.map((c: any) => ({ name: c.name, role: c.role, appearanceOrPower: '' }))
          }
        : cleanArc;

      // Pass 2 is part of this same click. There is no second button to press:
      // the script pass runs here, and if the provider returns nothing usable
      // (cold start, quota blip, restarted dev server) it is retried once before
      // the studio is opened.
      const requestStoryboardScript = async (): Promise<any | null> => {
        try {
          const sbRes = await resilientFetch('/api/generate-storyboard-script', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              storyboards: storyboardBatches,
              seriesTitle: project.seriesTitle,
              // The autosave chapter title (with any scanlation-site suffix)
              // lets the opening card guard recognise the cover by its title.
              chapterTitle: project.chapterTitle,
              chapterStoryArc: cleanArc,
              openRouterKey,
              geminiKey,
              // The cast discovered in Pass 0 is the only source of real names.
              // Without it the script invents roles and renames people mid-video.
              characterRoster: castRoster,
              // Project-level tone: 'auto' follows the chapter's mood.
              storyTone: project.tone || 'auto',
              storyDensity: project.storyDensity ?? 0.86,
              // Length is driven by the target runtime, not by a panel ratio:
              // 9 min at ~4.5s per shot is ~120 panels, which is one real chapter.
              targetMinutes: project.targetMinutes ?? 9,
              narrationWpm: project.narrationWpm ?? 160,
              // Series-scoped memory. Chapter 2 reuses chapter 1's locked cast
              // and unresolved threads; a new manhwa starts from an empty state
              // because the project was reset before slicing.
              seriesKey: project.seriesKey || seriesKeyFromUrl(project.sourceUrl),
              characterRegistry: project.characterRegistry,
              storyMemory: project.storyMemory,
              characterBible: project.characterBible,
              // Printed page text for this exact batch. It is keyed by the
              // positional index of scenesToScript, which is what the server
              // numbers its panels by. Dropped frames contribute continuity
              // context so their dialogue is never lost with the image.
              pageText: buildPageTextPayload(scenesToScript, scriptPageMaps, { droppedScenes: droppedScenesForPayload })
            })
          }, {
            onStatus: (message) => setStatusMessage(message)
          });
          if (!sbRes.ok) {
            console.warn(`Storyboard script API returned ${sbRes.status}`);
            return null;
          }
          return await sbRes.json();
        } catch (sbApiErr) {
          console.warn('Storyboard script API error:', sbApiErr);
          return null;
        }
      };

      const narratedCount = (data: any) =>
        Array.isArray(data?.scenes)
          ? data.scenes.filter((s: any) => (s?.narration || '').trim().length > 10).length
          : 0;

      if (storyboardBatches.length > 0) {
        setStatusMessage(`Pass 2 (Scriptwriting Engine): Generating high-retention recap storytelling (${isLocalAI ? 'Ollama Qwen 2.5' : 'Gemini 2.5'})...`);
        scriptData = await requestStoryboardScript();
        if (narratedCount(scriptData) === 0) {
          setStatusMessage('Pass 2 returned no narration — retrying the script pass once...');
          scriptData = await requestStoryboardScript();
        }
      }

      // 3. Fallback to /api/generate-script only when contact sheets were
      // bypassed. With storyboards present, that legacy route is a downgrade:
      // it writes one caption per panel from the vision notes and produces
      // "Horizontal glowing streak..." and "Static scene." on the voice track.
      // If the story pass fails, keep the treatment result (even with silent
      // beats) and let the user retry instead of silently shipping garbage.
      if (narratedCount(scriptData) === 0 && storyboardBatches.length === 0) {
        setStatusMessage(`Pass 2 (Scriptwriting Engine): Generating scene-specific transformative recap narration...`);
        try {
          const scriptRes = await resilientFetch('/api/generate-script', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              panels: scenesToScript.map((s, idx) => ({ 
                index: idx,
                panelIndex: idx, 
                id: s.id, 
                ocrText: s.ocrText,
                visualDescription: s.visualDescription,
                aspectRatio: s.aspectRatio
              })),
              seriesTitle: project.seriesTitle,
              chapterStoryArc: arcWithCast,
              openRouterKey,
              geminiKey
            })
          }, {
            onStatus: (message) => setStatusMessage(message)
          });

          if (scriptRes.ok) {
            scriptData = await scriptRes.json();
          }
        } catch (netErr) {
          console.warn('Script fetch failed after network retries:', netErr);
        }
      } else if (narratedCount(scriptData) === 0) {
        console.warn(
          'Storyboard script pass returned no narration. Keeping the panels silent instead of falling back to the per-panel caption writer.'
        );
        setStatusMessage(
          'Script pass returned no narration. Retry the script, or check the provider keys before generating video.'
        );
      }

      if (!scriptData || narratedCount(scriptData) === 0) {
        throw new Error(
          'Script generation did not return usable narration. Your panels and analysis are retained; restore the connection or check OpenRouter free quota, then retry.'
        );
      }

      // Persist Pass 1 ground truth onto the panels themselves. Until now the
      // vision descriptions only existed inside this response, so a retry (or a
      // later "Re-Analyze") paid for the same artwork twice and, if the provider
      // hiccuped, fell back to blank narration.
      try {
        const grounded = new Map<number, { ocrText?: string; visualDescription?: string; characters?: string[]; actionRead?: any }>();
        for (const entry of Array.isArray(scriptData?.sceneLedger) ? scriptData.sceneLedger : []) {
          if (typeof entry?.panelIndex === 'number') {
            grounded.set(entry.panelIndex, {
              ocrText: entry.ocrText,
              visualDescription: entry.visualDescription,
              characters: entry.characters,
              actionRead: entry.actionRead
            });
          }
        }
        (Array.isArray(scriptData?.scenes) ? scriptData.scenes : []).forEach((s: any, i: number) => {
          const idx = typeof s?.panelIndex === 'number' ? s.panelIndex : i;
          const prev = grounded.get(idx) || {};
          grounded.set(idx, {
            ocrText: prev.ocrText || s?.ocrText,
            visualDescription: prev.visualDescription || s?.visualDescription,
            characters: (prev.characters && prev.characters.length > 0) ? prev.characters : s?.characters,
            actionRead: prev.actionRead || s?.actionRead
          });
        });
        scenesToScript.forEach((s, idx) => {
          const g = grounded.get(idx);
          if (!g) return;
          if (!s.ocrText && typeof g.ocrText === 'string' && g.ocrText.trim()) s.ocrText = g.ocrText;
          if (!s.visualDescription && typeof g.visualDescription === 'string' && g.visualDescription.trim()) {
            s.visualDescription = g.visualDescription;
          }
          if ((!s.charactersPresent || s.charactersPresent.length === 0) && Array.isArray(g.characters) && g.characters.length > 0) {
            s.charactersPresent = g.characters;
          }
          if (!s.actionRead && g.actionRead) s.actionRead = g.actionRead;
        });
      } catch (groundErr) {
        console.warn('Pass 1 ground-truth backfill skipped:', groundErr);
      }

      // 4. Narrative Text Folding & Scene Purging:
      // Drop panels the script engine marked as purged, never analysed, filler,
      // promo or duplicate. The video timeline only shows panels that have a
      // grounded narration line, so a dropped panel cannot become a scene.
      const purgedSet = new Set<number>(Array.isArray(scriptData?.purgedSceneIndices) ? scriptData.purgedSceneIndices : []);
      const scriptPanels = new Set<number>();
      (Array.isArray(scriptData?.scenes) ? scriptData.scenes : []).forEach((s: any, i: number) => {
        scriptPanels.add(typeof s?.panelIndex === 'number' ? s.panelIndex : i);
      });
      const hasScript = scriptPanels.size > 0;

      const remainingStoryScenes = scenesToScript.filter((_scene, idx) => {
        // The script engine numbers panels by their position in the batch we
        // sent, so only positional indices are meaningful here. Comparing against
        // scene.panelIndex dropped the wrong beats as soon as panels had been
        // sliced or reordered.
        if (purgedSet.has(idx)) return false;
        // No analysed line for this panel -> it is not part of the video.
        if (hasScript && !scriptPanels.has(idx)) return false;
        return true;
      });
      const scenesToProcess = remainingStoryScenes.length > 0 ? remainingStoryScenes : scenesToScript;
      const droppedCount = scenesToScript.length - remainingStoryScenes.length;

      if (droppedCount > 0) {
        const coverage = scriptData?.coverage;
        const droppedDetail = coverage?.dropped?.length
          ? coverage.dropped.slice(0, 4).map((d: any) => `#${d.panelIndex + 1} ${d.reason}`).join(', ')
          : 'promo cards, credits and identical repeats';
        setStatusMessage(
          `${scenesToProcess.length} of ${scenesToScript.length} panels became scenes — skipped ${droppedCount} (${droppedDetail}).`
        );
      }

      let lastMotion: CameraMotion | undefined = undefined;
      // Anti-repetition state for the smart transition director while mapping
      // server/rewritten scenes onto the Studio timeline.
      let lastTransition: string | undefined = undefined;
      const scriptTransitionHistory: string[] = [];
      const serverSceneList: any[] = Array.isArray(scriptData?.scenes) ? scriptData.scenes : [];
      const usedServerScenes = new Set<any>();
      const sceneSlotById = new Map<string, number>();
      scenesToScript.forEach((s, i) => {
        if (s?.id && !sceneSlotById.has(s.id)) sceneSlotById.set(s.id, i);
      });
      let mappingMisses = 0;
      let mappingFallbacks = 0;
      let updatedScenes: RecapScene[] = scenesToProcess.map((scene, idx) => {
        const originalIdx = scenesToScript.findIndex(s => s.id === scene.id);
        const scriptIdx = originalIdx !== -1 ? originalIdx : (sceneSlotById.get(scene.id) ?? idx);
        // Match by the position this panel had in the batch we sent. Matching on
        // scene.panelIndex attached one line to several scenes whenever sliced
        // panels shared an index (every slice of a strip got the same sentence).
        // A server entry is consumed once; positional fallback only ever uses an
        // unused entry so one line can never be reused on two scenes.
        let sc = serverSceneList.find((s: any) =>
          !usedServerScenes.has(s) &&
          (s.panelIndex === scriptIdx || s.sceneIndex === scriptIdx)
        );
        if (!sc && serverSceneList.length === scenesToScript.length) {
          const positional = serverSceneList[scriptIdx];
          if (positional && !usedServerScenes.has(positional)) {
            sc = positional;
            mappingFallbacks += 1;
          }
        }
        if (!sc && serverSceneList.length === scenesToProcess.length) {
          const positional = serverSceneList[idx];
          if (positional && !usedServerScenes.has(positional)) {
            sc = positional;
            mappingFallbacks += 1;
          }
        }
        if (sc) usedServerScenes.add(sc);
        else {
          mappingMisses += 1;
          console.warn(`[Script] No server scene matched panel slot ${scriptIdx} (scene ${scene.id}).`);
        }
        
        let dynamicNarration = sc?.narration;
        // Only fall back to printed text when the server returned no scene entry
        // for this panel at all. When an entry exists, its narration (including
        // an explicit empty string) is authoritative: an empty line is a
        // deliberate visual hold from the beat writer, and voicing the panel's
        // OCR here is exactly how "Energy erupting." came back.
        if (!dynamicNarration && !(sc && typeof sc.narration === 'string')) {
          // GROUNDED-ONLY FALLBACK.
          //
          // This used to be a template engine: it picked "our protagonist" and
          // "our operative" from keyword matches and emitted stock sentences
          // ("lethal precision", "decisive counter-strike", "kinetic energy
          // shatters the air"). On a school-hallway chapter that narrated a
          // beating as a fantasy duel, and it is what put the banned sentence
          // back on scenes #18/#19 after the sanitizer was fixed. The fallback
          // now restates what the panel actually shows. If the panel carries
          // neither a description nor dialogue, the line stays empty and the
          // beat stays silent instead of inventing one.
          const rawOcr = (scene.ocrText || '').trim();
          const ocr = sanitizeOcrText(rawOcr);
          // A vision description is a caption of the screenshot, not a beat.
          // Voicing it is what put "Horizontal glowing streak..." and "Static
          // scene." on the Sword Saint voice track. The server now writes a
          // grounded line for real page text and real actions; if it left this
          // panel silent, it stays silent and is parked below.

          const asSentence = (raw: string): string => {
            let text = raw
              .replace(/\s+/g, ' ')
              .replace(/^(?:the\s+)?panel\s+(?:shows|depicts|displays)\s+/i, '')
              .replace(/^(?:this|the)\s+scene\s+(?:shows|depicts|displays)\s+/i, '')
              .replace(/^(?:a|an|the)\s+(?:close-?up|wide\s+shot|medium\s+shot|shot)\s+(?:of|showing)\s+/i, '')
              .replace(/^(?:a|an|the)\s+/, '')
              .replace(/\b(close-?up|wide\s+shot|medium\s+shot|full\s+shot|low-?angle|high-?angle|pan|zoom|cut|fade|transition|establishing|stark|blank|obscured|partially\s+visible|maintaining\s+scene)\b[\s\w]*?(?:of|shows|depicts|displays|obscures|maintains)?\s*/gi, '')
              .replace(/[\s,;:]+$/, '')
              .trim();
            if (!text) return '';
            // A leftover "of a Man" fragment means the cleanup over-trimmed.
            const trimmed = text.replace(/^of\s+/i, '').trim();
            if (trimmed && trimmed.length >= 4) text = trimmed;
            text = text.charAt(0).toUpperCase() + text.slice(1);
            if (!/[.!?]$/.test(text)) text += '.';
            const words = text.split(/\s+/).filter(Boolean);
            if (words.length > 30) text = words.slice(0, 30).join(' ').replace(/[,;:]$/, '') + '.';
            return text;
          };

          // Printed text is the only client-side evidence that may speak here.
          // An all-caps line is a lettered bubble; without its speaker it is a
          // transcript, not narration, so the frame is parked instead of read.
          const ocrLetters = ocr.replace(/[^A-Za-z]/g, '');
          const ocrIsShouted = ocrLetters.length >= 10 && ocrLetters === ocrLetters.toUpperCase();
          if (ocr && ocr.length >= 4 && !ocrIsShouted && !isScanlationOrPromoText(ocr)) {
            const spoken = asSentence(ocr.replace(/^["'\u201c\u201d]+|["'\u201c\u201d]+$/g, ''));
            if (spoken) {
              dynamicNarration = sanitizeRecapNarration(spoken, idx, scenesToProcess.length, {
                title: project.seriesTitle || 'this story'
              });
            }
          }
        }

        // The cleaner fills empty input with a stock story line. That would put
        // a caption back on a panel the writer deliberately held silent, so only
        // run it on real text and let a truly empty beat stay empty. Mirror the
        // server's final gate: the sanitizer is a cleanup, not a veto. When it
        // rejects a line the server already wrote and checked (a short printed
        // page line like "Awakening successful, class Necromancer."), keep the
        // server's line instead of silencing the scene in the browser.
        const narrationInput = typeof dynamicNarration === 'string' ? dynamicNarration.trim() : '';
        if (narrationInput) {
          const cleaned = sanitizeRecapNarration(narrationInput, idx, scenesToProcess.length, {
            title: project.seriesTitle || 'this story',
            hero: 'our protagonist'
          });
          dynamicNarration = cleaned && cleaned.trim().length >= 8 ? cleaned : narrationInput;
        } else {
          dynamicNarration = '';
        }

        // The chapter's opening caption is the page's own narrator. The server
        // forces it on the first scene, but if a page-map mismatch stopped the
        // caption reaching the writer, the page text on the first scene is
        // still the chapter's own opening line. Never open on a derived lead
        // description when the first frame carries a printed setup.
        if (idx === 0) {
          // The page map can be stale (built before promo strips were filtered)
          // or keyed by a different panel scheme, so the crop's own OCR is the
          // last source of the chapter's opening caption. `printedSetupText`
          // strips promo wording from the block and rejects promo-only text.
          const openingSetup = printedSetupText(
            printedPageTextForScene(scene, true) || scene.ocrText || ''
          );
          if (openingSetup) {
            dynamicNarration = openingSetup;
            if (sc && typeof sc === 'object') sc.narration = openingSetup;
          }
        }

        const words = dynamicNarration.split(/\s+/).filter(Boolean).length;
        const dynamicDuration = Math.max(3.5, Math.round((words / 2.3 + 0.6) * 10) / 10);

        const smartDecision = detectSmartCameraMotion({
          aspectRatio: scene.aspectRatio,
          visualDescription: sc?.visualDescription || scene.visualDescription,
          ocrText: sc?.ocrText || scene.ocrText,
          narration: dynamicNarration,
          sceneIndex: idx,
          totalScenes: scenesToProcess.length,
          previousMotion: lastMotion,
          previousTransition: lastTransition,
          transitionHistory: scriptTransitionHistory,
          duration: dynamicDuration,
          actionRead: sc?.actionRead || scene.actionRead
        });

        const assignedMotion: CameraMotion = smartDecision.cameraMotion;
        lastMotion = assignedMotion;

        // Keep a concrete model/server transition unless it would repeat the
        // previous scene or overuse one move inside the 10-scene window.
        const explicitTransition =
          sc?.transition && sc.transition !== 'auto' && sc.transition !== 'cross-fade'
            ? (sc.transition as SceneTransition)
            : undefined;
        const explicitOverused =
          !!explicitTransition &&
          scriptTransitionHistory.slice(-9).filter((t) => t === explicitTransition).length >= 2;
        const assignedTransition: SceneTransition =
          explicitTransition && explicitTransition !== lastTransition && !explicitOverused
            ? explicitTransition
            : smartDecision.transition;
        lastTransition = assignedTransition;
        scriptTransitionHistory.push(assignedTransition);

        return {
          ...scene,
          narration: dynamicNarration,
          // Re-scripting must not stretch a clip that already exists. When the
          // narration is unchanged, the measured audio duration is the truth;
          // only a changed line waits for the new TTS duration.
          duration: scene.audioUrl && (scene.narration || '').trim() === dynamicNarration.trim()
            ? scene.duration
            : (sc?.estimatedSeconds && sc.estimatedSeconds > 3.0) ? Math.max(sc.estimatedSeconds, dynamicDuration) : dynamicDuration,
          cameraMotion: assignedMotion,
          transition: assignedTransition,
          sfx: 'none' as SfxType,
          ocrText: sc?.ocrText || scene.ocrText,
          visualDescription: sc?.visualDescription || scene.visualDescription,
          charactersPresent: sc?.characters || scene.charactersPresent,
          actionRead: sc?.actionRead || scene.actionRead
        };
      });

      // A scene with no narration is an intentional visual hold: the story beat
      // is voiced on an earlier panel and this frame keeps the chapter's
      // coverage, which is exactly what a beat-level recap needs. Keep these
      // scenes in the timeline instead of parking them, or the chapter collapses
      // back to a handful of scenes. Export already tolerates a scene without
      // audio: the frame plays on the clock.
      const silentCount = updatedScenes.filter(s => !(s.narration || '').trim()).length;
      const serverVoicedCount = serverSceneList.filter((s: any) => (s?.narration || '').trim().length > 0).length;
      const clientVoicedCount = updatedScenes.length - silentCount;
      console.info(
        `[Script] Mapping: server ${serverSceneList.length} scene(s) / ${serverVoicedCount} voiced -> ` +
        `client ${updatedScenes.length} scene(s) / ${clientVoicedCount} voiced ` +
        `(misses ${mappingMisses}, positional fallbacks ${mappingFallbacks}).`
      );
      if (serverVoicedCount > clientVoicedCount) {
        const silentSlots = updatedScenes
          .map((s, i) => ((s.narration || '').trim() ? '' : `#${i + 1}`))
          .filter(Boolean)
          .slice(0, 12)
          .join(', ');
        console.warn(
          `[Script] Client is missing ${serverVoicedCount - clientVoicedCount} narrated line(s) returned by the server ` +
          `(first silent slots: ${silentSlots || 'none'}).`
        );
      }
      if (silentCount > 0) {
        console.warn(`[Script] ${silentCount} scene(s) carry no narration and will hold on screen as visual beats.`);
      }

      // Construct Pass 1 Scene Ledger (Ground Truth for Pass 2)
      const generatedLedger: SceneLedgerItem[] = (Array.isArray(scriptData?.sceneLedger) && scriptData.sceneLedger.length > 0)
        ? scriptData.sceneLedger
        : currentScenes.map((s, idx) => ({
            sceneIndex: idx,
            panelIndex: s.panelIndex ?? idx,
            label: `[ SCENE #${idx + 1} ]`,
            visualDescription: s.visualDescription || (s.ocrText ? `Scene focusing on dialogue: "${s.ocrText.slice(0, 60)}"` : `Story action panel ${idx + 1}`),
            ocrText: s.ocrText || '',
            characters: s.charactersPresent || ['Protagonist'],
            keep: !purgedSet.has(idx),
            flagReason: purgedSet.has(idx) ? 'Pruned (Title Card / Credits)' : '',
            titleFoldedText: (s as any).titleFoldedText || '',
            actionRead: s.actionRead
          }));

      // The punch-up pass (retention rules, ten-word hook, name audit) already ran
      // inside generateStoryboardRecapScript on the server, where it has direct
      // access to the provider keys. Re-running it here would rewrite lines twice.
      // Panels the script pass trimmed stay in the project, images intact, so the
      // next "Re-Analyze & Prune Script" starts from the full panel pool. They
      // are not part of the video and carry no narration/audio.
      const keptIds = new Set(updatedScenes.map(s => s.id));
      const nextPrunedPanels: RecapScene[] = currentScenes
        .filter(s => s && s.id && !keptIds.has(s.id))
        .map(s => ({ ...s, narration: '', audioUrl: undefined, wordTimings: undefined }));

      const scriptCommitted: RecapProject = {
        ...project,
        scenes: updatedScenes,
        prunedPanels: nextPrunedPanels,
        sceneLedger: generatedLedger,
        // Commit the page-level read Pass 0 actually used. Spreading the stale
        // `project` snapshot here dropped the pageTextMaps the script pass was
        // just handed, so the next step could re-read or apply stale printed
        // text. Keep the freshest maps and timestamp with the script.
        pageTextMaps:
          scriptPageMaps.length > 0
            ? scriptPageMaps
            : projectRef.current.pageTextMaps || project.pageTextMaps || [],
        pageTextGeneratedAt:
          projectRef.current.pageTextGeneratedAt ??
          project.pageTextGeneratedAt ??
          (scriptPageMaps.length > 0 ? Date.now() : undefined),
        // The clone reads narration verbatim, so every cast name gets a spoken
        // respelling (Taehyun -> Tay-hyun). Display text is untouched.
        pronunciations: (() => {
          const names = new Set<string>();
          const dossier = autoDiscoveredDossier.length > 0
            ? autoDiscoveredDossier
            : scriptData?.characterDossier || scriptData?.chapterMemory?.characterDossier || project.characterDossier || [];
          for (const c of dossier) if (c?.name) names.add(c.name);
          for (const scene of updatedScenes) {
            for (const name of scene.charactersPresent || []) {
              if (name && name.split(/\s+/).length <= 2) names.add(name);
            }
          }
          return { ...seedPronunciations([...names]), ...(project.pronunciations || {}) };
        })(),
        // Coverage report from the script pass (panels in -> scenes out).
        // The server only knows about the panels it was shown; attach the
        // slicer's real panel count and the Step-3 prune so the banner can
        // never claim "100% of 13" while 154 panels were sliced.
        scriptCoverage: (() => {
          const base = scriptData?.coverage
            ? {
                ...scriptData.coverage,
                slicedPanels: project.slicedPanelCount || currentScenes.length,
                prunedBeforeScript: (scriptData.coverage.panels || 0) < currentScenes.length
                  ? currentScenes.length - (scriptData.coverage.panels || 0)
                  : 0
              }
            : project.scriptCoverage;
          // B7: printed lines that no crop kept still need to reach the
          // audience. This reports misses as a non-blocking script warning.
          const pageWarnings = pageTextCoverageWarnings(
            updatedScenes,
            scriptPageMaps.length > 0 ? scriptPageMaps : projectRef.current.pageTextMaps
          );
          if (pageWarnings.length === 0) return base;
          const fallback = {
            panels: currentScenes.length,
            scenes: updatedScenes.length,
            dropped: [],
            identityWarnings: []
          };
          const merged = base || fallback;
          return {
            ...merged,
            scriptWarnings: Array.from(new Set([...(merged.scriptWarnings || []), ...pageWarnings]))
          };
        })(),
        // Use auto-discovered dossier first; fall back to whatever scriptData returned; then prior project dossier
        characterDossier: (
          autoDiscoveredDossier.length > 0
            ? autoDiscoveredDossier
            : scriptData?.characterDossier || scriptData?.chapterMemory?.characterDossier || project.characterDossier
        ),
        // Series-scoped memory written by the script pass. Assigned names are
        // stand-ins (the art prints none) and survive into the next chapter.
        characterRegistry: scriptData?.characterRegistry || project.characterRegistry,
        storyMemory: scriptData?.storyMemory || project.storyMemory,
        characterBible: scriptData?.characterBible || project.characterBible,
        characterReferenceReport: scriptData?.characterReferenceReport || project.characterReferenceReport,
        // The slug is the identity. A generic title fallback or a server key is
        // used only when it is a real series key, never "manga recap".
        seriesKey: (() => {
          const fromUrl = seriesKeyFromUrl(project.sourceUrl);
          if (fromUrl) return fromUrl;
          const candidates = [project.seriesKey, scriptData?.seriesKey];
          return candidates.find((key) => key && !isGenericSeriesKey(key)) || '';
        })(),
        settings: {
          ...project.settings,
          framingMode: project.settings?.framingMode || 'fit-blur'
        },
        updatedAt: Date.now()
      };

      // COMMIT BEFORE CLEANING. The bubble-clean pass has hung for hours on a
      // single non-settling promise; the script is the expensive part, so it is
      // saved and shown to the operator before a single pixel is touched.
      const scriptDuration = ((Date.now() - scriptStartTime) / 1000).toFixed(1);
      setProject(scriptCommitted);
      saveProjectToStorage(scriptCommitted);
      setCurrentStep(4);
      setStatusMessage(`Script ready (${updatedScenes.length} scenes). Blanking speech bubbles...`);
      setProcessingTimer({
        startTime: Date.now(),
        current: 0,
        total: updatedScenes.length,
        taskName: 'Blanking speech bubbles'
      });
      triggerCompletionNotification(
        'Script Generation Done',
        `Generated storyline narration for ${updatedScenes.length} scenes in ${scriptDuration}s.`
      );

      // 5. Blank speech bubbles with a per-image watchdog and visible progress.
      const storyScenes: RecapScene[] = [];
      const CLEAN_BATCH = 4;
      for (let i = 0; i < updatedScenes.length; i += CLEAN_BATCH) {
        const batch = updatedScenes.slice(i, i + CLEAN_BATCH);
        const done = Math.min(i + CLEAN_BATCH, updatedScenes.length);
        setStatusMessage(`Blanking speech bubbles ${done}/${updatedScenes.length}...`);
        setProcessingTimer((prev) => (prev ? { ...prev, current: done } : prev));
        const batchResults = await Promise.all(batch.map(async (sc) => {
          const originalUrl = sc.uncleanedImageUrl || sc.originalImageUrl || sc.imageUrl;
          try {
            // Strip a thin scanlation watermark band first; it preserves the
            // frame size, then the bubble blanker runs on the clean art.
            // Risky edge bubbles are cropped to their band and the remaining
            // top/bottom non-artwork bands are trimmed in the same pass.
            const debanded = await removeWatermarkBand(originalUrl).catch(() => originalUrl);
            const result = await withTimeout(
              cleanAndCropScenePanel(debanded || originalUrl, { trim: true, bubbleCropFallback: true }),
              CLEAN_TIMEOUT_MS,
              null
            );
            if (!result) {
              console.warn(`Speech bubble blanking timed out for panel ${sc.panelIndex ?? '?'}; keeping the original.`);
              return {
                ...sc,
                imageUrl: originalUrl,
                uncleanedImageUrl: originalUrl,
                originalImageUrl: originalUrl,
                isSpeechBubbleCleaned: false
              };
            }
            return {
              ...sc,
              imageUrl: result.imageUrl,
              uncleanedImageUrl: originalUrl,
              originalImageUrl: originalUrl,
              isSpeechBubbleCleaned: result.changed
            };
          } catch (err) {
            console.warn('Speech bubble blanking error for scene:', err);
            return {
              ...sc,
              imageUrl: originalUrl,
              uncleanedImageUrl: originalUrl,
              originalImageUrl: originalUrl,
              isSpeechBubbleCleaned: false
            };
          }
        }));
        storyScenes.push(...batchResults);
      }

      const updatedProj: RecapProject = {
        ...scriptCommitted,
        scenes: storyScenes,
        updatedAt: Date.now()
      };
      setProject(updatedProj);
      saveProjectToStorage(updatedProj);
      setIsProcessing(false);
      setStatusMessage('');
      setProcessingTimer(null);
      scriptStartInFlightRef.current = false;

      // Trigger YouTube packaging in background
      triggerPackagingGeneration(updatedProj);

      // Start background cloned-voice synthesis for every narrated scene.
      // Final export stays locked until all of them have audio.
      (async () => {
        beginTts();
        try {
          const { rendered, failed, blocked } = await synthesizeScenes({
            label: 'Generating narration audio',
            scenes: updatedProj.scenes
          });
          if (blocked) return;
          if (failed.length > 0) {
            setErrorMessage(
              `Voiceover incomplete: ${failed.length} scene${failed.length === 1 ? '' : 's'} have no audio. ` +
              `"Proceed to Export" retries synthesis and stays locked until every scene is voiced.`
            );
          } else if (rendered.length > 0) {
            triggerCompletionNotification(
              'Voiceover Ready',
              `${rendered.length} scene${rendered.length === 1 ? '' : 's'} voiced with the cloned voice.`
            );
          }
        } finally {
          endTts();
        }
      })();
    } catch (e: any) {
      console.error('Script generation exception:', e);
      setErrorMessage(`Script generation notice: ${e.message}`);
      setIsProcessing(false);
      setStatusMessage('');
      setProcessingTimer(null);
      scriptStartInFlightRef.current = false;
    }
  };

  /**
   * Quiet core behind "Voice All Panels" and the Run Everything pipeline.
   * Renders every narrated panel that does not have audio yet (resumable):
   * scenes that already carry an audioUrl are skipped, so after a refresh or
   * an interrupted run this continues with the remaining panels.
   * `quiet` skips the status/timer/error writes so the orchestrator can show
   * combined progress alongside the bubble pass.
   */
  const runVoiceBatchCore = async (
    options: {
      quiet?: boolean;
      onSceneDone?: (sceneId: string, doneInRun: number, totalInRun: number) => void;
    } = {}
  ): Promise<{ rendered: number; failed: number; remaining: number; blocked: boolean }> => {
    const { quiet = false, onSceneDone } = options;
    await hydrationPromiseRef.current;
    const start = projectRef.current;
    if (start.scenes.length === 0) return { rendered: 0, failed: 0, remaining: 0, blocked: false };
    const narrated = start.scenes.filter((s) => (s.narration || '').trim());
    const pending = narrated.filter((s) => !s.audioUrl);
    if (pending.length === 0) {
      if (!quiet) {
        setErrorMessage(null);
        triggerCompletionNotification(
          'Voiceover Already Complete',
          `All ${narrated.length} narrated scene${narrated.length === 1 ? '' : 's'} already have cloned-voice audio.`
        );
      }
      return { rendered: 0, failed: 0, remaining: 0, blocked: false };
    }

    if (!quiet) setErrorMessage(null);
    beginTts();
    try {
      const { rendered, failed, blocked } = await synthesizeScenes({
        label: 'Voicing panels',
        // Non-forced: synthesizeScenes skips scenes that already have audioUrl,
        // so this run resumes at the first still-missing panel.
        scenes: projectRef.current.scenes,
        quiet,
        onSceneDone
      });

      const after = projectRef.current.scenes.filter((s) => (s.narration || '').trim());
      const remaining = after.filter((s) => !s.audioUrl).length;

      if (blocked) {
        return { rendered: rendered.length, failed: failed.length, remaining, blocked: true };
      }

      if (!quiet) {
        if (failed.length > 0 || remaining > 0) {
          setErrorMessage(
            `Voice synthesis paused with ${remaining} scene${remaining === 1 ? '' : 's'} still needing audio. ` +
            `Finished panels are saved — click "Continue Voicing" to pick up at the next one. ` +
            `Check the cloned-voice server (port 8880) if this keeps happening.`
          );
        } else {
          triggerCompletionNotification(
            'Voiceover Complete',
            `Voiced ${rendered.length} panel${rendered.length === 1 ? '' : 's'} this run — all ${after.length} narrated scene${after.length === 1 ? '' : 's'} now have cloned-voice audio.`
          );
        }
      }
      return { rendered: rendered.length, failed: failed.length, remaining, blocked: false };
    } catch (e: any) {
      console.error('[TTS] Batch aborted by an unexpected error:', e);
      if (!quiet) setErrorMessage(`Voice synthesis error: ${e?.message || e}`);
      const after = projectRef.current.scenes.filter((s) => (s.narration || '').trim());
      const remaining = after.filter((s) => !s.audioUrl).length;
      return { rendered: 0, failed: remaining, remaining, blocked: true };
    } finally {
      endTts(quiet);
    }
  };

  /**
   * Voice every narrated panel that does not have audio yet (resumable).
   * Scenes that already carry an audioUrl are skipped, so after a refresh or
   * an interrupted run this same button continues with the remaining panels.
   * To deliberately re-render one take, use "Regenerate" on that scene.
   */
  const handleSynthesizeAllVoices = async () => {
    await runVoiceBatchCore({});
  };

  /**
   * Regenerate TTS for a single scene in Step 4
   */
  const handleRegenerateTTS = async (sceneIndex: number) => {
    const scene = project.scenes[sceneIndex];
    if (!scene || !(scene.narration || '').trim()) return;

    beginTts();
    try {
      const { rendered, failed, blocked } = await synthesizeScenes({
        force: true,
        sceneIds: [scene.id],
        label: 'Regenerating voice',
        scenes: project.scenes
      });

      if (blocked) return;
      if (failed.length > 0) {
        setErrorMessage(
          `TTS error: could not render voice for scene ${sceneIndex + 1}. ` +
          `Check that the cloned-voice server is running on port 8880.`
        );
      } else if (rendered.length > 0) {
        triggerCompletionNotification(
          'Voice Regenerated',
          `Scene ${sceneIndex + 1} re-rendered with the cloned voice.`
        );
      }
    } catch (e: any) {
      setErrorMessage(`TTS error: ${e.message}`);
    } finally {
      endTts();
    }
  };

  /**
   * Clean one scene panel with the art-safe cleaner and host the resulting
   * image on the server when it actually changed. Returns the scene patch.
   * Throws on timeout/error so the caller can leave the scene pending.
   */
  const cleanScenePanelToAsset = async (projectId: string, sc: RecapScene): Promise<Partial<RecapScene>> => {
    const originalUrl = sc.uncleanedImageUrl || sc.originalImageUrl || sc.imageUrl;
    // Strip a thin scanlation watermark band first (preserves frame size),
    // then blank enclosed bubbles, crop risky edge-bubble bands and trim
    // non-artwork bands so the artwork fills the frame.
    markStudioActivity(`blank:${sc.id}`, true);
    let result: Awaited<ReturnType<typeof cleanAndCropScenePanel>> | null = null;
    try {
      const debanded = await removeWatermarkBand(originalUrl).catch(() => originalUrl);
      result = await withTimeout(
        cleanAndCropScenePanel(debanded || originalUrl, { trim: true, bubbleCropFallback: true }),
        CLEAN_TIMEOUT_MS,
        null
      );
    } finally {
      markStudioActivity(`blank:${sc.id}`, false);
    }
    if (!result) throw new Error(`Speech bubble blanking timed out for scene ${sc.id}`);

    // Upload whenever the cleaner produced inline image data — even when
    // `changed` is false. A panel that only had a scanlation watermark band
    // removed (before bubble detection) comes back as a re-encoded data URI
    // with changed=false; left inline it would bloat the project and be
    // stripped from the localStorage mirror, blanking the panel on reload.
    let imageUrl = result.imageUrl;
    if (imageUrl.startsWith('data:')) {
      markStudioActivity('blank:upload', true);
      try {
        imageUrl = await persistBatchAsset(projectId || 'project', 'panel', sc.id, imageUrl);
      } finally {
        markStudioActivity('blank:upload', false);
      }
    }
    return {
      imageUrl,
      uncleanedImageUrl: originalUrl,
      originalImageUrl: originalUrl,
      isSpeechBubbleCleaned: result.changed,
      bubbleBatchVersion: BUBBLE_BATCH_VERSION
    };
  };

  /**
   * Quiet core behind "Blank All Speech Bubbles" and the Run Everything
   * pipeline. Blanks speech bubble text for every panel not yet processed by
   * this batch version. Each finished panel is uploaded to the server and
   * committed to the project immediately, so:
   *   - refreshing keeps everything finished so far;
   *   - clicking again skips finished panels and continues with the rest;
   *   - panels with no visible bubbles are still marked done (no rework).
   * `quiet` skips the global status/timer/error writes; `onProgress` still
   * reports live counts so the orchestrator can show combined progress.
   */
  const runBubbleCleanBatch = async (
    options: {
      quiet?: boolean;
      onProgress?: (done: number, total: number, remaining: number) => void;
    } = {}
  ): Promise<{ ran: boolean; finished: number; failed: number; remaining: number; total: number }> => {
    const { quiet = false, onProgress } = options;
    await hydrationPromiseRef.current;
    if (bubbleBatchRunningRef.current) {
      const scenes = projectRef.current.scenes;
      return {
        ran: false,
        finished: 0,
        failed: 0,
        remaining: scenes.filter((sc) => !isBubbleBatchDone(sc)).length,
        total: scenes.length
      };
    }
    const start = projectRef.current;
    if (!start.scenes || start.scenes.length === 0) {
      if (!quiet) setErrorMessage('No scenes to process.');
      return { ran: false, finished: 0, failed: 0, remaining: 0, total: 0 };
    }
    const pending = start.scenes.filter((sc) => !isBubbleBatchDone(sc));
    if (pending.length === 0) {
      if (!quiet) {
        setErrorMessage(null);
        triggerCompletionNotification(
          'Speech Bubbles Already Cleaned',
          `All ${start.scenes.length} panels have already been blanked and saved.`
        );
      }
      return { ran: false, finished: 0, failed: 0, remaining: 0, total: start.scenes.length };
    }

    bubbleBatchRunningRef.current = true;
    setIsCleaningBubbles(true);
    if (!quiet) {
      setIsProcessing(true);
      setErrorMessage(null);
      setProcessingTimer({
        startTime: Date.now(),
        current: start.scenes.length - pending.length,
        total: start.scenes.length,
        taskName: 'Blanking speech bubbles'
      });
      setStatusMessage(
        `Blanking speech bubbles: resuming at panel ${start.scenes.length - pending.length + 1}/${start.scenes.length} (${pending.length} remaining)...`
      );
    }
    const total = start.scenes.length;
    const alreadyDone = total - pending.length;
    let finishedThisRun = 0;
    let failedThisRun = 0;

    try {
      // Canvas cleaning is mostly synchronous main-thread work, but each panel
      // still waits on image load, server upload and commit, so a few workers
      // overlap those waits without piling thousands of panels into memory
      // (the old unbounded Promise.all did that). Failed panels are retried in
      // short sweeps after the main pass so a transient timeout recovers in-run.
      const CONCURRENCY = Math.min(4, pending.length);
      const MAX_RETRY_SWEEPS = 2;
      const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      const failedIds = new Set<string>();
      let queue: RecapScene[] = pending;
      let nextIndex = 0;

      const worker = async () => {
        while (true) {
          const index = nextIndex++;
          if (index >= queue.length) return;
          const queued = queue[index];
          // Re-read the live scene: it may have been removed or already
          // finished by another worker while this one was busy.
          const live = projectRef.current.scenes.find((s) => s.id === queued.id);
          if (!live || isBubbleBatchDone(live)) {
            failedIds.delete(queued.id);
            continue;
          }

          try {
            const patch = await cleanScenePanelToAsset(projectRef.current.id, live);
            let applied = false;
            commitProject((prev) => {
              const idx = prev.scenes.findIndex((s) => s.id === live.id);
              if (idx < 0) return prev;
              applied = true;
              const scenes = prev.scenes.slice();
              scenes[idx] = { ...scenes[idx], ...patch };
              return { ...prev, scenes, updatedAt: Date.now() };
            });
            if (!applied) continue;
            finishedThisRun++;
            failedIds.delete(live.id);
          } catch (err) {
            failedIds.add(live.id);
            console.warn(
              `Speech bubble blanking failed for scene ${live.id}; leaving it pending for retry:`,
              err
            );
            continue;
          }

          const currentDone = alreadyDone + finishedThisRun;
          const left = Math.max(0, pending.length - finishedThisRun);
          onProgress?.(currentDone, total, left);
          if (!quiet) {
            setProcessingTimer((prev) => (prev ? { ...prev, current: currentDone } : prev));
            setStatusMessage(
              `Blanking speech bubbles: ${currentDone}/${total} done` +
              (left > 0 ? ` (${left} remaining)...` : '...')
            );
          }
        }
      };

      const runQueue = async (items: RecapScene[]) => {
        queue = items;
        nextIndex = 0;
        await Promise.all(
          Array.from({ length: Math.min(CONCURRENCY, items.length) }, () => worker())
        );
      };

      await runQueue(pending);

      // Retry sweep: only panels that actually failed this run and are still
      // pending in the live project. Successful ones drop out via failedIds.
      for (let sweep = 0; sweep < MAX_RETRY_SWEEPS && failedIds.size > 0; sweep++) {
        const retry = pending.filter((sc) => {
          if (!failedIds.has(sc.id)) return false;
          const live = projectRef.current.scenes.find((s) => s.id === sc.id);
          return !!live && !isBubbleBatchDone(live);
        });
        if (retry.length === 0) break;
        await sleep(600 * (sweep + 1));
        await runQueue(retry);
      }
      failedThisRun = failedIds.size;

      const finalScenes = projectRef.current.scenes;
      const doneTotal = finalScenes.filter((sc) => isBubbleBatchDone(sc)).length;
      const remaining = finalScenes.length - doneTotal;
      if (!quiet) {
        if (remaining > 0 || failedThisRun > 0) {
          setErrorMessage(
            `Speech bubble blanking paused: ${finishedThisRun} panel${finishedThisRun === 1 ? '' : 's'} finished this run, ` +
            `${remaining} still pending. Finished panels are saved — click "Continue Blanking Bubbles" to retry the rest.`
          );
        } else {
          triggerCompletionNotification(
            'Speech Bubbles Cleaned',
            `All ${doneTotal} panel${doneTotal === 1 ? '' : 's'} are blanked and saved (${finishedThisRun} finished this run).`
          );
        }
      }
      return { ran: true, finished: finishedThisRun, failed: failedThisRun, remaining, total: finalScenes.length };
    } catch (e: any) {
      if (!quiet) setErrorMessage(`Speech bubble blanking error: ${e.message}`);
      const scenesNow = projectRef.current.scenes;
      return {
        ran: true,
        finished: finishedThisRun,
        failed: failedThisRun,
        remaining: scenesNow.filter((sc) => !isBubbleBatchDone(sc)).length,
        total: scenesNow.length
      };
    } finally {
      bubbleBatchRunningRef.current = false;
      setIsCleaningBubbles(false);
      if (!quiet) {
        setIsProcessing(false);
        setProcessingTimer(null);
        setStatusMessage('');
      }
    }
  };

  /**
   * Blank speech bubble text for every panel that still needs it (resumable).
   */
  const handleCleanAllSpeechBubbles = async () => {
    await runBubbleCleanBatch({});
  };

  /**
   * Upgrade legacy `auto` / `cross-fade` / `whip-zoom` transitions to smart,
   * beat-aware, non-repeating moves. Manual picks (transitionManual) and
   * already-rich transitions are preserved. Changing transitions changes the
   * export timeline hash, so a finished render should be re-rendered to see it.
   */
  const handleUpgradeTransitions = () => {
    const current = projectRef.current;
    const preview = upgradeLegacyTransitions(current.scenes || []);
    if (preview.changed === 0) {
      setStatusMessage('Transitions are already smart and varied — manual picks are preserved.');
      setTimeout(() => setStatusMessage(''), 4500);
      return;
    }
    commitProject((prev) => {
      const result = upgradeLegacyTransitions(prev.scenes || []);
      return result.changed > 0 ? { ...prev, scenes: result.scenes, updatedAt: Date.now() } : prev;
    });
    setStatusMessage(
      `Upgraded ${preview.changed} transition${preview.changed === 1 ? '' : 's'} to beat-aware, non-repeating moves. ` +
      'Preview now; re-render the 1080p video to burn them in (the new timeline starts a fresh render hash).'
    );
    setTimeout(() => setStatusMessage(''), 7000);
  };

  // Opt-in "Auto-upgrade transitions on import/load" (default OFF). Quick,
  // idempotent check: once upgraded there are no legacy-auto scenes left.
  useEffect(() => {
    if (!project.settings?.autoUpgradeTransitions) return;
    const scenes = project.scenes || [];
    if (scenes.length === 0) return;
    const hasLegacy = scenes.some((s) => sceneNeedsTransitionUpgrade(s));
    if (!hasLegacy) return;
    const upgraded = upgradeLegacyTransitions(scenes);
    if (upgraded.changed === 0) return;
    commitProject((prev) => {
      const result = upgradeLegacyTransitions(prev.scenes || []);
      return result.changed > 0 ? { ...prev, scenes: result.scenes, updatedAt: Date.now() } : prev;
    });
    setStatusMessage(
      `Auto-upgraded ${upgraded.changed} legacy transition${upgraded.changed === 1 ? '' : 's'} to smart varied ones.`
    );
    setTimeout(() => setStatusMessage(''), 5000);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, project.settings?.autoUpgradeTransitions, project.scenes]);

  /**
   * Patch the persisted Run Everything pipeline state (or clear it with null).
   * Goes through commitProject so it is applied against the freshest project
   * and autosaved immediately — a refresh keeps the pipeline stage.
   */
  const patchAutoPipeline = (patch: Partial<AutoPipelineState> | null): RecapProject => {
    return commitProject((prev) => {
      const now = Date.now();
      if (patch === null) {
        if (!prev.autoPipeline) return prev;
        const { autoPipeline: _dropped, ...rest } = prev;
        return { ...rest, updatedAt: now };
      }
      const base: AutoPipelineState = prev.autoPipeline ?? {
        startedAt: now,
        privacy: 'unlisted',
        stage: 'prep',
        updatedAt: now
      };
      return {
        ...prev,
        autoPipeline: { ...base, ...patch, updatedAt: now },
        updatedAt: now
      };
    });
  };

  /**
   * One-click "Run Everything": blank speech bubbles AND voice all panels in
   * parallel (each panel is committed and autosaved as it finishes), then jump
   * to Step 5 where the pipeline renders the 1080p video and uploads it to
   * YouTube as Unlisted.
   *
   * Resumable by design: nothing that is already done is redone. If either
   * prep pass cannot finish, the stage becomes "paused" and the button turns
   * into "Continue Everything" — clicking it continues with the remaining
   * panels only. If prep is fully done and the render/upload stage has not
   * finished (failed, or the tab was refreshed), clicking continues at render.
   */
  const handleRunEverything = async () => {
    if (autoPipelineRunningRef.current) return;
    await hydrationPromiseRef.current;
    const start = projectRef.current;
    if (!start.scenes || start.scenes.length === 0) {
      setErrorMessage('No scenes to process — import or build a project first.');
      return;
    }

    const narrated = start.scenes.filter((s) => (s.narration || '').trim());
    const pendingBlank = start.scenes.filter((sc) => !isBubbleBatchDone(sc)).length;
    const pendingVoice = narrated.filter((s) => !s.audioUrl).length;
    const prevStage = start.autoPipeline?.stage;
    const prevStageIsRenderSide = prevStage === 'render' || prevStage === 'uploading' || prevStage === 'paused' || prevStage === 'error';

    // Prep is already complete: nothing to blank or voice. Continue at the
    // render/upload stage (if the last pipeline had not finished) or say so.
    if (pendingBlank === 0 && pendingVoice === 0) {
      setErrorMessage(null);
      if (prevStageIsRenderSide || prevStage === 'prep') {
        patchAutoPipeline({
          stage: 'render',
          error: undefined,
          message: 'All panels blanked & voiced. Rendering 1080p video and uploading to YouTube (Unlisted)...'
        });
        setCurrentStep(5);
        return;
      }
      patchAutoPipeline({
        stage: 'done',
        error: undefined,
        message: `All ${start.scenes.length} panels are blanked and all ${narrated.length} narrated panels are voiced.`
      });
      triggerCompletionNotification(
        'Everything Already Prepared',
        `All ${start.scenes.length} panels are blanked and ${narrated.length} narrated panels are voiced. Nothing left to run.`
      );
      return;
    }

    setErrorMessage(null);

    // Preflight before a long unattended run: the cloned-voice server and the
    // YouTube connection must both be ready, otherwise stop before wasting work.
    const [voiceStatus, ytStatus] = await Promise.all([
      fetch('/api/local-tts/status')
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      fetch('/api/youtube/status')
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
    ]);

    if (!voiceStatus?.online) {
      const reason =
        'Run Everything needs the cloned-voice server on port 8880. Start it with "npm run tts:voice" in a second terminal (or run "npm run dev:local"), then click Run Everything again.';
      patchAutoPipeline({ stage: 'error', error: reason });
      setErrorMessage(reason);
      return;
    }
    if (!ytStatus?.configured) {
      const reason =
        'Run Everything uploads to YouTube, but YouTube is not configured. Add YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET to .env, restart the Studio server, then try again.';
      patchAutoPipeline({ stage: 'error', error: reason });
      setErrorMessage(reason);
      return;
    }
    if (!ytStatus?.connected) {
      const reason = ytStatus?.reauthRequired
        ? 'Run Everything uploads to YouTube, but the YouTube authorization expired or was revoked. Open Step 5 and click "Connect YouTube" to sign in again, then click Continue Everything.'
        : 'Run Everything uploads to YouTube, but no YouTube channel is connected yet. Open Step 5 and click "Connect YouTube" first, then click Continue Everything.';
      patchAutoPipeline({ stage: 'error', error: reason });
      setErrorMessage(reason);
      return;
    }

    // Long timelines are fine now: the 1080p export renders in short
    // scene-aligned parts, uploads each to the Studio server and frees the
    // memory, then ffmpeg muxes audio and joins the parts losslessly. No
    // multi-hour full-video confirm / OOM warning is needed any more.

    autoPipelineRunningRef.current = true;
    setIsAutoPipelineRunning(true);
    setIsProcessing(true);

    const startedAt = Date.now();
    patchAutoPipeline({
      startedAt: start.autoPipeline?.startedAt ?? startedAt,
      privacy: 'unlisted',
      stage: 'prep',
      error: undefined,
      message: 'Blanking bubbles and voicing panels in parallel...',
      uploadedUrl: undefined,
      uploadedAt: undefined,
      // A brand-new run starts a fresh render + YouTube upload job.
      uploadId: undefined,
      renderId: undefined
    });

    const blankTotal = start.scenes.length;
    const voiceTotal = narrated.length;
    let blankDone = blankTotal - pendingBlank;
    let voiceDoneBase = voiceTotal - pendingVoice;
    let voiceDone = voiceDoneBase;

    const updateBanner = () => {
      setStatusMessage(
        `Running Everything — blanking ${blankDone}/${blankTotal} · voicing ${voiceDone}/${voiceTotal} (in parallel)`
      );
      setProcessingTimer((prev) =>
        prev ? { ...prev, current: Math.min(prev.total, blankDone + voiceDone) } : prev
      );
    };

    setProcessingTimer({
      startTime: startedAt,
      current: blankDone + voiceDone,
      total: blankTotal + voiceTotal,
      taskName: 'Run Everything'
    });
    updateBanner();

    const runPrepPass = () =>
      Promise.all([
        runBubbleCleanBatch({
          quiet: true,
          onProgress: (done) => {
            blankDone = done;
            updateBanner();
          }
        }),
        runVoiceBatchCore({
          quiet: true,
          onSceneDone: (_sceneId, doneInRun) => {
            voiceDone = Math.min(voiceTotal, voiceDoneBase + doneInRun);
            updateBanner();
          }
        })
      ]);

    try {
      await runPrepPass();

      // Both prep passes are resumable and only touch panels that are still
      // missing work, so if something cut a pass short while the server is
      // healthy, continue automatically instead of stopping on "Prep paused"
      // and making the user click again. Only a reachable-server check decides:
      // a missing voice server still pauses for the user to start it.
      for (let retryPass = 0; retryPass < 3; retryPass++) {
        const nowScenes = projectRef.current.scenes;
        const leftBlank = nowScenes.filter((sc) => !isBubbleBatchDone(sc)).length;
        const leftVoice = nowScenes.filter((s) => (s.narration || '').trim() && !s.audioUrl).length;
        if (leftBlank === 0 && leftVoice === 0) break;
        if (leftVoice > 0) {
          const voiceAlive = await fetch(`/api/local-tts/status?t=${Date.now()}`, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null);
          if (!voiceAlive?.online) break;
        }
        voiceDoneBase = voiceTotal - leftVoice;
        voiceDone = voiceDoneBase;
        blankDone = blankTotal - leftBlank;
        setStatusMessage(
          `Run Everything — finishing ${leftBlank} panel${leftBlank === 1 ? '' : 's'} to blank and ${leftVoice} line${leftVoice === 1 ? '' : 's'} to voice...`
        );
        await new Promise((resolve) => setTimeout(resolve, 2500));
        await runPrepPass();
      }

      const after = projectRef.current.scenes;
      const remainingBlank = after.filter((sc) => !isBubbleBatchDone(sc)).length;
      const remainingVoice = after.filter((s) => (s.narration || '').trim() && !s.audioUrl).length;
      blankDone = blankTotal - remainingBlank;
      voiceDone = voiceTotal - remainingVoice;

      if (remainingBlank > 0 || remainingVoice > 0) {
        const msg =
          `Prep paused — ${remainingBlank} panel${remainingBlank === 1 ? '' : 's'} still to blank and ` +
          `${remainingVoice} still to voice. Finished panels are saved. ` +
          `Click "Continue Everything" to pick up where it left off.`;
        patchAutoPipeline({ stage: 'paused', message: msg, error: msg });
        setErrorMessage(msg);
        return;
      }

      patchAutoPipeline({
        stage: 'render',
        error: undefined,
        message:
          'All panels blanked & voiced. Rendering the 1080p video and uploading it to YouTube as Unlisted...'
      });
      triggerCompletionNotification(
        'Blank + Voice Complete',
        `All ${after.length} panels blanked and ${voiceTotal} voiced. Opening Export to render and upload as Unlisted.`
      );
      setCurrentStep(5);
    } catch (e: any) {
      const msg = `Run Everything error: ${e?.message || e}`;
      patchAutoPipeline({ stage: 'error', error: msg });
      setErrorMessage(msg);
    } finally {
      autoPipelineRunningRef.current = false;
      setIsAutoPipelineRunning(false);
      setIsProcessing(false);
      setStatusMessage('');
      setProcessingTimer(null);
    }
  };

  /**
   * Generates grounded viral YouTube packaging (Titles, Description, Tags)
   * from the chapter's real script + timeline, persists it on the project and
   * returns it so an upload that is waiting can send it immediately.
   */
  /**
   * Persist the user's own upload metadata (title / description / tags) onto
   * the project's youtubePackaging so the automatic render+upload (and any
   * upload after a refresh/resume) sends exactly what they typed.
   */
  const handleSaveYouTubeMetadata = (patch: {
    customTitle?: string;
    customDescription?: string;
    customTags?: string[];
  }) => {
    const now = Date.now();
    let merged: YouTubePackaging | null = null;
    commitProject((prev) => {
      const base: YouTubePackaging = prev.youtubePackaging ?? {
        titles: [],
        description: '',
        tags: []
      };
      merged = { ...base, ...patch, customUpdatedAt: now };
      return { ...prev, youtubePackaging: merged, updatedAt: now };
    });
    if (merged) {
      packagingRef.current = merged;
      setPackaging(merged);
    }
  };

  const triggerPackagingGeneration = async (currentProj = project): Promise<YouTubePackaging | null> => {
    setIsGeneratingPackaging(true);
    try {
      const scenesSummary = currentProj.scenes
        .map(s => (s.narration || '').trim())
        .filter(Boolean)
        .join(' ');
      const { timeline, durationSeconds } = buildPackagingTimeline(currentProj.scenes);
      const sameProject = packagingRef.current && projectRef.current?.id === currentProj.id;
      const avoidTitles = sameProject
        ? (packagingRef.current?.titles || []).map(t => t.title)
        : [];
      const res = await fetch('/api/generate-packaging', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          seriesTitle: currentProj.seriesTitle,
          chapterTitle: currentProj.chapterTitle,
          scenesSummary,
          timeline,
          durationSeconds,
          avoidTitles,
          openRouterKey
        })
      });
      if (!res.ok) return null;
      const data = (await res.json()) as YouTubePackaging;
      if (!data || !Array.isArray(data.titles) || data.titles.length === 0) return null;
      setPackaging(data);
      packagingRef.current = data;
      // Persist alongside the project so a reload keeps the same titles and
      // description (the uploader reads these, never hardcoded defaults).
      // Uses commitProject so projectRef stays in sync with the running
      // pipeline/background renderer (a later commit must not drop this).
      // Fresh AI packaging carries no custom overrides, so regenerating
      // naturally clears the user's previous custom title/description/tags.
      commitProject(prev =>
        prev.id === currentProj.id ? { ...prev, youtubePackaging: data, updatedAt: Date.now() } : prev
      );
      return data;
    } catch (e) {
      console.warn('Packaging generation error:', e);
      return null;
    } finally {
      setIsGeneratingPackaging(false);
    }
  };

  /**
   * Manual Split: Splits active panel into 2 separate scenes
   */
  const handleSplitScene = async (index: number) => {
    const scene = project.scenes[index];
    if (!scene) return;
    try {
      const [sceneA, sceneB] = await splitSceneAtPoint(scene, 0.5);
      const newScenes = [...project.scenes];
      newScenes.splice(index, 1, sceneA, sceneB);
      setProject({ ...project, scenes: newScenes });
    } catch (e: any) {
      setErrorMessage(`Split error: ${e.message}`);
    }
  };

  /**
   * Manual Merge: Stitches two consecutive scenes vertically into one
   */
  const handleMergeScene = async (index: number) => {
    if (index >= project.scenes.length - 1) return;
    const sceneA = project.scenes[index];
    const sceneB = project.scenes[index + 1];
    try {
      const merged = await mergeConsecutiveScenes(sceneA, sceneB);
      const newScenes = [...project.scenes];
      newScenes.splice(index, 2, merged);
      setProject({ ...project, scenes: newScenes });
    } catch (e: any) {
      setErrorMessage(`Merge error: ${e.message}`);
    }
  };

  const handleMoveScene = (index: number, direction: 'left' | 'right') => {
    const newIdx = direction === 'left' ? index - 1 : index + 1;
    if (newIdx < 0 || newIdx >= project.scenes.length) return;
    const scenes = [...project.scenes];
    const temp = scenes[index];
    scenes[index] = scenes[newIdx];
    scenes[newIdx] = temp;
    setProject({ ...project, scenes });
  };

  /**
   * Auto-slices any multi-panel vertical strips in project into individual one-by-one scenes
   */
  const handleAutoSliceAllStrips = async () => {
    setIsProcessing(true);
    setStatusMessage('Scanning and auto-slicing vertical strips into individual scenes...');
    try {
      const { updatedScenes, slicedCount } = await autoSliceAllProjectStrips(project.scenes);
      if (slicedCount > 0) {
        setProject(prev => ({
          ...prev,
          scenes: updatedScenes,
          updatedAt: Date.now()
        }));
      }
    } catch (e: any) {
      console.warn('Auto-slice strips error:', e);
    } finally {
      setIsProcessing(false);
      setStatusMessage('');
    }
  };

  /**
   * Fast Auto-Purge: Directly detects & removes anti-scraper cards, content warnings, and blanks
   */
  const handlePurgeJunkCards = async () => {
    setIsProcessing(true);
    setStatusMessage('Purging scanlation cards, anti-scraper warnings & filler scenes...');
    try {
      const { prunedScenes, prunedCount } = await autoPruneAndFormatScenes(project.scenes);
      if (prunedCount > 0) {
        setProject(prev => ({
          ...prev,
          scenes: prunedScenes,
          updatedAt: Date.now()
        }));
        setStatusMessage(`Successfully purged ${prunedCount} junk / promo / warning card scenes.`);
        triggerCompletionNotification(
          'Timeline Cleaned',
          `Removed ${prunedCount} promo, anti-scraper, and warning cards from the video timeline.`
        );
      } else {
        setStatusMessage('No junk or promo scenes detected in current timeline.');
      }
    } catch (err) {
      console.warn('Purge junk cards error:', err);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleDeleteScene = (index: number) => {
    if (project.scenes.length <= 1) {
      setErrorMessage('A recap project must have at least one scene.');
      return;
    }
    const removedScene = project.scenes[index];
    const filtered = project.scenes.filter((_, idx) => idx !== index);
    const reindexed = filtered.map((s, idx) => ({ ...s, panelIndex: idx }));
    setProject(prev => ({
      ...prev,
      scenes: reindexed,
      // Remember the deletion: without this a script re-run would pull the panel
      // back out of the pruned pool.
      removedPanelIds: removedScene?.id
        ? Array.from(new Set([...(prev.removedPanelIds || []), removedScene.id]))
        : prev.removedPanelIds,
      updatedAt: Date.now()
    }));
    setStatusMessage(`Scene ${index + 1} deleted. Storyline automatically bridged across remaining ${reindexed.length} scenes.`);
    setTimeout(() => setStatusMessage(''), 4000);
  };

  const handleAddScene = () => {
    const lastScene = project.scenes[project.scenes.length - 1];
    const newScene: RecapScene = {
      id: 'scene-' + Date.now(),
      panelIndex: project.scenes.length,
      sourceIndex: Math.max(
        0,
        ...project.scenes.map(s => (typeof s.sourceIndex === 'number' ? s.sourceIndex : 0)),
        ...(project.prunedPanels || []).map(s => (typeof s.sourceIndex === 'number' ? s.sourceIndex : 0))
      ) + 1,
      imageUrl: lastScene?.imageUrl || '',
      narration: 'As the battle reaches its boiling point, our hero unlocks an unexpected trump card.',
      duration: 4.5,
      cameraMotion: 'zoom-in',
      transition: 'flash-cut',
      sfx: 'none'
    };
    setProject({ ...project, scenes: [...project.scenes, newScene] });
  };

  const handleNewProject = () => {
    // Clearing the store is explicit here; the autosave guard refuses to let an
    // empty project erase a chapter, so a plain setProject would leave the old
    // chapter to reappear on the next reload.
    clearProjectStorage();
    clearProjectFromIDB().catch(() => {});
    setProject(createDefaultProject());
    setPackaging(null);
    setDetectedChapters([]);
    setCurrentStep(1);
    setStatusMessage('Started new recap project.');
    setTimeout(() => setStatusMessage(''), 3000);
  };

  const handleImportProject = async (file: File) => {
    try {
      let imported = await importProjectFromFile(file);
      // Subtle opt-in: upgrade legacy transitions on import when enabled in the
      // project's settings. Default OFF keeps imported timelines byte-identical.
      if (imported.settings?.autoUpgradeTransitions && imported.scenes?.length) {
        const upgraded = upgradeLegacyTransitions(imported.scenes);
        if (upgraded.changed > 0) {
          imported = { ...imported, scenes: upgraded.scenes, updatedAt: Date.now() };
          setStatusMessage(
            `Imported project — auto-upgraded ${upgraded.changed} legacy transition${upgraded.changed === 1 ? '' : 's'}.`
          );
          setTimeout(() => setStatusMessage(''), 5000);
        }
      }
      setProject(imported);
      setPackaging(imported.youtubePackaging ?? null);
      if (imported.scenes && imported.scenes.length > 0) {
        setCurrentStep(4);
      } else {
        setCurrentStep(1);
      }
    } catch (e: any) {
      setErrorMessage(`Import error: ${e.message}`);
    }
  };

  const handleProceedToExport = async () => {
    setIsProcessing(true);
    try {
      // -----------------------------------------------------------------------
      // Audio gate: the recap is not finished output until every narrated scene
      // has voice, so render anything missing before the export screen opens.
      // -----------------------------------------------------------------------
      setStatusMessage('Checking narration audio before export...');
      const { failed: voiceFailures } = await synthesizeScenes({ label: 'Generating narration audio' });

      // Graft in audio that finished but has not committed to React state yet
      // (state updates land after the await resolves).
      const voicedScenes = projectRef.current.scenes.map((sc) => {
        if (sc.audioUrl) return sc;
        const result = renderedVoiceRef.current.get(sc.id);
        // Only graft a render that still matches the current words.
        if (!result || result.narrationHash !== narrationHash(sc.narration)) return sc;
        return { ...sc, audioUrl: result.audioUrl, duration: result.duration, wordTimings: result.wordTimings };
      });

      const unvoiced = voicedScenes.filter((sc) => (sc.narration || '').trim() && !sc.audioUrl);
      if (unvoiced.length > 0) {
        const sceneNumbers = unvoiced
          .slice(0, 8)
          .map((sc) => sc.panelIndex + 1)
          .join(', ');
        setErrorMessage(
          `Export blocked: narration audio is missing for ${unvoiced.length} scene${unvoiced.length === 1 ? '' : 's'} ` +
          `(${sceneNumbers}${unvoiced.length > 8 ? ', …' : ''}). ` +
          `Make sure the cloned-voice server is running (npm run tts:voice, port 8880), then click "Proceed to Export" again.` +
          (voiceFailures.length > 0 ? ' The last synthesis attempt failed.' : '')
        );
        return;
      }

      // In accordance with user director directive: Speech bubbles are only covered at the very end when exporting
      setStatusMessage('Final Pass Complete: Seamlessly covering speech bubbles for 16:9 video export...');
      const cleanedScenes: RecapScene[] = [];
      const CLEAN_BATCH = 4;
      for (let i = 0; i < voicedScenes.length; i += CLEAN_BATCH) {
        const batch = voicedScenes.slice(i, i + CLEAN_BATCH);
        const batchResults = await Promise.all(batch.map(async (sc) => {
          if (isBubbleBatchDone(sc)) {
            // Already blanked, trimmed and hosted by the resumable batch pass:
            // never redo finished panels at export time.
            return sc;
          }
          if (sc.isSpeechBubbleCleaned && sc.imageUrl !== sc.uncleanedImageUrl) {
            // Already blanked in Step 3/4: still trim any large non-artwork
            // bands so the exported frame is filled by artwork.
            try {
              const trimmedUrl = await trimBlankDialogueEdges(sc.imageUrl);
              return trimmedUrl === sc.imageUrl ? sc : { ...sc, imageUrl: trimmedUrl };
            } catch {
              return sc;
            }
          }
          try {
            const source = sc.uncleanedImageUrl || sc.originalImageUrl || sc.imageUrl;
            const debanded = await removeWatermarkBand(source).catch(() => source);
            const result = await cleanAndCropScenePanel(debanded || source, { trim: true, bubbleCropFallback: true });
            return {
              ...sc,
              imageUrl: result.imageUrl,
              uncleanedImageUrl: source,
              originalImageUrl: source,
              isSpeechBubbleCleaned: true
            };
          } catch (err) {
            console.warn('Speech bubble blanking error for scene:', err);
            return sc;
          }
        }));
        cleanedScenes.push(...batchResults);
      }
      // Opt-in "auto-upgrade transitions on export": applied right before the
      // export screen opens so the render hash reflects the upgraded timeline.
      const exportScenes = projectRef.current.settings?.autoUpgradeTransitions
        ? upgradeLegacyTransitions(cleanedScenes).scenes
        : cleanedScenes;
      const updated = {
        ...projectRef.current,
        scenes: exportScenes,
        updatedAt: Date.now()
      };
      setProject(updated);
      if (!packaging) triggerPackagingGeneration(updated);
      setCurrentStep(5);
    } finally {
      setIsProcessing(false);
      setStatusMessage('');
    }
  };

  // Banner info for the background chunk renderer that overlaps prep.
  const bgRenderSummary =
    bgRenderInfo && bgRenderInfo.totalChunks > 0
      ? `Background render: ${bgRenderInfo.chunksDone}/${bgRenderInfo.totalChunks} chunks ready${
          bgRenderInfo.rendering
            ? ` — ${bgRenderInfo.status || 'encoding next chunk'}`
            : bgRenderInfo.status
              ? ` — ${bgRenderInfo.status}`
              : ''
        }`
      : '';
  const bgRenderBusy = !!bgRenderInfo && (bgRenderInfo.rendering || !!bgRenderInfo.status);
  const showBgChip =
    !!bgRenderSummary && (bgRenderInfo!.chunksDone > 0 || bgRenderBusy) && !!statusMessage;

  return (
    <div className="min-h-screen bg-[#0b0c10] text-gray-100 flex flex-col font-sans selection:bg-amber-500 selection:text-black">
      
      {/* 5-Step Workflow Header Navigation */}
      <NavigationStepper
        currentStep={currentStep}
        onSelectStep={setCurrentStep}
        maxAccessibleStep={getMaxAccessibleStep()}
        project={project}
        onOpenSettings={() => setIsSettingsOpen(true)}
        onNewProject={handleNewProject}
        onExportProject={() => exportProjectToFile(project)}
        onImportProject={handleImportProject}
        aiProviderStatus={aiProviderStatus}
      />

      {/* Main Multi-Step Workspace */}
      <main className="flex-1 w-full px-3 sm:px-4 flex flex-col">
        {/* Global Live Progress & Estimated Time Banner */}
        {(isProcessing || isGeneratingTTS || isGeneratingPackaging || bgRenderBusy) && (
          <div className="max-w-7xl mx-auto w-full my-2.5 p-3 rounded-xl bg-gradient-to-r from-amber-500/15 via-purple-500/15 to-blue-500/15 border border-amber-500/30 text-amber-200 text-xs flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 shadow-xl backdrop-blur-md">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="w-4 h-4 border-2 border-amber-400 border-t-transparent rounded-full animate-spin shrink-0" />
              <span className="font-semibold text-white">
                {statusMessage || (bgRenderBusy ? bgRenderSummary : 'Processing in background...')}
              </span>
              {showBgChip && (
                <span className="text-[11px] font-mono bg-black/50 px-2 py-0.5 rounded-md border border-emerald-500/25 text-emerald-300">
                  {bgRenderSummary}
                </span>
              )}
            </div>
            <ProgressTimerBadge timer={processingTimer} />
          </div>
        )}

        {errorMessage && currentStep >= 4 && (
          <div className="max-w-7xl mx-auto w-full my-3 p-3.5 rounded-xl bg-red-500/10 border border-red-500/30 text-red-200 text-xs flex items-center justify-between gap-3 shadow-lg">
            <div className="flex items-center gap-2.5">
              <span className="font-bold text-red-400">Notice:</span>
              <span>{errorMessage}</span>
            </div>
            <button
              onClick={() => setErrorMessage(null)}
              className="text-gray-400 hover:text-white p-1 rounded hover:bg-gray-800 cursor-pointer"
            >
              ✕
            </button>
          </div>
        )}
        
        <Suspense fallback={<div className="flex items-center justify-center py-24 text-zinc-400 text-sm">Loading studio step...</div>}>
        {/* Step 1: Upload Manga Link or Raw Comic Files */}
        {currentStep === 1 && (
          <Step1Upload
            onProcessUrl={handleProcessUrl}
            onBatchUploadFiles={handleBatchUploadFiles}
            onLoadAgentProject={handleLoadAgentProject}
            isProcessing={isProcessing}
            statusMessage={statusMessage}
            errorMessage={errorMessage}
            onClearError={() => setErrorMessage(null)}
          />
        )}

        {/* Step 2: Select Chapters from Discovered List */}
        {currentStep === 2 && (
          <Step2ChapterSelect
            chapters={detectedChapters}
            seriesTitle={project.seriesTitle}
            onUpdateSeriesTitle={(t) => setProject({ ...project, seriesTitle: t })}
            onConfirmChapters={handleConfirmChapters}
            onBack={() => setCurrentStep(1)}
            isProcessing={isProcessing}
            statusMessage={statusMessage}
            errorMessage={errorMessage}
            onClearError={() => setErrorMessage(null)}
            aiProviderStatus={aiProviderStatus}
          />
        )}

        {/* Step 3: Panel Slicing & Scene Editing */}
        {currentStep === 3 && (
          <Step3PanelSlicing
            scenes={project.scenes}
            chapterStoryArc={project.chapterStoryArc}
            onReanalyzeChapterArc={handleReanalyzeChapterArc}
            onExtractScenesVision={handleExtractScenesVision}
            onUpdateScenes={(sc) => setProject({ ...project, scenes: sc, prunedPanels: [] })}
            onSplitScene={handleSplitScene}
            onMergeScene={handleMergeScene}
            onDeleteScene={handleDeleteScene}
            onMoveScene={handleMoveScene}
            onProceedToScripting={handleProceedToScripting}
            onBack={() => detectedChapters.length > 1 ? setCurrentStep(2) : setCurrentStep(1)}
            isProcessing={isProcessing}
            statusMessage={statusMessage}
            errorMessage={errorMessage}
            onClearError={() => setErrorMessage(null)}
            aiProviderStatus={aiProviderStatus}
          />
        )}

        {/* Step 4: AI Scripting & Narration Studio */}
        {currentStep === 4 && (
          <Profiler
            id="Step4"
            onRender={(_id, phase, actualDuration, baseDuration) => {
              if (actualDuration >= 120) {
                renderDebug('react-render', {
                  id: 'Step4',
                  phase,
                  ms: Math.round(actualDuration),
                  baseMs: Math.round(baseDuration)
                });
              }
            }}
          >
          <Step4Scripting
            project={project}
            onUpdateProject={setProject}
            onRegenerateTTS={handleRegenerateTTS}
  onCleanAllSpeechBubbles={handleCleanAllSpeechBubbles}
            onSynthesizeAllVoices={handleSynthesizeAllVoices}
            onRegenerateFullScript={handleProceedToScripting}
            onAutoSliceStrips={handleAutoSliceAllStrips}
            onUpgradeTransitions={handleUpgradeTransitions}
            onPurgeJunkCards={handlePurgeJunkCards}
            onSplitScene={handleSplitScene}
            onMergeScene={handleMergeScene}
            onDeleteScene={handleDeleteScene}
            onMoveScene={handleMoveScene}
            onAddScene={handleAddScene}
            onProceedToExport={handleProceedToExport}
            onBack={() => setCurrentStep(3)}
            isGeneratingTTS={isGeneratingTTS}
            isGeneratingScript={isProcessing}
            isCleaningBubbles={isCleaningBubbles}
            onRunEverything={handleRunEverything}
            isAutoPipelineRunning={isAutoPipelineRunning}
            statusMessage={statusMessage}
            aiProviderStatus={aiProviderStatus}
          />
          </Profiler>
        )}

        {/* Step 5: Export, Thumbnail Studio & YouTube Direct Upload */}
        {currentStep === 5 && (
          <Step5Export
            project={project}
            onUpdateProject={(p) => {
              // Step 5 only edits settings + thumbnail. Merge just those fields
              // against the freshest project so a render/upload progress commit
              // can never be overwritten by a stale snapshot.
              commitProject((prev) => ({
                ...prev,
                settings: p.settings,
                thumbnailUrl: p.thumbnailUrl,
                updatedAt: Date.now()
              }));
            }}
            packaging={packaging}
            onGeneratePackaging={() => triggerPackagingGeneration(project)}
            onBack={() => setCurrentStep(4)}
            onNewProject={handleNewProject}
            isGeneratingPackaging={isGeneratingPackaging}
            aiProviderStatus={aiProviderStatus}
            missingVoiceCount={project.scenes.filter(s => (s.narration || '').trim() && !s.audioUrl).length}
            onEnsureAudio={handleEnsureAudio}
            isGeneratingVoice={isGeneratingTTS}
            onPipelineChange={patchAutoPipeline}
            onSaveMetadata={handleSaveYouTubeMetadata}
          />
        )}
        </Suspense>

      </main>

      {/* Global Studio Settings Drawer (Voice, BGM, AI Failover) */}
      <GlobalSettingsDrawer
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        settings={project.settings}
        onUpdateSettings={(s) => setProject({ ...project, settings: s })}
        openRouterKey={openRouterKey}
        onUpdateOpenRouterKey={handleUpdateOpenRouterKey}
        geminiKey={geminiKey}
        onUpdateGeminiKey={handleUpdateGeminiKey}
        nvidiaKey={nvidiaKey}
        onUpdateNvidiaKey={handleUpdateNvidiaKey}
        aiProviderStatus={aiProviderStatus}
      />

      {/* Overnight Black Screen mode button (visible in every step) */}
      {!isBlackScreen && (
        <button
          type="button"
          onClick={() => setIsBlackScreen(true)}
          title="Turn the screen fully black while the workflow keeps running (overnight mode). Press Esc or double-click to exit."
          className="fixed bottom-4 left-4 z-[60] px-3 py-2 rounded-full bg-gray-900/95 hover:bg-black text-gray-300 hover:text-white border border-gray-700 text-xs font-bold flex items-center gap-1.5 shadow-xl cursor-pointer transition-colors"
        >
          <MonitorOff className="w-3.5 h-3.5" />
          <span>Black Screen</span>
        </button>
      )}
      <BlackScreenOverlay active={isBlackScreen} onExit={exitBlackScreen} />

      {/* Floating Completion Toast Alert */}
      {toastNotification && (
        <div className="fixed bottom-5 right-5 z-50 max-w-sm w-full p-4 rounded-xl bg-gray-900/95 border border-emerald-500/50 text-white shadow-2xl shadow-emerald-950/40 backdrop-blur-md flex items-start gap-3">
          <div className="p-2 rounded-lg bg-emerald-500/20 text-emerald-400 shrink-0 mt-0.5">
            <CheckCircle2 className="w-5 h-5" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center justify-between gap-1">
              <h4 className="font-extrabold text-xs text-white">{toastNotification.title}</h4>
              <button
                onClick={() => setToastNotification(null)}
                className="text-gray-400 hover:text-white p-0.5 rounded cursor-pointer"
              >
                ✕
              </button>
            </div>
            <p className="text-[11px] text-gray-300 mt-1 leading-relaxed">{toastNotification.message}</p>
          </div>
        </div>
      )}

    </div>
  );
}
