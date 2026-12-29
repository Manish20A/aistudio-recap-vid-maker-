import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { scrapeMangaUrl } from './scraper.js';
import { handleProxyImage } from './proxyService.js';
import {
  generateRecapScript,
  generateStoryboardRecapScript,
  generateYouTubePackaging,
  generateFallbackRecapScript,
  analyzeChapterStoryArc,
  analyzeScenesVision,
  buildLlmChatFn,
  resetProviderHealth
} from './geminiService.js';
import { generateNeuralTTS, checkLocalTTSStatus } from './ttsService.js';
import { runBatchLocalOCR, runPageLocalOCR } from './localOcrService.js';
import { buildPageTextMap } from './pageTextMap.js';
import { reconstructStory, renderReconstructionBlock, confirmUnknownClaims } from './storyReconstruction.js';
import { buildStoryBeats, renderBeatBlock } from './storyBeats.js';
import { verifyScript, verificationWarnings } from './scriptVerification.js';
import { critiqueScript, renderCritiqueWarnings } from './scriptCritic.js';
import { rewriteFlaggedSentences } from './scriptRepair.js';
import { detectAndMergeNewCharacters, discoverAndTrackCharacters } from './aiCharacterLearner.js';
import { hasAvailableProvider, getProviderStatus } from './aiOrchestrator.js';
import { resetOpenRouterPool } from './openRouterPool.js';
import { agentRouter } from './agentMode.js';
import { sanitizeTimelinePayload } from '../utils/packaging.js';
import {
  youtubeStatusHandler,
  youtubeOAuthStartHandler,
  youtubeOAuthCallbackHandler,
  youtubeDisconnectHandler,
  youtubeUploadInitHandler,
  youtubeUploadHandler,
  youtubeUploadFromRenderHandler,
  youtubeUploadProgressHandler
} from './youtubeUpload.js';
import { renderRouter } from './renderPipeline.js';

export const apiRouter = Router();

// 0. Agent Mode: filesystem-first sessions for external coding agents
//    (scrape -> slices/OCR -> contact sheets -> validate -> finalize project).
apiRouter.use('/agent', agentRouter);

// 0b. Direct YouTube upload: real Google OAuth (tokens stay server-side) and
//     resumable video upload that defaults to Unlisted.
apiRouter.get('/youtube/status', youtubeStatusHandler);
apiRouter.get('/youtube/oauth/start', youtubeOAuthStartHandler);
apiRouter.get('/youtube/oauth/callback', youtubeOAuthCallbackHandler);
apiRouter.post('/youtube/disconnect', youtubeDisconnectHandler);
apiRouter.post('/youtube/upload/init', youtubeUploadInitHandler);
// Upload the server-side finished render (no 40 GB browser upload / memory hit).
apiRouter.post('/youtube/upload/:uploadId/from-render', youtubeUploadFromRenderHandler);
apiRouter.get('/youtube/upload/:uploadId/progress', youtubeUploadProgressHandler);
// Legacy raw-body upload retained for compatibility.
apiRouter.post('/youtube/upload/:uploadId', youtubeUploadHandler);

// Segmented 1080p render storage: low-memory browser parts + server-side audio
// mux and lossless concat. Keeps multi-hour renders out of the tab's memory.
apiRouter.use('/render', renderRouter);

// One OCR per page at a time. Two tabs (or the automatic pass plus the manual
// Character Sheet button) can ask for the same page simultaneously; without
// this they both launch a 60-90s EasyOCR read and duplicate the CPU cost.
const pageOcrInFlight = new Map<string, Promise<Awaited<ReturnType<typeof runPageLocalOCR>>>>();


// 1. Image Proxy endpoint (bypasses CORS and Referer restrictions)
apiRouter.get('/proxy-image', handleProxyImage);

// 1b. Local Kokoro / Piper TTS Status Endpoint
apiRouter.get('/local-tts/status', async (req, res) => {
  const url = (req.query.url as string) || undefined;
  const status = await checkLocalTTSStatus(url);
  return res.json(status);
});

// AI Provider Status Endpoint (debugging / user visibility)
apiRouter.get('/ai-status', (_req, res) => {
  res.json({ providers: getProviderStatus(), hasAvailable: hasAvailableProvider() });
});

// 1c. Crash-proof project snapshot on disk.
//
// IndexedDB is the studio's real store, but a renderer crash or an error-screen
// reset can take the whole origin with it: three full runs were lost that way.
// The browser posts a snapshot here after every change, and startup restores it
// when the origin has nothing left. Audio is dropped (it is regenerable and the
// bulk of the payload); artwork and narration are kept so a restore needs no
// re-scrape, no OCR and no re-script.
const AUTOSAVE_DIR = path.resolve(process.cwd(), 'scratch', 'autosave');
const AUTOSAVE_FILE = path.join(AUTOSAVE_DIR, 'current.json');

