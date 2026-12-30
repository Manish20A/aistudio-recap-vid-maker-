import React, { useEffect, useRef, useState } from 'react';

interface BlackScreenOverlayProps {
  active: boolean;
  onExit: () => void;
}

/**
 * Overnight "Black Screen" mode.
 *
 * Covers the whole window with pure black and tries to go fullscreen, while
 * keeping the Studio tab visible and awake so the background render / upload
 * keeps running with the display dark:
 *  - Screen Wake Lock keeps the display from turning off/sleeping (re-acquired
 *    whenever the tab becomes visible again, e.g. after a lock-screen unlock).
 *  - A tiny muted, invisible black <video> fed from a 2x2 canvas stream keeps
 *    the tab's media pipeline active so the browser never treats the page as
 *    idle / backgrounded.
 *  - Fullscreen hides the browser chrome and taskbar. Leaving fullscreen (Esc)
 *    or pressing Esc / double-clicking exits the blackout as well.
 *
 * Rendering itself uses offscreen canvases + WebCodecs, so a black overlay does
 * not slow it down or change the output.
 */
export const BlackScreenOverlay: React.FC<BlackScreenOverlayProps> = ({ active, onExit }) => {
  const [showHint, setShowHint] = useState(true);
  const wakeLockRef = useRef<any>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hintTimerRef = useRef<number | null>(null);

  // Fade the exit hint after a few seconds; flash it again on mouse movement.
  const flashHint = () => {
    setShowHint(true);
    if (hintTimerRef.current !== null) window.clearTimeout(hintTimerRef.current);
    hintTimerRef.current = window.setTimeout(() => setShowHint(false), 4000);
  };

  useEffect(() => {
    if (!active) return;
    flashHint();
    return () => {
      if (hintTimerRef.current !== null) {
        window.clearTimeout(hintTimerRef.current);
        hintTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // Screen Wake Lock (keeps the display awake; the screen just shows black).
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const acquire = async () => {
      try {
        const wl = (navigator as any).wakeLock;
        if (!wl?.request) return;
        const lock = await wl.request('screen');
        if (cancelled) {
          try {
            await lock.release();
          } catch {
            // already released
          }
          return;
        }
        wakeLockRef.current = lock;
        lock.addEventListener?.('release', () => {
          if (wakeLockRef.current === lock) wakeLockRef.current = null;
        });
      } catch {
        // Wake Lock unavailable or denied: the black overlay still works.
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void acquire();
    };
    void acquire();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibility);
      const lock = wakeLockRef.current;
      wakeLockRef.current = null;
      try {
        void lock?.release?.();
      } catch {
        // ignore
      }
    };
  }, [active]);

  // Fullscreen on enter; leaving fullscreen (Esc / F11) also exits blackout.
  useEffect(() => {
    if (!active) return;
    const el = document.documentElement as any;
    if (typeof el.requestFullscreen === 'function' && !document.fullscreenElement) {
      try {
        const p = el.requestFullscreen({ navigationUI: 'hide' });
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {
        // Fullscreen refused (no user gesture): the fixed overlay still covers the window.
      }
    }
    const onFullscreenChange = () => {
      if (!document.fullscreenElement) onExit();
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      if (document.fullscreenElement) {
        try {
          const p = (document as any).exitFullscreen?.();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch {
          // ignore
        }
      }
    };
  }, [active, onExit]);

  // Esc exits even when fullscreen never engaged.
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onExit();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, onExit]);

  // Invisible muted black video: keeps the tab's media pipeline active so the
  // browser never throttles / idles the page overnight.
  useEffect(() => {
    if (!active) return;
    const canvas = document.createElement('canvas');
    canvas.width = 2;
    canvas.height = 2;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const paint = () => {
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, 2, 2);
    };
    paint();
    let stream: MediaStream | null = null;
    try {
      const anyCanvas = canvas as any;
      stream = typeof anyCanvas.captureStream === 'function' ? anyCanvas.captureStream(1) : null;
    } catch {
      stream = null;
    }
    const video = videoRef.current;
    if (video && stream) {
      try {
        video.srcObject = stream;
        const p = video.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {
        // ignore
      }
    }
    const timer = window.setInterval(() => {
      paint();
      try {
        const track = stream?.getVideoTracks?.()[0] as any;
        track?.requestFrame?.();
      } catch {
        // ignore
      }
    }, 1000);
    return () => {
      window.clearInterval(timer);
      if (video) {
        try {
          video.pause();
          video.srcObject = null;
        } catch {
          // ignore
        }
      }
      try {
        stream?.getTracks().forEach((t) => t.stop());
      } catch {
        // ignore
      }
    };
  }, [active]);

  if (!active) return null;

  return (
    <div
      className="fixed inset-0 z-[9999] bg-black cursor-none select-none"
      onMouseMove={flashHint}
      onDoubleClick={onExit}
      role="dialog"
      aria-label="Black Screen Mode"
    >
      <video
        ref={videoRef}
        muted
        playsInline
        autoPlay
        aria-hidden="true"
        className="pointer-events-none absolute h-px w-px opacity-0"
      />
      <div
        className={`pointer-events-none absolute inset-x-0 bottom-8 flex justify-center px-4 transition-opacity duration-1000 ${
          showHint ? 'opacity-100' : 'opacity-0'
        }`}
      >
        <span className="rounded-full border border-gray-800 bg-gray-950/80 px-4 py-1.5 text-[11px] font-semibold text-gray-400">
          Black Screen Mode — the workflow keeps running. Press Esc (or double-click) to exit.
        </span>
      </div>
    </div>
  );
};
