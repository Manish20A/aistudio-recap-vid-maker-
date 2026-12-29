import { RecapProject, RecapScene } from '../types/recap';
import { loadImage } from './panelSlicer';
import { bestVerticalWindow } from './panelQuality';
import { detectSmartCameraMotion } from './cameraMotionDetector';
import { resolveSceneTransition, type ConcreteTransition } from './transitionDirector';
import { Muxer, ArrayBufferTarget } from 'mp4-muxer';

export interface RenderFrameOptions {
  scene: RecapScene;
  nextScene?: RecapScene;
  sceneTime: number; // in seconds from start of current scene
  transitionProgress?: number; // 0.0 to 1.0 during scene exit
  projectSettings: RecapProject['settings'];
  canvasWidth: number;
  canvasHeight: number;
  imagesCache: Map<string, HTMLImageElement>;
}

// Fast pre-blurred background cache keyed by imageUrl
const blurredBackgroundCache = new Map<string, HTMLCanvasElement>();

/**
 * Artwork-aware crop windows, memoised per decoded image.
 *
 * `bestVerticalWindow` downsamples and scans the panel, which is far too slow to
 * repeat on every rendered frame. The decoded <img> is stable while the project
 * is open, so a WeakMap keyed by the element (and the window height) makes the
 * scan a one-off per panel per framing size.
 */
const smartCropWindowCache = new WeakMap<HTMLImageElement, Map<string, number>>();

function cachedBestWindow(img: HTMLImageElement, windowHeight: number): number {
  const key = String(windowHeight);
  let perImage = smartCropWindowCache.get(img);
  if (!perImage) {
    perImage = new Map<string, number>();
    smartCropWindowCache.set(img, perImage);
  }
  const hit = perImage.get(key);
  if (hit !== undefined) return hit;
  const value = bestVerticalWindow(img, windowHeight);
  perImage.set(key, value);
  return value;
}

export function getOrCreateBlurredBackground(
  img: HTMLImageElement,
  cacheKey: string,
  blurRadius: number = 24
): HTMLCanvasElement {
  let cached = blurredBackgroundCache.get(cacheKey);
  if (cached) {
    // LRU touch: keep backgrounds near the playhead, evict far-away ones.
    blurredBackgroundCache.delete(cacheKey);
    blurredBackgroundCache.set(cacheKey, cached);
    return cached;
  }

  const canvas = document.createElement('canvas');
  // 320x180 (16:9) downsampled canvas for ultra-fast GPU-accelerated drawing
  canvas.width = 320;
  canvas.height = 180;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  const imgW = img.naturalWidth || img.width;
  const imgH = img.naturalHeight || img.height;
  const scaleCover = Math.max(canvas.width / imgW, canvas.height / imgH) * 1.06;
  const coverW = imgW * scaleCover;
  const coverH = imgH * scaleCover;
  const coverX = (canvas.width - coverW) / 2;
  const coverY = (canvas.height - coverH) / 2;

  // Draw once with gentle blur on small canvas (takes < 0.2ms just once, then cached permanently)
  ctx.filter = `blur(${Math.max(4, Math.round(blurRadius * 0.35))}px)`;
  ctx.drawImage(img, coverX, coverY, coverW, coverH);

  blurredBackgroundCache.set(cacheKey, canvas);
  // Bounded cache: a 7.8 hour recap has ~4900 scenes; keeping every blurred
  // canvas alive wasted hundreds of MB during long renders.
  const MAX_BLUR_CACHE = 24;
  while (blurredBackgroundCache.size > MAX_BLUR_CACHE) {
    const oldest = blurredBackgroundCache.keys().next().value;
    if (oldest === undefined) break;
    blurredBackgroundCache.delete(oldest);
  }
  return canvas;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : Number.isFinite(v) ? v : 0;
}

function easeInOut(p: number): number {
  return 0.5 - 0.5 * Math.cos(clamp01(p) * Math.PI);
}

function smoothstep01(a: number): number {
  const x = clamp01(a);
  return x * x * (3 - 2 * x);
}

function transitionSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function glitchRand(seed: number, tick: number, salt: number): number {
  let x =
    Math.imul(seed + 374761393, 668265263) ^
    Math.imul(tick + 2246822519, 3266489917) ^
    Math.imul(salt + 668265263, 374761393);
  x = Math.imul(x ^ (x >>> 13), 1274126177);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

interface SceneLayerOptions {
  img: HTMLImageElement;
  scene: RecapScene;
  progress: number;
  projectSettings: RecapProject['settings'];
  canvasWidth: number;
  canvasHeight: number;
  /** Layer opacity 0..1 (multiplied into the current context alpha). */
  alpha?: number;
  /** Pixel offset in canvas space. */
  dx?: number;
  dy?: number;
  /** Scale about the canvas centre. */
  scale?: number;
  /** GPU blur radius in px; a tiny edge-cover scale prevents blurred borders. */
  blurPx?: number;
}

/**
 * Draw one full scene "layer": cached ambient background + dark tint + framed
 * panel with camera motion. Used for the steady frame, for the outgoing scene
 * and for the incoming scene of every transition.
 */
function drawSceneLayer(ctx: CanvasRenderingContext2D, opts: SceneLayerOptions): void {
  const {
    img,
    scene,
    progress,
    projectSettings,
    canvasWidth: W,
    canvasHeight: H,
    alpha = 1,
    dx = 0,
    dy = 0,
    scale = 1,
    blurPx = 0
  } = opts;
  if (alpha <= 0.002) return;

  const framingMode = projectSettings.framingMode || 'fit-blur';
  let motion = scene.cameraMotion;
  if (!motion || motion === 'auto') {
    const imgAspect =
      (img.naturalWidth || img.width || 1) / (img.naturalHeight || img.height || 1);
    motion = detectSmartCameraMotion({
      aspectRatio: imgAspect,
      visualDescription: scene.visualDescription,
      ocrText: scene.ocrText,
      narration: scene.narration
    }).cameraMotion;
  }

  const hasBlur = blurPx > 0.25;
  // Slight overscan while blurred so the filter's transparent feathering at the
  // canvas border can never show as a flicker/black edge.
  const effectiveScale = scale * (hasBlur ? 1 + Math.min(0.09, blurPx * 0.008) : 1);

  ctx.save();
  if (alpha < 1) {
    ctx.globalAlpha *= clamp01(alpha);
  }
  if (hasBlur) {
    ctx.filter = `blur(${blurPx.toFixed(2)}px)`;
  }
  if (dx !== 0 || dy !== 0 || effectiveScale !== 1) {
    ctx.translate(W / 2 + dx, H / 2 + dy);
    ctx.scale(effectiveScale, effectiveScale);
    ctx.translate(-W / 2, -H / 2);
  }

  // 1. Ambient blurred background (pre-cached offscreen canvas, 60 FPS friendly)
  const bgCanvas = getOrCreateBlurredBackground(
    img,
    scene.imageUrl,
    projectSettings.backgroundBlur
  );
  ctx.drawImage(bgCanvas, 0, 0, W, H);

  // Dark overlay tint
  ctx.fillStyle = `rgba(0, 0, 0, ${projectSettings.darkOverlayOpacity})`;
  ctx.fillRect(0, 0, W, H);

  // 2. Foreground panel with recap framing + camera motion
  drawFramedPanel(
    ctx,
    img,
    progress,
    framingMode,
    motion,
    W,
    H,
    projectSettings.kenBurnsIntensity
  );
  ctx.restore();
}

interface TransitionInput {
  transition: ConcreteTransition;
  /** Raw linear progress 0..1 through the transition window. */
  p: number;
  outgoing: SceneLayerOptions;
  incoming: SceneLayerOptions;
  ctx: CanvasRenderingContext2D;
  W: number;
  H: number;
  seed: number;
}

/**
 * Draw every scene transition with both layers fully rendered (no empty frame
 * gaps except the deliberate dip-to-black). Only canvas transforms, clip
 * paths, alpha and short GPU `filter: blur` pulses are used — no pixel loops.
 */
function drawTransitionFrame(input: TransitionInput): void {
  const { ctx, transition, p, outgoing, incoming, W, H, seed } = input;
  const out = (extra: Partial<SceneLayerOptions> = {}) =>
    drawSceneLayer(ctx, { ...outgoing, ...extra });
  const inc = (extra: Partial<SceneLayerOptions> = {}) =>
    drawSceneLayer(ctx, { ...incoming, ...extra });

  const q = easeInOut(p);

  switch (transition) {
    case 'cross-fade': {
      out();
      inc({ alpha: q });
      break;
    }

    case 'blur-dissolve': {
      const env = Math.sin(Math.PI * p);
      out({ blurPx: env * 3 });
      inc({ alpha: q, blurPx: env * 9 });
      break;
    }

    case 'flash-cut': {
      // Peak white flash at 50%; the scene swap happens underneath the peak.
      const flash = Math.max(0, 1 - Math.abs(q - 0.5) * 2);
      if (q < 0.5) {
        out();
      } else {
        // Incoming lands with a tiny impact punch-in.
        inc({ scale: 1.05 - 0.05 * clamp01((q - 0.5) * 2) });
      }
      ctx.save();
      ctx.fillStyle = `rgba(255, 255, 255, ${Math.min(0.95, flash * 1.1).toFixed(3)})`;
      ctx.fillRect(0, 0, W, H);
      ctx.restore();
      break;
    }

    case 'slash-wipe': {
      // Diagonal blade wipe. Fast attack, soft settle.
      const sq = 1 - Math.pow(1 - p, 2.2);
      const slant = H * 0.36;
      const bxTop = -slant + sq * (W + 2 * slant);
      const bxBottom = bxTop + slant;
      out();
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(bxTop, 0);
      ctx.lineTo(bxBottom, H);
      ctx.lineTo(0, H);
      ctx.closePath();
      ctx.clip();
      inc();
      ctx.restore();
      // Bright blade edge sweeping across the cut.
      const edgeAlpha = Math.sin(Math.PI * p);
      if (edgeAlpha > 0.01 && bxTop < W + slant) {
        ctx.save();
        ctx.lineCap = 'butt';
        ctx.strokeStyle = `rgba(190, 230, 255, ${(0.28 * edgeAlpha).toFixed(3)})`;
        ctx.lineWidth = Math.max(6, W * 0.012);
        ctx.beginPath();
        ctx.moveTo(bxTop, 0);
        ctx.lineTo(bxBottom, H);
        ctx.stroke();
        ctx.strokeStyle = `rgba(255, 255, 255, ${(0.85 * edgeAlpha).toFixed(3)})`;
        ctx.lineWidth = Math.max(2, W * 0.0035);
        ctx.beginPath();
        ctx.moveTo(bxTop, 0);
        ctx.lineTo(bxBottom, H);
        ctx.stroke();
        ctx.restore();
      }
      break;
    }

    case 'whip-zoom': {
      // Outgoing pushes left while incoming whips in from the right.
      const env = Math.sin(Math.PI * q);
      out({ dx: -q * W * 0.42, scale: 1 + 0.05 * env, blurPx: env * 3.2 });
      inc({ dx: (1 - q) * W, scale: 1.07 - 0.07 * q, blurPx: env * 3.2 });
      break;
    }

    case 'whip-left': {
      // Reverse whip pan: outgoing pushes right, incoming arrives from the left.
      const env = Math.sin(Math.PI * q);
      out({ dx: q * W * 0.42, scale: 1 + 0.05 * env, blurPx: env * 3.2 });
      inc({ dx: -(1 - q) * W, scale: 1.07 - 0.07 * q, blurPx: env * 3.2 });
      break;
    }

    case 'slide-up': {
      // Webtoon-style vertical scroll: both frames travel upward together.
      out({ dy: -q * H * 0.55 });
      inc({ dy: (1 - q) * H });
      break;
    }

    case 'slide-down': {
      out({ dy: q * H * 0.55 });
      inc({ dy: -(1 - q) * H });
      break;
    }

    case 'zoom-through': {
      // Push into the outgoing panel while the new scene scales up from wide.
      out({ scale: 1 + q * 0.5 });
      inc({ alpha: Math.pow(q, 1.15), scale: 0.86 + 0.14 * q });
      break;
    }

    case 'dip-to-black': {
      // Deliberate fade to full black at the midpoint, then fade in.
      if (p < 0.5) {
        out();
        const a = smoothstep01(p * 2);
        ctx.save();
        ctx.fillStyle = `rgba(0, 0, 0, ${a.toFixed(3)})`;
        ctx.fillRect(0, 0, W, H);
        ctx.restore();
      } else {
        inc();
        const a = smoothstep01((p - 0.5) * 2);
        ctx.save();
        ctx.fillStyle = `rgba(0, 0, 0, ${(1 - a).toFixed(3)})`;
        ctx.fillRect(0, 0, W, H);
        ctx.restore();
      }
      break;
    }

    case 'glitch-reset': {
      // Discrete, subtle slices over 0.3s (5 holds ≈ 16.7 Hz), with a soft
      // luminance-safe flash at the swap. Never a full-screen strobe.
      const tickCount = 5;
      const tick = Math.min(tickCount - 1, Math.floor(p * tickCount));
      const env = Math.sin(Math.PI * p);
      const switched = tick >= 3; // swap at 60% under the flash
      const base = switched ? inc : out;
      const alt = switched ? out : inc;
      base();

      if (env > 0.02) {
        // Three displaced horizontal slices of the other scene.
        const bandCount = 3;
        for (let b = 0; b < bandCount; b++) {
          const h = H * (0.05 + 0.1 * glitchRand(seed, tick, b));
          const y = H * glitchRand(seed, tick, b + 11) * (1 - h / H);
          const dx = (glitchRand(seed, tick, b + 23) - 0.5) * W * 0.06 * env;
          const bandAlpha = 0.5 + 0.35 * glitchRand(seed, tick, b + 37);
          ctx.save();
          ctx.beginPath();
          ctx.rect(0, y, W, h);
          ctx.clip();
          alt({ dx, alpha: bandAlpha });
          ctx.restore();
        }
        // Thin cyan / red scanline tints.
        for (let s = 0; s < 2; s++) {
          const ly = H * glitchRand(seed, tick, s + 51);
          const lh = Math.max(2, H * 0.004);
          ctx.save();
          ctx.globalAlpha = 0.12 * env;
          ctx.fillStyle = s === 0 ? '#22d3ee' : '#f43f5e';
          ctx.fillRect(0, ly, W, lh);
          ctx.restore();
        }
      }

      // Soft pale flash centred on the outgoing→incoming swap.
      const flash = Math.max(0, 1 - Math.abs(p - 0.6) * 3.4);
      if (flash > 0.01) {
        ctx.save();
        ctx.fillStyle = `rgba(220, 240, 255, ${(flash * 0.22).toFixed(3)})`;
        ctx.fillRect(0, 0, W, H);
        ctx.restore();
      }
      break;
    }

    case 'hard-cut':
    default: {
      // Zero-length window: keep drawing the outgoing frame; the next scene
      // starts cleanly on its own first frame.
      out();
      break;
    }
  }
}

/**
 * Draws a single cinematic frame formatted according to top YouTube recap channels
 */
export function drawRecapFrame(
  ctx: CanvasRenderingContext2D,
  options: RenderFrameOptions
) {
  const {
    scene,
    nextScene,
    sceneTime,
    transitionProgress = 0,
    projectSettings,
    canvasWidth,
    canvasHeight,
    imagesCache
  } = options;

  const currentImg = imagesCache.get(scene.imageUrl);
  if (!currentImg) return;

  const progress = clamp01(sceneTime / Math.max(0.1, scene.duration));

  ctx.save();
  ctx.clearRect(0, 0, canvasWidth, canvasHeight);

  // Resolve `auto` to a beat-appropriate transition at draw time (existing
  // saved projects keep working untouched; no timeline hash changes).
  const transition = resolveSceneTransition(scene, 0);
  const nextImg =
    nextScene && transitionProgress > 0 ? imagesCache.get(nextScene.imageUrl) : undefined;

  if (nextScene && nextImg && transitionProgress > 0 && transition !== 'hard-cut') {
    drawTransitionFrame({
      ctx,
      transition,
      p: clamp01(transitionProgress),
      W: canvasWidth,
      H: canvasHeight,
      seed: transitionSeed(`${scene.id || scene.imageUrl}|${nextScene.id || nextScene.imageUrl}`),
      outgoing: {
        img: currentImg,
        scene,
        progress,
        projectSettings,
        canvasWidth,
        canvasHeight
      },
      incoming: {
        img: nextImg,
        scene: nextScene,
        progress: 0,
        projectSettings,
        canvasWidth,
        canvasHeight
      }
    });
  } else {
    drawSceneLayer(ctx, {
      img: currentImg,
      scene,
      progress,
      projectSettings,
      canvasWidth,
      canvasHeight
    });
  }
  ctx.restore();

  renderOverlays(ctx, scene, sceneTime, projectSettings, canvasWidth, canvasHeight);
}

/**
 * YouTube Recap Channel Framing Engine
 * Supports fit-blur, recap-pan-scan, and smart-crop with expressive camera motion
 */
function drawFramedPanel(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  progress: number,
  framingMode: 'recap-pan-scan' | 'smart-crop' | 'fit-blur',
  motion: string,
  canvasWidth: number,
  canvasHeight: number,
  kenBurnsIntensity: number
) {
  const imgW = img.naturalWidth || img.width;
  const imgH = img.naturalHeight || img.height;
  if (!imgW || !imgH) return;

  const aspectRatio = imgW / imgH;
  const isVertical = aspectRatio < 0.90; // Taller than standard 4:3 / 16:9 frame

  // Expressive Ken Burns scaling factor for CINEMATIC, PROFESSIONAL motion
  // YouTube recap channels use 1.2-1.5 range for noticeable, engaging motion
  const BASE_INTENSITY = 1.55; // Increased from 1.45 for more visible zoom motion
  const EFFECTIVE_INTENSITY = Math.max(1.20, Math.min(1.55, (kenBurnsIntensity || 1.15) * BASE_INTENSITY));

  // Camera move must land on its final framing at the *exact* end of the scene.
  // This used to be `easeProgress * 1.3`, which clamped to the end pose at ~77%
  // of every scene: the picture then sat frozen while the narration kept going.
  // Ease-out keeps the move energetic up front and settles on the last frame.
  const clampedProgress = Math.min(1.0, Math.max(0.0, progress));
  const fastProgress = 1 - Math.pow(1 - clampedProgress, 1.8);
  // Smooth in/out curve for long vertical scrolls (they read better symmetric).
  const easeProgress = 0.5 - 0.5 * Math.cos(clampedProgress * Math.PI);

  // Determine effective camera motion (smart fallback for auto)
  let effectiveMotion = motion;
  if (!effectiveMotion || effectiveMotion === 'auto') {
    effectiveMotion = isVertical ? 'zoom-in' : 'zoom-in';
  }

  // 1. YouTube Recap Pan & Scan (Recap Channel Standard for tall vertical manhwa strips)
  if (framingMode === 'recap-pan-scan' && isVertical) {
    const viewportW = Math.round(Math.min(canvasWidth * 0.78, Math.max(canvasWidth * 0.58, canvasHeight * 1.35)));
    const viewportH = Math.round(canvasHeight * 0.88);

    const fgW = viewportW;
    const fullRenderedH = Math.round(imgH * (fgW / imgW));
    const maxScroll = Math.max(0, fullRenderedH - viewportH);

    // Do not ride the whole strip from its very top to its very bottom. Sliced
    // panels are already cropped to a beat, so a full-height sweep frames empty
    // gutters and reads as the camera falling. Travel at most ~55% of the frame
    // height, anchored to the middle of the panel's scroll range.
    const travel = Math.min(maxScroll, Math.round(viewportH * 0.55));
    const travelStart = maxScroll > travel ? Math.round((maxScroll - travel) * 0.4) : 0;

    // Apply motion to the scroll direction
    let scrollY = travelStart + Math.round(travel * easeProgress);
    if (effectiveMotion === 'zoom-out' || effectiveMotion === 'pan-up') {
      scrollY = travelStart + Math.round(travel * (1 - easeProgress));
    }

    const fgX = Math.round((canvasWidth - viewportW) / 2);
    const fgY = Math.round((canvasHeight - viewportH) / 2);

    ctx.save();

    // Camera motion zoom - CINEMATIC RANGE: 1.20 to 1.55
    // Increased multiplier from 0.9 to 1.0 for MORE VISIBLE zoom motion
    // YouTube recap channels use 20-45% zoom range for dramatic cinematic effect
    // A vertical pan already moves the frame; adding a large zoom on top doubles
    // the perceived downward travel, so pans get a much smaller push.
    const isVerticalPan = effectiveMotion === 'pan-down' || effectiveMotion === 'pan-up';
    let zoom = 1.0 + (EFFECTIVE_INTENSITY - 1.0) * (isVerticalPan ? 0.15 : 1.0) * fastProgress;
    if (effectiveMotion === 'zoom-out') {
      zoom = EFFECTIVE_INTENSITY - (EFFECTIVE_INTENSITY - 1.0) * 1.0 * fastProgress;
    } else if (effectiveMotion === 'static') {
      zoom = 1.0;
    }
    ctx.translate(canvasWidth / 2, canvasHeight / 2);
    ctx.scale(zoom, zoom);
    ctx.translate(-canvasWidth / 2, -canvasHeight / 2);

    // Cast soft shadow behind the rounded frame with more cinematic depth
    ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
    ctx.shadowBlur = 32;
    ctx.shadowOffsetY = 8;

    // Background card to receive shadow
    ctx.fillStyle = '#05070c';
    ctx.beginPath();
    ctx.roundRect(fgX, fgY, viewportW, viewportH, 14);
    ctx.fill();

    // Reset shadow before drawing image inside clip
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    // Clip to rounded viewport
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(fgX, fgY, viewportW, viewportH, 14);
    ctx.clip();

    // Draw artwork scrolling down (or centered if shorter than viewport)
    const startY = fullRenderedH >= viewportH 
      ? fgY - scrollY 
      : fgY + Math.round((viewportH - fullRenderedH) / 2);

    ctx.drawImage(img, fgX, startY, fgW, fullRenderedH);

    // Cinematic edge vignettes
    const gradTop = ctx.createLinearGradient(0, fgY, 0, fgY + 28);
    gradTop.addColorStop(0, 'rgba(0, 0, 0, 0.45)');
    gradTop.addColorStop(1, 'transparent');
    ctx.fillStyle = gradTop;
    ctx.fillRect(fgX, fgY, viewportW, 28);

    const gradBot = ctx.createLinearGradient(0, fgY + viewportH - 28, 0, fgY + viewportH);
    gradBot.addColorStop(0, 'transparent');
    gradBot.addColorStop(1, 'rgba(0, 0, 0, 0.45)');
    ctx.fillStyle = gradBot;
    ctx.fillRect(fgX, fgY + viewportH - 28, viewportW, 28);

    // Subtle border
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.restore(); // unclip
    ctx.restore(); // restore transform
    return;
  }

  // 2. Smart 16:9 Action Focus (artwork-aware crop)
  if (framingMode === 'smart-crop' && isVertical) {
    const viewportW = Math.round(Math.min(canvasWidth * 0.84, canvasHeight * 1.42));
    const viewportH = Math.round(canvasHeight * 0.88);

    const fgW = viewportW;
    const fullRenderedH = Math.round(imgH * (fgW / imgW));
    // The crop used to be pinned to 35% of the panel height, which on a vertical
    // webtoon slice lands on the balloon rather than the character. Scan the
    // panel's ink profile once per image and take the densest window.
    const srcWindowH = Math.max(1, Math.round(viewportH * (imgW / fgW)));
    const srcStartY = cachedBestWindow(img, srcWindowH);
    const focalY = Math.max(
      0,
      Math.min(fullRenderedH - viewportH, srcStartY * (fullRenderedH / imgH))
    );

    const fgX = Math.round((canvasWidth - viewportW) / 2);
    const fgY = Math.round((canvasHeight - viewportH) / 2);

    ctx.save();
    // Increased zoom multiplier from 0.75 to 0.95 for more visible motion
    let zoom = 1.0 + (EFFECTIVE_INTENSITY - 1.0) * 0.95 * fastProgress;
    if (effectiveMotion === 'zoom-out') {
      zoom = EFFECTIVE_INTENSITY - (EFFECTIVE_INTENSITY - 1.0) * 0.95 * fastProgress;
    } else if (effectiveMotion === 'static') {
      zoom = 1.0;
    }
    ctx.translate(canvasWidth / 2, canvasHeight / 2);
    ctx.scale(zoom, zoom);
    ctx.translate(-canvasWidth / 2, -canvasHeight / 2);

    ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
    ctx.shadowBlur = 30;
    ctx.shadowOffsetY = 6;

    ctx.fillStyle = '#05070c';
    ctx.beginPath();
    ctx.roundRect(fgX, fgY, viewportW, viewportH, 14);
    ctx.fill();

    ctx.save();
    ctx.beginPath();
    ctx.roundRect(fgX, fgY, viewportW, viewportH, 14);
    ctx.clip();

    ctx.drawImage(img, fgX, fgY - focalY, fgW, fullRenderedH);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.restore();
    ctx.restore();
    return;
  }

  // 3. Discrete One-by-One Framing (fit-blur mode)
  // Cleanly center the artwork with full proportions
  const maxFgW = canvasWidth * 0.88;
  const maxFgH = canvasHeight * 0.88;
  const fitScale = Math.min(maxFgW / imgW, maxFgH / imgH);

  const fgW = Math.round(imgW * fitScale);
  const fgH = Math.round(imgH * fitScale);
  const fgX = Math.round((canvasWidth - fgW) / 2);
  const fgY = Math.round((canvasHeight - fgH) / 2);

  ctx.save();

  // Expressive, VISIBLE camera motions for cinematic impact
  // All motions use EFFECTIVE_INTENSITY for professional YouTube recap quality
  if (effectiveMotion === 'zoom-in') {
    // DRAMATIC ZOOM-IN: 1.0 to 1.55x for revealing details
    const zoom = 1.0 + (EFFECTIVE_INTENSITY - 1.0) * 1.0 * fastProgress;
    ctx.translate(canvasWidth / 2, canvasHeight / 2);
    ctx.scale(zoom, zoom);
    ctx.translate(-canvasWidth / 2, -canvasHeight / 2);
  } else if (effectiveMotion === 'zoom-out') {
    // DRAMATIC ZOOM-OUT: 1.55 to 1.0x for revealing context
    const zoom = EFFECTIVE_INTENSITY - (EFFECTIVE_INTENSITY - 1.0) * 1.0 * fastProgress;
    ctx.translate(canvasWidth / 2, canvasHeight / 2);
    ctx.scale(zoom, zoom);
    ctx.translate(-canvasWidth / 2, -canvasHeight / 2);
  } else if (effectiveMotion === 'pan-down') {
    // CINEMATIC PAN-DOWN: short, slow sweep inside the frame. The zoom must be
    // constant and large enough to cover the travel — the old "zoom 1.05 -> 1.30
    // while translating 250px" let the top edge slide into view, which is what
    // made the artwork feel like it was falling down the screen.
    const driftY = fastProgress * Math.round(canvasHeight * 0.04);
    const zoom = 1.16;
    ctx.translate(canvasWidth / 2, canvasHeight / 2);
    ctx.scale(zoom, zoom);
    ctx.translate(-canvasWidth / 2, -canvasHeight / 2 + driftY);
  } else if (effectiveMotion === 'pan-up') {
    // CINEMATIC PAN-UP: short reveal from the bottom edge
    const driftY = (1 - fastProgress) * Math.round(canvasHeight * 0.04);
    const zoom = 1.16;
    ctx.translate(canvasWidth / 2, canvasHeight / 2);
    ctx.scale(zoom, zoom);
    ctx.translate(-canvasWidth / 2, -canvasHeight / 2 + driftY);
  } else if (effectiveMotion === 'pan-left') {
    // CINEMATIC PAN-LEFT: horizontal sweep, zoomed enough to keep edges covered
    const driftX = (1 - fastProgress) * Math.round(canvasWidth * 0.07);
    const zoom = 1.22;
    ctx.translate(canvasWidth / 2, canvasHeight / 2);
    ctx.scale(zoom, zoom);
    ctx.translate(-canvasWidth / 2 + driftX, -canvasHeight / 2);
  } else if (effectiveMotion === 'pan-right') {
    // CINEMATIC PAN-RIGHT: horizontal sweep, zoomed enough to keep edges covered
    const driftX = fastProgress * Math.round(canvasWidth * 0.07);
    const zoom = 1.22;
    ctx.translate(canvasWidth / 2, canvasHeight / 2);
    ctx.scale(zoom, zoom);
    ctx.translate(-canvasWidth / 2 + driftX, -canvasHeight / 2);
  } else if (effectiveMotion === 'drift') {
    // ELEGANT FLOATING DRIFT: smooth S-curve movement
    const shiftX = Math.sin(fastProgress * Math.PI) * 60;
    const shiftY = (fastProgress - 0.5) * 48;
    const zoom = 1.05 + 0.15 * fastProgress;
    ctx.translate(canvasWidth / 2 + shiftX, canvasHeight / 2 + shiftY);
    ctx.scale(zoom, zoom);
    ctx.translate(-canvasWidth / 2, -canvasHeight / 2);
  } else if (effectiveMotion === 'static') {
    // Static shot - no movement, perfect for title cards or calm moments
  } else {
    // Default: VISIBLE zoom-in for any unrecognized motion type
    const zoom = 1.0 + (EFFECTIVE_INTENSITY - 1.0) * 1.0 * fastProgress;
    ctx.translate(canvasWidth / 2, canvasHeight / 2);
    ctx.scale(zoom, zoom);
    ctx.translate(-canvasWidth / 2, -canvasHeight / 2);
  }

  ctx.shadowColor = 'rgba(0, 0, 0, 0.70)';
  ctx.shadowBlur = 24;
  ctx.shadowOffsetY = 4;

  ctx.drawImage(img, fgX, fgY, fgW, fgH);
  ctx.restore();
}

function renderOverlays(
  ctx: CanvasRenderingContext2D,
  scene: RecapScene,
  sceneTime: number,
  projectSettings: RecapProject['settings'],
  canvasWidth: number,
  canvasHeight: number
) {
  // 4. Optional Word-by-Word Viral Subtitles (Default OFF per user instruction)
  if (projectSettings.subtitlesEnabled && scene.narration) {
    const rawWords = scene.narration.trim().split(/\s+/).filter(Boolean);
    if (rawWords.length === 0) return;

    // Determine speech duration
    const lastTimingEnd = (scene.wordTimings && scene.wordTimings.length > 0)
      ? scene.wordTimings[scene.wordTimings.length - 1].end
      : Math.max(0.5, scene.duration - 0.4);

    // Auto-cleanup: If narration audio has finished, automatically clear the generated text from the screen
    if (sceneTime > lastTimingEnd + 0.25) {
      return; // Canvas is clean, no text remaining on screen
    }

    // Smooth 200ms fade-out right as speech completes
    let textAlpha = 1.0;
    if (sceneTime > lastTimingEnd) {
      textAlpha = Math.max(0, (lastTimingEnd + 0.25 - sceneTime) / 0.25);
    }

    // Compute active word index
    let activeWordIndex = -1;
    if (scene.wordTimings && scene.wordTimings.length > 0) {
      activeWordIndex = scene.wordTimings.findIndex(wt => sceneTime >= wt.start && sceneTime <= wt.end);
      if (activeWordIndex === -1 && sceneTime <= lastTimingEnd) {
        // If between words before audio ends, find the latest word spoken
        for (let i = scene.wordTimings.length - 1; i >= 0; i--) {
          if (sceneTime >= scene.wordTimings[i].start) {
            activeWordIndex = i;
            break;
          }
        }
      }
    } else {
      if (sceneTime <= lastTimingEnd) {
        const progress = Math.min(1.0, sceneTime / Math.max(0.1, lastTimingEnd));
        activeWordIndex = Math.min(rawWords.length - 1, Math.floor(progress * rawWords.length));
      }
    }

    // If no active word or speech has completed, do not render subtitles
    if (activeWordIndex < 0 || activeWordIndex >= rawWords.length) {
      return;
    }

    ctx.save();
    ctx.globalAlpha = textAlpha;
    const fontSize = Math.round(canvasHeight * 0.045);
    ctx.font = `900 ${fontSize}px "Montserrat", "Impact", system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const words = rawWords;
    // Group into short punchy lines (max 5 words per line for high retention)
    const chunkSize = 5;
    const currentChunkIndex = Math.floor(activeWordIndex / chunkSize);
    const currentChunkWords = words.slice(currentChunkIndex * chunkSize, (currentChunkIndex + 1) * chunkSize);

    const subY = canvasHeight * 0.88;

    // Draw background pill for maximum legibility
    const lineText = currentChunkWords.join(' ').toUpperCase();
    const textMetrics = ctx.measureText(lineText);
    const pillPaddingX = 24;
    const pillPaddingY = 12;

    ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
    ctx.beginPath();
    ctx.roundRect(
      canvasWidth / 2 - textMetrics.width / 2 - pillPaddingX,
      subY - fontSize / 2 - pillPaddingY,
      textMetrics.width + pillPaddingX * 2,
      fontSize + pillPaddingY * 2,
      12
    );
    ctx.fill();

    // Render words with active word highlight in bright yellow (#FFE600)
    let currentX = canvasWidth / 2 - textMetrics.width / 2;
    currentChunkWords.forEach((word, idx) => {
      const globalIdx = currentChunkIndex * chunkSize + idx;
      const isWordActive = globalIdx === activeWordIndex;
      const wordText = word.toUpperCase() + ' ';
      const wWidth = ctx.measureText(wordText).width;

      ctx.save();
      ctx.textAlign = 'left';
      ctx.lineWidth = 6;
      ctx.strokeStyle = '#000000';
      ctx.strokeText(wordText, currentX, subY);

      ctx.fillStyle = isWordActive ? '#FFE600' : '#FFFFFF';
      ctx.fillText(wordText, currentX, subY);
      ctx.restore();

      currentX += wWidth;
    });

    ctx.restore();
  }

  // 5. Optional Channel Watermark (Default OFF per user instruction)
  if (projectSettings.watermarkEnabled && projectSettings.watermarkText) {
    ctx.save();
    ctx.font = '700 20px system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillStyle = `rgba(255, 255, 255, ${projectSettings.watermarkOpacity})`;
    ctx.shadowColor = 'rgba(0, 0, 0, 0.8)';
    ctx.shadowBlur = 6;
    ctx.fillText(projectSettings.watermarkText, canvasWidth - 36, 48);
    ctx.restore();
  }
}

export interface ExportProgress {
  currentFrame: number;
  totalFrames: number;
  percent: number;
  currentSceneIndex: number;
  status: string;
}

/** Reference to a finished 1080p MP4 stored on the Studio server. */
export interface ExportRenderRef {
  /** Same-origin URL of the final MP4 (/api/render/final?...). */
  url: string;
  renderId: string;
  bytes: number;
  durationSec: number;
  parts: number;
  fileName: string;
}

/**
 * Beat-appropriate transition lengths. `hard-cut` is a true zero-frame cut so
 * the next panel lands on the first frame of its scene; the other values are
 * deliberately short enough that a 3–8s narration scene never feels like a
 * lingering slideshow dissolve.
 */
export function transitionDurationFor(transition: string | undefined | null, sceneDur: number): number {
  const t = !transition || transition === 'auto' ? 'cross-fade' : transition;
  let base: number;
  switch (t) {
    case 'hard-cut':
      return 0;
    case 'flash-cut':
    case 'slash-wipe':
    case 'glitch-reset':
      base = 0.3;
      break;
    case 'whip-zoom':
    case 'whip-left':
    case 'slide-up':
    case 'slide-down':
    case 'zoom-through':
      base = 0.4;
      break;
    case 'dip-to-black':
      base = 0.8;
      break;
    case 'cross-fade':
    case 'blur-dissolve':
      base = 0.55;
      break;
    default:
      base = 0.55;
  }
  // never eat more than 40% of a short scene
  return Math.min(base, Math.max(0, sceneDur) * 0.4);
}

// --- Segmented low-memory exporter helpers ---------------------------------

function createStringHasher() {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const feed = (value: string) => {
    for (let i = 0; i < value.length; i++) {
      const c = value.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
    }
  };
  const feedNumber = (n: number) => feed(Number.isFinite(n) ? String(n) : '0');
  const hex = () =>
    h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
  return { feed, feedNumber, hex };
}

function audioKeyForHash(url: string | undefined): string {
  const u = String(url || '');
  if (!u) return '-';
  if (u.startsWith('data:')) {
    // Never feed multi-MB base64 into the timeline hash; a short digest plus
    // the length is enough to notice a changed clip.
    const h = createStringHasher();
    h.feed(u);
    return `inline:${u.length}:${h.hex()}`;
  }
  return u;
}

interface SceneFramePlan {
  scene: RecapScene;
  frames: number;
  durationSec: number;
  startFrame: number;
}

interface RenderPartPlan {
  index: number;
  scenes: SceneFramePlan[];
  startFrame: number;
  frames: number;
  durationSec: number;
}

const RENDER_PART_TARGET_SEC = 140;
const RENDER_PART_MAX_SCENES = 48;
const RENDER_WIDTH = 1920;
const RENDER_HEIGHT = 1080;
const RENDER_VIDEO_BITRATE = 12_000_000;
/** How many render parts are encoded at the same time. */
const RENDER_CONCURRENCY = 2;
/** Frames allowed to sit in the encoder queue before the draw loop waits. */
const ENCODE_QUEUE_HIGH_WATER = 8;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Yield to the event loop WITHOUT a timer. A hidden/background tab throttles
 * setTimeout to about once per second, which used to stall the whole encode
 * loop (a 2-minute part took 15+ minutes while the tab was in the background).
 * MessageChannel messages are not throttled, so the loop keeps full speed.
 */
function createUnthrottledYield(): () => Promise<void> {
  if (typeof MessageChannel === 'undefined') {
    return () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  const channel = new MessageChannel();
  const waiting: Array<() => void> = [];
  channel.port1.onmessage = () => {
    const next = waiting.shift();
    if (next) next();
  };
  return () =>
    new Promise<void>((resolve) => {
      waiting.push(resolve);
      channel.port2.postMessage(0);
    });
}

function safeFileStem(raw: string): string {
  const cleaned = String(raw || '')
    .replace(/[^a-z0-9]+/gi, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 70);
  return cleaned || 'manga_recap';
}

/**
 * Low-memory 1080p exporter.
 *
 * Encodes VIDEO ONLY in short scene-aligned parts with WebCodecs + mp4-muxer
 * (releasing every part as soon as it is uploaded), uploads each part to the
 * Studio server, where ffmpeg muxes that part's narration audio and finally
 * joins all parts losslessly. Peak tab memory is one ~2 minute part (~200 MB)
 * instead of the whole multi-hour MP4 plus a multi-GB audio buffer.
 *
 * Progress is resumable: the render id is derived from the project timeline,
 * and the server reports which parts are already finished. Refreshing the tab
 * (or restarting the Studio server) continues at the first missing part.
 */
export async function export1080pVideo(
  project: RecapProject,
  fps = 30,
  onProgress?: (progress: ExportProgress) => void
): Promise<ExportRenderRef> {
  const width = RENDER_WIDTH;
  const height = RENDER_HEIGHT;
  const safeFps = Math.max(1, Math.round(Number(fps) || 30));

  if (!project.scenes || project.scenes.length === 0) {
    throw new Error('Project has no scenes to export.');
  }

  const VideoEncoderCtor = (window as any).VideoEncoder;
  const VideoFrameCtor = (window as any).VideoFrame;
  if (typeof VideoEncoderCtor === 'undefined' || typeof VideoFrameCtor === 'undefined') {
    throw new Error(
      'This browser is missing WebCodecs, which the low-memory 1080p renderer needs. Open the Studio in Chrome or Edge and try again.'
    );
  }
  const codecCandidates = ['avc1.640028', 'avc1.4d0028', 'avc1.42e028'];
  let chosenCodec: string | null = null;
  let preferHardware = false;
  // Prefer the GPU's hardware H.264 encoder when the browser exposes one (it is
  // markedly faster than the software encoder for 1080p). Fall back silently to
  // whatever the browser picks by default. Output is the same 1080p H.264 at
  // 12 Mbps either way, so existing render parts stay valid.
  for (const hw of [true, false]) {
    for (const codec of codecCandidates) {
      try {
        const probe: any = {
          codec,
          width,
          height,
          bitrate: RENDER_VIDEO_BITRATE,
          framerate: safeFps
        };
        if (hw) probe.hardwareAcceleration = 'prefer-hardware';
        const support = await VideoEncoderCtor.isConfigSupported(probe);
        if (support?.supported) {
          chosenCodec = codec;
          preferHardware = hw;
          break;
        }
      } catch {
        // try the next profile
      }
    }
    if (chosenCodec) break;
  }
  if (!chosenCodec) {
    throw new Error(
      'This browser cannot encode H.264 1080p with WebCodecs. Update Chrome/Edge (or enable hardware acceleration) and try again.'
    );
  }

  const exportScenes = project.scenes;
  const projectId = String(project.id || 'project');
  const settings = project.settings || ({} as RecapProject['settings']);
  const fileNameBase = safeFileStem(
    [project.seriesTitle, project.chapterTitle].filter(Boolean).join('_') || projectId
  );

  // 1. Frame-accurate plan (scene boundaries snap to whole frames).
  const scenePlans: SceneFramePlan[] = [];
  let totalFrames = 0;
  for (const scene of exportScenes) {
    const frames = Math.max(1, Math.round(Math.max(0.5, Number(scene.duration) || 0.5) * safeFps));
    scenePlans.push({
      scene,
      frames,
      durationSec: frames / safeFps,
      startFrame: totalFrames
    });
    totalFrames += frames;
  }

  // 2. Deterministic render id from everything that affects the pixels/audio.
  const timeline = createStringHasher();
  timeline.feed('recap-segmented-v2');
  timeline.feedNumber(safeFps);
  timeline.feedNumber(width);
  timeline.feedNumber(height);
  timeline.feedNumber(RENDER_VIDEO_BITRATE);
  timeline.feed(String(settings.framingMode || ''));
  timeline.feed(String(settings.backgroundBlur ?? ''));
  timeline.feed(String(settings.darkOverlayOpacity ?? ''));
  timeline.feed(String(settings.kenBurnsIntensity ?? ''));
  timeline.feed(String(!!settings.subtitlesEnabled));
  timeline.feed(String(settings.watermarkEnabled ? settings.watermarkText || '' : ''));
  timeline.feed(String(settings.watermarkOpacity ?? ''));
  for (const plan of scenePlans) {
    const s = plan.scene;
    timeline.feed('\u0001');
    timeline.feed(String(s.id || ''));
    timeline.feed(String(s.imageUrl || ''));
    timeline.feedNumber(plan.frames);
    timeline.feed(audioKeyForHash(s.audioUrl));
    timeline.feed(String(s.transition || ''));
    timeline.feed(String(s.cameraMotion || ''));
    timeline.feed(String((s.narration || '').length));
  }
  const timelineHash = timeline.hex();
  const renderId = `seg-${timelineHash}`;

  // 3. Group scenes into ~140s parts (capped at 48 scenes so the audio mux
  //    command line stays comfortably small).
  const parts: RenderPartPlan[] = [];
  {
    let current: RenderPartPlan | null = null;
    for (const plan of scenePlans) {
      if (
        !current ||
        (current.scenes.length >= RENDER_PART_MAX_SCENES) ||
        (current.scenes.length > 0 && current.durationSec + plan.durationSec > RENDER_PART_TARGET_SEC)
      ) {
        current = {
          index: parts.length,
          scenes: [],
          startFrame: plan.startFrame,
          frames: 0,
          durationSec: 0
        };
        parts.push(current);
      }
      current.scenes.push(plan);
      current.frames += plan.frames;
      current.durationSec += plan.durationSec;
    }
  }
  const totalParts = parts.length;

  const partFingerprint = (part: RenderPartPlan): string => {
    const h = createStringHasher();
    h.feed(timelineHash);
    h.feedNumber(part.index);
    h.feedNumber(totalParts);
    h.feedNumber(safeFps);
    for (const plan of part.scenes) {
      h.feed('\u0001');
      h.feed(String(plan.scene.id || ''));
      h.feedNumber(plan.frames);
      h.feed(audioKeyForHash(plan.scene.audioUrl));
    }
    return h.hex();
  };

  const finalUrl = (rid: string) =>
    `/api/render/final?projectId=${encodeURIComponent(projectId)}&renderId=${encodeURIComponent(rid)}`;

  const report = (
    framesDone: number,
    sceneIndex: number,
    status: string,
    forcePercent?: number
  ) => {
    const percent =
      forcePercent !== undefined
        ? forcePercent
        : Math.min(98, Math.max(1, Math.floor((framesDone / Math.max(1, totalFrames)) * 97) + 1));
    onProgress?.({
      currentFrame: Math.min(totalFrames, Math.max(0, Math.round(framesDone))),
      totalFrames,
      percent,
      currentSceneIndex: sceneIndex,
      status
    });
  };

  const getServerStatus = async (): Promise<{
    parts: Array<{ index: number; fingerprint: string }>;
    final: { url: string; bytes: number; parts: number; durationSec: number } | null;
  }> => {
    const res = await fetch(
      `/api/render/status?projectId=${encodeURIComponent(projectId)}&renderId=${encodeURIComponent(renderId)}`,
      { cache: 'no-store' }
    );
    const data = await res.json().catch(() => ({} as any));
    if (!res.ok) {
      throw new Error(data?.error || `Could not read render status (HTTP ${res.status}).`);
    }
    return { parts: Array.isArray(data.parts) ? data.parts : [], final: data.final || null };
  };

  // 4. Resume: reuse finished parts / a finished final from an earlier attempt.
  report(0, 0, 'Checking for an unfinished render to resume...');
  const serverStatus = await getServerStatus();
  if (serverStatus.final) {
    report(totalFrames, exportScenes.length - 1, '1080p MP4 is ready (resumed finished render).', 100);
    return {
      url: serverStatus.final.url || finalUrl(renderId),
      renderId,
      bytes: Number(serverStatus.final.bytes) || 0,
      durationSec: Number(serverStatus.final.durationSec) || totalFrames / safeFps,
      parts: Number(serverStatus.final.parts) || totalParts,
      fileName: `${fileNameBase}_1080p_recap.mp4`
    };
  }
  const finishedParts = new Map<number, string>();
  for (const p of serverStatus.parts) {
    if (p && typeof p.index === 'number' && p.fingerprint) finishedParts.set(p.index, p.fingerprint);
  }
  const resumedPartCount = parts.filter((p) => finishedParts.get(p.index) === partFingerprint(p)).length;

  // 5. Per-worker canvas and bounded image LRU (each encoder worker gets its own
  //    so two parts can be drawn/encoded concurrently).
  const makeWorkerSurface = () => {
    const c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    const context = c.getContext('2d', { alpha: false });
    if (!context) throw new Error('Could not create Canvas rendering context');
    const MAX_CACHED_IMAGES = 8; // ~8 decoded panels at most (~40–80 MB per worker)
    const cache = new Map<string, HTMLImageElement>();
    const ensure = async (url: string): Promise<HTMLImageElement> => {
      if (!url) throw new Error('A scene is missing its panel artwork.');
      const hit = cache.get(url);
      if (hit) {
        cache.delete(url);
        cache.set(url, hit);
        return hit;
      }
      const img = await loadImage(url);
      while (cache.size >= MAX_CACHED_IMAGES) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      cache.set(url, img);
      return img;
    };
    return { canvas: c, ctx: context, imageCache: cache, ensureImage: ensure };
  };

  interface EncodeWorker {
    id: number;
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D;
    imageCache: Map<string, HTMLImageElement>;
    ensureImage: (url: string) => Promise<HTMLImageElement>;
    yieldNow: () => Promise<void>;
    onFrame: (localFrame: number) => void;
    readonly abortError: any;
  }
  let abortError: any = null;
  let finalResult: ExportRenderRef | null = null;

  const inlineAudioByScene = new Map<string, string | undefined>();
  const manifestAudioUrl = async (scene: RecapScene): Promise<string | undefined> => {
    const key = String(scene.id || '');
    if (inlineAudioByScene.has(key)) return inlineAudioByScene.get(key);
    const url = String(scene.audioUrl || '').trim();
    let value: string | undefined = url || undefined;
    if (url.startsWith('blob:')) {
      // Server-side ffmpeg cannot read a tab-local blob URL: send those bytes
      // inline (usually only older projects that have not persisted clips).
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Could not read narration audio for scene "${scene.id}".`);
      const blob = await res.blob();
      value = await new Promise<string>((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result || ''));
        fr.onerror = () => reject(fr.error || new Error('Could not read narration blob.'));
        fr.readAsDataURL(blob);
      });
    }
    inlineAudioByScene.set(key, value);
    return value;
  };

  const rise = (v: number) => Math.min(1, Math.max(0, v));

  /** Encode ONE part (video only) and return its MP4 bytes. */
  const encodePart = async (
    part: RenderPartPlan,
    partIndex: number,
    worker: EncodeWorker
  ): Promise<Blob> => {
    const { canvas, ctx, imageCache, ensureImage, yieldNow } = worker;
    const muxer: any = new Muxer({
      target: new ArrayBufferTarget(),
      video: { codec: 'avc', width, height, frameRate: safeFps },
      fastStart: 'in-memory',
      firstTimestampBehavior: 'strict'
    });

    let encoderFailure: any = null;
    // Event-driven backpressure: the draw loop waits for the encoder's own
    // output callback instead of polling with setTimeout. Timer polling added
    // dead time on every queued frame and collapsed to ~1 wake/second whenever
    // the tab was in the background.
    let drainWaiters: Array<() => void> = [];
    const wakeEncoder = () => {
      if (drainWaiters.length === 0) return;
      const waiters = drainWaiters;
      drainWaiters = [];
      for (const wake of waiters) wake();
    };
    const encoder = new VideoEncoderCtor({
      output: (chunk: any, meta: any) => {
        try {
          muxer.addVideoChunk(chunk, meta);
        } catch (err) {
          encoderFailure = err;
        }
        wakeEncoder();
      },
      error: (err: any) => {
        encoderFailure = err;
        wakeEncoder();
      }
    });
    const encoderConfig: any = {
      codec: chosenCodec,
      width,
      height,
      bitrate: RENDER_VIDEO_BITRATE,
      framerate: safeFps
    };
    if (preferHardware) encoderConfig.hardwareAcceleration = 'prefer-hardware';
    encoder.configure(encoderConfig);

    const frameDurationMicros = Math.round(1_000_000 / safeFps);
    const keyEvery = Math.max(1, safeFps * 2);
    let localFrame = 0;

    try {
      for (let si = 0; si < part.scenes.length; si++) {
        const plan = part.scenes[si];
        const scene = plan.scene;
        const globalSceneIndex = scenePlans.indexOf(plan);
        const nextScene = exportScenes[globalSceneIndex + 1];

        await ensureImage(scene.imageUrl);
        if (nextScene) await ensureImage(nextScene.imageUrl);

        const sceneDur = plan.durationSec;
        // `auto` resolves to a beat-appropriate transition at draw time, so the
        // window length follows the resolved move (e.g. 0.4s whip, 0.8s dip).
        const transitionWindow = transitionDurationFor(resolveSceneTransition(scene, 0), sceneDur);
        const frames = plan.frames;

        for (let k = 0; k < frames; k++) {
          if (worker.abortError) throw worker.abortError;
          const sceneTime = k / safeFps;
          const timeLeft = sceneDur - sceneTime;
          const transitionProgress =
            transitionWindow > 0 && nextScene && timeLeft <= transitionWindow
              ? rise((transitionWindow - timeLeft) / transitionWindow)
              : 0;

          drawRecapFrame(ctx, {
            scene,
            nextScene,
            sceneTime,
            transitionProgress,
            projectSettings: project.settings,
            canvasWidth: width,
            canvasHeight: height,
            imagesCache: imageCache
          });

          const videoFrame = new VideoFrameCtor(canvas, {
            timestamp: Math.round(localFrame * frameDurationMicros),
            duration: frameDurationMicros,
            alpha: 'discard'
          });
          encoder.encode(videoFrame, { keyFrame: localFrame % keyEvery === 0 });
          videoFrame.close();
          localFrame++;
          worker.onFrame(localFrame);

          if (!encoderFailure && encoder.encodeQueueSize >= ENCODE_QUEUE_HIGH_WATER) {
            await new Promise<void>((resolve) => {
              let timer: any = null;
              const done = () => {
                if (timer !== null) {
                  clearTimeout(timer);
                  timer = null;
                }
                resolve();
              };
              drainWaiters.push(done);
              // Safety net only: the output callback normally wakes this within
              // milliseconds. Keep it long because hidden tabs throttle timers.
              timer = setTimeout(done, 1000);
            });
          }
          if (encoderFailure) throw encoderFailure;

          // Report ~once per second of video and let the UI / network breathe.
          if (localFrame % Math.max(1, safeFps) === 0) {
            report(
              framesCommitted + inflightFrames(),
              globalSceneIndex,
              `Rendering part ${partIndex + 1}/${totalParts} — scene ${globalSceneIndex + 1}/${exportScenes.length} (1080p, low-memory)`
            );
            await yieldNow();
          }
        }
      }

      await encoder.flush();
      if (encoderFailure) throw encoderFailure;
    } finally {
      try {
        if (encoder.state !== 'closed') encoder.close();
      } catch {
        // already closed
      }
    }
    if (encoderFailure) throw encoderFailure;

    muxer.finalize();
    const buffer: ArrayBuffer = muxer.target.buffer;
    if (!buffer || buffer.byteLength === 0) throw new Error(`Part ${partIndex + 1} produced no video data.`);
    return new Blob([buffer], { type: 'video/mp4' });
  };

  const uploadPart = async (uploadUrl: string, blob: Blob): Promise<void> => {
    const res = await fetch(uploadUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'video/mp4' },
      body: blob
    });
    const data = await res.json().catch(() => ({} as any));
    if (!res.ok) throw new Error(data?.error || `Could not save render part (HTTP ${res.status}).`);
  };

  // 6. Render the unfinished parts. Up to RENDER_CONCURRENCY parts are encoded
  // at the same time: a single encoder session does not saturate the GPU's
  // H.264 encoder, and while one part is uploading/muxing on the server the
  // other keeps encoding. Parts are claimed in ascending order and each one is
  // committed on the server the moment its upload completes, so a refresh or
  // crash still resumes from the first unfinished part without losing any
  // part that already finished (the part plan and fingerprints are unchanged).
  const fingerprintByIndex = new Map<number, string>();
  for (const part of parts) fingerprintByIndex.set(part.index, partFingerprint(part));
  const pendingParts = parts.filter(
    (part) => finishedParts.get(part.index) !== fingerprintByIndex.get(part.index)
  );
  let framesCommitted = 0;
  for (const part of parts) {
    if (finishedParts.get(part.index) === fingerprintByIndex.get(part.index)) {
      framesCommitted += part.frames;
    }
  }
  const inFlightByWorker = new Map<number, number>();
  const inflightFrames = () => {
    let sum = 0;
    for (const n of inFlightByWorker.values()) sum += n;
    return sum;
  };
  if (resumedPartCount > 0) {
    const lastResumed = [...parts]
      .reverse()
      .find((p) => finishedParts.get(p.index) === fingerprintByIndex.get(p.index));
    report(
      framesCommitted,
      lastResumed ? scenePlans.indexOf(lastResumed.scenes[lastResumed.scenes.length - 1]) : 0,
      `Resumed: ${resumedPartCount}/${totalParts} parts already rendered (${Math.round((framesCommitted / totalFrames) * 100)}%)`
    );
  }

  /** Prepare, encode and upload ONE part. Returns a finished-render ref if the server already finalized it. */
  const savePart = async (
    part: RenderPartPlan,
    fingerprint: string,
    worker: EncodeWorker
  ): Promise<ExportRenderRef | null> => {
    // Build the audio manifest for this part (scene clips are muxed server-side).
    const manifestScenes: Array<{ audioUrl?: string; durationSec: number }> = [];
    for (const plan of part.scenes) {
      manifestScenes.push({
        audioUrl: await manifestAudioUrl(plan.scene),
        durationSec: plan.durationSec
      });
    }
    const manifest = {
      fps: safeFps,
      width,
      height,
      durationSec: part.durationSec,
      scenes: manifestScenes
    };
    const prepareBody = JSON.stringify({
      projectId,
      renderId,
      index: part.index,
      totalParts,
      fingerprint,
      manifest
    });

    const prepareRes = await fetch('/api/render/part/prepare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: prepareBody
    });
    const prepareData = await prepareRes.json().catch(() => ({} as any));
    if (!prepareRes.ok) {
      throw new Error(prepareData?.error || `Could not prepare render part ${part.index + 1} (HTTP ${prepareRes.status}).`);
    }
    if (prepareData?.final?.url) {
      // A previous attempt already finalized this exact timeline.
      report(totalFrames, exportScenes.length - 1, '1080p MP4 is ready (resumed finished render).', 100);
      return {
        url: prepareData.final.url,
        renderId,
        bytes: Number(prepareData.final.bytes) || 0,
        durationSec: Number(prepareData.final.durationSec) || totalFrames / safeFps,
        parts: Number(prepareData.final.parts) || totalParts,
        fileName: `${fileNameBase}_1080p_recap.mp4`
      };
    }
    if (prepareData?.skip) return null;
    const uploadUrl = String(prepareData?.uploadUrl || '');
    if (!uploadUrl) throw new Error(`Server did not return an upload URL for part ${part.index + 1}.`);

    report(
      framesCommitted + inflightFrames(),
      scenePlans.indexOf(part.scenes[0]),
      `Rendering part ${part.index + 1}/${totalParts} — starting at scene ${scenePlans.indexOf(part.scenes[0]) + 1}/${exportScenes.length}...`
    );

    // Encode with one retry: a transient encoder hiccup restarts only this part.
    let blob: Blob | null = null;
    let lastEncodeError: any = null;
    for (let attempt = 0; attempt < 2 && !blob; attempt++) {
      try {
        blob = await encodePart(part, part.index, worker);
      } catch (err: any) {
        lastEncodeError = err;
        if (abortError) throw abortError;
        if (attempt === 0) {
          console.warn(`[Render] Part ${part.index + 1} encode retry:`, err?.message || err);
          inFlightByWorker.set(worker.id, 0);
          await sleep(600);
        }
      }
    }
    if (!blob) throw new Error(`Part ${part.index + 1} could not be encoded: ${lastEncodeError?.message || lastEncodeError}`);

    report(
      framesCommitted + inflightFrames(),
      scenePlans.indexOf(part.scenes[part.scenes.length - 1]),
      `Saving part ${part.index + 1}/${totalParts} to the Studio server (audio mux + H.264 copy)...`
    );

    let uploaded = false;
    let lastUploadError: any = null;
    for (let attempt = 0; attempt < 2 && !uploaded; attempt++) {
      try {
        if (attempt === 0) {
          await uploadPart(uploadUrl, blob);
        } else {
          // Re-prepare: the first upload may have left a partial file.
          const retryPrepare = await fetch('/api/render/part/prepare', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: prepareBody
          });
          const retryData = await retryPrepare.json().catch(() => ({} as any));
          if (retryPrepare.ok && retryData?.skip) {
            uploaded = true;
          } else if (retryPrepare.ok && retryData?.uploadUrl) {
            await uploadPart(String(retryData.uploadUrl), blob);
            uploaded = true;
          } else {
            throw new Error(retryData?.error || `HTTP ${retryPrepare.status}`);
          }
        }
        uploaded = true;
      } catch (err: any) {
        lastUploadError = err;
        if (attempt === 0) {
          console.warn(`[Render] Part ${part.index + 1} upload retry:`, err?.message || err);
          await sleep(1500);
        }
      }
    }
    if (!uploaded) {
      throw new Error(`Part ${part.index + 1} could not be saved: ${lastUploadError?.message || lastUploadError}`);
    }
    return null;
  };

  let nextPending = 0;
  const runWorker = async (workerId: number): Promise<void> => {
    const surface = makeWorkerSurface();
    const worker: EncodeWorker = {
      id: workerId,
      canvas: surface.canvas,
      ctx: surface.ctx,
      imageCache: surface.imageCache,
      ensureImage: surface.ensureImage,
      yieldNow: createUnthrottledYield(),
      onFrame: (localFrame: number) => inFlightByWorker.set(workerId, localFrame),
      get abortError() {
        return abortError;
      }
    };
    while (!abortError && !finalResult) {
      // Claim the next unfinished part (synchronous, so two workers never take
      // the same part).
      const pendingIdx = nextPending++;
      if (pendingIdx >= pendingParts.length) break;
      const part = pendingParts[pendingIdx];
      const fingerprint = fingerprintByIndex.get(part.index) as string;
      try {
        const final = await savePart(part, fingerprint, worker);
        inFlightByWorker.delete(workerId);
        framesCommitted += part.frames;
        finishedParts.set(part.index, fingerprint);
        if (final) {
          finalResult = final;
          break;
        }
        // Free this part's decoded panels; the next part loads its own on demand.
        worker.imageCache.clear();
        report(
          framesCommitted + inflightFrames(),
          scenePlans.indexOf(part.scenes[part.scenes.length - 1]),
          `Saved part ${part.index + 1}/${totalParts} on the server (${Math.round((framesCommitted / totalFrames) * 100)}%)`
        );
      } catch (err: any) {
        if (!abortError) abortError = err;
        throw err;
      }
    }
    inFlightByWorker.delete(workerId);
  };

  const workerCount = Math.max(1, Math.min(RENDER_CONCURRENCY, pendingParts.length));
  const workerOutcomes = await Promise.allSettled(
    Array.from({ length: workerCount }, (_, i) => runWorker(i))
  );
  const failedWorker = workerOutcomes.find(
    (outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected'
  );
  if (failedWorker) throw failedWorker.reason;
  if (finalResult) return finalResult;

  // 7. Join all parts losslessly on the server.
  report(totalFrames, exportScenes.length - 1, 'Joining rendered parts into the final 1080p MP4 (lossless concat)...', 99);
  const finalizeRes = await fetch('/api/render/finalize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId, renderId, expectedParts: totalParts })
  });
  const finalizeData = await finalizeRes.json().catch(() => ({} as any));
  if (!finalizeRes.ok) {
    throw new Error(finalizeData?.error || `Could not join the render parts (HTTP ${finalizeRes.status}).`);
  }

  report(totalFrames, exportScenes.length - 1, '1080p MP4 ready — stored on the Studio server.', 100);
  return {
    url: String(finalizeData.url || finalUrl(renderId)),
    renderId,
    bytes: Number(finalizeData.bytes) || 0,
    durationSec: Number(finalizeData.durationSec) || totalFrames / safeFps,
    parts: Number(finalizeData.parts) || totalParts,
    fileName: `${fileNameBase}_1080p_recap.mp4`
  };
}