apiRouter.post('/project-autosave', (req, res) => {
  try {
    const project = req.body?.project;
    if (!project || !Array.isArray(project.scenes)) {
      return res.status(400).json({ error: 'project.scenes is required' });
    }
    fs.mkdirSync(AUTOSAVE_DIR, { recursive: true });
    // Only inline base64 audio is dropped (it is huge and regenerable). Audio
    // clips persisted as server URLs under /api/batch-assets are kept so a
    // refresh / restore never forgets which panels were already voiced.
    const slim = {
      ...project,
      scenes: project.scenes.map((s: any) => ({
        ...s,
        audioUrl:
          typeof s.audioUrl === 'string' && s.audioUrl.startsWith('data:') ? '' : s.audioUrl || ''
      })),
      savedAt: Date.now()
    };
    const json = JSON.stringify(slim);
    // Write through a temp file so a crash mid-write never leaves a truncated
    // snapshot that the next boot would refuse to parse.
    const tmp = `${AUTOSAVE_FILE}.tmp`;
    fs.writeFileSync(tmp, json, 'utf-8');
    fs.renameSync(tmp, AUTOSAVE_FILE);
    return res.json({ ok: true, bytes: json.length, scenes: slim.scenes.length });
  } catch (error: any) {
    console.warn('[Autosave] snapshot failed:', error?.message || error);
    return res.status(500).json({ error: String(error?.message || error) });
  }
});

apiRouter.get('/project-autosave', (_req, res) => {
  try {
    // A cached snapshot is worse than no snapshot: the browser revalidates, gets
    // a 304, and quietly restores an older script over the current one.
    res.set('Cache-Control', 'no-store, max-age=0');
    if (!fs.existsSync(AUTOSAVE_FILE)) return res.json({ project: null });
    const raw = fs.readFileSync(AUTOSAVE_FILE, 'utf-8');
    return res.json({ project: JSON.parse(raw) });
  } catch (error: any) {
    return res.json({ project: null, error: String(error?.message || error) });
  }
});

// 1d. Resumable batch assets: cleaned speech-bubble panels and narration clips.
//
// "Blank All Speech Bubbles" and "Voice All Panels" run over thousands of
// panels, so each finished panel/clip is uploaded here as a file and the scene
// only stores the returned URL. The bytes survive a refresh (or a wiped origin)
// and the project stays small enough for IndexedDB / localStorage / snapshots.
const BATCH_ASSETS_DIR = path.resolve(process.cwd(), 'scratch', 'batch_assets');
const BATCH_ASSET_MAX_BYTES = 64 * 1024 * 1024;

const BATCH_ASSET_MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/webm': 'webm'
};

const BATCH_ASSET_EXT_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  webm: 'audio/webm'
};

function batchAssetSegment(raw: unknown, fallback: string, maxLength = 96): string {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, maxLength);
  return cleaned || fallback;
}

function batchProjectKey(raw: unknown): string {
  return batchAssetSegment(raw, 'project', 80);
}

function batchAssetFileStem(raw: unknown, fallback: string): string {
  // Deterministic and collision-resistant: readable sanitized id plus a short
  // hash of the exact scene id, so two ids that sanitize alike never collide.
  const safe = batchAssetSegment(raw, fallback, 64);
  const hash = crypto.createHash('sha1').update(String(raw ?? '')).digest('hex').slice(0, 10);
  return `${safe}-${hash}`;
}

apiRouter.post('/batch-assets', (req, res) => {
  try {
    const { projectId, kind, sceneId, dataUri } = req.body || {};
    if (kind !== 'panel' && kind !== 'audio') {
      return res.status(400).json({ error: 'kind must be "panel" or "audio"' });
    }
    if (typeof sceneId !== 'string' || !sceneId.trim()) {
      return res.status(400).json({ error: 'sceneId is required' });
    }
    const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(String(dataUri || ''));
    if (!match) {
      return res.status(400).json({ error: 'dataUri must be a base64 data URI' });
    }
    const mime = match[1].toLowerCase();
    const ext = BATCH_ASSET_MIME_TO_EXT[mime];
    if (!ext || (kind === 'panel' ? !mime.startsWith('image/') : !mime.startsWith('audio/'))) {
      return res.status(400).json({ error: `Unsupported ${kind} mime type: ${mime}` });
    }
    const buffer = Buffer.from(match[2], 'base64');
    if (!buffer.length) {
      return res.status(400).json({ error: 'Empty asset payload' });
    }
    if (buffer.length > BATCH_ASSET_MAX_BYTES) {
      return res.status(413).json({ error: 'Asset is too large' });
    }

    const projectKey = batchProjectKey(projectId);
    const dir = path.join(BATCH_ASSETS_DIR, projectKey, kind);
    fs.mkdirSync(dir, { recursive: true });
    const fileName = `${batchAssetFileStem(sceneId, 'scene')}.${ext}`;
    const abs = path.join(dir, fileName);
    const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, abs);

    const version = crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 12);
    const url =
      `/api/batch-assets/${encodeURIComponent(projectKey)}/${kind}/` +
      `${encodeURIComponent(fileName)}?v=${version}`;
    return res.json({ ok: true, url, bytes: buffer.length, mime });
  } catch (error: any) {
    console.warn('[BatchAssets] save failed:', error?.message || error);
    return res.status(500).json({ error: String(error?.message || error) });
  }
});

