import React, { useState, useEffect, useRef } from 'react';
import { Crop, X, Check, RotateCcw, Sparkles, Sliders } from 'lucide-react';
import { cropImageByPercentages } from '../utils/panelSlicer';

interface ManualCropModalProps {
  isOpen: boolean;
  imageUrl: string;
  sceneTitle?: string;
  onClose: () => void;
  onSaveCrop: (croppedDataUrl: string) => void;
}

export const ManualCropModal: React.FC<ManualCropModalProps> = ({
  isOpen,
  imageUrl,
  sceneTitle,
  onClose,
  onSaveCrop
}) => {
  const [topPercent, setTopPercent] = useState<number>(0);
  const [bottomPercent, setBottomPercent] = useState<number>(0);
  const [leftPercent, setLeftPercent] = useState<number>(0);
  const [rightPercent, setRightPercent] = useState<number>(0);
  const [isCropping, setIsCropping] = useState<boolean>(false);
  const [previewUrl, setPreviewUrl] = useState<string>(imageUrl);

  useEffect(() => {
    if (isOpen) {
      setTopPercent(0);
      setBottomPercent(0);
      setLeftPercent(0);
      setRightPercent(0);
      setPreviewUrl(imageUrl);
    }
  }, [isOpen, imageUrl]);

  // Update preview when crop percentages change
  useEffect(() => {
    if (!isOpen || !imageUrl) return;
    if (topPercent === 0 && bottomPercent === 0 && leftPercent === 0 && rightPercent === 0) {
      setPreviewUrl(imageUrl);
      return;
    }

    const timer = setTimeout(async () => {
      try {
        const cropped = await cropImageByPercentages(imageUrl, {
          topPercent,
          bottomPercent,
          leftPercent,
          rightPercent
        });
        setPreviewUrl(cropped);
      } catch (e) {
        console.warn('Crop preview error:', e);
      }
    }, 120);

    return () => clearTimeout(timer);
  }, [topPercent, bottomPercent, leftPercent, rightPercent, imageUrl, isOpen]);

  if (!isOpen) return null;

  const handleApply = async () => {
    setIsCropping(true);
    try {
      if (topPercent === 0 && bottomPercent === 0 && leftPercent === 0 && rightPercent === 0) {
        onSaveCrop(imageUrl);
      } else {
        const cropped = await cropImageByPercentages(imageUrl, {
          topPercent,
          bottomPercent,
          leftPercent,
          rightPercent
        });
        onSaveCrop(cropped);
      }
      onClose();
    } catch (err) {
      console.error('Failed to crop image:', err);
    } finally {
      setIsCropping(false);
    }
  };

  const handleReset = () => {
    setTopPercent(0);
    setBottomPercent(0);
    setLeftPercent(0);
    setRightPercent(0);
    setPreviewUrl(imageUrl);
  };

  const handlePresetBorderTrim = () => {
    setTopPercent(4);
    setBottomPercent(4);
    setLeftPercent(2);
    setRightPercent(2);
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-[#111318] border border-gray-800 rounded-2xl max-w-2xl w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-800 bg-[#161922]">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400">
              <Crop className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">Manual Panel Crop & Gutter Trim</h3>
              <p className="text-[11px] text-gray-400">{sceneTitle || 'Crop out unwanted margins, borders, or speech tails'}</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-gray-800 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Content: Preview & Controls */}
        <div className="flex-1 overflow-y-auto p-5 grid grid-cols-1 md:grid-cols-2 gap-5 items-center">
          {/* Visual Preview */}
          <div className="relative aspect-[3/4] max-h-[380px] bg-black/60 rounded-xl border border-gray-800 p-2 flex items-center justify-center overflow-hidden">
            <img
              src={previewUrl}
              alt="Panel Crop Preview"
              className="max-w-full max-h-full object-contain rounded"
            />
            {(topPercent > 0 || bottomPercent > 0 || leftPercent > 0 || rightPercent > 0) && (
              <div className="absolute top-2 right-2 px-2 py-0.5 rounded bg-amber-500/90 text-black text-[10px] font-bold shadow">
                Cropped
              </div>
            )}
          </div>

          {/* Sliders and Presets */}
          <div className="flex flex-col gap-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-gray-300 flex items-center gap-1.5">
                <Sliders className="w-3.5 h-3.5 text-amber-400" />
                Edge Crop Controls (%)
              </span>
              <div className="flex items-center gap-2">
                <button
                  onClick={handlePresetBorderTrim}
                  className="text-[10px] px-2 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-300 font-medium flex items-center gap-1 cursor-pointer transition-colors"
                >
                  <Sparkles className="w-3 h-3 text-amber-400" />
                  Clean Borders
                </button>
                <button
                  onClick={handleReset}
                  className="text-[10px] px-2 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-300 font-medium flex items-center gap-1 cursor-pointer transition-colors"
                >
                  <RotateCcw className="w-3 h-3" />
                  Reset
                </button>
              </div>
            </div>

            {/* Top Crop Slider */}
            <div className="space-y-1">
              <div className="flex justify-between text-[11px] text-gray-400">
                <span>Top Border Cut</span>
                <span className="font-mono text-amber-400">{topPercent}%</span>
              </div>
              <input
                type="range"
                min="0"
                max="40"
                step="1"
                value={topPercent}
                onChange={(e) => setTopPercent(Number(e.target.value))}
                className="w-full h-1.5 bg-gray-700 rounded-lg appearance-none cursor-pointer accent-amber-500"
              />
            </div>

            {/* Bottom Crop Slider */}
            <div className="space-y-1">
              <div className="flex justify-between text-[11px] text-gray-400">
                <span>Bottom Border Cut</span>
                <span className="font-mono text-amber-400">{bottomPercent}%</span>
              </div>
              <input
                type="range"
                min="0"
                max="40"
                step="1"
                value={bottomPercent}
                onChange={(e) => setBottomPercent(Number(e.target.value))}
                className="w-full h-1.5 bg-gray-700 rounded-lg appearance-none cursor-pointer accent-amber-500"
              />
            </div>

            {/* Left Crop Slider */}
            <div className="space-y-1">
              <div className="flex justify-between text-[11px] text-gray-400">
                <span>Left Border Cut</span>
                <span className="font-mono text-amber-400">{leftPercent}%</span>
              </div>
              <input
                type="range"
                min="0"
                max="40"
                step="1"
                value={leftPercent}
                onChange={(e) => setLeftPercent(Number(e.target.value))}
                className="w-full h-1.5 bg-gray-700 rounded-lg appearance-none cursor-pointer accent-amber-500"
              />
            </div>

            {/* Right Crop Slider */}
            <div className="space-y-1">
              <div className="flex justify-between text-[11px] text-gray-400">
                <span>Right Border Cut</span>
                <span className="font-mono text-amber-400">{rightPercent}%</span>
              </div>
              <input
                type="range"
                min="0"
                max="40"
                step="1"
                value={rightPercent}
                onChange={(e) => setRightPercent(Number(e.target.value))}
                className="w-full h-1.5 bg-gray-700 rounded-lg appearance-none cursor-pointer accent-amber-500"
              />
            </div>

            <p className="text-[10px] text-gray-500 italic mt-1">
              Tip: Use sliders to shave off unwanted dark/white borders or slice seam artifacts.
            </p>
          </div>
        </div>

        {/* Footer Actions */}
        <div className="flex items-center justify-end gap-2.5 px-5 py-3 border-t border-gray-800 bg-[#161922]">
          <button
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-lg text-xs font-medium text-gray-400 hover:text-white hover:bg-gray-800 transition-colors cursor-pointer"
          >
            Cancel
          </button>
          <button
            onClick={handleApply}
            disabled={isCropping}
            className="px-4 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black font-semibold text-xs flex items-center gap-1.5 cursor-pointer transition-all disabled:opacity-50"
          >
            <Check className="w-3.5 h-3.5" />
            <span>Apply Crop</span>
          </button>
        </div>
      </div>
    </div>
  );
};
