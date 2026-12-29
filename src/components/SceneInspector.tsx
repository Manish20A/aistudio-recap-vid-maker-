import React, { useState, useRef } from 'react';
import { 
  Sparkles, 
  Volume2, 
  Scissors, 
  GitMerge, 
  Trash2, 
  Upload, 
  Clock, 
  Video, 
  Sliders, 
  Zap, 
  RefreshCw,
  Play,
  AlertTriangle,
  ShieldCheck,
  Crop,
  Check
} from 'lucide-react';
import { RecapScene, CameraMotion, SceneTransition, SfxType } from '../types/recap';
import {
  TRANSITION_GROUPS,
  TRANSITION_META,
  sfxHintForTransition
} from '../utils/transitionDirector';
import { studioAudio } from '../utils/audioSynthesizer';
import { isScanlationOrPromoText, sanitizeRecapNarration } from '../utils/scanlationCleaner';
import { cleanSpeechBubblesInImage } from '../utils/speechBubbleCleaner';
import { smartCropSceneToRecap16x9 } from '../utils/panelSlicer';
import { ManualCropModal } from './ManualCropModal';

interface SceneInspectorProps {
  scene: RecapScene | null;
  sceneIndex: number;
  totalScenes: number;
  onUpdateScene: (updated: RecapScene) => void;
  onSplitScene: (index: number) => void;
  onMergeScene: (index: number) => void;
  onDeleteScene: (index: number) => void;
  onRegenerateTTS: (index: number) => Promise<void>;
  isGeneratingTTS: boolean;
}