apiRouter.get('/batch-assets/:projectId/:kind/:file', (req, res) => {
  const kind = String(req.params.kind || '');
  const file = String(req.params.file || '');
  const projectKey = batchProjectKey(req.params.projectId);
  if (kind !== 'panel' && kind !== 'audio') {
    return res.status(404).json({ error: 'asset_not_found' });
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file) || file.includes('..')) {
    return res.status(404).json({ error: 'asset_not_found' });
  }
  const ext = file.split('.').pop()?.toLowerCase() || '';
  const mime = BATCH_ASSET_EXT_TO_MIME[ext];
  if (!mime) return res.status(404).json({ error: 'asset_not_found' });

  const dir = path.join(BATCH_ASSETS_DIR, projectKey, kind);
  const abs = path.join(dir, file);
  if (!abs.startsWith(dir + path.sep) || !fs.existsSync(abs)) {
    return res.status(404).json({ error: 'asset_not_found' });
  }
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', req.query.v ? 'private, max-age=31536000, immutable' : 'no-cache');
  return res.sendFile(abs);
});

// 2. Comic / Manga Scraper endpoint
apiRouter.post('/scrape', async (req, res) => {
  resetOpenRouterPool();
  resetProviderHealth();
  const { url } = req.body;
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ error: 'Valid URL is required' });
  }

  try {
    const scraped = await scrapeMangaUrl(url);
    if (scraped.imageUrls.length === 0) {
      return res.status(422).json({
        error: 'No comic artwork panels could be extracted from this page. Try uploading the chapter images directly or check if the URL requires logging in.'
      });
    }
    return res.json(scraped);
  } catch (error: any) {
    console.error('Error during scraping:', error);
    const code = error.message?.includes('Cloudflare') ? 'CLOUDFLARE_BLOCK' :
                 error.message?.includes('bot protection') ? 'BOT_PROTECTION' :
                 'SCRAPE_ERROR';
    return res.status(500).json({
      error: `Scraping failed: ${error?.message || 'Unable to connect to source website.'}`,
      code
    });
  }
});

// 2b. Pre-Slicing Chapter Story Arc & Character Analysis
apiRouter.post('/analyze-chapter', async (req, res) => {
  const { pages, seriesTitle, openRouterKey, geminiKey } = req.body;
  if (!pages || !Array.isArray(pages) || pages.length === 0) {
    return res.status(400).json({ error: 'Pages array is required' });
  }

  try {
    // The arc pass is a hint, not a gate. A slow vision provider once kept this
    // endpoint pending for ten minutes and the whole run looked frozen, so the
    // analysis is capped; past the cap the caller continues with no synopsis.
    const ARC_DEADLINE_MS = 240000;
    const analysis = analyzeChapterStoryArc(pages, seriesTitle, openRouterKey, geminiKey);
    const timeout = new Promise<null>((resolve) => {
      const t = setTimeout(() => resolve(null), ARC_DEADLINE_MS);
      if (typeof (t as any).unref === 'function') (t as any).unref();
    });
    const result = await Promise.race([analysis, timeout]);
    if (!result) {
      console.warn(`[AnalyzeChapter] Arc analysis exceeded ${ARC_DEADLINE_MS / 1000}s; continuing without a synopsis.`);
      return res.json({
        seriesTitle: seriesTitle || 'Manhwa Chapter',
        genreTone: 'Dramatic Story Arc',
        synopsis: 'The synopsis pass timed out; the chapter is read panel by panel below.',
        characters: [],
        extractedDialogue: [],
        panelSummaries: [],
        keyMoments: [],
        fullNarrativeFlow: '',
        analyzedPageCount: pages.length
      });
    }
    return res.json({ ...result });
  } catch (error: any) {
    console.error('Error analyzing chapter arc:', error);
    return res.status(500).json({
      error: `Analysis failed: ${error?.message || 'Server error'}`,
      code: 'ANALYSIS_ERROR',
      hasProvider: hasAvailableProvider()
    });
  }
});

// 2c. Autonomous Multi-Modal Character Detection & Expansion
apiRouter.post('/detect-characters', async (req, res) => {
  const { panels, existingDossier, seriesTitle, localConfig, openRouterKey, geminiKey, printedNames } = req.body;
  if (!panels || !Array.isArray(panels)) {
    return res.status(400).json({ error: 'Panels array is required' });
  }

  try {
    const panelsInput = panels.map((p, idx) => ({
      panelIndex: p.panelIndex ?? p.index ?? idx,
      ocrText: p.ocrText || '',
      visualDescription: p.visualDescription || ''
    }));

    // Build LLM chat function from user keys (Gemini > NVIDIA > OpenRouter) so
    // discovery runs the LLM synthesis path instead of pure regex.
    const llmChat = buildLlmChatFn(geminiKey, openRouterKey);

    if (Array.isArray(existingDossier) && existingDossier.length > 0) {
      const result = detectAndMergeNewCharacters(existingDossier, panelsInput, seriesTitle);
      return res.json({
        characterDossier: result.updatedDossier,
        addedCharacters: result.addedCharacters,
        newCount: result.addedCharacters.length
      });
    } else {
      const names = Array.isArray(printedNames)
        ? printedNames.filter((name: unknown): name is string => typeof name === 'string' && name.trim().length > 1)
            .map((name: string) => name.replace(/\s+/g, ' ').trim().slice(0, 60))
            .slice(0, 24)
        : [];
      const result = await discoverAndTrackCharacters(panelsInput, seriesTitle, llmChat, names);
      return res.json({
        characters: result.characters,
        characterDossier: result.characterDossier,
        addedCharacters: result.characterDossier,
        newCount: result.characterDossier.length
      });
    }
  } catch (error: any) {
    console.error('Error detecting characters:', error);
    return res.status(500).json({ error: `Character detection failed: ${error?.message || 'Server error'}` });
  }
});

