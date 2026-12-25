import React, { useState } from 'react';
import { Layers, X, CheckSquare, Square, ArrowRight, Play } from 'lucide-react';

interface ChapterSelectModalProps {
  isOpen: boolean;
  onClose: () => void;
  chapters: { title: string; url: string }[];
  seriesTitle: string;
  onConfirmSelection: (selectedUrls: string[]) => void;
}

export const ChapterSelectModal: React.FC<ChapterSelectModalProps> = ({
  isOpen,
  onClose,
  chapters,
  seriesTitle,
  onConfirmSelection
}) => {
  const [selectedUrls, setSelectedUrls] = useState<string[]>(
    chapters.length > 0 ? [chapters[0].url] : []
  );

  if (!isOpen || chapters.length === 0) return null;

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

  const handleConfirm = () => {
    if (selectedUrls.length === 0) return;
    onConfirmSelection(selectedUrls);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4">
      <div className="bg-[#0f1117] border border-gray-800 rounded-xl w-full max-w-lg shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
        
        {/* Modal Header */}
        <div className="p-4 border-b border-gray-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-blue-500/20 text-blue-400 border border-blue-500/30 flex items-center justify-center">
              <Layers className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-extrabold text-white">Multi-Chapter Queue</h3>
              <p className="text-xs text-gray-400 truncate max-w-xs">{seriesTitle}</p>
            </div>
          </div>

          <button
            onClick={onClose}
            className="p-1 rounded-lg hover:bg-gray-800 text-gray-400 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Selection summary & Toggle All Button */}
        <div className="px-4 py-2.5 bg-gray-900/60 border-b border-gray-800 flex items-center justify-between text-xs">
          <button
            onClick={toggleAll}
            className="flex items-center gap-1.5 font-bold text-amber-400 hover:text-amber-300 cursor-pointer"
          >
            {selectedUrls.length === chapters.length ? (
              <CheckSquare className="w-4 h-4 text-amber-400" />
            ) : (
              <Square className="w-4 h-4 text-gray-500" />
            )}
            Select All Chapters ({chapters.length})
          </button>

          <span className="text-gray-400 font-medium">
            {selectedUrls.length} selected
          </span>
        </div>

        {/* Chapter List */}
        <div className="p-3 overflow-y-auto flex flex-col gap-1 scrollbar-thin scrollbar-thumb-gray-700 flex-1">
          {chapters.map((ch, idx) => {
            const isChecked = selectedUrls.includes(ch.url);

            return (
              <div
                key={idx}
                onClick={() => toggleChapter(ch.url)}
                className={`p-2.5 rounded-lg border text-xs flex items-center justify-between cursor-pointer transition-all ${
                  isChecked
                    ? 'border-blue-500/50 bg-blue-500/10 text-white'
                    : 'border-gray-800/80 bg-gray-900/30 text-gray-400 hover:bg-gray-800/50'
                }`}
              >
                <div className="flex items-center gap-2.5 truncate">
                  {isChecked ? (
                    <CheckSquare className="w-4 h-4 text-blue-400 shrink-0" />
                  ) : (
                    <Square className="w-4 h-4 text-gray-600 shrink-0" />
                  )}
                  <span className="font-semibold truncate">{ch.title || `Chapter ${idx + 1}`}</span>
                </div>

                <span className="text-[10px] font-mono text-gray-500 shrink-0">
                  #{idx + 1}
                </span>
              </div>
            );
          })}
        </div>

        {/* Modal Footer */}
        <div className="p-3.5 border-t border-gray-800 bg-[#0f1117] flex items-center justify-between">
          <button
            onClick={onClose}
            className="px-3 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-300 text-xs font-semibold cursor-pointer"
          >
            Cancel
          </button>

          <button
            onClick={handleConfirm}
            disabled={selectedUrls.length === 0}
            className="px-4 py-2 rounded-lg bg-gradient-to-r from-blue-500 to-blue-600 hover:from-blue-400 hover:to-blue-500 text-white font-extrabold text-xs flex items-center gap-1.5 shadow-md cursor-pointer disabled:opacity-50"
          >
            <span>Process {selectedUrls.length} Chapter{selectedUrls.length > 1 ? 's' : ''}</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>

      </div>
    </div>
  );
};