export const SceneInspector: React.FC<SceneInspectorProps> = ({
  scene,
  sceneIndex,
  totalScenes,
  onUpdateScene,
  onSplitScene,
  onMergeScene,
  onDeleteScene,
  onRegenerateTTS,
  isGeneratingTTS
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isPlayingLineAudio, setIsPlayingLineAudio] = useState(false);
  const [isCleaningBubble, setIsCleaningBubble] = useState(false);
  const [isCropModalOpen, setIsCropModalOpen] = useState(false);

  if (!scene) {
    return (
      <div className="bg-[#0f1117] rounded-xl border border-gray-800/80 p-6 text-center text-gray-500 text-xs flex flex-col items-center justify-center min-h-[350px]">
        <Sliders className="w-8 h-8 mb-2 text-gray-600" />
        Select a scene from the timeline below to inspect and customize narration, camera motion, and sound effects.
      </div>
    );
  }

  const handleToggleSpeechBubbleClean = async () => {
    if (scene.isSpeechBubbleCleaned && (scene.uncleanedImageUrl || scene.originalImageUrl)) {
      onUpdateScene({
        ...scene,
        imageUrl: scene.uncleanedImageUrl || scene.originalImageUrl!,
        isSpeechBubbleCleaned: false,
        // Restoring the dialogue makes this panel pending again, so the next
        // "Blank All / Continue Blanking" run picks it up.
        bubbleBatchVersion: undefined
      });
    } else {
      setIsCleaningBubble(true);
      try {
        const sourceUrl = scene.uncleanedImageUrl || scene.imageUrl;
        const cleaned = await cleanSpeechBubblesInImage(sourceUrl);
        onUpdateScene({
          ...scene,
          imageUrl: cleaned,
          uncleanedImageUrl: sourceUrl,
          originalImageUrl: sourceUrl,
          isSpeechBubbleCleaned: true
        });
      } catch (err) {
        console.error('Failed to clean speech bubbles:', err);
      } finally {
        setIsCleaningBubble(false);
      }
    }
  };

  const handleNarrationChange = (text: string) => {
    // Audio is bound to the exact words that were rendered. Editing the line
    // invalidates that take, so drop it: the scene shows "Not rendered" and the
    // export gate re-records it, instead of shipping the previous line's voice
    // over the new text.
    const changed = text.trim() !== (scene.narration || '').trim();
    onUpdateScene({
      ...scene,
      narration: text,
      ...(changed ? { audioUrl: undefined, wordTimings: undefined } : {})
    });
  };

  const handleDurationChange = (dur: number) => {
    onUpdateScene({ ...scene, duration: Math.max(1.5, Math.min(30, dur)) });
  };

  const handleMotionChange = (cameraMotion: CameraMotion) => {
    onUpdateScene({ ...scene, cameraMotion });
  };

  const handleTransitionChange = (transition: SceneTransition) => {
    // Any concrete pick is a manual override that automatic upgrades must keep;
    // "auto" hands the scene back to the smart director.
    onUpdateScene({
      ...scene,
      transition,
      transitionManual: transition === 'auto' ? undefined : true,
      transitionSmart: undefined
    });
  };

  const handleSfxChange = (sfx: SfxType) => {
    onUpdateScene({ ...scene, sfx });
    if (sfx !== 'none') {
      studioAudio.playSfx(sfx);
    }
  };

  const handleReplaceImage = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = (ev) => {
        if (ev.target?.result) {
          onUpdateScene({ ...scene, imageUrl: ev.target.result as string });
        }
      };
      reader.readAsDataURL(file);
    }
  };

  const playPreviewAudio = () => {
    // Cloned voice only. If this scene has not been rendered yet there is nothing
    // to play — the UI shows "not rendered" instead of borrowing another voice.
    if (!scene.audioUrl) return;
    const audio = new Audio(scene.audioUrl);
    setIsPlayingLineAudio(true);
    audio.play().catch(() => {
      setIsPlayingLineAudio(false);
    });
    audio.onended = () => setIsPlayingLineAudio(false);
    audio.onerror = () => setIsPlayingLineAudio(false);
  };

  return (
    <div className="bg-[#0f1117] rounded-xl border border-gray-800/80 p-4 shadow-xl flex flex-col gap-3.5">
      
      {/* Header */}
      <div className="flex items-center justify-between border-b border-gray-800/80 pb-2.5">
        <div className="flex items-center gap-2">
          <span className="font-extrabold text-xs text-white uppercase tracking-wider">
            Scene #{sceneIndex + 1}
          </span>
          <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-800 text-gray-400 font-mono">
            {sceneIndex + 1} / {totalScenes}
          </span>
        </div>

        {/* Quick Inspector Actions */}
        <div className="flex items-center gap-1">
          <button
            onClick={() => onSplitScene(sceneIndex)}
            title="Split Panel into 2 Scenes"
            className="px-2 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-300 text-[11px] font-medium flex items-center gap-1 cursor-pointer transition-colors"
          >
            <Scissors className="w-3 h-3 text-amber-400" />
            Split
          </button>

          {sceneIndex < totalScenes - 1 && (
            <button
              onClick={() => onMergeScene(sceneIndex)}
              title="Merge with Next Scene"
              className="px-2 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-300 text-[11px] font-medium flex items-center gap-1 cursor-pointer transition-colors"
            >
              <GitMerge className="w-3 h-3 text-cyan-400" />
              Merge Next
            </button>
          )}

          <button
            onClick={() => onDeleteScene(sceneIndex)}
            title="Delete Scene from Video Timeline"
            className="px-2 py-1 rounded bg-red-950/50 hover:bg-red-900/80 border border-red-500/40 text-red-300 hover:text-white text-[11px] font-semibold flex items-center gap-1 cursor-pointer transition-colors"
          >
            <Trash2 className="w-3 h-3 text-red-400" />
            Delete
          </button>
        </div>
      </div>

      {/* AI Flagged Scene Notice (Duplicate or Filler) */}
      {(scene.isFlaggedForDeletion || scene.isDuplicate) && (
        <div className="p-2.5 rounded-lg bg-amber-500/15 border border-amber-500/30 text-amber-200 text-xs flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
            <div>
              <span className="font-bold">AI Flagged: </span>
              <span>{scene.flagReason || (scene.isDuplicate ? 'Duplicate of previous scene' : 'Filler panel')}</span>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={() => onDeleteScene(sceneIndex)}
              className="px-2.5 py-1 rounded bg-red-600 hover:bg-red-500 text-white text-[11px] font-bold cursor-pointer transition-colors flex items-center gap-1"
            >
              <Trash2 className="w-3 h-3" />
              Delete
            </button>
            <button
              onClick={() => onUpdateScene({ ...scene, isFlaggedForDeletion: false, isDuplicate: false })}
              className="px-2.5 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-300 text-[11px] font-medium cursor-pointer transition-colors"
            >
              Keep
            </button>
          </div>
        </div>
      )}

      {/* Main Layout: Panel Thumbnail + Narration Text */}
      <div className="flex flex-col sm:flex-row gap-3 items-start">
        
        {/* Panel Thumbnail with Replace Trigger, Crop Tool & Speech Bubble Toggle */}
        <div className="flex flex-col gap-1.5 w-full sm:w-36 shrink-0">
          <div className="relative w-full h-36 bg-black rounded-lg border border-gray-800 overflow-hidden group flex items-center justify-center">
            <img
              src={scene.imageUrl}
              alt="Scene Panel"
              className="w-full h-full object-contain"
            />
            <input
              type="file"
              ref={fileInputRef}
              onChange={handleReplaceImage}
              accept="image/*"
              className="hidden"
            />
            <button
              onClick={() => fileInputRef.current?.click()}
              className="absolute inset-0 bg-black/75 opacity-0 group-hover:opacity-100 flex flex-col items-center justify-center text-[10px] text-white font-medium transition-opacity cursor-pointer"
            >
              <Upload className="w-4 h-4 mb-1 text-amber-400" />
              Replace Panel
            </button>
          </div>

          <div className="grid grid-cols-2 gap-1 w-full">
            <button
              onClick={() => setIsCropModalOpen(true)}
              title="Crop margins or borders"
              className="py-1 px-1.5 rounded text-[10px] font-semibold flex items-center justify-center gap-1 cursor-pointer transition-colors border bg-gray-800 border-gray-700 text-gray-300 hover:bg-gray-750"
            >
              <Crop className="w-3 h-3 text-amber-400" />
              <span>Crop</span>
            </button>
            <button
              onClick={() => fileInputRef.current?.click()}
              title="Upload replacement image"
              className="py-1 px-1.5 rounded text-[10px] font-semibold flex items-center justify-center gap-1 cursor-pointer transition-colors border bg-gray-800 border-gray-700 text-gray-300 hover:bg-gray-750"
            >
              <Upload className="w-3 h-3 text-blue-400" />
              <span>Replace</span>
            </button>
          </div>

          <button
            onClick={async () => {
              const cropped = await smartCropSceneToRecap16x9(scene);
              onUpdateScene(cropped);
            }}
            title="Smart-crop this tall scene into a clean 16:9 recap action shot"
            className="w-full py-1 px-1.5 rounded text-[10px] font-semibold flex items-center justify-center gap-1 cursor-pointer transition-colors border bg-cyan-500/10 border-cyan-500/30 text-cyan-300 hover:bg-cyan-500/20"
          >
            <Crop className="w-3 h-3 text-cyan-400" />
            <span>Smart 16:9 Crop</span>
          </button>

          <button
            onClick={handleToggleSpeechBubbleClean}
            disabled={isCleaningBubble}
            title="Toggle between solid white box over speech bubbles and original dialogue"
            className={`w-full py-1 px-1.5 rounded text-[10px] font-semibold flex items-center justify-center gap-1 cursor-pointer transition-colors border ${
              scene.isSpeechBubbleCleaned
                ? 'bg-amber-500/10 border-amber-500/30 text-amber-300 hover:bg-amber-500/20'
                : 'bg-gray-800 border-gray-700 text-gray-300 hover:bg-gray-750'
            }`}
          >
            {isCleaningBubble ? (
              <span>Blanking...</span>
            ) : scene.isSpeechBubbleCleaned ? (
              <span>💬 Show Original Text</span>
            ) : (
              <span>⬜ Blank Text (White Box)</span>
            )}
          </button>
        </div>

        {/* Narration Script Area */}
        <div className="flex-1 w-full flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <label className="text-[11px] font-bold text-gray-300 uppercase tracking-wide flex items-center gap-1.5">
              <Volume2 className="w-3.5 h-3.5 text-amber-400" />
              Recap Narration Script
            </label>

            {/* TTS Line Trigger */}
            <div className="flex items-center gap-1.5">
              {scene.audioUrl ? (
                <button
                  onClick={playPreviewAudio}
                  disabled={isPlayingLineAudio}
                  title="Preview the cloned-voice render of this line"
                  className="px-2 py-0.5 rounded bg-gray-800 hover:bg-gray-700 text-gray-300 text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                >
                  <Play className="w-3 h-3 fill-current text-emerald-400" />
                  {isPlayingLineAudio ? 'Playing…' : 'Preview'}
                </button>
              ) : scene.narration.trim() ? (
                <span
                  title="This line has not been rendered with the cloned voice yet. Use Regenerate Voice, or Voice All Panels."
                  className="px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/40 text-amber-300 text-[11px] font-semibold"
                >
                  Not rendered
                </span>
              ) : null}

              <button
                id="regenerate-tts-btn"
                onClick={() => onRegenerateTTS(sceneIndex)}
                disabled={isGeneratingTTS || !scene.narration.trim()}
                title="Render this line with the cloned voice"
                className="px-2.5 py-0.5 rounded bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 text-black text-[11px] font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50 transition-all shadow-xs"
              >
                <RefreshCw className={`w-3 h-3 ${isGeneratingTTS ? 'animate-spin' : ''}`} />
                {isGeneratingTTS ? 'Rendering…' : scene.audioUrl ? 'Regenerate Voice' : 'Render Voice'}
              </button>
            </div>
          </div>

          <textarea
            value={scene.narration}
            onChange={(e) => handleNarrationChange(e.target.value)}
            rows={3}
            placeholder="Type viral recap narration for this panel..."
            className={`w-full bg-gray-900 border rounded-lg p-2.5 text-xs text-gray-100 placeholder-gray-500 focus:outline-none transition-colors resize-none leading-relaxed ${
              isScanlationOrPromoText(scene.narration)
                ? 'border-red-500/80 focus:border-red-500 focus:ring-1 focus:ring-red-500'
                : 'border-gray-700/80 focus:border-amber-500 focus:ring-1 focus:ring-amber-500'
            }`}
          />

          {/* Scanlation Promo Warning & 1-Click Fix */}
          {isScanlationOrPromoText(scene.narration) && (
            <div className="flex items-center justify-between p-2 rounded-lg bg-red-950/60 border border-red-700/70 text-red-300 text-[11px] animate-pulse">
              <div className="flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 text-red-400 shrink-0" />
                <span>Scanlation / promo text detected in this line</span>
              </div>
              <button
                onClick={() => {
                  const cleaned = sanitizeRecapNarration('', sceneIndex, totalScenes);
                  handleNarrationChange(cleaned);
                }}
                className="px-2 py-0.5 rounded bg-red-700 hover:bg-red-600 text-white font-bold text-[10px] cursor-pointer transition-colors shadow-xs"
              >
                Clean to Story Line
              </button>
            </div>
          )}

          <div className="flex items-center justify-between text-[10px] text-gray-400">
            <span>{scene.narration.split(/\s+/).filter(Boolean).length} words</span>
            <div className="flex items-center gap-1.5">
              <Clock className="w-3 h-3 text-amber-400" />
              <span>Duration:</span>
              <input
                type="number"
                step="0.1"
                min="1.5"
                max="25"
                value={Number(scene.duration.toFixed(1))}
                onChange={(e) => handleDurationChange(parseFloat(e.target.value) || 3)}
                className="w-14 bg-gray-900 border border-gray-700 rounded px-1.5 py-0.5 text-center text-xs text-white focus:outline-none focus:border-amber-500 font-mono"
              />
              <span>sec</span>
            </div>
          </div>
        </div>

      </div>

      {/* Pass 1 Scene Ledger Context (Ground Truth for Scriptwriter) */}
      <div className="bg-gray-950/80 border border-amber-500/30 rounded-lg p-2.5 flex flex-col gap-2 shadow-sm">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-bold text-amber-400 uppercase tracking-wide flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-amber-400" />
            Pass 1 Scene Ledger: Visual & Speech Context
          </span>
          <span className="text-[10px] text-gray-400 font-mono">
            Ground truth used for Pass 2
          </span>
        </div>

        {scene.titleFoldedText && (
          <div className="p-1.5 rounded bg-blue-950/60 border border-blue-800/50 text-blue-200 text-[11px] flex items-center gap-1.5">
            <span className="font-bold text-blue-300 uppercase text-[10px] tracking-wider shrink-0">Folded Lore Card:</span>
            <span className="italic">"{scene.titleFoldedText}"</span>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
          <div>
            <span className="text-[10px] text-gray-400 font-semibold block mb-0.5">Extracted Speech / Text (OCR):</span>
            <input
              type="text"
              value={scene.ocrText || ''}
              onChange={(e) => onUpdateScene({ ...scene, ocrText: e.target.value })}
              placeholder="e.g. speech bubbles or sound effects in panel"
              className="w-full bg-gray-900 border border-gray-800 rounded px-2 py-1 text-xs text-blue-200 placeholder-gray-600 focus:outline-none focus:border-amber-500"
            />
          </div>
          <div>
            <span className="text-[10px] text-gray-400 font-semibold block mb-0.5">Visual Scene Action:</span>
            <input
              type="text"
              value={scene.visualDescription || ''}
              onChange={(e) => onUpdateScene({ ...scene, visualDescription: e.target.value })}
              placeholder="e.g. hero parrying lethal dark blade"
              className="w-full bg-gray-900 border border-gray-800 rounded px-2 py-1 text-xs text-gray-200 placeholder-gray-600 focus:outline-none focus:border-cyan-500"
            />
          </div>
        </div>
      </div>

      {/* Cinematic Scene Controls (Motion, Transition, SFX) */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-2 border-t border-gray-800/60 text-xs">
        
        {/* Camera Motion */}
        <div className="flex flex-col gap-1">
          <label className="text-[10px] font-bold text-gray-400 uppercase tracking-wide flex items-center gap-1">
            <Video className="w-3 h-3 text-cyan-400" />
            Camera Motion
          </label>
          <select
            value={scene.cameraMotion}
            onChange={(e) => handleMotionChange(e.target.value as CameraMotion)}
            className="w-full bg-gray-900 border border-gray-700 rounded-lg px-2.5 py-1.5 text-xs text-gray-200 focus:outline-none focus:border-cyan-500"
          >
            <option value="auto">Auto (Smart Detect)</option>
            <option value="pan-down">Pan Down (Vertical Sweep)</option>
            <option value="pan-up">Pan Up (Reveal)</option>
            <option value="pan-left">Pan Left</option>
            <option value="pan-right">Pan Right</option>
            <option value="zoom-in">Slow Zoom In (Suspense)</option>
            <option value="zoom-out">Slow Zoom Out (Reveal)</option>
            <option value="drift">Subtle Floating Drift</option>
            <option value="static">Static (Still)</option>
          </select>
        </div>

        {/* Scene Transition */}
        <div className="flex flex-col gap-1">
          <label className="text-[10px] font-bold text-gray-400 uppercase tracking-wide flex items-center gap-1">
            <Sparkles className="w-3 h-3 text-amber-400" />
            Transition
          </label>
          <select
            value={scene.transition}
            onChange={(e) => handleTransitionChange(e.target.value as SceneTransition)}
            title={TRANSITION_META[scene.transition]?.hint}
            className="w-full bg-gray-900 border border-gray-700 rounded-lg px-2.5 py-1.5 text-xs text-gray-200 focus:outline-none focus:border-amber-500"
          >
            <option value="auto">Auto (Smart Beat)</option>
            {TRANSITION_GROUPS.map((group) => (
              <optgroup key={group.label} label={group.label}>
                {group.transitions.map((t) => (
                  <option key={t} value={t}>
                    {TRANSITION_META[t].label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          <p className="text-[10px] text-gray-500 leading-tight">
            {scene.transitionManual ? 'Manual override · ' : ''}
            {TRANSITION_META[scene.transition]?.hint}
            {sfxHintForTransition(scene.transition) !== 'none' && (
              <>
                {' '}
                <span className="text-gray-400">
                  Optional soft SFX:{' '}
                  {sfxHintForTransition(scene.transition).replace('_', ' ')}.
                </span>
              </>
            )}
          </p>
        </div>

        {/* Impact SFX */}
        <div className="flex flex-col gap-1">
          <label className="text-[10px] font-bold text-gray-400 uppercase tracking-wide flex items-center gap-1">
            <Zap className="w-3 h-3 text-red-400" />
            Impact Sound Effect
          </label>
          <select
            value={scene.sfx || 'none'}
            onChange={(e) => handleSfxChange(e.target.value as SfxType)}
            className="w-full bg-gray-900 border border-gray-700 rounded-lg px-2.5 py-1.5 text-xs text-gray-200 focus:outline-none focus:border-red-500"
          >
            <option value="none">None (Recommended)</option>
            <option value="whoosh">💨 Subtle Transition Whoosh</option>
            <option value="sword_clash">⚔️ Sword Clash (Action)</option>
            <option value="dramatic_chord">🎹 Dramatic Hit (Suspense)</option>
            <option value="tension_riser">📈 Tension Riser</option>
          </select>
        </div>

      </div>

      {/* Manual Crop Modal */}
      <ManualCropModal
        isOpen={isCropModalOpen}
        imageUrl={scene.uncleanedImageUrl || scene.imageUrl}
        sceneTitle={`Scene #${sceneIndex + 1}`}
        onClose={() => setIsCropModalOpen(false)}
        onSaveCrop={(croppedUrl) => {
          onUpdateScene({
            ...scene,
            imageUrl: croppedUrl,
            uncleanedImageUrl: croppedUrl,
            originalImageUrl: croppedUrl,
            isSpeechBubbleCleaned: false
          });
        }}
      />

    </div>
  );
};