// 2c. Sliced Scene Computer Vision & OCR Extraction
apiRouter.post('/extract-scenes-vision', async (req, res) => {
  const { scenes, openRouterKey, geminiKey } = req.body;
  if (!scenes || !Array.isArray(scenes) || scenes.length === 0) {
    return res.status(400).json({ error: 'Scenes array is required' });
  }

  try {
    const result = await analyzeScenesVision(scenes, openRouterKey, geminiKey);
    return res.json({ scenes: result });
  } catch (error: any) {
    console.error('Error extracting scenes vision:', error);
    return res.status(500).json({ error: `Vision extraction failed: ${error?.message || 'Server error'}` });
  }
});

// 2d. Storyboard Contact Sheet Bulk Vision Extraction
apiRouter.post('/extract-storyboard-vision', async (req, res) => {
  const { storyboards, openRouterKey, geminiKey } = req.body;
  if (!storyboards || !Array.isArray(storyboards) || storyboards.length === 0) {
    return res.status(400).json({ error: 'Storyboards array is required' });
  }

  try {
    const result = await generateStoryboardRecapScript(storyboards, undefined, undefined, openRouterKey, geminiKey);
    return res.json({ scenes: result.scenes });
  } catch (error: any) {
    console.error('Error extracting storyboard vision:', error);
    return res.status(500).json({ error: `Storyboard vision extraction failed: ${error?.message || 'Server error'}` });
  }
});

// 2e. Fast Local OCR Batch Endpoint (EasyOCR)
apiRouter.post('/ocr-batch', async (req, res) => {
  const { panels } = req.body;
  if (!panels || !Array.isArray(panels) || panels.length === 0) {
    return res.status(400).json({ error: 'panels array is required' });
  }

  try {
    const textMap = await runBatchLocalOCR(panels);
    const results = panels.map((p, idx) => {
      const pIdx = p.index ?? p.panelIndex ?? idx;
      return {
        index: pIdx,
        text: textMap.get(pIdx) || ''
      };
    });
    return res.json({ results });
  } catch (err: any) {
    console.warn('[API] OCR batch error:', err);
    return res.status(500).json({ error: err?.message || 'OCR failed' });
  }
});

// 2f. Page-level text map (Phase B): OCR each full page once, then assign its
// printed lines to the crops whose slice ranges contain them. Cached per URL so
// re-running a chapter does not re-read 19 tall pages.
apiRouter.post('/page-text-map', async (req, res) => {
  const { pages, force } = req.body || {};
  if (!Array.isArray(pages) || pages.length === 0) {
    return res.status(400).json({ error: 'pages array is required' });
  }

  const cacheDir = path.resolve(process.cwd(), '.temp_ocr', 'page-cache');
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
  } catch {}

  const resolveImageUrl = (raw: string): string => {
    if (!raw) return '';
    if (raw.startsWith('/api/proxy-image')) {
      try {
        const parsed = new URL(raw, 'http://localhost');
        return parsed.searchParams.get('url') || raw;
      } catch {
        return raw;
      }
    }
    return raw;
  };

  const cacheKey = (url: string) =>
    crypto.createHash('sha1').update(url).digest('hex').slice(0, 20);

  const loadCachedRows = (url: string) => {
    try {
      const file = path.join(cacheDir, `${cacheKey(url)}.json`);
      if (!fs.existsSync(file)) return null;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (!parsed || !Array.isArray(parsed.rows)) return null;
      return parsed as {
        url: string;
        rows: any[];
        width?: number;
        height?: number;
        cachedAt?: number;
      };
    } catch {
      return null;
    }
  };

  const saveCachedRows = (
    url: string,
    data: { rows: any[]; width?: number; height?: number }
  ) => {
    try {
      const file = path.join(cacheDir, `${cacheKey(url)}.json`);
      fs.writeFileSync(
        file,
        JSON.stringify({ url, ...data, cachedAt: Date.now() }, null, 0),
        'utf-8'
      );
    } catch (err) {
      console.warn('[API] Could not cache page OCR:', err);
    }
  };

  const results: any[] = [];
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i] || {};
    const rawUrl = typeof page.url === 'string' ? page.url : '';
    const keyScheme = page.keyScheme === 'sourceIndex' ? 'sourceIndex' : 'panelIndex';
    const panels = (Array.isArray(page.panels) ? page.panels : [])
      .map((p: any) => ({
        panelIndex: Number(p?.panelIndex),
        top: Number(p?.top),
        bottom: Number(p?.bottom)
      }))
      .filter(
        (p: any) =>
          Number.isFinite(p.panelIndex) &&
          Number.isFinite(p.top) &&
          Number.isFinite(p.bottom)
      );

    if (!rawUrl) {
      results.push(
        buildPageTextMap({
          sourcePageUrl: '',
          rows: [],
          panels,
          error: 'missing page url',
          keyScheme
        })
      );
      continue;
    }

    const url = resolveImageUrl(rawUrl);
    let cached = force ? null : loadCachedRows(url);
    if (!cached) {
      console.log(`[API] Page text OCR ${i + 1}/${pages.length}: ${url}`);
      let ocrPromise = pageOcrInFlight.get(url);
      if (!ocrPromise) {
        ocrPromise = runPageLocalOCR(url).finally(() => {
          pageOcrInFlight.delete(url);
        });
        pageOcrInFlight.set(url, ocrPromise);
      }
      const ocr = await ocrPromise;
      if (!ocr.error) {
        cached = { url, rows: ocr.rows, width: ocr.width, height: ocr.height };
        saveCachedRows(url, cached);
      } else {
        results.push(
          buildPageTextMap({
            sourcePageUrl: rawUrl,
            rows: [],
            panels,
            error: ocr.error,
            keyScheme
          })
        );
        continue;
      }
    }

    results.push(
      buildPageTextMap({
        sourcePageUrl: rawUrl,
        rows: cached.rows,
        panels,
        pageWidth: cached.width,
        pageHeight: cached.height,
        keyScheme
      })
    );
  }

  return res.json({ pages: results });
});

