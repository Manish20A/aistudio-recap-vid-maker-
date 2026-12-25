import React, { useState } from 'react';
import { 
  Layers, 
  ArrowRight, 
  ArrowLeft, 
  CheckSquare, 
  Square, 
  Search, 
  BookOpen, 
  Sparkles, 
  Film, 
  AlertCircle, 
  X,
  Scissors,
  Wand2,
  Zap,
  CheckCircle2,
  HelpCircle
} from 'lucide-react';

interface Step2ChapterSelectProps {
  chapters: { title: string; url: string }[];
  seriesTitle: string;
  onUpdateSeriesTitle: (title: string) => void;
  onConfirmChapters: (selectedUrls: string[], autoGenerateScript?: boolean) => Promise<void>;
  onBack: () => void;
  isProcessing: boolean;
  statusMessage: string;
  errorMessage?: string | null;
  onClearError?: () => void;
  aiProviderStatus?: {
    gemini: boolean;
    nvidia: boolean;
    openrouter: boolean;
    checking: boolean;
  };
}

export const Step2ChapterSelect: React.FC<Step2ChapterSelectProps> = ({
  chapters,
  seriesTitle,
  onUpdateSeriesTitle,
  onConfirmChapters,
  onBack,
  isProcessing,
  statusMessage,
  errorMessage,
  onClearError,
  aiProviderStatus = { gemini: false, nvidia: false, openrouter: false, checking: true }
}) => {
  const [selectedUrls, setSelectedUrls] = useState<string[]>(() => {
    // If chapters detected, pre-select the first one by default
    return chapters.length > 0 ? [chapters[0].url] : [];
  });
  const [searchQuery, setSearchQuery] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [showModeModal, setShowModeModal] = useState(false);

  const filteredChapters = chapters.filter(ch => 
    ch.title.toLowerCase().includes(searchQuery.toLowerCase())
  );

  const toggleAll = () => {
    if (selectedUrls.length === chapters.length) {
      setSelectedUrls([]);
    } else {
      setSelectedUrls(chapters.map(c => c.url));
    }
  };

  const toggleChapter = (url: string) => {
    if (selectedUrls.includes(url)) {
      setSelectedUrls(selectedUrls.filter(u => u !== url));
    } else {
      setSelectedUrls([...selectedUrls, url]);
    }
  };

  const handleSelectFirstN = (count: number) => {
    const subset = chapters.slice(0, count).map(c => c.url);
    setSelectedUrls(subset);
  };

  const getOrderedSelectedUrls = (overrideUrls?: string[]) => {
    if (overrideUrls && overrideUrls.length > 0) return overrideUrls;
    return chapters
      .map(c => c.url)
      .filter(url => selectedUrls.includes(url));
  };

  const handleProceedWithMode = (autoGenerate: boolean, overrideUrls?: string[]) => {
    const urls = getOrderedSelectedUrls(overrideUrls);
    if (urls.length === 0) {
      setLocalError('Please select at least one chapter to continue.');
      return;
    }
    setLocalError(null);
    setShowModeModal(false);
    onConfirmChapters(urls, autoGenerate);
  };

  return (
    <div className="max-w-4xl mx-auto py-6 flex flex-col gap-6">
      
      {/* Header Info */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-gray-800 pb-4">
        <div>
          <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-blue-500/10 border border-blue-500/30 text-blue-300 text-xs font-bold mb-1.5">
            <Layers className="w-3.5 h-3.5" />
            <span>Step 2: Chapter Selection & Generation Mode</span>
          </div>
          <h2 className="text-xl sm:text-2xl font-black text-white">
            Select Chapters & Choose Video Creation Mode
          </h2>
          <p className="text-xs text-gray-400 mt-0.5">
            Choose whether to auto-generate the complete recap video with 1 click or enter the manual panel slicing editor.
          </p>
        </div>

        <button
          onClick={onBack}
          disabled={isProcessing}
          className="px-3 py-1.5 rounded-lg bg-gray-900 hover:bg-gray-800 border border-gray-800 text-gray-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          Back to Upload
        </button>
      </div>

      {/* AI Provider Status Indicators */}
      <div className="hidden sm:flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-gray-900/50 border border-gray-800 mb-2">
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

      {/* Error Banner */}
      {(localError || errorMessage) && (
        <div className="p-3.5 rounded-xl bg-red-500/10 border border-red-500/30 text-red-200 text-xs flex items-center justify-between gap-3">
          <span className="font-medium">{localError || errorMessage}</span>
          <button
            onClick={() => {
              setLocalError(null);
              if (onClearError) onClearError();
            }}
            className="text-gray-400 hover:text-white p-1 rounded hover:bg-gray-800 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* Series Title Editor */}
      <div className="bg-[#0f1117] border border-gray-800 rounded-xl p-4 flex flex-col gap-2">
        <label className="text-xs font-bold text-gray-400 uppercase tracking-wider flex items-center gap-1.5">
          <BookOpen className="w-3.5 h-3.5 text-amber-500" />
          Series / Manhwa Title
        </label>
        <input
          type="text"
          value={seriesTitle}
          onChange={(e) => onUpdateSeriesTitle(e.target.value)}
          placeholder="Series Title"
          className="w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-white font-bold text-sm focus:outline-none focus:border-amber-500"
        />
      </div>

      {/* Chapter Selection Section */}
      <div className="bg-[#0f1117] border border-gray-800 rounded-xl p-4 flex flex-col gap-3">
        
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
          {/* Select All in Order button */}
          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={toggleAll}
              className="px-3.5 py-2 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-300 text-xs font-bold flex items-center gap-2 cursor-pointer transition-colors"
            >
              {selectedUrls.length === chapters.length ? (
                <CheckSquare className="w-4 h-4 text-amber-400" />
              ) : (
                <Square className="w-4 h-4 text-amber-400" />
              )}
              <span>Select All Chapters ({chapters.length})</span>
            </button>

            {chapters.length > 5 && (
              <button
                onClick={() => handleSelectFirstN(5)}
                className="px-2.5 py-2 rounded-lg bg-gray-900 hover:bg-gray-800 border border-gray-800 text-gray-300 text-xs font-medium cursor-pointer"
              >
                First 5
              </button>
            )}

            {chapters.length > 10 && (
              <button
                onClick={() => handleSelectFirstN(10)}
                className="px-2.5 py-2 rounded-lg bg-gray-900 hover:bg-gray-800 border border-gray-800 text-gray-300 text-xs font-medium cursor-pointer"
              >
                First 10
              </button>
            )}
          </div>

          {/* Search Filter */}
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-gray-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search chapters..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full sm:w-56 bg-gray-900 border border-gray-700 rounded-lg pl-8 pr-3 py-1.5 text-xs text-white focus:outline-none focus:border-amber-500"
            />
          </div>
        </div>

        {/* Selected count info bar */}
        <div className="flex items-center justify-between text-xs text-gray-400 border-t border-gray-800/80 pt-2.5">
          <span>
            Selected: <strong className="text-white">{selectedUrls.length}</strong> of {chapters.length} chapters
          </span>
          <span className="flex items-center gap-1.5 text-amber-400/90 font-medium">
            <Film className="w-3.5 h-3.5" />
            Estimated recap length: ~{Math.max(2, selectedUrls.length * 4)} minutes
          </span>
        </div>

        {/* Chapter List with Quick Actions */}
        <div className="max-h-72 overflow-y-auto flex flex-col gap-1.5 pr-1 scrollbar-thin scrollbar-thumb-gray-700">
          {filteredChapters.map((ch, idx) => {
            const isChecked = selectedUrls.includes(ch.url);

            return (
              <div
                key={idx}
                className={`group p-2.5 sm:p-3 rounded-lg border text-xs flex items-center justify-between transition-all ${
                  isChecked
                    ? 'border-amber-500/60 bg-amber-500/10 text-white font-semibold'
                    : 'border-gray-800/80 bg-gray-900/40 hover:bg-gray-800/60 text-gray-300'
                }`}
              >
                {/* Checkbox & Title */}
                <div 
                  onClick={() => toggleChapter(ch.url)} 
                  className="flex items-center gap-3 truncate flex-1 cursor-pointer select-none"
                >
                  {isChecked ? (
                    <CheckSquare className="w-4 h-4 text-amber-400 shrink-0" />
                  ) : (
                    <Square className="w-4 h-4 text-gray-600 shrink-0" />
                  )}
                  <span className="truncate">{ch.title || `Chapter ${idx + 1}`}</span>
                </div>

                {/* Quick 1-Click Action Buttons on Row */}
                <div className="flex items-center gap-1.5 shrink-0 ml-3">
                  <button
                    type="button"
                    title={`1-Click Auto-Generate recap video for ${ch.title}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleProceedWithMode(true, [ch.url]);
                    }}
                    disabled={isProcessing}
                    className="px-2 py-1 rounded bg-emerald-500/15 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/30 text-[10px] font-bold flex items-center gap-1 transition-colors cursor-pointer"
                  >
                    <Sparkles className="w-3 h-3 text-emerald-400" />
                    <span className="hidden sm:inline">Auto-Gen</span>
                  </button>

                  <button
                    type="button"
                    title={`Open panel slicing editor for ${ch.title}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleProceedWithMode(false, [ch.url]);
                    }}
                    disabled={isProcessing}
                    className="px-2 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-300 hover:text-white border border-gray-700 text-[10px] font-semibold flex items-center gap-1 transition-colors cursor-pointer"
                  >
                    <Scissors className="w-3 h-3 text-amber-400" />
                    <span className="hidden sm:inline">Edit</span>
                  </button>

                  <span className="text-[10px] font-mono text-gray-500 shrink-0 min-w-8 text-right">
                    #{idx + 1}
                  </span>
                </div>
              </div>
            );
          })}
        </div>

      </div>

      {/* Prominent Workflow Choice Cards (Auto Generate vs Manual Edit) */}
      <div className="bg-[#0f1117] border border-gray-800 rounded-2xl p-4 sm:p-5 flex flex-col gap-3 shadow-xl">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Zap className="w-4 h-4 text-amber-400" />
            <h3 className="text-sm font-black text-white tracking-wide uppercase">
              Choose How to Create Your Video ({selectedUrls.length} Chapter{selectedUrls.length !== 1 ? 's' : ''} Selected)
            </h3>
          </div>
          <span className="text-[11px] text-gray-400 hidden sm:inline">Select your preferred workflow</span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 pt-1">
          {/* Option A: Auto-Generate Video */}
          <div 
            onClick={() => !isProcessing && selectedUrls.length > 0 && handleProceedWithMode(true)}
            className={`relative p-4 rounded-xl border transition-all cursor-pointer flex flex-col justify-between gap-3 ${
              selectedUrls.length > 0 && !isProcessing
                ? 'bg-gradient-to-b from-emerald-950/30 to-[#0f1117] border-emerald-500/50 hover:border-emerald-400 hover:shadow-lg hover:shadow-emerald-500/10'
                : 'opacity-50 border-gray-800 bg-gray-900/30 cursor-not-allowed'
            }`}
          >
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 text-[10px] font-black uppercase tracking-wider">
                  <Sparkles className="w-3 h-3 text-emerald-400" />
                  Recommended • 1-Click AI
                </span>
                <span className="text-[11px] font-bold text-emerald-400">Fastest</span>
              </div>

              <div>
                <h4 className="text-base font-extrabold text-white flex items-center gap-1.5">
                  <span>⚡ Auto-Generate Full Video</span>
                </h4>
                <p className="text-xs text-gray-300 mt-1 leading-relaxed">
                  Completely automated recap creation. Slices strips, strips scanlator promos, reads action with AI Vision, writes dramatic recap storytelling, and generates neural voiceover automatically.
                </p>
              </div>

              <ul className="text-[11px] text-gray-400 flex flex-col gap-1 mt-1">
                <li className="flex items-center gap-1.5">
                  <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0" />
                  <span>Auto-slices & purges credit/void filler slides</span>
                </li>
                <li className="flex items-center gap-1.5">
                  <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0" />
                  <span>AI Vision analyzes combat, dialogue & emotions</span>
                </li>
                <li className="flex items-center gap-1.5">
                  <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0" />
                  <span>Synthesizes neural voiceover + background music</span>
                </li>
              </ul>
            </div>

            <button
              type="button"
              disabled={isProcessing || selectedUrls.length === 0}
              onClick={(e) => {
                e.stopPropagation();
                handleProceedWithMode(true);
              }}
              className="w-full mt-2 py-2.5 rounded-lg bg-gradient-to-r from-emerald-500 to-teal-600 hover:from-emerald-400 hover:to-teal-500 text-black font-black text-xs flex items-center justify-center gap-2 shadow-md shadow-emerald-500/20 cursor-pointer disabled:opacity-50 transition-all"
            >
              {isProcessing ? (
                <>
                  <div className="w-3.5 h-3.5 border-2 border-black border-t-transparent rounded-full animate-spin" />
                  <span>Processing Video...</span>
                </>
              ) : (
                <>
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>⚡ Auto-Generate Video ({selectedUrls.length})</span>
                </>
              )}
            </button>
          </div>

          {/* Option B: Manual Studio Edit */}
          <div 
            onClick={() => !isProcessing && selectedUrls.length > 0 && handleProceedWithMode(false)}
            className={`relative p-4 rounded-xl border transition-all cursor-pointer flex flex-col justify-between gap-3 ${
              selectedUrls.length > 0 && !isProcessing
                ? 'bg-gradient-to-b from-amber-950/20 to-[#0f1117] border-gray-700 hover:border-amber-500/60 hover:shadow-lg hover:shadow-amber-500/10'
                : 'opacity-50 border-gray-800 bg-gray-900/30 cursor-not-allowed'
            }`}
          >
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/30 text-[10px] font-black uppercase tracking-wider">
                  <Scissors className="w-3 h-3 text-amber-400" />
                  Step-by-Step Control
                </span>
                <span className="text-[11px] font-bold text-gray-400">Manual Review</span>
              </div>

              <div>
                <h4 className="text-base font-extrabold text-white flex items-center gap-1.5">
                  <span>🛠️ Manual Slicing & Panel Edit</span>
                </h4>
                <p className="text-xs text-gray-300 mt-1 leading-relaxed">
                  Full hands-on control. Slices comic strips and enters Step 3 (Panel Slicing & Scene Editing) so you can review individual cuts, split/merge panels, and inspect dialogue before scripting.
                </p>
              </div>

              <ul className="text-[11px] text-gray-400 flex flex-col gap-1 mt-1">
                <li className="flex items-center gap-1.5">
                  <CheckCircle2 className="w-3 h-3 text-amber-400 shrink-0" />
                  <span>Inspect & adjust panel cutting boundaries</span>
                </li>
                <li className="flex items-center gap-1.5">
                  <CheckCircle2 className="w-3 h-3 text-amber-400 shrink-0" />
                  <span>Fine-tune speech bubble text & OCR extraction</span>
                </li>
                <li className="flex items-center gap-1.5">
                  <CheckCircle2 className="w-3 h-3 text-amber-400 shrink-0" />
                  <span>Edit scene durations, transitions & camera motions</span>
                </li>
              </ul>
            </div>

            <button
              type="button"
              disabled={isProcessing || selectedUrls.length === 0}
              onClick={(e) => {
                e.stopPropagation();
                handleProceedWithMode(false);
              }}
              className="w-full mt-2 py-2.5 rounded-lg bg-gray-900 hover:bg-gray-800 border border-gray-700 hover:border-amber-500/50 text-gray-200 hover:text-white font-bold text-xs flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 transition-all"
            >
              {isProcessing ? (
                <>
                  <div className="w-3.5 h-3.5 border-2 border-amber-400 border-t-transparent rounded-full animate-spin" />
                  <span>Slicing Panels...</span>
                </>
              ) : (
                <>
                  <span>Proceed to Slicing & Panel Editing ({selectedUrls.length})</span>
                  <ArrowRight className="w-3.5 h-3.5 text-amber-400" />
                </>
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Processing Status Banner */}
      {isProcessing && statusMessage && (
        <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex items-center gap-2.5 animate-pulse">
          <div className="w-3.5 h-3.5 border-2 border-amber-400 border-t-transparent rounded-full animate-spin shrink-0" />
          <span className="font-medium">{statusMessage}</span>
        </div>
      )}

      {/* Bottom Action Footer */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 pt-2 border-t border-gray-800">
        <button
          onClick={onBack}
          disabled={isProcessing}
          className="px-4 py-2.5 rounded-xl bg-gray-900 hover:bg-gray-800 text-gray-300 text-xs font-semibold cursor-pointer text-center"
        >
          Cancel & Return
        </button>

        <div className="flex items-center gap-2.5 flex-wrap justify-end">
          <button
            type="button"
            onClick={() => setShowModeModal(true)}
            disabled={isProcessing || selectedUrls.length === 0}
            className="px-3.5 py-2.5 rounded-xl bg-gray-900 hover:bg-gray-800 border border-gray-700 text-gray-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <HelpCircle className="w-3.5 h-3.5 text-blue-400" />
            <span>Compare Modes</span>
          </button>

          <button
            onClick={() => handleProceedWithMode(false)}
            disabled={isProcessing || selectedUrls.length === 0}
            className="px-4 py-2.5 rounded-xl bg-gray-900 hover:bg-gray-800 border border-amber-500/30 text-amber-300 hover:text-amber-200 text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
          >
            <Scissors className="w-3.5 h-3.5 text-amber-400" />
            <span>Manual Edit ({selectedUrls.length})</span>
          </button>

          <button
            onClick={() => handleProceedWithMode(true)}
            disabled={isProcessing || selectedUrls.length === 0}
            className="px-6 py-2.5 rounded-xl bg-gradient-to-r from-emerald-500 to-teal-600 hover:from-emerald-400 hover:to-teal-500 text-black font-black text-xs flex items-center gap-2 shadow-lg shadow-emerald-500/20 cursor-pointer disabled:opacity-50 transition-all"
          >
            <Sparkles className="w-4 h-4" />
            <span>⚡ 1-Click Auto Recap Video ({selectedUrls.length})</span>
          </button>
        </div>
      </div>

      {/* Interactive Mode Choice Modal */}
      {showModeModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4 animate-fadeIn">
          <div className="bg-[#0f1117] border border-gray-800 rounded-2xl w-full max-w-xl shadow-2xl overflow-hidden flex flex-col">
            
            {/* Modal Header */}
            <div className="p-4 border-b border-gray-800 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-amber-500/20 text-amber-400 border border-amber-500/30 flex items-center justify-center">
                  <Wand2 className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-black text-white">Choose Video Creation Mode</h3>
                  <p className="text-xs text-gray-400 truncate max-w-xs">
                    {seriesTitle || 'Manga'} • {selectedUrls.length} chapter{selectedUrls.length > 1 ? 's' : ''} selected
                  </p>
                </div>
              </div>

              <button
                onClick={() => setShowModeModal(false)}
                className="p-1 rounded-lg hover:bg-gray-800 text-gray-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Modal Content */}
            <div className="p-5 flex flex-col gap-3">
              <p className="text-xs text-gray-300">
                How would you like to process the selected {selectedUrls.length} chapter{selectedUrls.length > 1 ? 's' : ''}?
              </p>

              {/* Mode A Card */}
              <div
                onClick={() => handleProceedWithMode(true)}
                className="p-4 rounded-xl border border-emerald-500/50 bg-emerald-950/20 hover:bg-emerald-950/40 hover:border-emerald-400 transition-all cursor-pointer flex flex-col gap-2 group"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-black text-emerald-400 flex items-center gap-1.5 uppercase">
                    <Sparkles className="w-3.5 h-3.5" />
                    Option 1: 1-Click Auto Generate Video
                  </span>
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 uppercase">
                    Recommended
                  </span>
                </div>
                <p className="text-xs text-gray-300 leading-relaxed">
                  Hands-off AI automation. Slices panels, purges promos, detects actions with AI Vision, writes dramatic storytelling script, synthesizes voiceover & music, and builds your 1080p recap video ready to watch and export.
                </p>
                <div className="flex items-center justify-end pt-1">
                  <span className="text-xs font-bold text-emerald-400 group-hover:underline flex items-center gap-1">
                    Select 1-Click Auto Generate <ArrowRight className="w-3.5 h-3.5" />
                  </span>
                </div>
              </div>

              {/* Mode B Card */}
              <div
                onClick={() => handleProceedWithMode(false)}
                className="p-4 rounded-xl border border-gray-800 bg-gray-900/40 hover:bg-gray-800/60 hover:border-gray-700 transition-all cursor-pointer flex flex-col gap-2 group"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-black text-gray-200 flex items-center gap-1.5 uppercase">
                    <Scissors className="w-3.5 h-3.5 text-amber-400" />
                    Option 2: Manual Studio Edit
                  </span>
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-gray-800 text-gray-400 uppercase">
                    Hands-On
                  </span>
                </div>
                <p className="text-xs text-gray-400 leading-relaxed">
                  Proceed to Step 3: Panel Slicing & Scene Editing. Inspect panel cut boundaries, adjust gutters, review OCR dialogue, and edit individual scenes manually before generating narration.
                </p>
                <div className="flex items-center justify-end pt-1">
                  <span className="text-xs font-bold text-gray-300 group-hover:underline flex items-center gap-1">
                    Proceed to Panel Editing <ArrowRight className="w-3.5 h-3.5" />
                  </span>
                </div>
              </div>
            </div>

            {/* Modal Footer */}
            <div className="p-3.5 border-t border-gray-800 bg-gray-900/30 flex items-center justify-end">
              <button
                onClick={() => setShowModeModal(false)}
                className="px-3.5 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-300 text-xs font-semibold cursor-pointer"
              >
                Cancel
              </button>
            </div>

          </div>
        </div>
      )}

    </div>
  );
};
