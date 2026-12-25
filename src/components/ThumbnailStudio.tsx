import React, { useState, useRef, useEffect } from 'react';
import { 
  Download, 
  Sparkles, 
  Flame, 
  Image as ImageIcon, 
  Sliders, 
  Type, 
  RotateCw, 
  Layers,
  Check
} from 'lucide-react';
import { RecapProject } from '../types/recap';
import { loadImage } from '../utils/panelSlicer';

interface ThumbnailStudioProps {
  project: RecapProject;
  onUpdateThumbnailUrl: (url: string) => void;
}

const PRESET_VIRAL_HOOKS = [
  'HE AWAKENED?!',
  'THEY REGRET IT!',
  'TOO OVERPOWERED!',
  'GOD-TIER REVENGE!',
  'SYSTEM ERROR?!',
  'HE WAS BETRAYED!',
  'NOBODY CAN STOP HIM!',
  'LEVEL 9999?!'
];

export const ThumbnailStudio: React.FC<ThumbnailStudioProps> = ({
  project,
  onUpdateThumbnailUrl
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const [selectedSceneIndex, setSelectedSceneIndex] = useState<number>(0);
  const [bannerText, setBannerText] = useState('HE AWAKENED?!');
  const [subTagline, setSubTagline] = useState('FULL RECAP • OP MONARCH');
  const [textColor, setTextColor] = useState('#FFE600');
  const [bannerAngle, setBannerAngle] = useState(-5);
  const [contrastBoost, setContrastBoost] = useState(1.25);
  const [vibranceBoost, setVibranceBoost] = useState(1.3);
  const [vignetteStrength, setVignetteStrength] = useState(0.5);
  const [addSpeedLines, setAddSpeedLines] = useState(true);
  const [copiedSuccess, setCopiedSuccess] = useState(false);

  // Render thumbnail canvas 1280x720
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const width = 1280;
    const height = 720;
    canvas.width = width;
    canvas.height = height;

    const activeScene = project.scenes[selectedSceneIndex] || project.scenes[0];
    if (!activeScene) {
      // Blank canvas placeholder
      ctx.fillStyle = '#11131a';
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = '#666';
      ctx.font = '700 28px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('No scenes available. Load a manga chapter to design thumbnails.', width / 2, height / 2);
      return;
    }

    loadImage(activeScene.imageUrl).then(img => {
      ctx.clearRect(0, 0, width, height);

      // 1. Ambient blurred background
      ctx.save();
      ctx.filter = `blur(20px) contrast(${contrastBoost}) saturate(${vibranceBoost})`;
      const imgW = img.naturalWidth || img.width;
      const imgH = img.naturalHeight || img.height;
      const scaleCover = Math.max(width / imgW, height / imgH) * 1.1;
      ctx.drawImage(
        img,
        (width - imgW * scaleCover) / 2,
        (height - imgH * scaleCover) / 2,
        imgW * scaleCover,
        imgH * scaleCover
      );
      ctx.restore();

      // 2. Focused Foreground panel
      ctx.save();
      ctx.filter = `contrast(${contrastBoost}) saturate(${vibranceBoost})`;
      ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
      ctx.shadowBlur = 40;
      const scaleFit = Math.min((width * 0.72) / imgW, (height * 0.92) / imgH);
      const fgW = imgW * scaleFit;
      const fgH = imgH * scaleFit;
      const fgX = (width * 0.58) - fgW / 2;
      const fgY = (height - fgH) / 2;
      ctx.drawImage(img, fgX, fgY, fgW, fgH);
      ctx.restore();

      // 3. Anime Speed Lines Overlay (high adrenaline impact)
      if (addSpeedLines) {
        ctx.save();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
        ctx.lineWidth = 2;
        const centerX = width * 0.6;
        const centerY = height * 0.5;
        for (let a = 0; a < Math.PI * 2; a += Math.PI / 18) {
          ctx.beginPath();
          const startR = 260 + Math.random() * 40;
          const endR = 900;
          ctx.moveTo(centerX + Math.cos(a) * startR, centerY + Math.sin(a) * startR);
          ctx.lineTo(centerX + Math.cos(a) * endR, centerY + Math.sin(a) * endR);
          ctx.stroke();
        }
        ctx.restore();
      }

      // 4. Dark Vignette around edges for deep focal point
      if (vignetteStrength > 0) {
        const gradient = ctx.createRadialGradient(
          width / 2, height / 2, width * 0.3,
          width / 2, height / 2, width * 0.75
        );
        gradient.addColorStop(0, 'rgba(0,0,0,0)');
        gradient.addColorStop(1, `rgba(0,0,0,${vignetteStrength * 0.85})`);
        ctx.fillStyle = gradient;
        ctx.fillRect(0, 0, width, height);
      }

      // 5. High-CTR Bold Viral Text Banner
      if (bannerText.trim()) {
        ctx.save();
        ctx.translate(width * 0.32, height * 0.44);
        ctx.rotate((bannerAngle * Math.PI) / 180);

        const fontSize = 84;
        ctx.font = `900 ${fontSize}px "Montserrat", "Impact", system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';

        // Deep 3D Text Shadow / Stroke
        ctx.lineWidth = 20;
        ctx.strokeStyle = '#000000';
        ctx.lineJoin = 'miter';
        ctx.miterLimit = 2;
        ctx.strokeText(bannerText.toUpperCase(), 0, 0);

        // Secondary inner stroke
        ctx.lineWidth = 8;
        ctx.strokeStyle = '#1a0505';
        ctx.strokeText(bannerText.toUpperCase(), 0, 0);

        // Fill text with glow
        ctx.fillStyle = textColor;
        ctx.shadowColor = textColor;
        ctx.shadowBlur = 18;
        ctx.fillText(bannerText.toUpperCase(), 0, 0);
        ctx.restore();
      }

      // 6. Subtitle Tagline Pill (e.g. "FULL RECAP • OP MONARCH")
      if (subTagline.trim()) {
        ctx.save();
        ctx.translate(width * 0.32, height * 0.58);
        ctx.rotate((bannerAngle * Math.PI) / 180);

        const subFontSize = 26;
        ctx.font = `900 ${subFontSize}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';

        const subText = subTagline.toUpperCase();
        const metrics = ctx.measureText(subText);
        const pillW = metrics.width + 40;
        const pillH = subFontSize + 22;

        ctx.fillStyle = '#E50914'; // Netflix / YouTube High Energy Red
        ctx.beginPath();
        ctx.roundRect(-pillW / 2, -pillH / 2, pillW, pillH, 8);
        ctx.fill();

        ctx.lineWidth = 4;
        ctx.strokeStyle = '#000000';
        ctx.strokeText(subText, 0, 0);

        ctx.fillStyle = '#FFFFFF';
        ctx.shadowColor = 'rgba(0,0,0,0.5)';
        ctx.shadowBlur = 6;
        ctx.fillText(subText, 0, 0);
        ctx.restore();
      }
    });
  }, [
    project.scenes,
    selectedSceneIndex,
    bannerText,
    subTagline,
    textColor,
    bannerAngle,
    contrastBoost,
    vibranceBoost,
    vignetteStrength,
    addSpeedLines
  ]);

  const handleDownloadThumbnail = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const url = canvas.toDataURL('image/png');
    onUpdateThumbnailUrl(url);

    const a = document.createElement('a');
    a.href = url;
    const safeTitle = (project.seriesTitle || 'manga_recap').replace(/[^a-z0-9]/gi, '_').toLowerCase();
    a.download = `${safeTitle}_1280x720_thumbnail.png`;
    a.click();

    setCopiedSuccess(true);
    setTimeout(() => setCopiedSuccess(false), 2500);
  };

  return (
    <div className="max-w-7xl mx-auto flex flex-col lg:flex-row gap-5">
      
      {/* Left: 1280x720 Canvas Preview */}
      <div className="flex-1 flex flex-col gap-3">
        <div className="bg-[#0b0c10] rounded-xl border border-gray-800 p-2 shadow-2xl overflow-hidden">
          <div className="relative w-full aspect-video bg-black rounded-lg overflow-hidden flex items-center justify-center">
            <canvas
              ref={canvasRef}
              className="w-full h-full object-contain"
            />
          </div>
        </div>

        {/* Action Buttons */}
        <div className="flex items-center justify-between">
          <div className="text-xs text-gray-400">
            Standard YouTube format: <span className="font-bold text-white">1280 × 720 (16:9 PNG)</span>
          </div>

          <button
            id="download-thumbnail-btn"
            onClick={handleDownloadThumbnail}
            className="px-5 py-2.5 rounded-lg bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-black font-extrabold text-xs flex items-center gap-2 shadow-lg transition-all cursor-pointer"
          >
            {copiedSuccess ? <Check className="w-4 h-4 text-black" /> : <Download className="w-4 h-4" />}
            {copiedSuccess ? 'Downloaded!' : 'Download 1280x720 Thumbnail'}
          </button>
        </div>

        {/* Panel Selector Strip */}
        <div className="bg-[#0f1117] rounded-xl border border-gray-800/80 p-3">
          <div className="text-xs font-bold text-gray-300 mb-2 flex items-center gap-1.5">
            <ImageIcon className="w-3.5 h-3.5 text-amber-400" />
            Select Character Artwork Panel
          </div>
          <div className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-thin">
            {project.scenes.map((scene, idx) => (
              <button
                key={scene.id}
                onClick={() => setSelectedSceneIndex(idx)}
                className={`w-20 h-16 rounded-lg border overflow-hidden shrink-0 transition-all cursor-pointer relative ${
                  selectedSceneIndex === idx
                    ? 'border-amber-500 ring-2 ring-amber-500/50 scale-105'
                    : 'border-gray-800 opacity-60 hover:opacity-100'
                }`}
              >
                <img
                  src={scene.imageUrl}
                  alt={`Scene ${idx + 1}`}
                  className="w-full h-full object-cover"
                />
                <span className="absolute bottom-0.5 right-0.5 text-[9px] font-bold px-1 bg-black/80 rounded text-white">
                  #{idx + 1}
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Right Controls: Virality & Text Styling */}
      <div className="w-full lg:w-96 flex flex-col gap-4 bg-[#0f1117] rounded-xl border border-gray-800/80 p-4 shadow-xl text-xs">
        
        <div className="flex items-center gap-2 border-b border-gray-800 pb-2.5">
          <Flame className="w-4 h-4 text-amber-500" />
          <span className="font-extrabold text-sm text-white">High-CTR Thumbnail Studio</span>
        </div>

        {/* Quick Viral Preset Hooks */}
        <div className="flex flex-col gap-1.5">
          <label className="text-[11px] font-bold text-gray-400 uppercase tracking-wide flex items-center gap-1">
            <Sparkles className="w-3.5 h-3.5 text-amber-400" />
            Viral Headline Presets
          </label>
          <div className="grid grid-cols-2 gap-1.5">
            {PRESET_VIRAL_HOOKS.map((hook) => (
              <button
                key={hook}
                onClick={() => setBannerText(hook)}
                className={`px-2 py-1.5 rounded text-[11px] font-bold text-left truncate transition-colors cursor-pointer ${
                  bannerText === hook
                    ? 'bg-amber-500 text-black font-extrabold'
                    : 'bg-gray-900 hover:bg-gray-800 text-gray-300 border border-gray-800'
                }`}
              >
                {hook}
              </button>
            ))}
          </div>
        </div>

        {/* Custom Text Input */}
        <div className="flex flex-col gap-1">
          <label className="text-[11px] font-bold text-gray-400 uppercase tracking-wide">
            Main Hook Banner Text
          </label>
          <input
            type="text"
            value={bannerText}
            onChange={(e) => setBannerText(e.target.value)}
            className="bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-white font-bold text-xs focus:outline-none focus:border-amber-500"
          />
        </div>

        {/* Subtitle Tagline Pill */}
        <div className="flex flex-col gap-1">
          <label className="text-[11px] font-bold text-gray-400 uppercase tracking-wide">
            Bottom Red Pill Tagline
          </label>
          <input
            type="text"
            value={subTagline}
            onChange={(e) => setSubTagline(e.target.value)}
            placeholder="e.g. FULL RECAP • OP MONARCH"
            className="bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-white text-xs focus:outline-none focus:border-amber-500"
          />
        </div>

        {/* Banner Angle & Color */}
        <div className="grid grid-cols-2 gap-3">
          <div className="flex flex-col gap-1">
            <label className="text-[11px] font-bold text-gray-400 flex items-center gap-1">
              <RotateCw className="w-3 h-3 text-cyan-400" />
              Tilt Angle ({bannerAngle}°)
            </label>
            <input
              type="range"
              min="-15"
              max="15"
              value={bannerAngle}
              onChange={(e) => setBannerAngle(parseInt(e.target.value))}
              className="accent-amber-500 cursor-pointer"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label className="text-[11px] font-bold text-gray-400">
              Font Color
            </label>
            <div className="flex items-center gap-2">
              {['#FFE600', '#FF2A2A', '#00F0FF', '#FFFFFF'].map((color) => (
                <button
                  key={color}
                  onClick={() => setTextColor(color)}
                  style={{ backgroundColor: color }}
                  className={`w-6 h-6 rounded-full border-2 transition-transform cursor-pointer ${
                    textColor === color ? 'border-white scale-110 shadow-md' : 'border-transparent opacity-70'
                  }`}
                />
              ))}
            </div>
          </div>
        </div>

        {/* Artwork Enhancements (Contrast, Vibrance, Vignette, Speed lines) */}
        <div className="border-t border-gray-800/80 pt-3 flex flex-col gap-2.5">
          <div className="text-[11px] font-bold text-gray-400 uppercase tracking-wide flex items-center gap-1">
            <Sliders className="w-3.5 h-3.5 text-amber-400" />
            Visual Boosters
          </div>

          <div className="flex items-center justify-between">
            <span className="text-gray-300">Anime Speed Lines</span>
            <input
              type="checkbox"
              checked={addSpeedLines}
              onChange={(e) => setAddSpeedLines(e.target.checked)}
              className="accent-amber-500 w-4 h-4 cursor-pointer"
            />
          </div>

          <div className="flex flex-col gap-1">
            <div className="flex justify-between text-gray-400 text-[10px]">
              <span>Vibrance / Saturation</span>
              <span>{Math.round(vibranceBoost * 100)}%</span>
            </div>
            <input
              type="range"
              min="1.0"
              max="1.8"
              step="0.05"
              value={vibranceBoost}
              onChange={(e) => setVibranceBoost(parseFloat(e.target.value))}
              className="accent-amber-500 cursor-pointer"
            />
          </div>

          <div className="flex flex-col gap-1">
            <div className="flex justify-between text-gray-400 text-[10px]">
              <span>Contrast Punch</span>
              <span>{Math.round(contrastBoost * 100)}%</span>
            </div>
            <input
              type="range"
              min="1.0"
              max="1.6"
              step="0.05"
              value={contrastBoost}
              onChange={(e) => setContrastBoost(parseFloat(e.target.value))}
              className="accent-amber-500 cursor-pointer"
            />
          </div>
        </div>

      </div>

    </div>
  );
};