// 3. Recap Storytelling Script Generator (Scene-Specific + Story Arc)
apiRouter.post('/generate-script', async (req, res) => {
  const { panels, seriesTitle, chapterStoryArc, openRouterKey, geminiKey, chapterMemory } = req.body;
  if (!panels || !Array.isArray(panels) || panels.length === 0) {
    return res.status(400).json({ error: 'Panels array is required' });
  }

  try {
    const result = await generateRecapScript(panels, seriesTitle, chapterStoryArc, openRouterKey, geminiKey);
    return res.json(result);
  } catch (error: any) {
    console.warn('Script generation exception, serving robust fallback script:', error);
    const fallback = generateFallbackRecapScript(panels.length, seriesTitle, chapterStoryArc, panels);
    return res.json(fallback);
  }
});

// 3b. Storyboard Contact Sheet Bulk Vision & Recap Script Generator
apiRouter.post('/generate-storyboard-script', async (req, res) => {
  const { storyboards, seriesTitle, chapterTitle, chapterStoryArc, openRouterKey, geminiKey, characterRoster, storyTone, storyDensity, targetMinutes, narrationWpm, seriesKey, characterRegistry, storyMemory, characterBible, pageText } = req.body;
  if (!storyboards || !Array.isArray(storyboards) || storyboards.length === 0) {
    return res.status(400).json({ error: 'Storyboards array is required' });
  }

  try {
    const result = await generateStoryboardRecapScript(
      storyboards,
      seriesTitle,
      chapterStoryArc,
      openRouterKey,
      geminiKey,
      Array.isArray(characterRoster) ? characterRoster : undefined,
      storyTone,
      typeof storyDensity === 'number' ? storyDensity : undefined,
      typeof targetMinutes === 'number' ? targetMinutes : undefined,
      typeof narrationWpm === 'number' ? narrationWpm : undefined,
      {
        seriesKey: typeof seriesKey === 'string' ? seriesKey : undefined,
        characterRegistry: Array.isArray(characterRegistry) ? characterRegistry : undefined,
        storyMemory: storyMemory && typeof storyMemory === 'object' ? storyMemory : undefined,
        characterBible: characterBible && typeof characterBible === 'object'
          ? characterBible
          : undefined
      },
      pageText && typeof pageText === 'object' && Array.isArray(pageText.panels)
        ? pageText
        : undefined,
      // Chapter title (with any scanlation-site suffix) lets the opening card
      // guard recognise a cover by its printed title and keeps it out of the
      // recap; the sequence is otherwise returned exactly as generated.
      typeof chapterTitle === 'string' ? chapterTitle : undefined
    );
    // The script pipeline already applies its own per-sentence salvage, beat
    // dedupe and silent-hold rules. Post-filtering scenes here dropped silent
    // beat holds and could delete a deliberate pause; return the result intact.
    console.log(`[API] /generate-storyboard-script returned ${result.scenes?.length ?? 0} scenes`);
    return res.json(result);
  } catch (error: any) {
    console.warn('Storyboard script generation failed:', error);
    return res.status(503).json({
      error: error?.message || 'Storyboard script generation failed. No fallback narration was generated.',
      retryable: true
    });
  }
});

