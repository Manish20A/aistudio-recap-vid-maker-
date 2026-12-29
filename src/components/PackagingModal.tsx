import React, { useState } from 'react';
import { 
  Youtube, 
  Download, 
  Copy, 
  Check, 
  Sparkles, 
  Upload, 
  Lock, 
  Eye, 
  Tag, 
  Film, 
  Clock, 
  AlertCircle,
  RefreshCw
} from 'lucide-react';
import { RecapProject, YouTubePackaging } from '../types/recap';
import { export1080pVideo, ExportProgress, ExportRenderRef } from '../utils/videoRenderer';

interface PackagingModalProps {
  project: RecapProject;
  packaging: YouTubePackaging | null;
  onGeneratePackaging: () => Promise<void>;
  isGeneratingPackaging: boolean;
}

export const PackagingModal: React.FC<PackagingModalProps> = ({
  project,
  packaging,
  onGeneratePackaging,
  isGeneratingPackaging
}) => {
  const [selectedTitle, setSelectedTitle] = useState(
    packaging?.titles?.[0]?.title || `He Was Betrayed And Left To Die, But Awakened An Infinite System [Full Recap]`
  );
  const [description, setDescription] = useState(
    packaging?.description || ''
  );
  const [tags, setTags] = useState(
    packaging?.tags?.join(', ') || 'manhwa recap, manga recap, anime recap, solo leveling, webtoon'
  );
  const [privacyStatus, setPrivacyStatus] = useState<'unlisted' | 'public' | 'private'>('unlisted'); // Default Unlisted per user preference!

  const [copiedTitle, setCopiedTitle] = useState(false);
  const [copiedDesc, setCopiedDesc] = useState(false);

  // Video Export state
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(null);
  const [exportedRender, setExportedRender] = useState<ExportRenderRef | null>(null);
  const [exportedVideoUrl, setExportedVideoUrl] = useState<string | null>(null);

  // YouTube Upload state
  const [isUploading, setIsUploading] = useState(false);
  const [uploadSuccessMessage, setUploadSuccessMessage] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const handleCopyTitle = (t: string) => {
    navigator.clipboard.writeText(t);
    setSelectedTitle(t);
    setCopiedTitle(true);
    setTimeout(() => setCopiedTitle(false), 2000);
  };

  const handleCopyDesc = () => {
    navigator.clipboard.writeText(description);
    setCopiedDesc(true);
    setTimeout(() => setCopiedDesc(false), 2000);
  };

  const handleStartExport = async () => {
    if (project.scenes.length === 0) return;
    setIsExporting(true);
    setExportProgress(null);

    try {
      const render = await export1080pVideo(project, 30, (prog) => {
        setExportProgress(prog);
      });
      setExportedRender(render);
      setExportedVideoUrl(`${render.url}&download=1`);
    } catch (e: any) {
      setUploadError(`Export failed: ${e.message}`);
    } finally {
      setIsExporting(false);
    }
  };

  const handleDirectDownload = () => {
    if (!exportedVideoUrl) return;
    const a = document.createElement('a');
    a.href = exportedVideoUrl;
    const safeTitle = (selectedTitle || 'manga_recap').replace(/[^a-z0-9]/gi, '_').toLowerCase();
    a.download = `${safeTitle}_1080p_recap.mp4`;
    a.click();
  };

  const handleDirectYouTubeUpload = async () => {
    setUploadError(null);
    setUploadSuccessMessage(null);

    if (!exportedRender) {
      setUploadError('Render the 1080p video first, then upload it directly to YouTube.');
      return;
    }

    setIsUploading(true);

    try {
      // Same real OAuth-backed pipeline as Step 5: metadata handshake first,
      // then the server streams the finished render from disk to YouTube. The
      // server holds the OAuth token and defaults uploads to Unlisted.
      const initRes = await fetch('/api/youtube/upload/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: selectedTitle,
          description,
          tags: tags.split(',').map(t => t.trim()).filter(Boolean),
          privacyStatus
        })
      });
      const initData = await initRes.json().catch(() => ({} as any));
      if (!initRes.ok || !initData?.uploadId) {
        throw new Error(initData?.error || 'YouTube upload could not be started');
      }

      const uploadRes = await fetch(
        `/api/youtube/upload/${encodeURIComponent(initData.uploadId)}/from-render`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId: project.id || 'project', renderId: exportedRender.renderId })
        }
      );
      const data = await uploadRes.json().catch(() => ({} as any));
      if (!uploadRes.ok || !data?.videoId) {
        throw new Error(data?.error || 'YouTube upload rejected');
      }

      setUploadSuccessMessage(
        `Uploaded to YouTube as ${String(data.privacyStatus || privacyStatus)}: ${data.url}`
      );
    } catch (err: any) {
      setUploadError(
        `${err.message}. Connect your YouTube channel from Step 5 (Export) and try again, or use the 1080p Video Download to publish via YouTube Studio.`
      );
    } finally {
      setIsUploading(false);
    }
  };

  return (
    <div className="max-w-7xl mx-auto flex flex-col lg:flex-row gap-6 text-xs text-gray-200">
      
      {/* Left Column: Viral Titles & Metadata Packaging */}
      <div className="flex-1 flex flex-col gap-4">
        
        {/* High CTR Viral Titles */}
        <div className="bg-[#0f1117] rounded-xl border border-gray-800/80 p-4 shadow-xl flex flex-col gap-3">
          <div className="flex items-center justify-between border-b border-gray-800 pb-2.5">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-amber-500" />
              <span className="font-extrabold text-sm text-white">AI Viral Hook Titles (High CTR)</span>
            </div>

            <button
              onClick={onGeneratePackaging}
              disabled={isGeneratingPackaging}
              className="px-2.5 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-300 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isGeneratingPackaging ? 'animate-spin text-amber-400' : ''}`} />
              Regenerate Titles
            </button>
          </div>

          <div className="flex flex-col gap-2">
            {(packaging?.titles || [
              { title: "He Was Betrayed And Left To Die In An S-Rank Dungeon, But Awakened An Infinite Divine System", hookScore: 99, angle: "Betrayal & Awakening" },
              { title: "They Banished The Weakest Ranker, Not Knowing He Had Reached God Tier [Full Recap]", hookScore: 96, angle: "Underestimated Hero" },
              { title: "He Became The Absolute Menace That Even S-Rank Guilds Feared to Face", hookScore: 94, angle: "Revenge & Dominance" },
              { title: "When The Abyss Trapped Him, He Conquered Every Single Floor Alone", hookScore: 92, angle: "Dungeon Conquering" },
              { title: "The Entire World Thought He Was Dead, Until He Returned With An Army of Shadows", hookScore: 90, angle: "Shadow Army Trope" }
            ]).map((tObj, idx) => {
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
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30">
                        {tObj.hookScore}% CTR
                      </span>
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
              SEO Description & Chapter Timestamps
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
            value={description || `⚡ Welcome back to another cinematic manhwa recap!\n\nToday, we dive into the legendary story of ${project.seriesTitle || 'this epic adventure'}.\n\n📌 TIMESTAMPS:\n00:00 - The Unjust Betrayal\n01:15 - Awakening The Forbidden System\n02:30 - The Unmatched Retaliation\n03:45 - The New Dungeon Monarch\n\n🔔 Don't forget to LIKE and SUBSCRIBE for more daily manhwa & manga recaps!\n\n#manhwa #mangarecap #webtoon #animerecap #sololeveling`}
            onChange={(e) => setDescription(e.target.value)}
            rows={7}
            className="w-full bg-gray-900 border border-gray-700 rounded-lg p-3 text-xs text-gray-200 focus:outline-none focus:border-cyan-500 font-mono leading-relaxed"
          />

          {/* Tags */}
          <div className="flex flex-col gap-1 mt-1">
            <label className="text-[11px] font-bold text-gray-400 flex items-center gap-1">
              <Tag className="w-3 h-3 text-amber-400" />
              Viral Tags (Comma Separated)
            </label>
            <input
              type="text"
              value={tags}
              onChange={(e) => setTags(e.target.value)}
              className="bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-xs text-gray-200 focus:outline-none focus:border-amber-500"
            />
          </div>
        </div>

      </div>

      {/* Right Column: Direct YouTube Upload & 1080p Video Download */}
      <div className="w-full lg:w-96 flex flex-col gap-4">
        
        {/* Export 1080p Video Box */}
        <div className="bg-[#0f1117] rounded-xl border border-gray-800/80 p-4 shadow-xl flex flex-col gap-3">
          <div className="flex items-center gap-2 border-b border-gray-800 pb-2.5">
            <Film className="w-4 h-4 text-amber-500" />
            <span className="font-extrabold text-sm text-white">1080p 16:9 Video Render</span>
          </div>

          <p className="text-xs text-gray-400">
            Render your full recap in 1920x1080 with Ken Burns camera motion, blurred background, mixed neural voiceover, and audio-ducked BGM.
          </p>

          {/* Export Progress indicator */}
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
              id="export-1080p-btn"
              onClick={handleStartExport}
              disabled={isExporting || project.scenes.length === 0}
              className="w-full py-3 rounded-lg bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-black font-extrabold text-xs flex items-center justify-center gap-2 shadow-lg transition-all cursor-pointer disabled:opacity-50"
            >
              <Film className="w-4 h-4" />
              {isExporting ? 'Rendering 1080p Video...' : 'Render 1080p Video File'}
            </button>
          ) : (
            <div className="flex flex-col gap-2">
              <div className="p-2.5 rounded-lg bg-emerald-950/40 border border-emerald-500/40 text-emerald-300 text-xs flex items-center gap-2">
                <Check className="w-4 h-4 text-emerald-400" />
                <span>1080p Video Ready for Publishing</span>
              </div>
              <button
                onClick={handleDirectDownload}
                className="w-full py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-black font-extrabold text-xs flex items-center justify-center gap-2 shadow-lg transition-all cursor-pointer"
              >
                <Download className="w-4 h-4" />
                Download 1080p Video (.mp4/.webm)
              </button>
            </div>
          )}
        </div>

        {/* Direct YouTube Upload Box */}
        <div className="bg-[#0f1117] rounded-xl border border-gray-800/80 p-4 shadow-xl flex flex-col gap-3">
          <div className="flex items-center gap-2 border-b border-gray-800 pb-2.5">
            <Youtube className="w-4 h-4 text-red-500" />
            <span className="font-extrabold text-sm text-white">Direct YouTube Channel Upload</span>
          </div>

          {/* Privacy Selector (Default: Unlisted per user instructions) */}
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
              * Default is set to Unlisted so you can review before public launch.
            </span>
          </div>

          {/* Upload notifications */}
          {uploadSuccessMessage && (
            <div className="p-2.5 rounded-lg bg-emerald-950/40 border border-emerald-500/40 text-emerald-300 text-xs">
              {uploadSuccessMessage}
            </div>
          )}

          {uploadError && (
            <div className="p-2.5 rounded-lg bg-red-950/40 border border-red-500/40 text-red-200 text-xs flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <span>{uploadError}</span>
            </div>
          )}

          <button
            id="upload-youtube-btn"
            onClick={handleDirectYouTubeUpload}
            disabled={isUploading}
            className="w-full py-3 rounded-lg bg-red-600 hover:bg-red-500 text-white font-extrabold text-xs flex items-center justify-center gap-2 shadow-lg shadow-red-950/50 transition-all cursor-pointer disabled:opacity-50"
          >
            <Youtube className="w-4 h-4" />
            {isUploading ? 'Uploading to Channel...' : 'Upload Directly to YouTube'}
          </button>
        </div>

      </div>

    </div>
  );
};
