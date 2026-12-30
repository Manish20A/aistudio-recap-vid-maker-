import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import { 
  Play, 
  Pause, 
  RotateCcw, 
  SkipBack, 
  SkipForward, 
  Volume2, 
  VolumeX, 
  Maximize, 
  Minimize, 
  Subtitles, 
  Music,
  Zap,
  Film,
  Crop,
  LayoutGrid
} from 'lucide-react';
import { RecapProject, RecapScene } from '../types/recap';
import { drawRecapFrame, transitionDurationFor } from '../utils/videoRenderer';
import { resolveSceneTransition } from '../utils/transitionDirector';
import { studioAudio } from '../utils/audioSynthesizer';
import { loadImage } from '../utils/panelSlicer';

interface VideoPlayerProps {
  project: RecapProject;
  currentSceneIndex: number;
  onSelectScene: (index: number) => void;
  onUpdateSettings: (settings: RecapProject['settings']) => void;
}

export const VideoPlayer: React.FC<VideoPlayerProps> = ({
  project,
  currentSceneIndex,
  onSelectScene,
  onUpdateSettings
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const audioElementRef = useRef<HTMLAudioElement | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [globalTime, setGlobalTime] = useState(0);
  const [isMuted, setIsMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [imagesLoaded, setImagesLoaded] = useState(false);

  const imagesCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const animFrameIdRef = useRef<number | null>(null);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTimestampRef = useRef<number | null>(null);
  const prevSceneIndexRef = useRef<number>(-1);
  // While paused the canvas only needs one redraw per React update / seek, not
  // a continuous 60 FPS 1080p redraw loop that competes with prep + encoding.
  const needsRedrawRef = useRef(true);
  needsRedrawRef.current = true;

  // Audio-driven scene advancement: tracks when rendered audio is actively playing
  const isAudioPlayingRef = useRef(false);
  const activeAudioSceneIndexRef = useRef<number>(-1);

  // Synchronized refs to allow async callbacks & rAF loop to query and update fresh playback state without thrashing React
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const globalTimeRef = useRef(globalTime);
  globalTimeRef.current = globalTime;

  // DOM refs for direct 60 FPS scrubber and timer updates without React re-rendering overhead
  const progressFillRef = useRef<HTMLDivElement | null>(null);
  const timecodeCurrentRef = useRef<HTMLSpanElement | null>(null);
  const lastStateSyncTimeRef = useRef<number>(0);

  // Calculate total duration
  const totalDuration = project.scenes.reduce((sum, s) => sum + Math.max(1, s.duration), 0);

  // Scene cut ticks on the scrubber. Computing an O(n) sampled tick list once
  // per scene-list change replaces the old O(n^2) inline loop + ~5000 DOM nodes
  // that ran on every Studio re-render.
  const sceneTicks = useMemo(() => {
    const scenes = project.scenes;
    const n = scenes.length;
    if (n === 0 || totalDuration <= 0) return [] as { key: string; leftPct: number }[];
    const maxTicks = 160;
    const step = Math.max(1, Math.ceil(n / maxTicks));
    const ticks: { key: string; leftPct: number }[] = [];
    let acc = 0;
    for (let i = 0; i < n; i++) {
      if (i > 0 && i % step === 0) {
        ticks.push({ key: scenes[i].id, leftPct: (acc / totalDuration) * 100 });
      }
      acc += scenes[i].duration;
    }
    return ticks;
  }, [project.scenes, totalDuration]);

  // Preload artwork only for the scenes around the selected/playhead scene.
  // The previous version walked (and decoded) all ~5000 panels whenever the
  // scenes array identity changed — i.e. on every prep commit — which flooded
  // memory and the main thread while the background encoder was running.
  const nearImageUrls = useMemo(() => {
    const urls: string[] = [];
    const from = Math.max(0, currentSceneIndex - 1);
    const to = Math.min(project.scenes.length - 1, currentSceneIndex + 2);
    for (let i = from; i <= to; i++) {
      const url = project.scenes[i]?.imageUrl;
      if (url && !urls.includes(url)) urls.push(url);
    }
    return urls;
  }, [project.scenes, currentSceneIndex]);

  useEffect(() => {
    let isCancelled = false;
    const cache = imagesCacheRef.current;
    const missing = nearImageUrls.filter((url) => !cache.has(url));
    if (missing.length > 0) {
      (async () => {
        for (const url of missing) {
          if (isCancelled) return;
          if (cache.has(url)) continue;
          try {
            const img = await loadImage(url);
            if (isCancelled) return;
            cache.set(url, img);
            needsRedrawRef.current = true;
            // Keep the preview cache small: drop images that are no longer near
            // the playhead so long playback does not accumulate thousands of
            // decoded 1080p bitmaps.
            if (cache.size > 10) {
              const keep = new Set(nearImageUrls);
              for (const key of Array.from(cache.keys())) {
                if (cache.size <= 10) break;
                if (!keep.has(key)) cache.delete(key);
              }
            }
          } catch {
            console.warn('Failed to load preview image:', url.slice(0, 90));
          }
        }
      })();
    }
    if (!imagesLoaded && missing.length === 0) setImagesLoaded(true);
    return () => { isCancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nearImageUrls.join('\n')]);

  // Sync BGM with project settings
  useEffect(() => {
    if (isPlaying && !isMuted) {
      studioAudio.playBgm(project.settings.bgmTheme);
      studioAudio.setVolumes(project.settings.bgmVolume, project.settings.sfxVolume);
    } else {
      studioAudio.stopBgm();
    }
    return () => {
      studioAudio.stopBgm();
    };
  }, [isPlaying, isMuted, project.settings.bgmTheme, project.settings.bgmVolume, project.settings.sfxVolume]);

  // Find active scene given a global timestamp
  const getSceneAtTime = useCallback((time: number) => {
    let accumulated = 0;
    for (let i = 0; i < project.scenes.length; i++) {
      const s = project.scenes[i];
      const dur = Math.max(1, s.duration);
      if (time >= accumulated && time < accumulated + dur) {
        return {
          sceneIndex: i,
          scene: s,
          sceneTime: time - accumulated,
          nextScene: project.scenes[i + 1]
        };
      }
      accumulated += dur;
    }
    const lastIdx = Math.max(0, project.scenes.length - 1);
    const lastScene = project.scenes[lastIdx];
    return {
      sceneIndex: lastIdx,
      scene: lastScene,
      sceneTime: lastScene ? lastScene.duration : 0,
      nextScene: undefined
    };
  }, [project.scenes]);

  // Stop the active audio element
  const stopCurrentAudio = useCallback(() => {
    isAudioPlayingRef.current = false;
    if (audioElementRef.current) {
      audioElementRef.current.pause();
      audioElementRef.current.currentTime = 0;
    }
    studioAudio.duckBgm(false);
  }, []);

  // Forward declaration of playSceneAudio
  const playSceneAudioRef = useRef<((scene: RecapScene, sceneTimeOffset?: number) => void) | null>(null);

  // Audio-driven scene advancement: Jump immediately to the next scene as soon as TTS completes
  const advanceToNextScene = useCallback((fromIndex: number) => {
    if (!isPlayingRef.current) return;
    const nextIdx = fromIndex + 1;
    if (nextIdx < project.scenes.length) {
      let nextStart = 0;
      for (let i = 0; i < nextIdx; i++) {
        nextStart += Math.max(1, project.scenes[i].duration);
      }
      globalTimeRef.current = nextStart;
      setGlobalTime(nextStart);
      prevSceneIndexRef.current = nextIdx;
      onSelectScene(nextIdx);

      const nextScene = project.scenes[nextIdx];
      if (nextScene && playSceneAudioRef.current) {
        playSceneAudioRef.current(nextScene, 0);
      }
    } else {
      // Reached the end of the recap!
      setIsPlaying(false);
      isPlayingRef.current = false;
      studioAudio.stopBgm();
      stopCurrentAudio();
      globalTimeRef.current = 0;
      setGlobalTime(0);
    }
  }, [project.scenes, onSelectScene, stopCurrentAudio]);

  // There is deliberately no browser-speech fallback here. A scene with no audio
  // plays silently and the timeline advances on its own duration; the UI shows
  // that the line is still rendering. Substituting window.speechSynthesis made a
  // missing render look finished while sounding like a completely different
  // narrator.

  // Track on-demand TTS fetch states to avoid duplicate fetches
  const fetchingTtsSetRef = useRef<Set<string>>(new Set());

  // Play audio for current scene with audio-driven duration locking
  const playSceneAudio = useCallback((scene: RecapScene, sceneTimeOffset = 0) => {
    if (isMuted) {
      isAudioPlayingRef.current = false;
      studioAudio.duckBgm(false);
      return;
    }

    const currentSceneIdx = project.scenes.findIndex(s => s.id === scene.id);
    const activeIdx = currentSceneIdx !== -1 ? currentSceneIdx : prevSceneIndexRef.current;

    // Stop existing audio before starting the new line
    // Ensure audio element exists and create a fresh one each time to avoid stale state
    if (!audioElementRef.current) {
      audioElementRef.current = new Audio();
    }
    const audio = audioElementRef.current;

    // Stop any existing playback
    try { audio.pause(); } catch {}

    // Always set src before load - works for inline data URIs and for the
    // persisted /api/batch-assets/... URLs written by the resumable Voice All pass.
    if (scene.audioUrl) {
      // CRITICAL FIX: Reset src first, then load, then set new src
      audio.src = '';  // Clear first
      audio.load();    // Initialize empty audio element

      // Now set the new audio source
      audio.src = scene.audioUrl;

      // Force load the new source
      audio.load();

      isAudioPlayingRef.current = true;
      activeAudioSceneIndexRef.current = activeIdx;

      // Update scene duration as soon as audio metadata loads
      audio.onloadedmetadata = () => {
        if (audio.duration && !isNaN(audio.duration) && audio.duration > 0) {
          const actualAudioDur = audio.duration + 0.35;
          if (scene.duration < actualAudioDur) {
            scene.duration = actualAudioDur;
          }
        }
      };

      // Set current time after src is set and load is complete
      audio.currentTime = Math.max(0, sceneTimeOffset);

      // Play with proper error handling
      audio.play()
        .then(() => {
          studioAudio.duckBgm(true);
        })
        .catch((err) => {
          // No voice substitution: the scene stays silent and the timeline clock
          // carries it forward until the render lands.
          console.warn('Audio play failed (scene will stay silent):', err);
          isAudioPlayingRef.current = false;
        });

      audio.onended = () => {
        isAudioPlayingRef.current = false;
        studioAudio.duckBgm(false);
        // Advance to next scene when audio finishes
        advanceToNextScene(activeIdx);
      };

      audio.onerror = (e: any) => {
        console.warn('Audio error (scene will stay silent):', e);
        isAudioPlayingRef.current = false;
      };
    } else if (scene.narration && scene.narration.trim()) {
      // Narration exists but its audio has not been rendered yet: play the
      // pictures, stay silent, and let the render fill in.
      isAudioPlayingRef.current = false;
    } else {
      console.warn('No audio or narration available for scene playback');
      isAudioPlayingRef.current = false;
    }
  }, [isMuted, project.scenes, project.settings, advanceToNextScene]);

  playSceneAudioRef.current = playSceneAudio;

  // Render loop: runs an uninterrupted 60 FPS animation frame loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return;

    let animId: number;

    const renderLoop = (timestamp: number) => {
      // Idle while paused with nothing new to draw: skip all canvas work and
      // just poll cheaply for a play press or a new React render/seek.
      if (!isPlayingRef.current && !needsRedrawRef.current) {
        lastTimestampRef.current = null;
        idleTimerRef.current = setTimeout(() => {
          animId = requestAnimationFrame(renderLoop);
        }, 250);
        return;
      }
      if (!lastTimestampRef.current) lastTimestampRef.current = timestamp;
      const rawDelta = (timestamp - lastTimestampRef.current) / 1000;
      const delta = Math.min(0.08, Math.max(0, rawDelta));
      lastTimestampRef.current = timestamp;

      if (isPlayingRef.current && totalDuration > 0) {
        const currentInfo = getSceneAtTime(globalTimeRef.current);
        if (currentInfo.scene) {
          const audio = audioElementRef.current;
          const isAudioActive = isAudioPlayingRef.current && audio && !audio.paused && audio.duration > 0;

          if (isAudioActive) {
            // AUDIO-DRIVEN CLOCK: Audio currentTime is the authoritative master clock
            const audioCur = audio.currentTime;
            const audioDur = audio.duration;

            // Expand scene duration dynamically if audio speech exceeds static estimate
            if (audioDur + 0.35 > currentInfo.scene.duration) {
              currentInfo.scene.duration = audioDur + 0.35;
            }

            let accumulated = 0;
            for (let i = 0; i < currentInfo.sceneIndex; i++) {
              accumulated += Math.max(1, project.scenes[i].duration);
            }
            globalTimeRef.current = accumulated + audioCur;
          } else if (!isAudioPlayingRef.current) {
            // Audio is NOT playing (e.g. muted or scene has no narration): advance time with clock
            const nextTime = globalTimeRef.current + delta;
            if (nextTime >= totalDuration) {
              advanceToNextScene(project.scenes.length - 1);
            } else if (currentInfo.sceneTime + delta >= currentInfo.scene.duration) {
              // Timer expired without audio, advance to next scene!
              advanceToNextScene(currentInfo.sceneIndex);
            } else {
              globalTimeRef.current = nextTime;
            }
          }
          // Note: if isAudioPlayingRef is true but audio is buffering/awaiting (e.g., TTS fetching),
          // we do NOT advance the clock - waiting for audio to load. This prevents premature transitions.
        }
      }

      const currentTime = globalTimeRef.current;

      // Update progress bar and timecode DOM directly at 60 FPS
      if (progressFillRef.current && totalDuration > 0) {
        const pct = (currentTime / totalDuration) * 100;
        progressFillRef.current.style.width = `${pct}%`;
      }
      if (timecodeCurrentRef.current) {
        timecodeCurrentRef.current.textContent = formatTime(currentTime);
      }

      // Draw current frame
      const currentInfo = getSceneAtTime(currentTime);
      if (currentInfo.scene) {
        // Trigger SFX and audio when scene changes during playback
        if (isPlayingRef.current && currentInfo.sceneIndex !== prevSceneIndexRef.current) {
          prevSceneIndexRef.current = currentInfo.sceneIndex;
          onSelectScene(currentInfo.sceneIndex);
          if (currentInfo.scene.sfx && currentInfo.scene.sfx !== 'none') {
            studioAudio.playSfx(currentInfo.scene.sfx);
          }
          playSceneAudio(currentInfo.scene, currentInfo.sceneTime);
        }

        // Lock transition strictly to the very end of the speech audio (last 0.5s)
        const audio = audioElementRef.current;
        const isAudioActive = isAudioPlayingRef.current && audio && !audio.paused && audio.duration > 0;
        const effectiveSceneDur = isAudioActive ? audio.duration : currentInfo.scene.duration;
        const effectiveSceneTime = isAudioActive ? audio.currentTime : currentInfo.sceneTime;
        const timeLeft = Math.max(0, effectiveSceneDur - effectiveSceneTime);
        // Same beat-appropriate window as the 1080p exporter: hard-cut = 0s,
        // impact moves ≈ 0.3s, slides/whips ≈ 0.4s, dissolves ≈ 0.55s,
        // dip-to-black ≈ 0.8s (clamped to 40% of short scenes).
        const transWindow = transitionDurationFor(
          resolveSceneTransition(currentInfo.scene, currentInfo.sceneIndex),
          effectiveSceneDur
        );
        const transitionProgress = (transWindow > 0 && timeLeft <= transWindow && timeLeft > 0)
          ? (transWindow - timeLeft) / transWindow
          : 0;

        drawRecapFrame(ctx, {
          // The camera move is timed against the scene window the viewer is
          // actually watching. With audio active that window is the audio's own
          // length, so the move finishes on the last syllable instead of running
          // against a stale estimate and freezing early.
          scene: isAudioActive
            ? { ...currentInfo.scene, duration: Math.max(0.1, effectiveSceneDur) }
            : currentInfo.scene,
          nextScene: currentInfo.nextScene,
          sceneTime: effectiveSceneTime,
          transitionProgress,
          projectSettings: project.settings,
          canvasWidth: canvas.width,
          canvasHeight: canvas.height,
          imagesCache: imagesCacheRef.current
        });
      }

      // Periodically sync React state (every 120ms) while playing so external
      // UI stays synchronized without re-rendering Studio 8 times a second when
      // paused.
      if (isPlayingRef.current) {
        const now = performance.now();
        if (now - lastStateSyncTimeRef.current > 120) {
          lastStateSyncTimeRef.current = now;
          setGlobalTime(currentTime);
        }
      }

      needsRedrawRef.current = false;
      if (isPlayingRef.current) {
        animId = requestAnimationFrame(renderLoop);
      } else {
        idleTimerRef.current = setTimeout(() => {
          animId = requestAnimationFrame(renderLoop);
        }, 250);
      }
    };

    animId = requestAnimationFrame(renderLoop);

    return () => {
      cancelAnimationFrame(animId);
      if (idleTimerRef.current) {
        clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
    };
  }, [totalDuration, getSceneAtTime, project.scenes.length, project.settings, onSelectScene, playSceneAudio, advanceToNextScene]);

  // Scrub to exact time
  const handleSeek = (time: number) => {
    stopCurrentAudio();
    const clamped = Math.max(0, Math.min(totalDuration, time));
    globalTimeRef.current = clamped;
    setGlobalTime(clamped);

    if (progressFillRef.current && totalDuration > 0) {
      progressFillRef.current.style.width = `${(clamped / totalDuration) * 100}%`;
    }
    if (timecodeCurrentRef.current) {
      timecodeCurrentRef.current.textContent = formatTime(clamped);
    }

    const info = getSceneAtTime(clamped);
    if (info.scene) {
      prevSceneIndexRef.current = info.sceneIndex;
      onSelectScene(info.sceneIndex);
      if (isPlayingRef.current) {
        playSceneAudio(info.scene, info.sceneTime);
      }
    }
  };

  const togglePlay = () => {
    const nextPlaying = !isPlayingRef.current;
    isPlayingRef.current = nextPlaying;
    setIsPlaying(nextPlaying);
    if (nextPlaying) {
      const info = getSceneAtTime(globalTimeRef.current);
      prevSceneIndexRef.current = info.sceneIndex;
      if (info.scene) playSceneAudio(info.scene, info.sceneTime);
    } else {
      studioAudio.stopBgm();
      stopCurrentAudio();
    }
  };

  const jumpToScene = (index: number) => {
    let accumulated = 0;
    for (let i = 0; i < index && i < project.scenes.length; i++) {
      accumulated += project.scenes[i].duration;
    }
    handleSeek(accumulated);
  };

  const toggleFullscreen = () => {
    if (!containerRef.current) return;
    if (!document.fullscreenElement) {
      containerRef.current.requestFullscreen().catch(() => {});
      setIsFullscreen(true);
    } else {
      document.exitFullscreen().catch(() => {});
      setIsFullscreen(false);
    }
  };

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  // Keyboard shortcut for spacebar Play/Pause
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' && (e.target as HTMLElement).tagName !== 'TEXTAREA' && (e.target as HTMLElement).tagName !== 'INPUT') {
        e.preventDefault();
        togglePlay();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  });

  return (
    <div 
      ref={containerRef}
      className="flex flex-col bg-[#0b0c10] rounded-xl border border-gray-800 shadow-2xl overflow-hidden relative group"
    >
      {/* 16:9 Canvas Stage */}
      <div className="relative w-full aspect-video bg-black flex items-center justify-center overflow-hidden">
        <canvas
          ref={canvasRef}
          width={1920}
          height={1080}
          className="w-full h-full object-contain"
        />

        {project.scenes.length === 0 && (
          <div className="absolute inset-0 flex flex-col items-center justify-center text-center p-6 bg-gray-950/80 backdrop-blur-sm">
            <div className="w-16 h-16 rounded-2xl bg-gradient-to-tr from-amber-500/20 to-red-500/20 border border-amber-500/30 flex items-center justify-center mb-4">
              <Zap className="w-8 h-8 text-amber-400 animate-pulse" />
            </div>
            <h3 className="text-lg font-bold text-white mb-1">Manga Recap Stage Ready</h3>
            <p className="text-sm text-gray-400 max-w-md">
              Paste a manga/manhwa chapter URL above or upload images to auto-slice panels, generate viral narration, and preview your cinematic 1080p recap.
            </p>
          </div>
        )}

        {/* Center Play Overlay on Hover/Paused */}
        {!isPlaying && project.scenes.length > 0 && (
          <button
            onClick={togglePlay}
            className="absolute w-16 h-16 rounded-full bg-amber-500 hover:bg-amber-400 text-black flex items-center justify-center shadow-xl shadow-black/60 transition-transform transform hover:scale-110 cursor-pointer"
          >
            <Play className="w-7 h-7 fill-current ml-1" />
          </button>
        )}
      </div>

      {/* Scrubber Bar with Scene Markers */}
      <div className="px-3 pt-2 pb-1 bg-gray-900/95 border-t border-gray-800/80">
        <div 
          className="relative w-full h-3 bg-gray-800 rounded-full cursor-pointer overflow-hidden group/bar"
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const clickPos = (e.clientX - rect.left) / rect.width;
            handleSeek(clickPos * totalDuration);
          }}
        >
          {/* Progress fill */}
          <div 
            ref={progressFillRef}
            className="absolute top-0 left-0 h-full bg-gradient-to-r from-amber-500 to-amber-400 rounded-full"
            style={{ width: `${totalDuration > 0 ? (globalTime / totalDuration) * 100 : 0}%` }}
          />

          {/* Scene cut ticks (sampled to <=160 markers, memoized) */}
          {sceneTicks.map((t) => (
            <div
              key={t.key}
              className="absolute top-0 bottom-0 w-0.5 bg-black/50 pointer-events-none"
              style={{ left: `${t.leftPct}%` }}
            />
          ))}
        </div>
      </div>

      {/* Bottom Control Bar */}
      <div className="px-4 py-2.5 bg-gray-900/95 flex items-center justify-between text-xs text-gray-300">
        
        {/* Playback Controls */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => jumpToScene(Math.max(0, currentSceneIndex - 1))}
            title="Previous Scene"
            disabled={currentSceneIndex <= 0}
            className="p-1.5 rounded hover:bg-gray-800 disabled:opacity-30 text-gray-300 hover:text-white transition-colors cursor-pointer"
          >
            <SkipBack className="w-4 h-4" />
          </button>

          <button
            id="play-pause-toggle-btn"
            onClick={togglePlay}
            title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
            className="p-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-black font-bold transition-all shadow-md cursor-pointer"
          >
            {isPlaying ? <Pause className="w-4 h-4 fill-current" /> : <Play className="w-4 h-4 fill-current ml-0.5" />}
          </button>

          <button
            onClick={() => jumpToScene(Math.min(project.scenes.length - 1, currentSceneIndex + 1))}
            title="Next Scene"
            disabled={currentSceneIndex >= project.scenes.length - 1}
            className="p-1.5 rounded hover:bg-gray-800 disabled:opacity-30 text-gray-300 hover:text-white transition-colors cursor-pointer"
          >
            <SkipForward className="w-4 h-4" />
          </button>

          <button
            onClick={() => handleSeek(0)}
            title="Replay from start"
            className="p-1.5 rounded hover:bg-gray-800 text-gray-400 hover:text-white transition-colors cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>

          {/* Timecode */}
          <div className="ml-2 font-mono font-bold text-gray-200">
            <span ref={timecodeCurrentRef}>{formatTime(globalTime)}</span> <span className="text-gray-500 font-normal">/ {formatTime(totalDuration)}</span>
          </div>

          <span className="text-[11px] px-2 py-0.5 rounded bg-gray-800 text-gray-400 font-medium ml-1">
            Scene {project.scenes.length > 0 ? currentSceneIndex + 1 : 0} of {project.scenes.length}
          </span>
        </div>

        {/* Quick Toggles */}
        <div className="flex items-center gap-2.5">
          
          {/* Framing Mode Selector (Discrete One by One Standard) */}
          <div className="flex items-center bg-gray-800/90 rounded-lg p-0.5 border border-gray-700/70">
            <button
              id="framing-fit-blur-btn"
              onClick={() => onUpdateSettings({ ...project.settings, framingMode: 'fit-blur' })}
              title="One by One: Displays each distinct scene clearly centered with ambient blurred background and subtle motion (Default)"
              className={`px-2 py-1 rounded text-[11px] font-bold flex items-center gap-1 cursor-pointer transition-colors ${
                (!project.settings.framingMode || project.settings.framingMode === 'fit-blur')
                  ? 'bg-amber-500 text-black shadow'
                  : 'text-gray-400 hover:text-white'
              }`}
            >
              <LayoutGrid className="w-3 h-3" />
              <span>One by One</span>
            </button>
            <button
              id="framing-pan-scan-btn"
              onClick={() => onUpdateSettings({ ...project.settings, framingMode: 'recap-pan-scan' })}
              title="Recap Sweep: Cinematic vertical sweep across tall strips"
              className={`px-2 py-1 rounded text-[11px] font-bold flex items-center gap-1 cursor-pointer transition-colors ${
                project.settings.framingMode === 'recap-pan-scan'
                  ? 'bg-amber-500 text-black shadow'
                  : 'text-gray-400 hover:text-white'
              }`}
            >
              <Film className="w-3 h-3" />
              <span className="hidden sm:inline">Recap Sweep</span>
              <span className="sm:hidden">Sweep</span>
            </button>
            <button
              id="framing-smart-crop-btn"
              onClick={() => onUpdateSettings({ ...project.settings, framingMode: 'smart-crop' })}
              title="Smart 16:9 Focus: Focuses on upper character action & dialogue without squishing"
              className={`px-2 py-1 rounded text-[11px] font-bold flex items-center gap-1 cursor-pointer transition-colors ${
                project.settings.framingMode === 'smart-crop'
                  ? 'bg-amber-500 text-black shadow'
                  : 'text-gray-400 hover:text-white'
              }`}
            >
              <Crop className="w-3 h-3" />
              <span className="hidden sm:inline">16:9 Focus</span>
              <span className="sm:hidden">16:9</span>
            </button>
          </div>

          {/* Subtitles Toggle */}
          <button
            id="subtitles-toggle-btn"
            onClick={() => onUpdateSettings({ ...project.settings, subtitlesEnabled: !project.settings.subtitlesEnabled })}
            title={project.settings.subtitlesEnabled ? 'Subtitles ON (Click to turn off)' : 'Subtitles OFF (Click to turn on)'}
            className={`flex items-center gap-1 px-2 py-1 rounded text-[11px] font-bold border transition-colors cursor-pointer ${
              project.settings.subtitlesEnabled
                ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                : 'bg-gray-800/60 text-gray-400 border-gray-700 hover:text-white'
            }`}
          >
            <Subtitles className="w-3.5 h-3.5" />
            CC {project.settings.subtitlesEnabled ? 'ON' : 'OFF'}
          </button>

          {/* BGM Indicator */}
          <div className="flex items-center gap-1.5 text-gray-400 text-[11px] hidden sm:flex">
            <Music className="w-3.5 h-3.5 text-amber-400" />
            <span className="capitalize">{project.settings.bgmTheme.replace('_', ' ')}</span>
          </div>

          {/* Mute Toggle */}
          <button
            onClick={() => setIsMuted(!isMuted)}
            title={isMuted ? 'Unmute' : 'Mute'}
            className="p-1.5 rounded hover:bg-gray-800 text-gray-300 hover:text-white transition-colors cursor-pointer"
          >
            {isMuted ? <VolumeX className="w-4 h-4 text-red-400" /> : <Volume2 className="w-4 h-4" />}
          </button>

          {/* Fullscreen Toggle */}
          <button
            onClick={toggleFullscreen}
            title="Toggle Fullscreen"
            className="p-1.5 rounded hover:bg-gray-800 text-gray-300 hover:text-white transition-colors cursor-pointer"
          >
            {isFullscreen ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
          </button>
        </div>

      </div>
    </div>
  );
};