// 3c. Chronological story reconstruction (single stage, text-only).
//
//    Reads every panel in reading order and returns the chapter's event timeline
//    with observed / stated / inferred / unknown provenance. This is the same
//    stage that runs automatically inside /generate-storyboard-script; the
//    endpoint exists so the timeline can be inspected or reused without
//    generating narration.
apiRouter.post('/reconstruct-story', async (req, res) => {
  const { panels, pageText, seriesTitle, chapterTitle, openRouterKey, geminiKey } = req.body;
  if (!Array.isArray(panels) || panels.length === 0) {
    return res.status(400).json({ error: 'panels array is required' });
  }

  const chat = buildLlmChatFn(geminiKey, openRouterKey, { stage: 'reconstruction' });
  if (!chat) {
    return res.status(503).json({ error: 'No text provider is configured' });
  }

  try {
    const normalizedPanels = panels.map((panel: any, position: number) => {
      const index = Number.isFinite(panel?.index)
        ? Number(panel.index)
        : Number.isFinite(panel?.panelIndex)
          ? Number(panel.panelIndex)
          : position;
      return {
        index,
        visual: typeof panel?.visual === 'string'
          ? panel.visual
          : typeof panel?.visualDescription === 'string'
            ? panel.visualDescription
            : '',
        ocr: typeof panel?.ocr === 'string'
          ? panel.ocr
          : typeof panel?.ocrText === 'string'
            ? panel.ocrText
            : '',
        characters: Array.isArray(panel?.characters) ? panel.characters : [],
        action: panel?.action ?? panel?.actionRead,
        understanding: panel?.understanding
      };
    });

    const rawReconstruction = await reconstructStory(chat, {
      panels: normalizedPanels,
      pageText: pageText && typeof pageText === 'object' && Array.isArray(pageText.panels)
        ? pageText
        : undefined,
      seriesTitle: typeof seriesTitle === 'string' ? seriesTitle : undefined,
      chapterTitle: typeof chapterTitle === 'string' ? chapterTitle : undefined
    });
    if (!rawReconstruction) {
      return res.status(422).json({ error: 'Story reconstruction returned no events' });
    }
    const confirmation = confirmUnknownClaims(rawReconstruction, normalizedPanels);
    return res.json({
      reconstruction: confirmation.reconstruction,
      confirmation: confirmation.report,
      block: renderReconstructionBlock(confirmation.reconstruction)
    });
  } catch (error: any) {
    console.warn('Story reconstruction exception:', error);
    return res.status(500).json({ error: error?.message || 'Story reconstruction failed' });
  }
});

// 3d. Story beat planning (single stage, text-only).
//
//    Ranks the reconstructed timeline into the beats the recap must carry. The
//    same stage runs automatically inside /generate-storyboard-script before
//    selection; this endpoint exposes the beat sheet on its own.
apiRouter.post('/generate-story-beats', async (req, res) => {
  const { reconstruction, panels, seriesTitle, chapterTitle, openRouterKey, geminiKey } = req.body;
  if (!reconstruction || !Array.isArray(reconstruction.events) || reconstruction.events.length === 0) {
    return res.status(400).json({ error: 'reconstruction.events is required' });
  }

  const chat = buildLlmChatFn(geminiKey, openRouterKey, { stage: 'reconstruction' });
  if (!chat) {
    return res.status(503).json({ error: 'No text provider is configured' });
  }

  try {
    const normalizedPanels = Array.isArray(panels)
      ? panels.map((panel: any, position: number) => {
          const index = Number.isFinite(panel?.index)
            ? Number(panel.index)
            : Number.isFinite(panel?.panelIndex)
              ? Number(panel.panelIndex)
              : position;
          return {
            index,
            visual: typeof panel?.visual === 'string'
              ? panel.visual
              : typeof panel?.visualDescription === 'string'
                ? panel.visualDescription
                : '',
            ocr: typeof panel?.ocr === 'string'
              ? panel.ocr
              : typeof panel?.ocrText === 'string'
                ? panel.ocrText
                : '',
            characters: Array.isArray(panel?.characters) ? panel.characters : [],
            action: panel?.action ?? panel?.actionRead,
            understanding: panel?.understanding
          };
        })
      : undefined;

    // Apply the same confirmation pass the live pipeline uses, so a beat cannot
    // be built from an unknown event the panels do not support.
    const confirmation = confirmUnknownClaims(reconstruction, normalizedPanels || []);

    const plan = await buildStoryBeats(chat, {
      reconstruction: confirmation.reconstruction,
      panels: normalizedPanels,
      seriesTitle: typeof seriesTitle === 'string' ? seriesTitle : undefined,
      chapterTitle: typeof chapterTitle === 'string' ? chapterTitle : undefined
    });
    if (!plan) {
      return res.status(422).json({ error: 'Story beat planning returned no beats' });
    }
    return res.json({
      plan,
      confirmation: confirmation.report,
      block: renderBeatBlock(plan)
    });
  } catch (error: any) {
    console.warn('Story beat planning exception:', error);
    return res.status(500).json({ error: error?.message || 'Story beat planning failed' });
  }
});

