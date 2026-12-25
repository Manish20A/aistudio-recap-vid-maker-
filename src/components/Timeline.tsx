import React from 'react';
import { 
  Plus, 
  Trash2, 
  Scissors, 
  GitMerge, 
  ArrowLeft, 
  ArrowRight, 
  MoveDown, 
  ZoomIn, 
  ZoomOut, 
  Sparkles, 
  Volume2,
  Zap
} from 'lucide-react';
import { RecapScene } from '../types/recap';

interface TimelineProps {
  scenes: RecapScene[];
  selectedIndex: number;
  onSelectScene: (index: number) => void;
  onDeleteScene: (index: number) => void;
  onMoveScene: (index: number, direction: 'left' | 'right') => void;
  onSplitScene: (index: number) => void;
  onMergeScene: (index: number) => void;
  onAddScene: () => void;
}

export const Timeline: React.FC<TimelineProps> = ({
  scenes,
  selectedIndex,
  onSelectScene,
  onDeleteScene,
  onMoveScene,
  onSplitScene,
  onMergeScene,
  onAddScene
}) => {
  const getMotionIcon = (motion: string) => {
    switch (motion) {
      case 'pan-down': return <MoveDown className="w-3 h-3 text-cyan-400" />;
      case 'zoom-in': return <ZoomIn className="w-3 h-3 text-amber-400" />;
      case 'zoom-out': return <ZoomOut className="w-3 h-3 text-indigo-400" />;
      default: return <Sparkles className="w-3 h-3 text-emerald-400" />;
    }
  };

  return (
    <div className="bg-[#0f1117] rounded-xl border border-gray-800/80 p-3 shadow-xl">
      <div className="flex items-center justify-between mb-2.5 px-1">
        <div className="flex items-center gap-2">
          <span className="font-extrabold text-xs text-white uppercase tracking-wider">Storyboard Timeline</span>
          <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-gray-800 text-amber-300 border border-gray-700">
            {scenes.length} Scenes
          </span>
        </div>

        <button
          onClick={onAddScene}
          className="px-2.5 py-1 rounded-md bg-gray-800 hover:bg-gray-700 text-gray-200 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5 text-amber-400" />
          Add Scene
        </button>
      </div>

      {/* Horizontal Storyboard Track */}
      <div className="flex items-stretch gap-2.5 overflow-x-auto pb-2 scrollbar-thin scrollbar-thumb-gray-700">
        {scenes.map((scene, idx) => {
          const isSelected = idx === selectedIndex;

          return (
            <div
              key={scene.id}
              onClick={() => onSelectScene(idx)}
              className={`group/card relative flex flex-col justify-between w-44 shrink-0 rounded-lg border transition-all cursor-pointer overflow-hidden ${
                isSelected
                  ? 'border-amber-500 bg-gray-900 shadow-lg shadow-amber-500/10 ring-1 ring-amber-500'
                  : 'border-gray-800 bg-[#12141c] hover:border-gray-700 hover:bg-gray-900/60'
              }`}
            >
              {/* Scene Number & Quick Actions Bar */}
              <div className="p-1.5 flex items-center justify-between bg-black/40 text-[10px]">
                <span className={`font-bold ${isSelected ? 'text-amber-400' : 'text-gray-400'}`}>
                  #{idx + 1}
                </span>

                <div className="flex items-center gap-1">
                  {(scene.isFlaggedForDeletion || scene.isDuplicate) && (
                    <span className="text-[9px] font-bold px-1 rounded bg-amber-500 text-black" title={scene.flagReason || 'Flagged duplicate/filler'}>
                      ⚠️ Duplicate
                    </span>
                  )}
                  <span className="font-mono text-gray-300 bg-gray-800/80 px-1.5 py-0.2 rounded">
                    {scene.duration.toFixed(1)}s
                  </span>
                </div>
              </div>

              {/* Panel Thumbnail */}
              <div className="relative w-full h-24 bg-black/80 flex items-center justify-center overflow-hidden">
                <img
                  src={scene.imageUrl}
                  alt={`Scene ${idx + 1}`}
                  className="w-full h-full object-contain group-hover/card:scale-105 transition-transform duration-300"
                />

                {/* Motion and SFX badges */}
                <div className="absolute bottom-1 left-1 flex items-center gap-1">
                  <div className="p-0.5 rounded bg-black/70 backdrop-blur-xs" title={`Camera: ${scene.cameraMotion}`}>
                    {getMotionIcon(scene.cameraMotion)}
                  </div>
                  {scene.sfx && scene.sfx !== 'none' && (
                    <div className="p-0.5 rounded bg-red-950/80 text-red-400 border border-red-500/30" title={`SFX: ${scene.sfx}`}>
                      <Zap className="w-3 h-3" />
                    </div>
                  )}
                </div>

                {/* Transition badge */}
                {scene.transition && scene.transition !== 'hard-cut' && (
                  <div className="absolute top-1 right-1 text-[9px] font-bold px-1 rounded bg-black/70 text-gray-300 uppercase">
                    {scene.transition.replace('-', ' ')}
                  </div>
                )}
              </div>

              {/* Narration Preview Snippet */}
              <div className="p-2 text-[11px] text-gray-300 line-clamp-2 h-10 leading-tight">
                {scene.narration || <span className="text-gray-600 italic">No narration</span>}
              </div>

              {/* Hover Actions (Reorder, Split, Merge, Delete) */}
              <div className="px-1.5 py-1 bg-black/60 border-t border-gray-800/60 flex items-center justify-between text-gray-400">
                <div className="flex items-center gap-0.5">
                  <button
                    disabled={idx === 0}
                    onClick={(e) => { e.stopPropagation(); onMoveScene(idx, 'left'); }}
                    title="Move Earlier"
                    className="p-1 rounded hover:bg-gray-800 hover:text-white disabled:opacity-20 cursor-pointer"
                  >
                    <ArrowLeft className="w-3 h-3" />
                  </button>
                  <button
                    disabled={idx === scenes.length - 1}
                    onClick={(e) => { e.stopPropagation(); onMoveScene(idx, 'right'); }}
                    title="Move Later"
                    className="p-1 rounded hover:bg-gray-800 hover:text-white disabled:opacity-20 cursor-pointer"
                  >
                    <ArrowRight className="w-3 h-3" />
                  </button>
                </div>

                <div className="flex items-center gap-0.5">
                  <button
                    onClick={(e) => { e.stopPropagation(); onSplitScene(idx); }}
                    title="Split Scene Panel in Half"
                    className="p-1 rounded hover:bg-gray-800 hover:text-amber-400 transition-colors cursor-pointer"
                  >
                    <Scissors className="w-3 h-3" />
                  </button>
                  {idx < scenes.length - 1 && (
                    <button
                      onClick={(e) => { e.stopPropagation(); onMergeScene(idx); }}
                      title="Merge with Next Scene"
                      className="p-1 rounded hover:bg-gray-800 hover:text-cyan-400 transition-colors cursor-pointer"
                    >
                      <GitMerge className="w-3 h-3" />
                    </button>
                  )}
                  <button
                    onClick={(e) => { e.stopPropagation(); onDeleteScene(idx); }}
                    title="Delete Scene"
                    className="p-1 rounded hover:bg-red-950/80 hover:text-red-400 transition-colors cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              </div>
            </div>
          );
        })}

        {scenes.length === 0 && (
          <div className="w-full py-8 text-center text-xs text-gray-500 italic">
            No scenes yet. Paste a manga chapter URL or drop images above to begin.
          </div>
        )}
      </div>
    </div>
  );
};
