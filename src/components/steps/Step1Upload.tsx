import React, { useState, useRef } from 'react';
import { 
  Link as LinkIcon, 
  Upload, 
  Sparkles, 
  ArrowRight, 
  FileArchive, 
  ShieldCheck, 
  Scissors, 
  Volume2, 
  Layers,
  ClipboardPaste,
  HelpCircle,
  AlertCircle,
  Play,
  Check,
  X
} from 'lucide-react';
import JSZip from 'jszip';
import { AgentModePanel } from './AgentModePanel';

interface Step1UploadProps {
  onProcessUrl: (url: string) => Promise<void>;
  onBatchUploadFiles: (files: File[]) => Promise<void>;
  onLoadAgentProject?: (sessionId: string) => Promise<boolean>;
  isProcessing: boolean;
  statusMessage: string;
  errorMessage?: string | null;
  onClearError?: () => void;
}

export const Step1Upload: React.FC<Step1UploadProps> = ({
  onProcessUrl,
  onBatchUploadFiles,
  onLoadAgentProject,
  isProcessing,
  statusMessage,
  errorMessage,
  onClearError
}) => {
  const [urlInput, setUrlInput] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const handlePasteClipboard = async () => {
    setPasteNotice(null);
    try {
      if (navigator.clipboard?.readText) {
        const text = await navigator.clipboard.readText();
        if (text && text.trim()) {
          setUrlInput(text.trim());
          setPasteNotice('URL successfully pasted from clipboard!');
          setTimeout(() => setPasteNotice(null), 3000);
          return;
        }
      }
      // If empty or permission blocked
      inputRef.current?.focus();
      setPasteNotice('Please press Ctrl+V (or Cmd+V) to paste the URL directly into the box.');
      setTimeout(() => setPasteNotice(null), 4000);
    } catch {
      inputRef.current?.focus();
      setPasteNotice('Please press Ctrl+V (or Cmd+V) to paste the URL directly into the box.');
      setTimeout(() => setPasteNotice(null), 4000);
    }
  };

  const handleSubmitUrl = (e: React.FormEvent) => {
    e.preventDefault();
    if (!urlInput.trim()) return;
    if (onClearError) onClearError();
    onProcessUrl(urlInput.trim());
  };

  const handleFileDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      await handleProcessFiles(Array.from(e.dataTransfer.files));
    }
  };

  const handleProcessFiles = async (files: File[]) => {
    if (onClearError) onClearError();
    // Check if zip / cbz
    const zipFile = files.find(f => /\.(zip|cbz)$/i.test(f.name));
    if (zipFile) {
      try {
        const zip = new JSZip();
        const loadedZip = await zip.loadAsync(zipFile);
        const extracted: File[] = [];

        for (const [filename, fileObj] of Object.entries(loadedZip.files)) {
          if (!fileObj.dir && /\.(jpe?g|png|webp|avif)$/i.test(filename)) {
            const blob = await fileObj.async('blob');
            extracted.push(new File([blob], filename, { type: blob.type || 'image/jpeg' }));
          }
        }
        extracted.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
        onBatchUploadFiles(extracted);
      } catch (e) {
        setPasteNotice('Could not unpack comic archive file. Please check file format.');
      }
      return;
    }

    const imageFiles = files.filter(f => f.type.startsWith('image/'));
    if (imageFiles.length === 0) {
      setPasteNotice('Please upload valid comic image files (.jpg, .png, .webp) or a .zip/.cbz archive.');
      return;
    }
    imageFiles.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    onBatchUploadFiles(imageFiles);
  };

  return (
    <div className="max-w-4xl mx-auto py-6 flex flex-col gap-6">
      
      {/* Header Info */}
      <div className="text-center flex flex-col items-center gap-2">
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs font-bold">
          <Sparkles className="w-3.5 h-3.5" />
          <span>Step 1: Input Manga Source Link</span>
        </div>
        
        <h1 className="text-2xl sm:text-3xl font-black text-white tracking-tight">
          Paste Manga or Manhwa Chapter Link
        </h1>
        <p className="text-xs sm:text-sm text-gray-400 max-w-xl">
          Enter any manga/manhwa chapter URL or upload raw pages. The studio strips ads, detects chapters,
          slices vertical strips, and prepares your video recap — or hand the chapter to an AI Coding Agent below.
        </p>
      </div>

      {/* Main URL Input Card */}
      <div className="bg-[#0f1117] border border-gray-800 rounded-2xl p-5 sm:p-7 shadow-2xl flex flex-col gap-4">
        
        {/* Error Alert Box */}
        {errorMessage && (
          <div className="p-4 rounded-xl bg-red-950/40 border border-red-500/40 text-red-200 text-xs flex flex-col gap-3">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-start gap-2.5">
                <AlertCircle className="w-5 h-5 text-red-400 shrink-0 mt-0.5" />
                <div>
                  <h4 className="font-extrabold text-sm text-red-300 mb-0.5">Extraction Issue</h4>
                  <p className="text-gray-300 text-xs leading-relaxed">{errorMessage}</p>
                </div>
              </div>
              {onClearError && (
                <button 
                  onClick={onClearError}
                  className="text-gray-400 hover:text-white p-1 rounded hover:bg-gray-800 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-red-500/20">
              <span className="text-[11px] text-gray-400 font-medium">Alternative:</span>
              <button
                type="button"
                onClick={() => {
                  const input = document.createElement('input');
                  input.type = 'file';
                  input.multiple = true;
                  input.accept = 'image/*,.zip,.cbz';
                  input.onchange = (e: any) => {
                    if (e.target.files && e.target.files.length > 0) {
                      handleProcessFiles(Array.from(e.target.files));
                    }
                  };
                  input.click();
                }}
                className="px-3 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-200 font-bold text-xs flex items-center gap-1.5 cursor-pointer"
              >
                <Upload className="w-3 h-3" />
                <span>Upload Chapter Images / Zip Directly</span>
              </button>
            </div>
          </div>
        )}

        <form onSubmit={handleSubmitUrl} className="flex flex-col gap-3">
          <label className="text-xs font-bold text-gray-300 flex items-center justify-between">
            <span className="flex items-center gap-1.5">
              <LinkIcon className="w-4 h-4 text-amber-500" />
              Manga / Manhwa / Webtoon URL
            </span>

            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={handlePasteClipboard}
                className="text-amber-400 hover:text-amber-300 flex items-center gap-1 text-[11px] font-semibold cursor-pointer transition-colors"
              >
                <ClipboardPaste className="w-3.5 h-3.5" />
                Paste from Clipboard
              </button>

              {urlInput && (
                <button
                  type="button"
                  onClick={() => setUrlInput('')}
                  className="text-gray-400 hover:text-gray-200 text-[11px] cursor-pointer"
                >
                  Clear
                </button>
              )}
            </div>
          </label>

          {/* Paste Notification */}
          {pasteNotice && (
            <div className="p-2.5 rounded-lg bg-gray-900 border border-amber-500/40 text-amber-300 text-xs flex items-center gap-2 animate-fadeIn">
              <Check className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span>{pasteNotice}</span>
            </div>
          )}

          <div className="relative flex flex-col sm:flex-row items-center gap-2">
            <input
              ref={inputRef}
              type="text"
              required
              disabled={isProcessing}
              placeholder="https://asuracomic.net/series/... or any manga reader link"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              className="w-full bg-gray-900 border border-gray-700 focus:border-amber-500 rounded-xl px-4 py-3.5 text-sm text-white placeholder-gray-500 focus:outline-none transition-colors"
            />

            <button
              type="submit"
              disabled={isProcessing || !urlInput.trim()}
              className="w-full sm:w-auto px-6 py-3.5 rounded-xl bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-black font-black text-sm flex items-center justify-center gap-2 shadow-lg shadow-amber-500/20 shrink-0 transition-all cursor-pointer disabled:opacity-50"
            >
              {isProcessing ? (
                <>
                  <div className="w-4 h-4 border-2 border-black border-t-transparent rounded-full animate-spin" />
                  <span>Extracting...</span>
                </>
              ) : (
                <>
                  <span>Extract Chapters</span>
                  <ArrowRight className="w-4 h-4" />
                </>
              )}
            </button>
          </div>
        </form>

        {/* Live Processing Status Banner */}
        {isProcessing && statusMessage && (
          <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex items-center gap-2.5 animate-pulse">
            <div className="w-3.5 h-3.5 border-2 border-amber-400 border-t-transparent rounded-full animate-spin shrink-0" />
            <span className="font-medium">{statusMessage}</span>
          </div>
        )}

        {/* Divider */}
        <div className="flex items-center gap-3 my-2">
          <div className="flex-1 h-px bg-gray-800" />
          <span className="text-[11px] font-bold text-gray-500 uppercase tracking-wider">or upload raw comic panels</span>
          <div className="flex-1 h-px bg-gray-800" />
        </div>

        {/* Drag & Drop File Zone */}
        <div
          onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleFileDrop}
          className={`border-2 border-dashed rounded-xl p-6 text-center flex flex-col items-center justify-center gap-2 transition-all cursor-pointer ${
            isDragging
              ? 'border-amber-500 bg-amber-500/10'
              : 'border-gray-800 hover:border-gray-700 bg-gray-900/40 hover:bg-gray-900/60'
          }`}
          onClick={() => {
            const input = document.createElement('input');
            input.type = 'file';
            input.multiple = true;
            input.accept = 'image/*,.zip,.cbz';
            input.onchange = (e: any) => {
              if (e.target.files && e.target.files.length > 0) {
                handleProcessFiles(Array.from(e.target.files));
              }
            };
            input.click();
          }}
        >
          <div className="w-10 h-10 rounded-full bg-gray-800 flex items-center justify-center text-amber-400 mb-1">
            <Upload className="w-5 h-5" />
          </div>

          <p className="text-sm font-bold text-gray-200">
            Drag & drop raw comic images or packed <span className="text-amber-400">.zip / .cbz</span> files
          </p>
          <p className="text-xs text-gray-500 max-w-sm">
            Upload exported chapters from your computer. Slicing, seam stitching, and ad stripping happen automatically.
          </p>

          <div className="mt-2 flex items-center gap-2 text-[11px] text-gray-400 bg-gray-800/80 px-3 py-1 rounded-full border border-gray-700">
            <FileArchive className="w-3.5 h-3.5 text-amber-400" />
            <span>Accepts JPG, PNG, WEBP, ZIP, CBZ</span>
          </div>
        </div>

      </div>

      {/* Option 3: AI Coding Agent Mode (local filesystem + agent-authored, validated script) */}
      <AgentModePanel onLoadAgentProject={onLoadAgentProject} onClearError={onClearError} />

      {/* Feature Capabilities Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="bg-gray-900/40 border border-gray-800/60 rounded-xl p-4 flex flex-col gap-1.5">
          <div className="flex items-center gap-2 text-amber-400 text-xs font-bold">
            <Scissors className="w-4 h-4" />
            <span>Smart Strip Slicing</span>
          </div>
          <p className="text-xs text-gray-400 leading-relaxed">
            Auto-detects horizontal gutters in long vertical webtoons, slices them into 16:9 scenes, and stitches cut character seams.
          </p>
        </div>

        <div className="bg-gray-900/40 border border-gray-800/60 rounded-xl p-4 flex flex-col gap-1.5">
          <div className="flex items-center gap-2 text-purple-400 text-xs font-bold">
            <ShieldCheck className="w-4 h-4" />
            <span>Ad & Credit Stripping</span>
          </div>
          <p className="text-xs text-gray-400 leading-relaxed">
            Filters out scanlation Discord promos, donation slides, watermark bars, and ad banners so your recap stays clean.
          </p>
        </div>

        <div className="bg-gray-900/40 border border-gray-800/60 rounded-xl p-4 flex flex-col gap-1.5">
          <div className="flex items-center gap-2 text-cyan-400 text-xs font-bold">
            <Layers className="w-4 h-4" />
            <span>Multi-Chapter Merge</span>
          </div>
          <p className="text-xs text-gray-400 leading-relaxed">
            Select 5, 10, or all chapters in chronological reading order to generate continuous 10-30 minute full-arc recap videos.
          </p>
        </div>
      </div>

    </div>
  );
};