// 3e. Script grounding check (single stage, deterministic, no provider).
//
//    Compares finished narration against the reconstructed timeline for
//    temporal leakage, inference narrated as fact, and unsupported numbers.
//    Runs automatically inside /generate-storyboard-script; this endpoint
//    exposes the same check so a script can be audited or repaired on its own.
// Panel refs from an external caller are untrusted. Keep finite numbers only
// and sort them so the verifier always sees a stable window.
function normalizePanelRefs(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const refs = Array.from(
    new Set(value.map((ref) => Number(ref)).filter((ref) => Number.isFinite(ref)))
  ).sort((a, b) => a - b);
  return refs.length > 0 ? refs : undefined;
}

function normalizeSentenceRefs(value: unknown): Array<{ text: string; panelRefs: number[] }> | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: Array<{ text: string; panelRefs: number[] }> = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const text = typeof record.text === 'string' ? record.text.trim() : '';
    const refs = normalizePanelRefs(record.panelRefs ?? record.panels);
    if (text && refs) out.push({ text, panelRefs: refs });
  }
  return out.length > 0 ? out : undefined;
}

apiRouter.post('/verify-script', async (req, res) => {
  const { scenes, reconstruction, knownNames, repairTemporal, earlyTolerance } = req.body;
  if (!Array.isArray(scenes) || scenes.length === 0) {
    return res.status(400).json({ error: 'scenes[] is required' });
  }

  const normalizedScenes = scenes.map((scene: any, position: number) => ({
    panelIndex: Number.isFinite(scene?.panelIndex) ? Number(scene.panelIndex) : position,
    panelRefs: normalizePanelRefs(scene?.panelRefs),
    sentenceRefs: normalizeSentenceRefs(scene?.sentenceRefs),
    narration: typeof scene?.narration === 'string' ? scene.narration : '',
    ocrText: typeof scene?.ocrText === 'string' ? scene.ocrText : '',
    visualDescription: typeof scene?.visualDescription === 'string' ? scene.visualDescription : '',
    characters: Array.isArray(scene?.characters) ? scene.characters.filter((name: unknown) => typeof name === 'string') : []
  }));

  try {
    const result = verifyScript(
      {
        scenes: normalizedScenes,
        reconstruction: reconstruction && Array.isArray(reconstruction.events) ? reconstruction : undefined,
        knownNames: Array.isArray(knownNames) ? knownNames.filter((name: unknown) => typeof name === 'string') : undefined
      },
      {
        repairTemporal: repairTemporal === true,
        earlyTolerance: Number.isFinite(earlyTolerance) ? Number(earlyTolerance) : undefined
      }
    );
    return res.json(result);
  } catch (error: any) {
    console.warn('Script verification exception:', error);
    return res.status(500).json({ error: error?.message || 'Script verification failed' });
  }
});

// 3f. Optional LLM script critic (opt-in; the auto pipeline does NOT call this).
//
//    The deterministic verifier catches mechanical grounding errors. This layer
//    asks a model to read the finished script against the reconstructed timeline
//    and report contradictions, invented claims and ordering problems. It costs
//    a provider call, so it is only run when a caller asks for it.
apiRouter.post('/critique-script', async (req, res) => {
  const { scenes, reconstruction, seriesTitle, chapterTitle, openRouterKey, geminiKey, windowScenes } = req.body || {};
  if (!Array.isArray(scenes) || scenes.length === 0) {
    return res.status(400).json({ error: 'scenes[] is required' });
  }
  if (!reconstruction || !Array.isArray(reconstruction.events) || reconstruction.events.length === 0) {
    return res.status(400).json({ error: 'reconstruction.events is required for a grounded critique' });
  }

  const chat = buildLlmChatFn(geminiKey, openRouterKey, { stage: 'critic' });
  if (!chat) {
    return res.status(503).json({ error: 'No text provider is configured' });
  }

  const normalizedScenes = scenes.map((scene: any, position: number) => ({
    panelIndex: Number.isFinite(scene?.panelIndex) ? Number(scene.panelIndex) : position,
    narration: typeof scene?.narration === 'string' ? scene.narration : '',
    visualDescription: typeof scene?.visualDescription === 'string' ? scene.visualDescription : '',
    ocrText: typeof scene?.ocrText === 'string' ? scene.ocrText : ''
  }));

  try {
    const critique = await critiqueScript(chat, {
      scenes: normalizedScenes,
      reconstruction,
      seriesTitle: typeof seriesTitle === 'string' ? seriesTitle : undefined,
      chapterTitle: typeof chapterTitle === 'string' ? chapterTitle : undefined,
      windowScenes: Number.isFinite(windowScenes) ? Number(windowScenes) : undefined
    });
    if (!critique) {
      return res.status(422).json({ error: 'Script critique returned no result' });
    }
    return res.json({
      critique,
      warnings: renderCritiqueWarnings(critique)
    });
  } catch (error: any) {
    console.warn('Script critique exception:', error);
    return res.status(500).json({ error: error?.message || 'Script critique failed' });
  }
});

