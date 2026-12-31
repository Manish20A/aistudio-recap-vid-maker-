import React, { useCallback, useEffect, useRef, useState } from 'react';
import { 
  Youtube, 
  Download, 
  ArrowLeft, 
  Sparkles, 
  Film, 
  Image as ImageIcon, 
  Check, 
  Copy, 
  Lock, 
  Eye, 
  Tag, 
  Clock, 
  AlertCircle,
  AlertTriangle,
  ExternalLink,
  RefreshCw,
  Share2,
  Zap,
  CheckCircle2,
  Sliders
} from 'lucide-react';
import { AutoPipelineState, RecapProject, YouTubePackaging } from '../../types/recap';
import { ThumbnailStudio } from '../ThumbnailStudio';
import { export1080pVideo, isExportRunning, renderDebug, ExportProgress, ExportRenderRef } from '../../utils/videoRenderer';
import { pickBestTitle, prepareYouTubeThumbnail } from '../../utils/packaging';

interface YouTubeStatusInfo {
  configured: boolean;
  connected: boolean;
  channelTitle: string | null;
  channelId: string | null;
  redirectUri: string;
  reauthRequired?: boolean;
}

type UploadPrivacy = 'unlisted' | 'public' | 'private';

interface Step5ExportProps {
  project: RecapProject;
  onUpdateProject: (p: RecapProject) => void;
  /**
   * Patch the persisted Run Everything pipeline state (stage render/uploading/
   * done/error/paused). Passed by App so the pipeline can auto-render and
   * auto-upload, and so a refresh resumes at the render/upload stage.
   */
  onPipelineChange?: (patch: Partial<AutoPipelineState> | null) => void;
  packaging: YouTubePackaging | null;
  /** Generates grounded titles/description/tags from the script and returns them. */
  onGeneratePackaging: () => Promise<YouTubePackaging | null>;
  /**
   * Persist the user's own title/description/tags onto the project so the
   * automatic upload (and any upload after refresh) uses them.
   */
  onSaveMetadata?: (patch: {
    customTitle?: string;
    customDescription?: string;
    customTags?: string[];
  }) => void;
  onBack: () => void;
  onNewProject: () => void;
  isGeneratingPackaging: boolean;
  /** Narrated scenes that still have no audio. Export is blocked while > 0. */
  missingVoiceCount?: number;
  /** Render the missing narration audio (cloned voice). */
  onEnsureAudio?: () => Promise<void>;
  isGeneratingVoice?: boolean;
  aiProviderStatus?: {
    gemini: boolean;
    nvidia: boolean;
    openrouter: boolean;
    checking: boolean;
  };
}

