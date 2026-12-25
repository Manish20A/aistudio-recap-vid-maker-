import React, { useState, useRef } from 'react';
import { 
  Sparkles, 
  Upload, 
  Save, 
  FolderDown, 
  FolderUp, 
  Plus, 
  Settings, 
  Layers, 
  Image as ImageIcon, 
  Film, 
  Youtube,
  AlertCircle
} from 'lucide-react';
import { RecapProject } from '../types/recap';
import JSZip from 'jszip';

interface HeaderProps {
  project: RecapProject;
  onUpdateProject: (p: RecapProject) => void;
  onScrapeUrl: (url: string) => void;
  onBatchUploadImages: (files: File[]) => void;
  onOpenSettings: () => void;
  onOpenPackaging: () => void;
  onOpenThumbnailStudio: () => void;
  onSaveProject: () => void;
  onExportProject: () => void;
  onImportProject: (file: File) => void;
  onNewProject: () => void;
  isScraping: boolean;
  activeTab: 'editor' | 'thumbnail' | 'packaging';
  onChangeTab: (tab: 'editor' | 'thumbnail' | 'packaging') => void;
  statusMessage?: string;
  multiChapterCount?: number;
  onOpenChapterModal?: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  project,
  onScrapeUrl,
  onBatchUploadImages,
  onOpenSettings,
  onSaveProject,
  onExportProject,
  onImportProject,
  onNewProject,
  isScraping,
  activeTab,
  onChangeTab,
  statusMessage,
  multiChapterCount,
  onOpenChapterModal
}) => {
  const [inputUrl, setInputUrl] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const jsonImportRef = useRef<HTMLInputElement>(null);

  const handleScrapeSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!inputUrl.trim()) return;
    onScrapeUrl(inputUrl.trim());
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    // Check if user uploaded a zip/cbz
    if (files.length === 1 && (files[0].name.endsWith('.zip') || files[0].name.endsWith('.cbz'))) {
      try {
        const zip = new JSZip();
        const loadedZip = await zip.loadAsync(files[0]);
        const extractedFiles: File[] = [];

        for (const [filename, fileObj] of Object.entries(loadedZip.files)) {
          if (!fileObj.dir && /\.(jpe?g|png|webp|avif)$/i.test(filename)) {
            const blob = await fileObj.async('blob');
            extractedFiles.push(new File([blob], filename, { type: blob.type || 'image/jpeg' }));
          }
        }

        // Sort numerically
        extractedFiles.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
        onBatchUploadImages(extractedFiles);
      } catch (err) {
        console.warn('Could not unpack comic archive file:', err);
      }
      return;
    }

    // List of images
    const imageFiles = Array.from(files).filter((f: File) => f.type.startsWith('image/'));
    imageFiles.sort((a: File, b: File) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    onBatchUploadImages(imageFiles);
  };

  const handleJsonChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onImportProject(file);
    }
  };

  return (
    <header className="bg-[#0f1117] border-b border-gray-800/80 sticky top-0 z-40 px-4 py-2.5">
      <div className="max-w-7xl mx-auto flex flex-col md:flex-row items-center justify-between gap-3">
        
        {/* Brand & Project Info */}
        <div className="flex items-center gap-3 w-full md:w-auto justify-between md:justify-start">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-tr from-amber-500 to-red-600 flex items-center justify-center shadow-lg shadow-red-950/50">
              <Film className="w-4 h-4 text-white" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="font-extrabold text-base tracking-tight text-white">RECAP STUDIO</span>
                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30 uppercase tracking-wide">
                  YouTube 1080p
                </span>
              </div>
              <p className="text-xs text-gray-400 font-medium truncate max-w-[200px]">
                {project.seriesTitle ? `${project.seriesTitle} • ${project.scenes.length} scenes` : 'Automated Manga/Manhwa Video Studio'}
              </p>
            </div>
          </div>

          {/* Navigation Tabs */}
          <div className="flex items-center bg-gray-900/90 p-1 rounded-lg border border-gray-800 text-xs">
            <button
              id="tab-editor"
              onClick={() => onChangeTab('editor')}
              className={`px-3 py-1.5 rounded-md font-semibold flex items-center gap-1.5 transition-all ${
                activeTab === 'editor'
                  ? 'bg-amber-500 text-black shadow-md font-bold'
                  : 'text-gray-300 hover:text-white hover:bg-gray-800/60'
              }`}
            >
              <Film className="w-3.5 h-3.5" />
              Editor
            </button>
            <button
              id="tab-thumbnail"
              onClick={() => onChangeTab('thumbnail')}
              className={`px-3 py-1.5 rounded-md font-semibold flex items-center gap-1.5 transition-all ${
                activeTab === 'thumbnail'
                  ? 'bg-amber-500 text-black shadow-md font-bold'
                  : 'text-gray-300 hover:text-white hover:bg-gray-800/60'
              }`}
            >
              <ImageIcon className="w-3.5 h-3.5" />
              Thumbnail
            </button>
            <button
              id="tab-packaging"
              onClick={() => onChangeTab('packaging')}
              className={`px-3 py-1.5 rounded-md font-semibold flex items-center gap-1.5 transition-all ${
                activeTab === 'packaging'
                  ? 'bg-amber-500 text-black shadow-md font-bold'
                  : 'text-gray-300 hover:text-white hover:bg-gray-800/60'
              }`}
            >
              <Youtube className="w-3.5 h-3.5" />
              YouTube & Export
            </button>
          </div>
        </div>

        {/* Center: Scraping / Ingestion Input Bar */}
        <form onSubmit={handleScrapeSubmit} className="flex-1 max-w-xl w-full flex items-center gap-2">
          <div className="relative flex-1">
            <input
              id="manga-url-input"
              type="url"
              value={inputUrl}
              onChange={(e) => setInputUrl(e.target.value)}
              placeholder="Paste Manga / Manhwa / Webtoon chapter URL..."
              disabled={isScraping}
              className="w-full bg-gray-900/90 border border-gray-700/80 rounded-lg pl-3 pr-24 py-2 text-xs text-white placeholder-gray-500 focus:outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500 transition-colors"
            />
            {multiChapterCount && multiChapterCount > 1 && (
              <button
                type="button"
                onClick={onOpenChapterModal}
                className="absolute right-2 top-1.5 px-2 py-0.5 rounded bg-blue-500/20 text-blue-300 border border-blue-500/40 text-[10px] font-bold hover:bg-blue-500/30 transition-all flex items-center gap-1"
              >
                <Layers className="w-3 h-3" />
                {multiChapterCount} Chs
              </button>
            )}
          </div>

          <button
            id="scrape-generate-btn"
            type="submit"
            disabled={isScraping || !inputUrl.trim()}
            className="px-3.5 py-2 rounded-lg bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 disabled:opacity-50 text-black font-extrabold text-xs flex items-center gap-1.5 shadow-md transition-all shrink-0 cursor-pointer"
          >
            <Sparkles className={`w-3.5 h-3.5 ${isScraping ? 'animate-spin' : ''}`} />
            {isScraping ? 'Processing...' : 'Create Recap'}
          </button>

          {/* Failsafe Direct File Upload */}
          <input 
            type="file" 
            ref={fileInputRef} 
            onChange={handleFileChange} 
            multiple 
            accept="image/*,.zip,.cbz" 
            className="hidden" 
          />
          <button
            id="direct-upload-btn"
            type="button"
            title="Drop or Upload Images / ZIP Archive (Failsafe)"
            onClick={() => fileInputRef.current?.click()}
            className="p-2 rounded-lg bg-gray-800/80 hover:bg-gray-700 border border-gray-700 text-gray-300 hover:text-white transition-colors cursor-pointer"
          >
            <Upload className="w-4 h-4" />
          </button>
        </form>

        {/* Right Tools: Project Management & Settings */}
        <div className="flex items-center gap-1.5 shrink-0">
          <input
            type="file"
            ref={jsonImportRef}
            onChange={handleJsonChange}
            accept=".json"
            className="hidden"
          />

          <button
            id="save-project-btn"
            onClick={onSaveProject}
            title="Save Project (Local Auto-Save)"
            className="p-2 rounded-lg bg-gray-900/80 hover:bg-gray-800 border border-gray-800 text-gray-300 hover:text-white transition-colors cursor-pointer"
          >
            <Save className="w-4 h-4" />
          </button>

          <button
            id="export-project-btn"
            onClick={onExportProject}
            title="Export Project File (.recap.json)"
            className="p-2 rounded-lg bg-gray-900/80 hover:bg-gray-800 border border-gray-800 text-gray-300 hover:text-white transition-colors cursor-pointer"
          >
            <FolderDown className="w-4 h-4" />
          </button>

          <button
            id="import-project-btn"
            onClick={() => jsonImportRef.current?.click()}
            title="Import Project File (.recap.json)"
            className="p-2 rounded-lg bg-gray-900/80 hover:bg-gray-800 border border-gray-800 text-gray-300 hover:text-white transition-colors cursor-pointer"
          >
            <FolderUp className="w-4 h-4" />
          </button>

          <button
            id="new-project-btn"
            onClick={onNewProject}
            title="New Recap Project"
            className="p-2 rounded-lg bg-gray-900/80 hover:bg-gray-800 border border-gray-800 text-gray-300 hover:text-white transition-colors cursor-pointer"
          >
            <Plus className="w-4 h-4" />
          </button>

          <button
            id="open-settings-btn"
            onClick={onOpenSettings}
            title="Voice, BGM & AI Settings"
            className="p-2 rounded-lg bg-gray-800 hover:bg-gray-700 border border-gray-700 text-amber-400 hover:text-amber-300 transition-colors cursor-pointer ml-1"
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>

      </div>

      {/* Progress / Status banner if active */}
      {statusMessage && (
        <div className="max-w-7xl mx-auto mt-2 px-3 py-1.5 rounded-md bg-amber-950/40 border border-amber-500/30 text-amber-200 text-xs flex items-center justify-between animate-pulse">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-3.5 h-3.5 text-amber-400" />
            <span>{statusMessage}</span>
          </div>
        </div>
      )}
    </header>
  );
};