// 3g. Optional grounded rewrite (opt-in; the auto pipeline only calls this when
//     ENABLE_SCRIPT_REWRITE is set). Audits the script, asks a model to repair
//     each flagged sentence in place, then re-verifies and removes any temporal
//     leak the rewrite could not fix.
apiRouter.post('/repair-script', async (req, res) => {
  const { scenes, reconstruction, knownNames, seriesTitle, chapterTitle, openRouterKey, geminiKey } = req.body || {};
  if (!Array.isArray(scenes) || scenes.length === 0) {
    return res.status(400).json({ error: 'scenes[] is required' });
  }

  const normalizedScenes = scenes.map((scene: any, position: number) => ({
    panelIndex: Number.isFinite(scene?.panelIndex) ? Number(scene.panelIndex) : position,
    panelRefs: normalizePanelRefs(scene?.panelRefs),
    sentenceRefs: normalizeSentenceRefs(scene?.sentenceRefs),
    narration: typeof scene?.narration === 'string' ? scene.narration : '',
    ocrText: typeof scene?.ocrText === 'string' ? scene.ocrText : '',
    visualDescription: typeof scene?.visualDescription === 'string' ? scene.visualDescription : '',
    characters: Array.isArray(scene?.characters)
      ? scene.characters.filter((name: unknown) => typeof name === 'string')
      : []
  }));

  const timeline = reconstruction && Array.isArray(reconstruction.events) ? reconstruction : undefined;
  const names = Array.isArray(knownNames)
    ? knownNames.filter((name: unknown) => typeof name === 'string')
    : undefined;

  try {
    const audit = verifyScript(
      { scenes: normalizedScenes, reconstruction: timeline, knownNames: names },
      { repairTemporal: false }
    );
    if (audit.report.flagged === 0) {
      return res.json({ repair: null, report: audit.report, scenes: audit.scenes });
    }

    const chat = buildLlmChatFn(geminiKey, openRouterKey, { stage: 'repair' });
    if (!chat) {
      return res.status(503).json({ error: 'No text provider is configured' });
    }

    const repair = await rewriteFlaggedSentences(chat, {
      scenes: audit.scenes,
      report: audit.report,
      reconstruction: timeline,
      seriesTitle: typeof seriesTitle === 'string' ? seriesTitle : undefined,
      chapterTitle: typeof chapterTitle === 'string' ? chapterTitle : undefined
    });
    if (!repair) {
      return res.status(422).json({ error: 'Script repair returned no result' });
    }

    // Re-verify, then remove any temporal leak the model did not repair.
    const final = verifyScript(
      { scenes: repair.scenes, reconstruction: timeline, knownNames: names },
      { repairTemporal: true }
    );
    return res.json({ repair, report: final.report, scenes: final.scenes });
  } catch (error: any) {
    console.warn('Script repair exception:', error);
    return res.status(500).json({ error: error?.message || 'Script repair failed' });
  }
});

// 4. Neural Text-To-Speech endpoint (enhanced with scene-aware prosody)
apiRouter.post('/generate-tts', async (req, res) => {
  const { text, voice, speed, pitch, sceneType, emphasis, pronunciations } = req.body;
  if (!text || typeof text !== 'string') {
    return res.status(400).json({ error: 'Text string is required' });
  }

  try {
    const result = await generateNeuralTTS(
      text,
      voice,
      Number(speed) || 1.0,
      Number(pitch) || 0,
      {
        sceneType: sceneType as any,
        emphasis: emphasis as any,
        pronunciations: pronunciations && typeof pronunciations === 'object' ? pronunciations : undefined
      }
    );
    return res.json(result);
  } catch (error: any) {
    console.error('Error generating TTS:', error);
    return res.status(500).json({
      error: `TTS generation failed: ${error?.message || 'Voice engine error'}`
    });
  }
});

// 5. YouTube Packaging Generator (Viral Titles, SEO Description, Tags)
//    Grounded in the real chapter: series/chapter titles, the full script
//    summary and the real scene timeline (for truthful timestamps).
apiRouter.post('/generate-packaging', async (req, res) => {
  const {
    seriesTitle,
    chapterTitle,
    scenesSummary,
    timeline,
    durationSeconds,
    avoidTitles,
    openRouterKey
  } = req.body || {};
  try {
    const result = await generateYouTubePackaging(
      seriesTitle || 'Manhwa Chapter Recap',
      typeof scenesSummary === 'string' ? scenesSummary : '',
      openRouterKey,
      {
        chapterTitle: typeof chapterTitle === 'string' ? chapterTitle : undefined,
        timeline: sanitizeTimelinePayload(timeline),
        durationSeconds: Number.isFinite(Number(durationSeconds)) ? Number(durationSeconds) : undefined,
        avoidTitles: Array.isArray(avoidTitles)
          ? avoidTitles.filter((t: unknown): t is string => typeof t === 'string').slice(0, 10)
          : undefined
      }
    );
    return res.json(result);
  } catch (error: any) {
    console.error('Error generating packaging:', error);
    return res.status(500).json({
      error: `Packaging generation failed: ${error?.message || 'Service error'}`
    });
  }
});

// 6. Direct YouTube upload lives in ./youtubeUpload.ts and is mounted at the
//    top of this router: /youtube/status, /youtube/oauth/start, /youtube/upload/init
//    and /youtube/upload/:uploadId (raw video stream proxied to Google).