export const Step5Export: React.FC<Step5ExportProps> = ({
  project,
  onUpdateProject,
  onPipelineChange,
  packaging,
  onGeneratePackaging,
  onSaveMetadata,
  onBack,
  onNewProject,
  isGeneratingPackaging,
  missingVoiceCount = 0,
  onEnsureAudio,
  isGeneratingVoice = false,
  aiProviderStatus = { gemini: false, nvidia: false, openrouter: false, checking: true }
}) => {
  const [activeSubTab, setActiveSubTab] = useState<'packaging' | 'thumbnail'>('packaging');
  
  // Nothing hardcoded: these start from the user's saved overrides (if any)
  // and otherwise from the AI packaging, and are filled by the sync effect
  // below as soon as it arrives.
  const hasCustomTitle = typeof packaging?.customTitle === 'string';
  const hasCustomDescription = typeof packaging?.customDescription === 'string';
  const hasCustomTags = Array.isArray(packaging?.customTags);
  const [selectedTitle, setSelectedTitle] = useState(
    () => (hasCustomTitle ? packaging!.customTitle! : pickBestTitle(packaging?.titles)?.title || '')
  );
  const [description, setDescription] = useState(() =>
    hasCustomDescription ? packaging!.customDescription! : packaging?.description || ''
  );
  const [tags, setTags] = useState(() =>
    hasCustomTags ? (packaging!.customTags || []).join(', ') : (packaging?.tags || []).join(', ')
  );
  const [privacyStatus, setPrivacyStatus] = useState<UploadPrivacy>('unlisted'); // Default Unlisted per user preference!
  const packagingSyncRef = useRef<string>('');
  const packagingRef = useRef<YouTubePackaging | null>(packaging);
  const autoPackagingTriedRef = useRef(false);

  // Custom metadata persistence: which fields the user edited (so an arriving
  // AI packaging never clobbers what they typed), the latest values, and a
  // debounced save onto the project.
  const userEditedRef = useRef({ title: false, description: false, tags: false });
  const latestMetadataRef = useRef({ selectedTitle, description, tags });
  latestMetadataRef.current = { selectedTitle, description, tags };
  const metadataSaveTimerRef = useRef<number | null>(null);
  const metadataDirtyRef = useRef(false);
  const onSaveMetadataRef = useRef(onSaveMetadata);
  onSaveMetadataRef.current = onSaveMetadata;

  const flushMetadataSave = useCallback(() => {
    if (metadataSaveTimerRef.current !== null) {
      window.clearTimeout(metadataSaveTimerRef.current);
      metadataSaveTimerRef.current = null;
    }
    if (!metadataDirtyRef.current) return;
    metadataDirtyRef.current = false;
    const latest = latestMetadataRef.current;
    onSaveMetadataRef.current?.({
      customTitle: latest.selectedTitle.trim(),
      customDescription: latest.description,
      customTags: latest.tags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
    });
  }, []);

  const scheduleMetadataSave = useCallback(() => {
    metadataDirtyRef.current = true;
    if (metadataSaveTimerRef.current !== null) {
      window.clearTimeout(metadataSaveTimerRef.current);
    }
    metadataSaveTimerRef.current = window.setTimeout(() => {
      metadataSaveTimerRef.current = null;
      flushMetadataSave();
    }, 700);
  }, [flushMetadataSave]);

  // Don't lose a pending edit when leaving Step 5 or unmounting.
  useEffect(() => {
    return () => flushMetadataSave();
  }, [flushMetadataSave]);

  // Custom thumbnail upload state.
  const thumbnailInputRef = useRef<HTMLInputElement | null>(null);
  const [thumbnailUploading, setThumbnailUploading] = useState(false);
  const [thumbnailUploadError, setThumbnailUploadError] = useState<string | null>(null);

  const [copiedTitle, setCopiedTitle] = useState(false);
  const [copiedDesc, setCopiedDesc] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  // Video Export state
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(null);
  const [exportedVideoUrl, setExportedVideoUrl] = useState<string | null>(null);
  // Finished renders live on the Studio server (no multi-GB Blob in the tab).
  const [exportedRender, setExportedRender] = useState<ExportRenderRef | null>(null);
  // "Download" saves the finished MP4 straight into this folder on the PC
  // (server-side, instant hard link on the same drive) instead of streaming
  // ~40 GB through the browser onto its download folder.
  const [downloadFolder, setDownloadFolder] = useState<string>(() => {
    try {
      return localStorage.getItem('recap_download_folder') || 'D:\\RecapDownloads';
    } catch {
      return 'D:\\RecapDownloads';
    }
  });
  const [isSavingDownload, setIsSavingDownload] = useState(false);
  const [savedDownload, setSavedDownload] = useState<{ path: string; method: string; bytes: number } | null>(null);
  const [downloadSaveError, setDownloadSaveError] = useState<string | null>(null);

  // YouTube Upload state
  const [isUploading, setIsUploading] = useState(false);
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);
  const [uploadSuccessMessage, setUploadSuccessMessage] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadedVideoUrl, setUploadedVideoUrl] = useState<string | null>(null);
  const [uploadedPrivacy, setUploadedPrivacy] = useState<string | null>(null);
  const [ytStatus, setYtStatus] = useState<YouTubeStatusInfo | null>(null);
  const [ytStatusLoading, setYtStatusLoading] = useState(true);
  const oauthPollRef = useRef<number | null>(null);

  // Run Everything pipeline: read the freshest persisted stage inside async
  // handlers (the prop closure can lag behind a stage patch), and make sure
  // the automatic render+upload starts only once per mount.
  const pipelineRef = useRef<AutoPipelineState | undefined>(project.autoPipeline);
  pipelineRef.current = project.autoPipeline;
  const pipelineAutoStartedRef = useRef(false);
  // False after this Step 5 instance unmounts (e.g. user peeks at Step 4 while
  // a render is running): a stale instance must not kick off the upload.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const stopOAuthPolling = useCallback(() => {
    if (oauthPollRef.current !== null) {
      window.clearInterval(oauthPollRef.current);
      oauthPollRef.current = null;
    }
  }, []);

  const refreshYouTubeStatus = useCallback(async (): Promise<YouTubeStatusInfo | null> => {
    try {
      const res = await fetch('/api/youtube/status', { cache: 'no-store' });
      if (!res.ok) return null;
      const data = (await res.json()) as YouTubeStatusInfo;
      setYtStatus(data);
      return data;
    } catch {
      return null;
    } finally {
      setYtStatusLoading(false);
    }
  }, []);

  // On mount: read connection state and surface the OAuth callback result that
  // the server appended to the URL (/?youtube=connected or /?youtube=error).
  useEffect(() => {
    void refreshYouTubeStatus();
    try {
      const params = new URLSearchParams(window.location.search);
      const ytResult = params.get('youtube');
      if (ytResult) {
        if (ytResult === 'connected') {
          setUploadError(null);
          setUploadSuccessMessage('YouTube channel connected. You can upload the rendered recap directly now.');
        } else if (ytResult === 'error') {
          setUploadError(`YouTube connection failed: ${params.get('message') || 'Google did not approve the request.'}`);
        }
        params.delete('youtube');
        params.delete('message');
        const qs = params.toString();
        window.history.replaceState({}, '', `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`);
      }
    } catch {
      // URL cleanup is cosmetic only.
    }
    return () => stopOAuthPolling();
  }, [refreshYouTubeStatus, stopOAuthPolling]);

  // Keep the editable title/description/tags in step with the AI packaging.
  // When packaging arrives (or is regenerated) the highest-CTR title and its
  // description/tags become the upload metadata automatically.
  useEffect(() => {
    packagingRef.current = packaging;
    if (!packaging) return;
    const sig = JSON.stringify([packaging.titles, packaging.description, packaging.tags]);
    if (sig === packagingSyncRef.current) return;
    packagingSyncRef.current = sig;
    // Saved custom overrides win over the AI values; fields the user has
    // already edited here are never overwritten by an arriving AI packaging.
    if (!userEditedRef.current.title) {
      if (typeof packaging.customTitle === 'string') {
        setSelectedTitle(packaging.customTitle);
      } else {
        const best = pickBestTitle(packaging.titles)?.title || '';
        if (best) setSelectedTitle(best);
      }
    }
    if (!userEditedRef.current.description) {
      setDescription(
        typeof packaging.customDescription === 'string'
          ? packaging.customDescription
          : packaging.description || ''
      );
    }
    if (!userEditedRef.current.tags) {
      setTags(
        Array.isArray(packaging.customTags)
          ? packaging.customTags.join(', ')
          : (packaging.tags || []).join(', ')
      );
    }
  }, [packaging]);

  // Regenerate: drop the local "edited" locks so the fresh AI packaging wins
  // (the server data carries no custom overrides, clearing the old ones).
  const handleRegeneratePackaging = () => {
    userEditedRef.current = { title: false, description: false, tags: false };
    metadataDirtyRef.current = false;
    if (metadataSaveTimerRef.current !== null) {
      window.clearTimeout(metadataSaveTimerRef.current);
      metadataSaveTimerRef.current = null;
    }
    packagingSyncRef.current = '';
    void onGeneratePackaging();
  };

  // Entering Step 5 without packaging (e.g. reloading an older project):
  // generate grounded titles + description once, automatically.
  useEffect(() => {
    if (packaging || isGeneratingPackaging || project.scenes.length === 0) return;
    if (autoPackagingTriedRef.current) return;
    autoPackagingTriedRef.current = true;
    void onGeneratePackaging().catch(() => null);
  }, [packaging, isGeneratingPackaging, project.scenes.length, onGeneratePackaging]);

  /**
   * Resolves the metadata that will be uploaded to YouTube. If the AI
   * packaging has not been generated yet it is generated now, so the upload
   * always carries real viral titles + description instead of defaults.
   */
  const resolveUploadMetadata = async (): Promise<{
    title: string;
    description: string;
    tags: string[];
  }> => {
    let pkg = packagingRef.current;
    if (!pkg) {
      const generated = await onGeneratePackaging().catch(() => null);
      if (generated) {
        pkg = generated;
        packagingRef.current = generated;
        packagingSyncRef.current = JSON.stringify([generated.titles, generated.description, generated.tags]);
        const generatedBest = pickBestTitle(generated.titles)?.title || '';
        if (!userEditedRef.current.title && generatedBest) setSelectedTitle(generatedBest);
        if (!userEditedRef.current.description) setDescription(generated.description || '');
        if (!userEditedRef.current.tags) setTags((generated.tags || []).join(', '));
      }
    }
    // Make sure a pending debounced edit is part of the upload metadata too.
    flushMetadataSave();
    const best = pickBestTitle(pkg?.titles)?.title || '';
    let titleOut =
      selectedTitle.trim() ||
      (typeof pkg?.customTitle === 'string' ? pkg.customTitle.trim() : '') ||
      best;
    if (!titleOut) {
      titleOut = [project.seriesTitle, project.chapterTitle].filter(Boolean).join(' — ') || 'Manga Recap';
    }
    const descriptionOut =
      description.trim() ||
      (typeof pkg?.customDescription === 'string' ? pkg.customDescription.trim() : '') ||
      (pkg?.description || '').trim();
    let tagList = tags.split(',').map(t => t.trim()).filter(Boolean);
    if (tagList.length === 0 && Array.isArray(pkg?.customTags) && pkg.customTags.length) {
      tagList = pkg.customTags;
    }
    if (tagList.length === 0 && pkg?.tags?.length) tagList = pkg.tags;
    return { title: titleOut, description: descriptionOut, tags: tagList };
  };

  const handleConnectYouTube = () => {
    setUploadError(null);
    setUploadSuccessMessage(null);
    const popup = window.open('/api/youtube/oauth/start', 'youtube-oauth', 'width=540,height=720');
    if (!popup) {
      // Popup blocked: fall back to a normal navigation; the server brings the
      // browser back to the Studio after consent.
      window.location.href = '/api/youtube/oauth/start';
      return;
    }
    setUploadSuccessMessage('Complete the Google sign-in in the popup window, then come back here.');
    stopOAuthPolling();
    const startedAt = Date.now();
    oauthPollRef.current = window.setInterval(async () => {
      const status = await refreshYouTubeStatus();
      if (status?.connected) {
        stopOAuthPolling();
        setUploadError(null);
        setUploadSuccessMessage(
          `YouTube connected${status.channelTitle ? `: ${status.channelTitle}` : ''}. You can upload the rendered recap directly now.`
        );
        try {
          popup.close();
        } catch {
          // Cross-origin popup may already be closed.
        }
        return;
      }
      // Give the user time to finish consent; then stop if the popup was closed.
      if (popup.closed && Date.now() - startedAt > 15000) {
        stopOAuthPolling();
        setUploadSuccessMessage(null);
        setUploadError('YouTube sign-in was not completed. Click "Connect YouTube" to try again.');
      }
    }, 1500);
  };

  const handleDisconnectYouTube = async () => {
    setUploadError(null);
    try {
      await fetch('/api/youtube/disconnect', { method: 'POST' });
    } catch {
      // Local state is refreshed below either way.
    }
    setUploadSuccessMessage(null);
    await refreshYouTubeStatus();
  };

  const handleCopyUploadLink = () => {
    if (!uploadedVideoUrl) return;
    navigator.clipboard.writeText(uploadedVideoUrl);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2000);
  };

  const privacyLabel = (p: string) => (p === 'public' ? 'Public' : p === 'private' ? 'Private' : 'Unlisted');

  const handleCopyTitle = (t: string) => {
    navigator.clipboard.writeText(t);
    userEditedRef.current.title = true;
    setSelectedTitle(t);
    scheduleMetadataSave();
    setCopiedTitle(true);
    setTimeout(() => setCopiedTitle(false), 2000);
  };

  // User's own thumbnail: center-crop to 16:9 and resize to YouTube's 1280x720
  // JPEG, then save it on the project (prepareYouTubeThumbnail attaches it to
  // every upload, including the automatic Run Everything upload).
  const handleThumbnailFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setThumbnailUploadError(null);
    setThumbnailUploading(true);
    try {
      if (!file.type.startsWith('image/')) {
        throw new Error('Please choose a PNG, JPG or WebP image file.');
      }
      if (file.size > 25 * 1024 * 1024) {
        throw new Error('That image is too large (max 25 MB). Please choose a smaller file.');
      }
      const objectUrl = URL.createObjectURL(file);
      let img: HTMLImageElement;
      try {
        img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const image = new Image();
          image.onload = () => resolve(image);
          image.onerror = () => reject(new Error('Could not read that image file.'));
          image.src = objectUrl;
        });
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
      const iw = img.naturalWidth || img.width;
      const ih = img.naturalHeight || img.height;
      if (!iw || !ih) throw new Error('That image has no readable dimensions.');
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = 720;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas is not available in this browser.');
      // Cover-fit: scale so the image fills 1280x720, center-cropping overflow.
      const scale = Math.max(1280 / iw, 720 / ih);
      const cropW = 1280 / scale;
      const cropH = 720 / scale;
      const cropX = (iw - cropW) / 2;
      const cropY = (ih - cropH) / 2;
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, 1280, 720);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, cropX, cropY, cropW, cropH, 0, 0, 1280, 720);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
      onUpdateProject({ ...project, thumbnailUrl: dataUrl });
    } catch (err: any) {
      setThumbnailUploadError(err?.message || 'Could not use that image.');
    } finally {
      setThumbnailUploading(false);
    }
  };

  const handleCopyDesc = () => {
    navigator.clipboard.writeText(description);
    setCopiedDesc(true);
    setTimeout(() => setCopiedDesc(false), 2000);
  };

  /**
   * Render the 1080p video. Options are used by the Run Everything pipeline:
   *   autoUpload   - upload to YouTube right after the render, regardless of
   *                  the manual auto-upload setting
   *   privacy      - privacy for that automatic upload (pipeline uses unlisted)
   *   fromPipeline - report progress/failures to the persisted pipeline stage
   */
  const handleStartExport = async (
    opts: { autoUpload?: boolean; privacy?: UploadPrivacy; fromPipeline?: boolean } = {}
  ) => {
    const { fromPipeline = false } = opts;
    if (project.scenes.length === 0) return;
    // Belt-and-braces: never render a video with silent scenes.
    if (missingVoiceCount > 0) {
      const msg =
        `${missingVoiceCount} scene${missingVoiceCount === 1 ? ' has' : 's have'} no narration audio. ` +
        `Generate the missing voiceover before rendering.`;
      setUploadError(msg);
      if (fromPipeline) onPipelineChange?.({ stage: 'paused', message: msg, error: msg });
      return;
    }
    const joiningSharedRun = isExportRunning();
    if (joiningSharedRun) {
      // Another export (started before a Step 5 remount) is still encoding in
      // this tab: attach to it for progress instead of spawning duplicate
      // encoders. It owns the auto-upload when it finishes.
      renderDebug('export:ui-joined', { fromPipeline });
    }
    // Refresh / retry while the server-side YouTube upload job exists: keep the
    // same uploadId so the upload continues from its saved byte offset instead
    // of starting over from 0 bytes. (The finished render is reused instantly,
    // so handleStartExport just re-attaches and polls.)
    const currentPipeline = pipelineRef.current;
    // uploadId is only present while a server-side upload job is unfinished
    // (it is cleared when the upload completes or a brand-new run starts), so
    // it is safe to re-attach whenever the pipeline continues at render/upload.
    const resumeUploadId = fromPipeline && currentPipeline?.uploadId ? currentPipeline.uploadId : undefined;
    const resumingUpload = Boolean(resumeUploadId);
    setIsExporting(true);
    setExportProgress(null);
    setUploadedVideoUrl(null);
    setUploadedPrivacy(null);
    setUploadPercent(null);
    setSavedDownload(null);
    setDownloadSaveError(null);
    if (fromPipeline && !joiningSharedRun) {
      if (resumingUpload) {
        onPipelineChange?.({
          stage: 'uploading',
          error: undefined,
          message: 'Re-attaching to the saved YouTube upload - continuing from the last saved byte...'
        });
      } else {
        onPipelineChange?.({
          stage: 'render',
          error: undefined,
          // A fresh export starts a fresh render + upload job.
          uploadId: undefined,
          renderId: undefined,
          message: 'Rendering the 1080p video in resumable low-memory parts, then uploading to YouTube as Unlisted...'
        });
      }
    }

    try {
      const render = await export1080pVideo(project, 30, (prog) => {
        if (mountedRef.current) setExportProgress(prog);
      });
      // If Step 5 was unmounted while the render ran, the component instance
      // that started the auto-upload flow is gone: the live instance owns it.
      if (!mountedRef.current) return;
      setExportedRender(render);
      // Download link asks the server for an attachment response.
      setExportedVideoUrl(`${render.url}&download=1`);

      const shouldAutoUpload =
        opts.autoUpload ?? !!project.settings.automation?.autoUploadEnabled;
      if (shouldAutoUpload) {
        const privacy: UploadPrivacy =
          opts.privacy || project.settings.automation?.autoPublishPrivacy || 'unlisted';
        setUploadError(null);
        setUploadSuccessMessage(
          fromPipeline
            ? 'Video rendered. Uploading to YouTube as Unlisted...'
            : 'Auto-Upload active: Uploading the rendered recap to YouTube...'
        );
        if (fromPipeline) {
          onPipelineChange?.({
            stage: 'uploading',
            error: undefined,
            message: resumingUpload
              ? 'Continuing the saved YouTube upload...'
              : 'Video rendered. Uploading it to YouTube as Unlisted...'
          });
        }
        setTimeout(() => {
          void handleDirectYouTubeUpload(render, privacy, { fromPipeline, resumeUploadId });
        }, 800);
      }
    } catch (e: any) {
      if (!mountedRef.current) return;
      const msg = `Export failed: ${e.message}`;
      setUploadError(msg);
      if (fromPipeline) {
        onPipelineChange?.({
          stage: 'error',
          error: `${msg} Finished parts stay saved on the Studio server - click Continue Everything to resume from the first unfinished part.`
        });
      }
    } finally {
      if (mountedRef.current) setIsExporting(false);
    }
  };

  // Browser download fallback (uses Chrome's own download folder).
  const handleBrowserDownload = () => {
    if (!exportedVideoUrl) return;
    const a = document.createElement('a');
    a.href = exportedVideoUrl;
    const safeTitle = (selectedTitle || 'manga_recap').replace(/[^a-z0-9]/gi, '_').toLowerCase();
    a.download = `${safeTitle}_1080p_recap.mp4`;
    a.click();
  };

  // "Download 1080p Video" now saves the finished MP4 on the Studio server
  // straight into the chosen folder (default D:\RecapDownloads): no ~40 GB
  // stream through the browser and nothing written to the nearly-full C:.
  const handleDirectDownload = async () => {
    if (!exportedRender) {
      handleBrowserDownload();
      return;
    }
    const folder = downloadFolder.trim();
    if (!folder) {
      setDownloadSaveError('Enter a folder like D:\\RecapDownloads');
      return;
    }
    setIsSavingDownload(true);
    setDownloadSaveError(null);
    setSavedDownload(null);
    try {
      const safeTitle = (selectedTitle || 'manga_recap').replace(/[^a-z0-9]/gi, '_').toLowerCase();
      const res = await fetch('/api/render/save-copy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id || 'project',
          renderId: exportedRender.renderId,
          name: `${safeTitle}_1080p_recap`,
          folder
        })
      });
      const data = await res.json().catch(() => ({} as any));
      if (!res.ok || !data?.path) {
        throw new Error(data?.error || `Could not save the video (HTTP ${res.status}).`);
      }
      setSavedDownload({
        path: String(data.path),
        method: String(data.method || 'copy'),
        bytes: Number(data.bytes) || 0
      });
    } catch (err: any) {
      setDownloadSaveError(err?.message || 'Could not save the video.');
    } finally {
      setIsSavingDownload(false);
    }
  };

  /**
   * Real direct upload: ask the server for a one-time upload id (metadata
   * handshake), then ask the server to stream the finished render from disk. It injects the
   * stored OAuth token and streams the bytes to Google's resumable session.
   * Privacy defaults to Unlisted.
   */
  type ServerUploadResult = {
    videoId: string;
    url: string;
    watchUrl: string;
    privacyStatus: string;
    title?: string;
    thumbnailSet?: boolean;
    thumbnailWarning?: string;
  };

  const handleDirectYouTubeUpload = async (
    renderOverride?: ExportRenderRef,
    privacyOverride?: UploadPrivacy,
    opts?: { fromPipeline?: boolean; resumeUploadId?: string }
  ) => {
    const fromPipeline = !!opts?.fromPipeline;
    const render = renderOverride ?? exportedRender;
    const privacy: UploadPrivacy = privacyOverride || privacyStatus || 'unlisted';
    setUploadError(null);
    setUploadSuccessMessage(null);
    setUploadedVideoUrl(null);
    setUploadedPrivacy(null);
    setUploadPercent(null);

    // Every early return / failure goes through this so the pipeline stage is
    // never left stuck at "uploading" when the upload cannot proceed.
    const failUpload = (message: string) => {
      setUploadSuccessMessage(null);
      setUploadError(message);
      if (fromPipeline) onPipelineChange?.({ stage: 'error', error: message });
    };

    if (!render) {
      failUpload('Render the 1080p video first, then upload it directly to YouTube.');
      return;
    }

    const status = ytStatus ?? (await refreshYouTubeStatus());
    if (!status?.configured) {
      failUpload(
        'YouTube is not configured. Add YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET to .env, then restart the Studio server.'
      );
      return;
    }
    if (!status.connected) {
      failUpload(
        status.reauthRequired
          ? 'YouTube authorization expired or was revoked. Click "Connect YouTube" to sign in again.'
          : 'Connect your YouTube channel first with the "Connect YouTube" button, then upload.'
      );
      return;
    }

    if (!mountedRef.current) return;
    setIsUploading(true);
    setUploadPercent(0);
    setUploadSuccessMessage(`Uploading to YouTube as ${privacyLabel(privacy)}...`);
    if (fromPipeline) {
      onPipelineChange?.({
        stage: 'uploading',
        error: undefined,
        message: `Uploading the rendered video to YouTube as ${privacyLabel(privacy)}... (progress is saved - safe to refresh)`
      });
    }

    // The upload itself is owned by the Studio server as a persistent,
    // resumable job (scratch/youtube_uploads/job-<uploadId>.json). Closing or
    // refreshing this tab, or losing the network, only pauses this polling
    // loop - the server keeps uploading / retries by itself, and a refreshed
    // Studio re-attaches to the same job by uploadId.
    const pollUntilDone = async (
      id: string
    ): Promise<
      | { state: 'done'; result: ServerUploadResult }
      | { state: 'missing' }
      | { state: 'error'; message: string; code?: string }
      | { state: 'aborted' }
    > => {
      while (true) {
        if (!mountedRef.current) return { state: 'aborted' };
        let data: any = null;
        let reachable = false;
        try {
          const r = await fetch(`/api/youtube/upload/${encodeURIComponent(id)}/progress`, { cache: 'no-store' });
          reachable = r.ok;
          data = await r.json().catch(() => null);
        } catch {
          data = null;
        }
        if (!mountedRef.current) return { state: 'aborted' };
        if (!reachable) {
          // Studio server unreachable (e.g. restarting): the job is persisted on
          // disk and resumes by itself; keep waiting for the server to return.
          setUploadSuccessMessage(
            'Studio server is unreachable - waiting for it to come back. Upload progress is saved.'
          );
        } else if (data && !data.progress) {
          return { state: 'missing' };
        } else if (data?.progress) {
          const prog = data.progress;
          if (prog.status === 'done' || prog.done) {
            const result = prog.result || data.result;
            if (result?.videoId) return { state: 'done', result };
            return { state: 'error', message: 'YouTube finished the upload but returned no video id.' };
          }
          if (prog.status === 'error') {
            return { state: 'error', message: prog.error || 'YouTube upload failed.', code: prog.errorCode };
          }
          const pct = typeof prog.percent === 'number' ? Math.min(99, Math.max(0, Math.floor(prog.percent))) : 0;
          setUploadPercent(pct);
          if (prog.retrying) {
            setUploadSuccessMessage(
              `Connection to YouTube was interrupted - reconnecting automatically (${pct}% saved${
                prog.lastError ? `: ${String(prog.lastError).slice(0, 90)}` : ''
              })...`
            );
          } else {
            setUploadSuccessMessage(
              `Uploading to YouTube as ${privacyLabel(privacy)}... ${pct}% - progress is saved, safe to refresh.`
            );
          }
        }
        await new Promise((resolve) => window.setTimeout(resolve, 2000));
      }
    };

    const postFromRender = async (id: string) => {
      const uploadRes = await fetch(`/api/youtube/upload/${encodeURIComponent(id)}/from-render`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: project.id || 'project', renderId: render.renderId })
      });
      const data = await uploadRes.json().catch(() => ({} as any));
      return { uploadRes, data };
    };

    try {
      // Title + description + tags travel with the video, and the generated
      // 1280x720 thumbnail is attached to the same upload when available.
      const meta = await resolveUploadMetadata();
      let uploadId = '';
      let result: ServerUploadResult | null = null;
      let attached = false;

      // 1. Resume the persisted server-side job (refresh / reconnect / retry).
      const resumeId = opts?.resumeUploadId;
      if (resumeId) {
        const { uploadRes, data } = await postFromRender(resumeId);
        if (uploadRes.ok && (data?.started || data?.done || data?.videoId)) {
          uploadId = resumeId;
          attached = true;
          if (data?.videoId) result = data as ServerUploadResult;
          if (!result) {
            setUploadSuccessMessage('Continuing the saved YouTube upload from the last saved byte...');
          }
        } else if (uploadRes.status === 401) {
          throw new Error(data?.error || 'YouTube authorization failed. Click "Connect YouTube" to sign in again.');
        }
        // 404/410: the persisted job / pending session is gone -> fresh upload below.
      }

      // 2. Fresh upload: one-time metadata handshake, then start the job.
      if (!attached) {
        const thumbnailDataUrl = await prepareYouTubeThumbnail(project.thumbnailUrl).catch(() => null);
        const initRes = await fetch('/api/youtube/upload/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: meta.title,
            description: meta.description,
            tags: meta.tags,
            privacyStatus: privacy,
            ...(thumbnailDataUrl ? { thumbnailDataUrl } : {})
          })
        });
        const initData = await initRes.json().catch(() => ({} as any));
        if (!initRes.ok || !initData?.uploadId) {
          throw new Error(initData?.error || `Could not start the YouTube upload (HTTP ${initRes.status}).`);
        }
        uploadId = String(initData.uploadId);
        if (fromPipeline) {
          onPipelineChange?.({
            stage: 'uploading',
            error: undefined,
            renderId: render.renderId,
            uploadId,
            message: `Uploading the rendered video to YouTube as ${privacyLabel(privacy)}... (progress is saved - safe to refresh)`
          });
        }
        const { uploadRes, data } = await postFromRender(uploadId);
        if (!uploadRes.ok) {
          throw new Error(data?.error || `YouTube upload failed (HTTP ${uploadRes.status}).`);
        }
        attached = true;
        if (data?.videoId) result = data as ServerUploadResult;
      } else if (fromPipeline) {
        // Make sure the refreshed / remounted Studio remembers which job to re-attach to.
        const live = pipelineRef.current;
        if (live?.uploadId !== uploadId) {
          onPipelineChange?.({
            stage: 'uploading',
            error: undefined,
            uploadId,
            renderId: live?.renderId || render.renderId,
            message: `Uploading the rendered video to YouTube as ${privacyLabel(privacy)}... (progress is saved - safe to refresh)`
          });
        }
      }

      if (!result) {
        const outcome = await pollUntilDone(uploadId);
        if (outcome.state === 'aborted') return;
        if (outcome.state === 'done') {
          result = outcome.result;
        } else if (outcome.state === 'missing') {
          throw new Error('The upload job disappeared from the Studio server. Click upload again to restart it.');
        } else {
          throw new Error(outcome.message);
        }
      }
      if (!mountedRef.current) return;

      setUploadPercent(100);
      setUploadedVideoUrl(result.url);
      setUploadedPrivacy(result.privacyStatus || privacy);
      const thumbNote = result.thumbnailSet
        ? ' Thumbnail set.'
        : result.thumbnailWarning
          ? ` Thumbnail was not set: ${result.thumbnailWarning}`
          : '';
      setUploadSuccessMessage(
        `Uploaded to YouTube as ${privacyLabel(result.privacyStatus || privacy)} with title "${meta.title}": ${result.url}.${thumbNote}`
      );

      // The upload is the last step of Run Everything: mark the pipeline done
      // and keep the link on the project so the "Open on YouTube (Unlisted)"
      // button survives a refresh. Only flip a pipeline that is in its upload/
      // render stage (or an explicit pipeline upload) - never one still prepping.
      const livePipeline = pipelineRef.current;
      if (fromPipeline || (livePipeline && livePipeline.stage !== 'prep')) {
        const uploadedPrivacyLabel = privacyLabel(result.privacyStatus || privacy);
        onPipelineChange?.({
          stage: 'done',
          error: undefined,
          uploadedUrl: result.url,
          uploadedAt: Date.now(),
          uploadId: undefined,
          message: `Uploaded to YouTube as ${uploadedPrivacyLabel}: ${result.url}`
        });
      }
    } catch (err: any) {
      if (!mountedRef.current) return;
      const message = err?.message || 'YouTube upload failed.';
      setUploadSuccessMessage(null);
      setUploadError(message);
      if (fromPipeline) onPipelineChange?.({ stage: 'error', error: message });
      void refreshYouTubeStatus();
    } finally {
      if (mountedRef.current) {
        setIsUploading(false);
        setUploadPercent(null);
      }
    }
  };

  // ---------------------------------------------------------------------------
  // Run Everything auto-resume: when the persisted pipeline reaches the render
  // stage (Step 4 finished blank+voice and moved here, or the tab was refreshed
  // mid-render/mid-upload), render the 1080p video and upload it to YouTube as
  // Unlisted exactly once. A stage of "prep"/"paused"/"error"/"done" never
  // auto-starts; those need an explicit click.
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const pipeline = project.autoPipeline;
    if (!pipeline) return;
    if (pipeline.stage !== 'render' && pipeline.stage !== 'uploading') return;
    if (pipelineAutoStartedRef.current) return;
    if (isExporting || isUploading) return;
    if (!ytStatus) return; // wait until we know whether YouTube is connected
    if (project.scenes.length === 0) return;

    if (missingVoiceCount > 0) {
      pipelineAutoStartedRef.current = true;
      const msg =
        `Narration audio is still missing for ${missingVoiceCount} scene${missingVoiceCount === 1 ? '' : 's'}. ` +
        `Go back to Step 4 and click "Continue Everything" to voice the rest — the render and upload then resume automatically.`;
      onPipelineChange?.({ stage: 'paused', message: msg, error: msg });
      return;
    }
    if (!ytStatus.configured) {
      pipelineAutoStartedRef.current = true;
      onPipelineChange?.({
        stage: 'error',
        error:
          'YouTube is not configured. Add YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET to .env, restart the Studio server, then retry the render & upload.'
      });
      return;
    }
    if (!ytStatus.connected) {
      pipelineAutoStartedRef.current = true;
      onPipelineChange?.({
        stage: 'error',
        error: ytStatus.reauthRequired
          ? 'YouTube authorization expired or was revoked. Click "Connect YouTube" to sign in again, then retry the render & upload.'
          : 'Connect your YouTube channel with the "Connect YouTube" button, then retry the render & upload.'
      });
      return;
    }

    pipelineAutoStartedRef.current = true;
    setPrivacyStatus('unlisted');
    void handleStartExport({ autoUpload: true, privacy: 'unlisted', fromPipeline: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.autoPipeline, project.scenes.length, missingVoiceCount, ytStatus, isExporting, isUploading]);

  return (
    <div className="max-w-7xl mx-auto py-5 flex flex-col gap-5">
      
      {/* Step Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-gray-800 pb-3">
        <div>
          <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-red-500/10 border border-red-500/30 text-red-400 text-xs font-bold mb-1">
            <Youtube className="w-3.5 h-3.5" />
            <span>Step 5: Export, Thumbnail & YouTube Publishing</span>
          </div>
          <h2 className="text-xl sm:text-2xl font-black text-white">
            Publishing Hub & 1080p Video Render
          </h2>
          <p className="text-xs text-gray-400 mt-0.5">
            Download your full 1080p video, design a viral 1280x720 thumbnail, and upload directly to YouTube (defaults to Unlisted).
          </p>
        </div>

        <div className="flex flex-col sm:flex-row items-start sm:items-center gap-2 sm:gap-3">
          {/* AI Provider Status Indicators */}
          <div className="hidden sm:flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-gray-900/50 border border-gray-800">
            {aiProviderStatus.checking ? (
              <div className="flex items-center gap-1.5">
                <div className="w-1.5 h-1.5 bg-amber-400 rounded-full animate-pulse"></div>
                <span className="text-[10px] text-gray-400">Checking providers...</span>
              </div>
            ) : (
              <div className="flex items-center gap-1.5">
                <div className="flex items-center gap-0.5">
                  <span className={`w-1.5 h-1.5 rounded-full ${aiProviderStatus.gemini ? 'bg-emerald-400' : 'bg-gray-600'}`}></span>
                  <span className="text-[10px] text-gray-400">Gemini</span>
                </div>
                <div className="flex items-center gap-0.5">
                  <span className={`w-1.5 h-1.5 rounded-full ${aiProviderStatus.nvidia ? 'bg-blue-400' : 'bg-gray-600'}`}></span>
                  <span className="text-[10px] text-gray-400">NVIDIA</span>
                </div>
                <div className="flex items-center gap-0.5">
                  <span className={`w-1.5 h-1.5 rounded-full ${aiProviderStatus.openrouter ? 'bg-purple-400' : 'bg-gray-600'}`}></span>
                  <span className="text-[10px] text-gray-400">OpenRouter</span>
                </div>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
            <button
              onClick={onBack}
              className="px-3 py-1.5 rounded-lg bg-gray-900 hover:bg-gray-800 border border-gray-800 text-gray-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Back to Scripting
            </button>

            <button
              onClick={onNewProject}
              className="px-3 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 text-amber-300 text-xs font-bold cursor-pointer transition-colors"
            >
              New Project
            </button>
          </div>
        </div>
      </div>

      {/* Automation Pipeline Bar */}
      <div className="p-3.5 rounded-xl bg-gray-900/90 border border-gray-800 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-2.5">
          <div className={`p-1.5 rounded-lg ${project.settings.automation?.autoUploadEnabled ? 'bg-red-500/20 text-red-400' : 'bg-gray-800 text-gray-400'}`}>
            <Zap className="w-4 h-4" />
          </div>
          <div className="flex flex-col">
            <div className="flex items-center gap-2">
              <span className="font-extrabold text-white text-xs">Automation Pipeline:</span>
              <span className={`font-bold px-2 py-0.5 rounded text-[10px] ${
                project.settings.automation?.autoUploadEnabled
                  ? 'bg-red-500/20 text-red-400 border border-red-500/40'
                  : 'bg-gray-800 text-gray-400'
              }`}>
                {project.settings.automation?.autoUploadEnabled ? 'Auto-Upload ACTIVE' : 'Auto-Upload OFF (Default)'}
              </span>
            </div>
            <span className="text-[11px] text-gray-400">
              {project.settings.automation?.autoUploadEnabled
                ? `1080p render will immediately upload to YouTube with privacy "${project.settings.automation?.autoPublishPrivacy || 'unlisted'}"`
                : 'Manual control active. You can toggle auto-upload or publish on demand below.'}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => onUpdateProject({
              ...project,
              settings: {
                ...project.settings,
                automation: {
                  autoUploadEnabled: !project.settings.automation?.autoUploadEnabled,
                  autoGenerateThumbnail: project.settings.automation?.autoGenerateThumbnail ?? false,
                  autoPublishPrivacy: project.settings.automation?.autoPublishPrivacy ?? 'unlisted',
                  autoSelectBestTitle: project.settings.automation?.autoSelectBestTitle ?? false
                }
              }
            })}
            className={`px-3 py-1.5 rounded-lg font-bold text-xs flex items-center gap-1.5 cursor-pointer transition-colors ${
              project.settings.automation?.autoUploadEnabled
                ? 'bg-red-500 hover:bg-red-600 text-white'
                : 'bg-gray-800 hover:bg-gray-700 text-gray-300 border border-gray-700'
            }`}
          >
            <Zap className="w-3 h-3" />
            <span>{project.settings.automation?.autoUploadEnabled ? 'Disable Auto-Upload' : 'Enable Auto-Upload'}</span>
          </button>
        </div>
      </div>

      {/* Run Everything pipeline status (persisted stage from Step 4 -> render -> upload) */}
      {project.autoPipeline && (() => {
        const pipeline = project.autoPipeline!;
        const stageLabel: Record<string, string> = {
          prep: 'Preparing',
          render: 'Rendering',
          uploading: 'Uploading',
          done: 'Uploaded',
          paused: 'Paused',
          error: 'Stopped'
        };
        const pipelineActive = pipeline.stage === 'prep' || pipeline.stage === 'render' || pipeline.stage === 'uploading';
        const pipelineNote = pipeline.error || pipeline.message || '';
        const canRetryPipeline =
          (pipeline.stage === 'error' || pipeline.stage === 'paused') &&
          missingVoiceCount === 0 &&
          project.scenes.length > 0 &&
          !!ytStatus?.configured &&
          !!ytStatus?.connected &&
          !isExporting &&
          !isUploading;
        return (
          <div
            className={`p-3.5 rounded-xl border flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-xs ${
              pipeline.stage === 'done'
                ? 'bg-emerald-500/10 border-emerald-500/40'
                : pipeline.stage === 'error' || pipeline.stage === 'paused'
                  ? 'bg-amber-500/10 border-amber-500/40'
                  : 'bg-sky-500/10 border-sky-500/40'
            }`}
          >
            <div className="flex items-start gap-2.5">
              <div
                className={`p-1.5 rounded-lg shrink-0 ${
                  pipeline.stage === 'done'
                    ? 'bg-emerald-500/20 text-emerald-400'
                    : pipeline.stage === 'error' || pipeline.stage === 'paused'
                      ? 'bg-amber-500/20 text-amber-400'
                      : 'bg-sky-500/20 text-sky-300'
                }`}
              >
                {pipeline.stage === 'done' ? (
                  <CheckCircle2 className="w-4 h-4" />
                ) : pipeline.stage === 'error' || pipeline.stage === 'paused' ? (
                  <AlertTriangle className="w-4 h-4" />
                ) : (
                  <Zap className={`w-4 h-4 ${pipelineActive ? 'animate-pulse' : ''}`} />
                )}
              </div>
              <div className="flex flex-col gap-0.5 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-extrabold text-white text-xs">Run Everything</span>
                  <span
                    className={`font-bold px-2 py-0.5 rounded text-[10px] uppercase tracking-wide ${
                      pipeline.stage === 'done'
                        ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                        : pipeline.stage === 'error' || pipeline.stage === 'paused'
                          ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                          : 'bg-sky-500/20 text-sky-200 border border-sky-500/40'
                    }`}
                  >
                    {stageLabel[pipeline.stage] || pipeline.stage}
                    {pipeline.stage === 'render' && exportProgress ? ` ${exportProgress.percent}%` : ''}
                    {pipeline.stage === 'uploading' && uploadPercent !== null ? ` ${uploadPercent}%` : ''}
                  </span>
                </div>
                <span className="text-[11px] text-gray-300 break-words">
                  {pipelineNote ||
                    (pipeline.stage === 'done'
                      ? 'Blanked, voiced, rendered and uploaded to YouTube as Unlisted.'
                      : '')}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {pipeline.uploadedUrl && (
                <a
                  href={pipeline.uploadedUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="px-3 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-300 text-xs font-semibold flex items-center gap-1.5"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Open on YouTube (Unlisted)
                </a>
              )}
              {canRetryPipeline && (
                <button
                  onClick={() => {
                    pipelineAutoStartedRef.current = true;
                    setPrivacyStatus('unlisted');
                    void handleStartExport({ autoUpload: true, privacy: 'unlisted', fromPipeline: true });
                  }}
                  title="Resumes from the last finished step: renders the 1080p video and uploads it to YouTube as Unlisted."
                  className="px-3 py-1.5 rounded-lg bg-gradient-to-r from-amber-500 to-orange-600 hover:from-amber-400 hover:to-orange-500 text-black text-xs font-extrabold flex items-center gap-1.5 cursor-pointer"
                >
                  <Zap className="w-3.5 h-3.5" />
                  Continue Everything (Render + Upload)
                </button>
              )}
            </div>
          </div>
        );
      })()}

      {/* Toggle between YouTube Metadata & Thumbnail Studio */}
      <div className="flex items-center gap-2 border-b border-gray-800 pb-2">
        <button
          onClick={() => setActiveSubTab('packaging')}
          className={`px-4 py-2 rounded-lg text-xs font-bold flex items-center gap-2 transition-colors cursor-pointer ${
            activeSubTab === 'packaging'
              ? 'bg-amber-500 text-black shadow-md'
              : 'bg-gray-900 text-gray-400 hover:text-white border border-gray-800'
          }`}
        >
          <Youtube className="w-4 h-4" />
          <span>Titles, SEO & Video Export</span>
        </button>

        <button
          onClick={() => setActiveSubTab('thumbnail')}
          className={`px-4 py-2 rounded-lg text-xs font-bold flex items-center gap-2 transition-colors cursor-pointer ${
            activeSubTab === 'thumbnail'
              ? 'bg-amber-500 text-black shadow-md'
              : 'bg-gray-900 text-gray-400 hover:text-white border border-gray-800'
          }`}
        >
          <ImageIcon className="w-4 h-4" />
          <span>High-CTR Thumbnail Studio (1280x720)</span>
        </button>
      </div>

      {/* View 1: Titles, SEO & Video Export */}
      {activeSubTab === 'packaging' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          
          {/* Left Column: Viral Titles & Metadata */}
          <div className="lg:col-span-7 flex flex-col gap-4">
            
            {/* High CTR Viral Titles */}
            <div className="bg-[#0f1117] rounded-xl border border-gray-800/80 p-4 shadow-xl flex flex-col gap-3">
              <div className="flex items-center justify-between border-b border-gray-800 pb-2.5">
                <div className="flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-amber-500" />
                  <span className="font-extrabold text-sm text-white">AI Viral Hook Titles (High CTR)</span>
                </div>

                <button
                  onClick={handleRegeneratePackaging}
                  disabled={isGeneratingPackaging}
                  className="px-2.5 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-300 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isGeneratingPackaging ? 'animate-spin text-amber-400' : ''}`} />
                  {isGeneratingPackaging ? 'Writing Titles & Description...' : 'Regenerate Titles & Description'}
                </button>
              </div>

              {!packaging && isGeneratingPackaging && (
                <div className="p-3 rounded-lg border border-amber-500/30 bg-amber-500/5 text-amber-200 text-xs flex items-center gap-2">
                  <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
                  <span>Writing viral hook titles and a grounded description from your script's real story beats and timeline...</span>
                </div>
              )}

              {!packaging && !isGeneratingPackaging && (
                <div className="p-3 rounded-lg border border-gray-800 bg-gray-900/60 text-gray-300 text-xs flex flex-col gap-2">
                  <span>
                    No AI titles or description yet. They are generated from this chapter's actual script and timeline, then uploaded to YouTube together with the video.
                  </span>
                  <button
                    type="button"
                    onClick={() => void onGeneratePackaging()}
                    className="self-start px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black font-extrabold text-[11px] flex items-center gap-1.5 cursor-pointer transition-colors"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    Generate Viral Titles & Description
                  </button>
                </div>
              )}

              {/* User's own video title (auto-saved, auto-uploaded) */}
              <div className="flex flex-col gap-1">
                <label className="text-[11px] font-bold text-gray-400 flex items-center justify-between gap-2">
                  <span>Your Own Video Title (optional — overrides the AI titles)</span>
                  <span className={`text-[10px] font-medium ${selectedTitle.length > 100 ? 'text-red-400' : 'text-gray-500'}`}>
                    {selectedTitle.length}/100
                  </span>
                </label>
                <input
                  type="text"
                  value={selectedTitle}
                  maxLength={100}
                  onChange={(e) => {
                    userEditedRef.current.title = true;
                    setSelectedTitle(e.target.value);
                    scheduleMetadataSave();
                  }}
                  placeholder="Type your own YouTube title here, or pick one of the AI titles below..."
                  className="bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-xs text-gray-200 font-bold focus:outline-none focus:border-amber-500"
                />
                <span className="text-[10px] text-gray-500">
                  Saved automatically with the project. Run Everything's automatic upload sends this exact title, description, tags and thumbnail.
                </span>
              </div>

              <div className="flex flex-col gap-2">
                {(packaging?.titles || []).map((tObj, idx) => {
                  const isPicked = selectedTitle === tObj.title;

                  return (
                    <div
                      key={idx}
                      onClick={() => setSelectedTitle(tObj.title)}
                      className={`p-3 rounded-lg border flex items-center justify-between gap-3 cursor-pointer transition-all ${
                        isPicked
                          ? 'border-amber-500 bg-amber-500/10 text-white shadow-md'
                          : 'border-gray-800 bg-gray-900/60 hover:bg-gray-800/80 text-gray-300'
                      }`}
                    >
                      <div className="flex-1 flex flex-col gap-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30">
                            {tObj.hookScore}% CTR
                          </span>
                          {pickBestTitle(packaging?.titles)?.title === tObj.title && (
                            <span className="text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                              Best Pick · Auto-Uploaded
                            </span>
                          )}
                          <span className="text-[10px] text-gray-400 font-medium">
                            {tObj.angle}
                          </span>
                        </div>
                        <p className="font-bold text-xs leading-snug">{tObj.title}</p>
                      </div>

                      <button
                        onClick={(e) => { e.stopPropagation(); handleCopyTitle(tObj.title); }}
                        title="Copy Title"
                        className="p-1.5 rounded bg-gray-800 hover:bg-gray-700 text-gray-400 hover:text-white transition-colors cursor-pointer"
                      >
                        {copiedTitle && isPicked ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* SEO Description & Timestamps */}
            <div className="bg-[#0f1117] rounded-xl border border-gray-800/80 p-4 shadow-xl flex flex-col gap-2.5">
              <div className="flex items-center justify-between">
                <span className="font-extrabold text-sm text-white flex items-center gap-2">
                  <Clock className="w-4 h-4 text-cyan-400" />
                  SEO Description & Timestamps
                </span>
                <button
                  onClick={handleCopyDesc}
                  className="px-2 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-300 text-xs font-semibold flex items-center gap-1 cursor-pointer transition-colors"
                >
                  {copiedDesc ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedDesc ? 'Copied' : 'Copy Description'}
                </button>
              </div>

              <textarea
                value={description}
                onChange={(e) => {
                  userEditedRef.current.description = true;
                  setDescription(e.target.value);
                  scheduleMetadataSave();
                }}
                placeholder={
                  isGeneratingPackaging
                    ? 'Writing the description from your script...'
                    : 'The AI description (hook, synopsis, real timestamps, hashtags) will appear here. It is uploaded with the video.'
                }
                rows={9}
                className="w-full bg-gray-900 border border-gray-700 rounded-lg p-3 text-xs text-gray-200 focus:outline-none focus:border-cyan-500 font-mono leading-relaxed"
              />
              {packaging && (
                <span className="text-[10px] text-gray-500">
                  Written from this chapter's script. Edit anything above — the upload sends exactly what is shown here.
                </span>
              )}

              {/* Tags */}
              <div className="flex flex-col gap-1 mt-1">
                <label className="text-[11px] font-bold text-gray-400 flex items-center gap-1">
                  <Tag className="w-3 h-3 text-amber-400" />
                  Viral Tags (Comma Separated)
                </label>
                <input
                  type="text"
                  value={tags}
                  onChange={(e) => {
                    userEditedRef.current.tags = true;
                    setTags(e.target.value);
                    scheduleMetadataSave();
                  }}
                  placeholder="AI tags will appear here..."
                  className="bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-xs text-gray-200 focus:outline-none focus:border-amber-500"
                />
              </div>
            </div>

          </div>

          {/* Right Column: 1080p Video Render & Direct YouTube Upload */}
          <div className="lg:col-span-5 flex flex-col gap-4">
            
            {/* Export 1080p Video Box */}
            <div className="bg-[#0f1117] rounded-xl border border-gray-800/80 p-4 shadow-xl flex flex-col gap-3">
              <div className="flex items-center gap-2 border-b border-gray-800 pb-2.5">
                <Film className="w-4 h-4 text-amber-500" />
                <span className="font-extrabold text-sm text-white">1080p 16:9 Video Render</span>
              </div>

              <p className="text-xs text-gray-400 leading-relaxed">
                Renders your entire recap in 1920x1080 with Ken Burns camera panning, blurred background, mixed neural voiceover, and auto-ducked BGM.
              </p>

              {/* Audio gate: no render until every narrated scene has voice */}
              {missingVoiceCount > 0 && (
                <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/40 text-amber-200 text-xs flex flex-col gap-2">
                  <div className="flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                    <span>
                      <strong className="text-amber-300">Narration audio missing.</strong>{' '}
                      {missingVoiceCount} scene{missingVoiceCount === 1 ? '' : 's'} still need{missingVoiceCount === 1 ? 's' : ''} voice.
                      Rendering is locked until every narrated scene has audio.
                    </span>
                  </div>
                  {onEnsureAudio && (
                    <button
                      type="button"
                      onClick={() => { void onEnsureAudio(); }}
                      disabled={isGeneratingVoice}
                      className="self-start px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black font-extrabold text-[11px] flex items-center gap-1.5 disabled:opacity-50 cursor-pointer transition-colors"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${isGeneratingVoice ? 'animate-spin' : ''}`} />
                      {isGeneratingVoice ? 'Generating voiceover...' : 'Generate Missing Audio'}
                    </button>
                  )}
                </div>
              )}

              {/* Export Progress */}
              {isExporting && exportProgress && (
                <div className="flex flex-col gap-1.5 p-3 rounded-lg bg-gray-900 border border-gray-800">
                  <div className="flex justify-between text-[11px] font-bold">
                    <span className="text-amber-400">{exportProgress.status}</span>
                    <span className="text-white font-mono">{exportProgress.percent}%</span>
                  </div>
                  <div className="w-full h-2 bg-gray-800 rounded-full overflow-hidden">
                    <div 
                      className="h-full bg-gradient-to-r from-amber-500 to-amber-400 transition-all duration-200"
                      style={{ width: `${exportProgress.percent}%` }}
                    />
                  </div>
                </div>
              )}

              {!exportedVideoUrl ? (
                <button
                  onClick={() => void handleStartExport()}
                  disabled={isExporting || project.scenes.length === 0 || missingVoiceCount > 0}
                  title={missingVoiceCount > 0 ? 'Generate narration audio for every scene first' : undefined}
                  className="w-full py-3 rounded-lg bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-black font-extrabold text-xs flex items-center justify-center gap-2 shadow-lg transition-all cursor-pointer disabled:opacity-50"
                >
                  <Film className="w-4 h-4" />
                  {isExporting
                    ? 'Rendering 1080p Video...'
                    : missingVoiceCount > 0
                      ? `Narration Audio Required (${missingVoiceCount})`
                      : 'Render 1080p Video File'}
                </button>
              ) : (
                <div className="flex flex-col gap-2">
                  <div className="p-2.5 rounded-lg bg-emerald-950/40 border border-emerald-500/40 text-emerald-300 text-xs flex items-center gap-2">
                    <Check className="w-4 h-4 text-emerald-400" />
                    <span>1080p Video Ready for Publishing</span>
                  </div>
                  <div className="flex flex-col gap-1">
                    <label className="text-[10px] font-bold text-gray-400 uppercase tracking-wide">
                      Download location on this PC
                    </label>
                    <input
                      type="text"
                      value={downloadFolder}
                      onChange={(e) => {
                        const v = e.target.value;
                        setDownloadFolder(v);
                        try {
                          localStorage.setItem('recap_download_folder', v);
                        } catch {
                          // storage unavailable: the field still works for this session
                        }
                      }}
                      spellCheck={false}
                      placeholder="D:\RecapDownloads"
                      title="Full folder path where the 1080p video is saved. Same drive as the Studio = instant link, no extra disk space."
                      className="w-full px-2.5 py-1.5 rounded-lg bg-gray-900 border border-gray-700 text-[11px] text-gray-200 font-mono focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                  <button
                    onClick={() => void handleDirectDownload()}
                    disabled={isSavingDownload}
                    className="w-full py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-60 text-black font-extrabold text-xs flex items-center justify-center gap-2 shadow-lg transition-all cursor-pointer"
                  >
                    <Download className="w-4 h-4" />
                    {isSavingDownload ? 'Saving to folder...' : 'Save 1080p Video to Folder'}
                  </button>
                  {savedDownload && (
                    <div className="p-2 rounded-lg bg-emerald-950/40 border border-emerald-500/30 text-[11px] text-emerald-300 break-all">
                      Saved: <span className="font-mono">{savedDownload.path}</span>
                      {' — '}
                      {savedDownload.method === 'copy' ? 'copied to the folder.' : 'instant link, no extra disk space used.'}
                    </div>
                  )}
                  {downloadSaveError && (
                    <div className="p-2 rounded-lg bg-red-950/40 border border-red-500/30 text-[11px] text-red-300 break-all">
                      {downloadSaveError}
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={handleBrowserDownload}
                    className="text-[10px] text-gray-500 hover:text-gray-300 underline cursor-pointer text-left"
                  >
                    Or use the browser download instead (saves to Chrome's download folder)
                  </button>
                </div>
              )}
            </div>

            {/* Direct YouTube Upload Box */}
            <div className="bg-[#0f1117] rounded-xl border border-gray-800/80 p-4 shadow-xl flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2 border-b border-gray-800 pb-2.5">
                <div className="flex items-center gap-2">
                  <Youtube className="w-4 h-4 text-red-500" />
                  <span className="font-extrabold text-sm text-white">Direct YouTube Channel Upload</span>
                </div>
                <button
                  type="button"
                  onClick={() => void refreshYouTubeStatus()}
                  title="Refresh YouTube connection status"
                  className="p-1 rounded text-gray-400 hover:text-white hover:bg-gray-800 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${ytStatusLoading ? 'animate-spin' : ''}`} />
                </button>
              </div>

              {/* YouTube connection status (real OAuth, token stays on this machine) */}
              {ytStatusLoading && !ytStatus ? (
                <div className="p-2.5 rounded-lg bg-gray-900 border border-gray-800 text-gray-400 text-xs">
                  Checking YouTube connection...
                </div>
              ) : ytStatus && !ytStatus.configured ? (
                <div className="p-2.5 rounded-lg bg-amber-950/40 border border-amber-500/40 text-amber-200 text-xs flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <span>
                    YouTube isn't configured yet. Add <code className="text-amber-100">YOUTUBE_CLIENT_ID</code>,{' '}
                    <code className="text-amber-100">YOUTUBE_CLIENT_SECRET</code> and{' '}
                    <code className="text-amber-100">YOUTUBE_REDIRECT_URI</code> ({ytStatus.redirectUri}) to{' '}
                    <code className="text-amber-100">.env</code>, then restart the Studio server.
                  </span>
                </div>
              ) : ytStatus?.connected ? (
                <div className="p-2.5 rounded-lg bg-emerald-950/40 border border-emerald-500/40 text-emerald-300 text-xs flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 min-w-0">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span className="truncate">
                      Connected{ytStatus.channelTitle ? <>: <strong className="text-white">{ytStatus.channelTitle}</strong></> : ' to YouTube'}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleDisconnectYouTube()}
                    className="px-2 py-1 rounded bg-gray-900/70 hover:bg-gray-800 border border-gray-700 text-[10px] font-bold text-gray-300 cursor-pointer shrink-0"
                  >
                    Disconnect
                  </button>
                </div>
              ) : (
                <div className="p-2.5 rounded-lg bg-gray-900 border border-gray-800 flex flex-col gap-2">
                  <span className="text-[11px] text-gray-300">
                    {ytStatus?.reauthRequired
                      ? 'YouTube authorization expired or was revoked. Reconnect to continue uploading.'
                      : 'No YouTube channel connected yet. Connect once; the authorization is stored only on this computer.'}
                  </span>
                  <button
                    type="button"
                    onClick={handleConnectYouTube}
                    className="w-full py-2 rounded-lg bg-white hover:bg-gray-100 text-black font-extrabold text-xs flex items-center justify-center gap-2 cursor-pointer transition-colors"
                  >
                    <Youtube className="w-4 h-4 text-red-600" />
                    Connect YouTube
                  </button>
                  <span className="text-[10px] text-gray-500">
                    A Google sign-in popup opens. Approve the YouTube upload permission for your channel, then return here.
                  </span>
                </div>
              )}

              {/* Privacy Selector (Default: Unlisted) */}
              <div className="flex flex-col gap-1.5">
                <label className="text-[11px] font-bold text-gray-400 uppercase tracking-wide">
                  Default Upload Privacy
                </label>
                <div className="grid grid-cols-3 gap-1.5">
                  <button
                    type="button"
                    onClick={() => setPrivacyStatus('unlisted')}
                    className={`py-1.5 rounded text-center text-xs font-bold border transition-colors cursor-pointer flex items-center justify-center gap-1 ${
                      privacyStatus === 'unlisted'
                        ? 'bg-amber-500/20 text-amber-300 border-amber-500/50'
                        : 'bg-gray-900 text-gray-400 border-gray-800 hover:bg-gray-800'
                    }`}
                  >
                    <Eye className="w-3 h-3" />
                    Unlisted
                  </button>

                  <button
                    type="button"
                    onClick={() => setPrivacyStatus('private')}
                    className={`py-1.5 rounded text-center text-xs font-bold border transition-colors cursor-pointer flex items-center justify-center gap-1 ${
                      privacyStatus === 'private'
                        ? 'bg-amber-500/20 text-amber-300 border-amber-500/50'
                        : 'bg-gray-900 text-gray-400 border-gray-800 hover:bg-gray-800'
                    }`}
                  >
                    <Lock className="w-3 h-3" />
                    Private
                  </button>

                  <button
                    type="button"
                    onClick={() => setPrivacyStatus('public')}
                    className={`py-1.5 rounded text-center text-xs font-bold border transition-colors cursor-pointer flex items-center justify-center gap-1 ${
                      privacyStatus === 'public'
                        ? 'bg-amber-500/20 text-amber-300 border-amber-500/50'
                        : 'bg-gray-900 text-gray-400 border-gray-800 hover:bg-gray-800'
                    }`}
                  >
                    Public
                  </button>
                </div>
                <span className="text-[10px] text-amber-400/80">
                  * Uploads default to Unlisted so you can inspect on YouTube Studio before setting to Public.
                </span>
              </div>

              {/* Upload progress (browser -> local server; server forwards to YouTube) */}
              {isUploading && uploadPercent !== null && (
                <div className="flex flex-col gap-1.5 p-3 rounded-lg bg-gray-900 border border-gray-800">
                  <div className="flex justify-between text-[11px] font-bold">
                    <span className="text-red-400">
                      {uploadPercent >= 99 ? 'Sending to YouTube...' : `Uploading to YouTube as ${privacyLabel(privacyStatus)}...`}
                    </span>
                    <span className="text-white font-mono">{uploadPercent}%</span>
                  </div>
                  <div className="w-full h-2 bg-gray-800 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-gradient-to-r from-red-500 to-red-400 transition-all duration-200"
                      style={{ width: `${uploadPercent}%` }}
                    />
                  </div>
                </div>
              )}

              {/* Upload notifications */}
              {uploadSuccessMessage && !uploadError && (
                <div className="p-2.5 rounded-lg bg-emerald-950/40 border border-emerald-500/40 text-emerald-300 text-xs flex flex-col gap-2">
                  <span>{uploadSuccessMessage}</span>
                  {uploadedVideoUrl && (
                    <div className="flex items-center gap-2 flex-wrap">
                      <a
                        href={uploadedVideoUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="px-2.5 py-1.5 rounded bg-emerald-500 hover:bg-emerald-400 text-black font-extrabold text-[11px] flex items-center gap-1.5"
                      >
                        <Share2 className="w-3.5 h-3.5" />
                        Open on YouTube ({privacyLabel(uploadedPrivacy || privacyStatus)})
                      </a>
                      <button
                        type="button"
                        onClick={handleCopyUploadLink}
                        className="px-2.5 py-1.5 rounded bg-gray-900 hover:bg-gray-800 border border-emerald-700/50 text-emerald-200 font-bold text-[11px] flex items-center gap-1.5 cursor-pointer"
                      >
                        {copiedLink ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                        {copiedLink ? 'Link Copied' : 'Copy Link'}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {uploadError && (
                <div className="p-2.5 rounded-lg bg-red-950/40 border border-red-500/40 text-red-200 text-xs flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                  <span>{uploadError}</span>
                </div>
              )}

              <span className="text-[10px] text-gray-500">
                One upload sends the selected title, description, tags{project.thumbnailUrl ? ' and your generated thumbnail' : ''} with the video. If AI packaging is missing it is generated first.
              </span>

              <button
                onClick={() => void handleDirectYouTubeUpload()}
                disabled={isUploading || !exportedRender || !ytStatus?.configured || !ytStatus?.connected}
                title={
                  !ytStatus?.configured
                    ? 'Add YouTube OAuth keys to .env and restart the server'
                    : !ytStatus?.connected
                      ? 'Connect your YouTube channel first'
                      : !exportedRender
                        ? 'Render the 1080p video first'
                        : undefined
                }
                className="w-full py-3 rounded-lg bg-red-600 hover:bg-red-500 text-white font-extrabold text-xs flex items-center justify-center gap-2 shadow-lg shadow-red-950/50 transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Youtube className="w-4 h-4" />
                {isUploading
                  ? uploadPercent !== null && uploadPercent > 0
                    ? `Uploading to YouTube... ${uploadPercent}%`
                    : 'Uploading to YouTube...'
                  : `Upload Directly to YouTube as ${privacyLabel(privacyStatus)}`}
              </button>
              {!exportedRender && (
                <span className="text-[10px] text-gray-500">
                  * Render the 1080p video file above first, then upload it here.
                </span>
              )}
            </div>

          </div>

        </div>
      )}

      {/* View 2: High-CTR Thumbnail Studio */}
      {activeSubTab === 'thumbnail' && (
        <div className="flex flex-col gap-4">
          {/* Upload your own thumbnail */}
          <div className="bg-[#0f1117] rounded-xl border border-gray-800/80 p-4 shadow-xl flex flex-col gap-3">
            <div className="flex items-center gap-2 border-b border-gray-800 pb-2.5">
              <ImageIcon className="w-4 h-4 text-amber-500" />
              <span className="font-extrabold text-sm text-white">Upload Your Own Thumbnail</span>
            </div>
            <p className="text-xs text-gray-400 leading-relaxed">
              Pick any image from your PC — it is automatically center-cropped and resized to YouTube's 1280x720
              (16:9) JPEG and saved to the project. Run Everything's automatic upload attaches it to the video, and
              you can also use it in the manual upload. It replaces any thumbnail generated below.
            </p>
            <div className="flex items-center gap-3 flex-wrap">
              <input
                ref={thumbnailInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={(e) => void handleThumbnailFile(e)}
              />
              <button
                type="button"
                onClick={() => thumbnailInputRef.current?.click()}
                disabled={thumbnailUploading}
                className="px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-black font-extrabold text-xs flex items-center gap-2 cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <ImageIcon className="w-4 h-4" />
                {thumbnailUploading ? 'Processing image...' : project.thumbnailUrl ? 'Replace With My Thumbnail...' : 'Upload Thumbnail Image...'}
              </button>
              {project.thumbnailUrl && (
                <img
                  src={project.thumbnailUrl}
                  alt="Current thumbnail that will be uploaded"
                  className="h-16 w-auto rounded-lg border border-gray-700 object-cover"
                />
              )}
            </div>
            {thumbnailUploadError && (
              <div className="p-2.5 rounded-lg bg-red-950/40 border border-red-500/40 text-red-200 text-xs flex items-start gap-2">
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                <span>{thumbnailUploadError}</span>
              </div>
            )}
            {project.thumbnailUrl && !thumbnailUploadError && (
              <span className="text-[10px] text-emerald-400 font-semibold">
                Thumbnail saved — this is the image attached to your YouTube upload.
              </span>
            )}
          </div>
          <ThumbnailStudio
            project={project}
            onUpdateThumbnailUrl={(url) => onUpdateProject({ ...project, thumbnailUrl: url })}
          />
        </div>
      )}

    </div>
  );
};
