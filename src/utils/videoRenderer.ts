import { RecapProject, RecapScene } from '../types/recap';
import { bestVerticalWindow } from './panelQuality';
import { detectSmartCameraMotion } from './cameraMotionDetector';
import { resolveSceneTransition, type ConcreteTransition } from './transitionDirector';
import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import { isBubbleBatchDone } from './batchAssets';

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

// --- Content-keyed chunked low-memory exporter -----------------------------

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

function safeFileStem(raw: string): string {
  const cleaned = String(raw || '')
    .replace(/[^a-z0-9]+/gi, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 70);
  return cleaned || 'manga_recap';
}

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
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      waiting.push(finish);
      channel.port2.postMessage(0);
      // Safety net: a lost channel message must never freeze the encode loop.
      setTimeout(finish, 300);
    });
}

/** Reject if a promise does not settle in time (used around native codec calls). */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * fetch() with an abort timeout. A hung request (saturated connection pool,
 * stalled server, dropped socket) used to freeze the background render loop
 * forever with no progress and no error — every render call must be bounded.
 */
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  label: string
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw new Error(`${label} failed: ${err?.message || err}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lightweight fire-and-forget diagnostics for the render loop. Each event is
 * appended by the Studio server to scratch/render_debug.log so a stall in a
 * background/hidden tab can be diagnosed after the fact (queue size, frame
 * age, visibility, timings). It never throws, never blocks, and never retries.
 */
export function renderDebug(event: string, data: Record<string, unknown> = {}): void {
  if (typeof window === 'undefined') return;
  try {
    const body = JSON.stringify({
      t: Date.now(),
      vis: typeof document !== 'undefined' ? document.visibilityState : '?',
      event,
      ...data
    });
    fetch('/api/render/debug', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true
    }).catch(() => {});
  } catch {
    // diagnostics must never affect rendering
  }
}

interface SceneFramePlan {
  scene: RecapScene;
  frames: number;
  durationSec: number;
  startFrame: number;
  /** Index of this scene in the project timeline. */
  globalIndex: number;
}

/**
 * A content-keyed chunk: a fixed-size group of consecutive scenes.
 *
 * The key covers only what affects THIS chunk's pixels and audio — the scenes
 * inside it, the first scene of the next chunk (its panel/camera motion is
 * drawn in this chunk's last transition tail), the render settings, fps and
 * bitrate. It deliberately does not depend on the rest of the timeline or the
 * total chunk count, so adding/changing a scene elsewhere never invalidates
 * this chunk on the server.
 */
interface RenderChunkPlan {
  index: number;
  scenes: SceneFramePlan[];
  startScene: number;
  startFrame: number;
  frames: number;
  durationSec: number;
  key: string;
}

interface RenderPlan {
  projectId: string;
  fps: number;
  width: number;
  height: number;
  settings: RecapProject['settings'];
  scenePlans: SceneFramePlan[];
  chunks: RenderChunkPlan[];
  totalFrames: number;
  timelineHash: string;
  renderId: string;
  fileNameBase: string;
}

/** Scenes per content-keyed chunk (~2 minutes of video on a long recap). */
const RENDER_CHUNK_SCENES = 16;
/**
 * How many chunks are encoded at the same time during a full export.
 * A single WebCodecs H.264 session leaves CPU cores idle waiting on its own
 * encoder pipeline, so scaling with the logical cores raises throughput
 * without changing a single encoded bit (same 1080p H.264 12 Mbps chunks):
 * 12 logical cores -> 3 workers, 8 -> 2, 16+ -> 4 (capped to bound memory).
 */
const RENDER_CONCURRENCY = Math.max(
  1,
  Math.min(4, Math.floor((typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4) / 4))
);
const RENDER_WIDTH = 1920;
const RENDER_HEIGHT = 1080;
const RENDER_VIDEO_BITRATE = 12_000_000;
/** Frames allowed to sit in the encoder queue before the draw loop waits. */
const ENCODE_QUEUE_HIGH_WATER = 8;
const RENDER_CHUNK_FORMAT = 'recap-chunk-v1';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function feedSceneToChunkHash(
  h: ReturnType<typeof createStringHasher>,
  plan: SceneFramePlan
): void {
  const s = plan.scene;
  h.feed('\u0001');
  h.feed(String(s.id || ''));
  h.feed(String(s.imageUrl || ''));
  h.feedNumber(plan.frames);
  h.feed(audioKeyForHash(s.audioUrl));
  h.feed(String(s.transition || ''));
  h.feed(String(s.cameraMotion || ''));
  h.feed(String(s.narration || ''));
  const wt = s.wordTimings || [];
  h.feedNumber(wt.length);
  for (const w of wt) {
    h.feed('\u0002');
    h.feed(String(w.word || ''));
    h.feedNumber(Number(w.start) || 0);
    h.feedNumber(Number(w.end) || 0);
  }
}

function chunkKeyFor(args: {
  fps: number;
  width: number;
  height: number;
  settings: RecapProject['settings'];
  scenes: SceneFramePlan[];
  nextScene?: SceneFramePlan;
}): string {
  const h = createStringHasher();
  h.feed(RENDER_CHUNK_FORMAT);
  h.feedNumber(args.fps);
  h.feedNumber(args.width);
  h.feedNumber(args.height);
  h.feedNumber(RENDER_VIDEO_BITRATE);
  const st = args.settings || ({} as RecapProject['settings']);
  h.feed(String(st.framingMode || ''));
  h.feed(String(st.backgroundBlur ?? ''));
  h.feed(String(st.darkOverlayOpacity ?? ''));
  h.feed(String(st.kenBurnsIntensity ?? ''));
  h.feed(String(!!st.subtitlesEnabled));
  h.feed(String(st.watermarkEnabled ? st.watermarkText || '' : ''));
  h.feed(String(st.watermarkOpacity ?? ''));
  for (const sp of args.scenes) feedSceneToChunkHash(h, sp);
  if (args.nextScene) {
    h.feed('\u0003');
    feedSceneToChunkHash(h, args.nextScene);
  }
  return h.hex();
}

function buildRenderPlan(project: RecapProject, fpsRaw = 30): RenderPlan {
  const fps = Math.max(1, Math.round(Number(fpsRaw) || 30));
  const width = RENDER_WIDTH;
  const height = RENDER_HEIGHT;
  const exportScenes = project.scenes || [];
  if (exportScenes.length === 0) throw new Error('Project has no scenes to export.');
  const projectId = String(project.id || 'project');
  const settings = project.settings || ({} as RecapProject['settings']);

  // 1. Frame-accurate plan (scene boundaries snap to whole frames).
  const scenePlans: SceneFramePlan[] = [];
  let totalFrames = 0;
  for (let i = 0; i < exportScenes.length; i++) {
    const scene = exportScenes[i];
    const frames = Math.max(1, Math.round(Math.max(0.5, Number(scene.duration) || 0.5) * fps));
    scenePlans.push({
      scene,
      frames,
      durationSec: frames / fps,
      startFrame: totalFrames,
      globalIndex: i
    });
    totalFrames += frames;
  }

  // 2. Timeline id (unchanged formula): identical timelines reuse an existing
  //    finished final.mp4; any change maps to a fresh final location.
  const timeline = createStringHasher();
  timeline.feed('recap-segmented-v2');
  timeline.feedNumber(fps);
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

  // 3. Fixed-size groups of consecutive scenes, each with its own content key.
  const chunks: RenderChunkPlan[] = [];
  for (let start = 0; start < scenePlans.length; start += RENDER_CHUNK_SCENES) {
    const slice = scenePlans.slice(start, start + RENDER_CHUNK_SCENES);
    const nextScene = scenePlans[start + slice.length];
    let frames = 0;
    let durationSec = 0;
    for (const sp of slice) {
      frames += sp.frames;
      durationSec += sp.durationSec;
    }
    chunks.push({
      index: chunks.length,
      scenes: slice,
      startScene: start,
      startFrame: slice[0].startFrame,
      frames,
      durationSec,
      key: chunkKeyFor({ fps, width, height, settings, scenes: slice, nextScene })
    });
  }

  return {
    projectId,
    fps,
    width,
    height,
    settings,
    scenePlans,
    chunks,
    totalFrames,
    timelineHash,
    renderId,
    fileNameBase: safeFileStem(
      [project.seriesTitle, project.chapterTitle].filter(Boolean).join('_') || projectId
    )
  };
}

interface EncoderConfigChoice {
  codec: string;
  preferHardware: boolean;
  /** Explicit WebCodecs hardwareAcceleration hint when one was probed. */
  hardwareAcceleration?: 'prefer-hardware' | 'prefer-software';
  /** Short label for diagnostics ("hw" | "sw" | "auto"). */
  label?: string;
  /** Software H.264 config to retry with if the hardware encoder stalls. */
  fallback?: EncoderConfigChoice;
}

async function chooseEncoderConfig(plan: RenderPlan): Promise<EncoderConfigChoice> {
  const VideoEncoderCtor = (window as any).VideoEncoder;
  const VideoFrameCtor = (window as any).VideoFrame;
  if (typeof VideoEncoderCtor === 'undefined' || typeof VideoFrameCtor === 'undefined') {
    throw new Error(
      'This browser is missing WebCodecs, which the low-memory 1080p renderer needs. Open the Studio in Chrome or Edge and try again.'
    );
  }
  const codecCandidates = ['avc1.640028', 'avc1.4d0028', 'avc1.42e028'];
  const probeFor = async (
    mode: 'prefer-hardware' | 'prefer-software' | 'default'
  ): Promise<EncoderConfigChoice | null> => {
    for (const codec of codecCandidates) {
      try {
        const probe: any = {
          codec,
          width: plan.width,
          height: plan.height,
          bitrate: RENDER_VIDEO_BITRATE,
          framerate: plan.fps
        };
        if (mode !== 'default') probe.hardwareAcceleration = mode;
        const support = await VideoEncoderCtor.isConfigSupported(probe);
        if (support?.supported) {
          if (mode === 'default') return { codec, preferHardware: false, label: 'auto' };
          return {
            codec,
            preferHardware: mode === 'prefer-hardware',
            hardwareAcceleration: mode,
            label: mode === 'prefer-hardware' ? 'hw' : 'sw'
          };
        }
      } catch {
        // try the next profile
      }
    }
    return null;
  };
  // Prefer the browser's default ("auto") H.264 configuration when supported:
  // on this machine it is the fastest path (measured ~38 fps vs ~27 fps with an
  // explicit prefer-hardware hint for 1080p, same 12 Mbps H.264 output). Keep a
  // probed software config as fallback: if the default/hardware encoder ever
  // wedges or crawls (hidden tab, GPU reset), the chunk retries on software.
  const autoCfg = await probeFor('default');
  const hw = await probeFor('prefer-hardware');
  const sw = await probeFor('prefer-software');
  if (autoCfg) return { ...autoCfg, fallback: sw || hw || undefined };
  if (hw) return { ...hw, fallback: sw || undefined };
  if (sw) return sw;
  throw new Error(
    'This browser cannot encode H.264 1080p with WebCodecs. Update Chrome/Edge (or enable hardware acceleration) and try again.'
  );
}

interface EncodeWorker {
  id: number;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  imageCache: Map<string, HTMLImageElement>;
  ensureImage: (url: string) => Promise<HTMLImageElement>;
  /** Warm the image cache ahead of the render loop without blocking it. */
  prefetchImage: (url: string) => void;
  yieldNow: () => Promise<void>;
  onFrame: (localFrame: number) => void;
  /** Timestamp (ms) of the last encoded frame; used to detect a stalled encoder. */
  lastFrameAt: number;
  readonly abortError: any;
}

function createEncodeWorker(
  width: number,
  height: number,
  id: number,
  getAbortError: () => any,
  onFrame: (localFrame: number) => void
): EncodeWorker {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  const context = c.getContext('2d', { alpha: false });
  if (!context) throw new Error('Could not create Canvas rendering context');
  const MAX_CACHED_IMAGES = 8; // ~8 decoded panels at most (~40–80 MB per worker)
  const cache = new Map<string, HTMLImageElement>();
  // In-flight loads are shared so prefetching a panel never duplicates the
  // fetch/decode when the render loop reaches that scene.
  const inflight = new Map<string, Promise<HTMLImageElement>>();
  const ensure = (url: string): Promise<HTMLImageElement> => {
    if (!url) return Promise.reject(new Error('A scene is missing its panel artwork.'));
    const hit = cache.get(url);
    if (hit) {
      cache.delete(url);
      cache.set(url, hit);
      return Promise.resolve(hit);
    }
    const pending = inflight.get(url);
    if (pending) return pending;
    // Bounded fetch + decode: an image request that never completes used to
    // hang the whole chunk render silently. Fetch with a timeout, decode with
    // a timeout, retry once, then fail loudly so the caller retries the chunk.
    const load = (async (): Promise<HTMLImageElement> => {
      let lastErr: any = null;
      let img: HTMLImageElement | null = null;
      for (let attempt = 0; attempt < 2 && !img; attempt++) {
        try {
          const res = await fetchWithTimeout(url, {}, 25_000, 'Panel image load');
          if (!res.ok) throw new Error(`Panel image HTTP ${res.status}`);
          const blob = await res.blob();
          const bitmap = await withTimeout(
            createImageBitmap(blob),
            20_000,
            'Panel image decode timed out'
          );
          // ImageBitmap is a valid CanvasImageSource with width/height; the
          // renderer only ever calls drawImage + (naturalWidth || width).
          img = bitmap as unknown as HTMLImageElement;
        } catch (err: any) {
          lastErr = err;
          if (attempt === 0) await sleep(400);
        }
      }
      if (!img) throw lastErr || new Error('Could not load panel image.');
      while (cache.size >= MAX_CACHED_IMAGES) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      cache.set(url, img);
      return img;
    })();
    inflight.set(url, load);
    load.then(
      () => inflight.delete(url),
      () => inflight.delete(url)
    );
    return load;
  };
  const prefetchImage = (url: string) => {
    if (!url || cache.has(url) || inflight.has(url)) return;
    // Warm the next scenes' artwork while the current scene encodes so a scene
    // boundary does not stall the encoder for 1-3 seconds per panel.
    ensure(url).catch(() => {});
  };
  let self: EncodeWorker;
  const worker: EncodeWorker = {
    id,
    canvas: c,
    ctx: context,
    imageCache: cache,
    ensureImage: ensure,
    prefetchImage,
    yieldNow: createUnthrottledYield(),
    onFrame: (n: number) => {
      if (self) self.lastFrameAt = Date.now();
      onFrame(n);
    },
    lastFrameAt: Date.now(),
    get abortError() {
      return getAbortError();
    }
  };
  self = worker;
  return worker;
}

const rise = (v: number) => Math.min(1, Math.max(0, v));

interface EncodeHooks {
  /** Called roughly once per second of encoded video. */
  onSecond?: (globalSceneIndex: number) => void;
}

/** Encode ONE content-keyed chunk (video only) and return its MP4 bytes. */
async function encodeChunkVideo(
  plan: RenderPlan,
  chunk: RenderChunkPlan,
  cfg: EncoderConfigChoice,
  worker: EncodeWorker,
  hooks?: EncodeHooks
): Promise<Blob> {
  const { canvas, ctx, ensureImage, prefetchImage, yieldNow } = worker;
  const VideoEncoderCtor = (window as any).VideoEncoder;
  const VideoFrameCtor = (window as any).VideoFrame;
  const fps = plan.fps;
  const muxer: any = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width: plan.width, height: plan.height, frameRate: fps },
    fastStart: 'in-memory',
    firstTimestampBehavior: 'strict'
  });

  let encoderFailure: any = null;
  // Event-driven backpressure: the draw loop waits for the encoder's own
  // output callback instead of polling with setTimeout.
  let drainWaiters: Array<() => void> = [];
  const wakeEncoder = () => {
    if (drainWaiters.length === 0) return;
    const waiters = drainWaiters;
    drainWaiters = [];
    for (const wake of waiters) wake();
  };
  const encodeInitAt = Date.now();
  let outputCount = 0;
  let lastOutputAt = encodeInitAt;
  const encoder = new VideoEncoderCtor({
    output: (encodedChunk: any, meta: any) => {
      outputCount++;
      const now = Date.now();
      // Log slow outputs individually; fast outputs are summarized in the
      // periodic 'frame' breadcrumb so we never flood the log at 50 fps.
      if (outputCount <= 3 || now - lastOutputAt > 1000) {
        renderDebug('output', {
          chunk: chunk.index,
          outputs: outputCount,
          sinceLastMs: now - lastOutputAt,
          q: encoder.encodeQueueSize,
          elapsedMs: now - encodeInitAt
        });
      }
      lastOutputAt = now;
      try {
        muxer.addVideoChunk(encodedChunk, meta);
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
  // WebCodecs fires 'dequeue' whenever the encode queue shrinks — the natural
  // event to drive backpressure waits (output callbacks already wake too).
  let dequeueCount = 0;
  try {
    (encoder as any).addEventListener?.('dequeue', () => {
      dequeueCount++;
      wakeEncoder();
    });
  } catch {
    // older implementations: output callback still wakes the waiter
  }
  const encoderConfig: any = {
    codec: cfg.codec,
    width: plan.width,
    height: plan.height,
    bitrate: RENDER_VIDEO_BITRATE,
    framerate: fps
  };
  if (cfg.hardwareAcceleration) encoderConfig.hardwareAcceleration = cfg.hardwareAcceleration;
  encoder.configure(encoderConfig);

  const frameDurationMicros = Math.round(1_000_000 / fps);
  const keyEvery = Math.max(1, fps * 2);
  // Cooperative scheduling: yield every few frames so UI events, blanking
  // panels and TTS commits keep running while a chunk encodes in the background.
  const yieldEvery = Math.max(1, Math.min(3, fps));
  let localFrame = 0;
  const encodeStartedAt = Date.now();
  worker.lastFrameAt = encodeStartedAt;
  let lastDebugAt = encodeStartedAt;
  // Per-section time accounting (ms) since the last breadcrumb. This separates
  // "the encoder is slow" from "the main thread is starved by prep work".
  let accImage = 0;
  let accDraw = 0;
  let accEncode = 0;
  let accWait = 0;
  let accYield = 0;
  let accFrames = 0;
  let slowChecked = false;
  // An attempt that cannot even average 2 fps for 20s is useless (a full chunk
  // would take hours): abort it so the caller retries with the other encoder.
  const checkTooSlow = () => {
    if (slowChecked) return;
    const elapsed = Date.now() - encodeStartedAt;
    if (elapsed < 20_000) return;
    slowChecked = true;
    const rate = localFrame / (elapsed / 1000);
    if (rate < 2) {
      renderDebug('chunk:too-slow', {
        chunk: chunk.index,
        localFrame,
        elapsedMs: elapsed,
        enc: cfg.label || cfg.codec,
        rateFps: rate.toFixed(2),
        canFallback: !!cfg.fallback
      });
      // Only abort when there is another encoder to switch to. If this already
      // is the last-resort encoder, keep going (slow is better than never).
      if (cfg.fallback) {
        throw new Error(
          `Encoder too slow (${rate.toFixed(2)} fps with ${cfg.label || cfg.codec} H.264) — switching encoder`
        );
      }
    }
  };
  renderDebug('chunk:encode-start', {
    chunk: chunk.index,
    key: chunk.key,
    scenes: chunk.scenes.length,
    frames: chunk.frames,
    enc: cfg.label || cfg.codec,
    hw: cfg.preferHardware
  });

  try {
    for (let sceneIdx = 0; sceneIdx < chunk.scenes.length; sceneIdx++) {
      const sp = chunk.scenes[sceneIdx];
      const scene = sp.scene;
      const nextScene = plan.scenePlans[sp.globalIndex + 1]?.scene;
      // Start loading the following scenes' panels in the background while
      // this scene renders (the cache + inflight map keep it to one load each).
      for (let ahead = 2; ahead <= 3; ahead++) {
        const aheadScene = plan.scenePlans[sp.globalIndex + ahead]?.scene;
        if (aheadScene?.imageUrl) prefetchImage(aheadScene.imageUrl);
      }

      const imgStart = performance.now();
      await ensureImage(scene.imageUrl);
      if (nextScene) await ensureImage(nextScene.imageUrl);
      accImage += performance.now() - imgStart;

      const sceneDur = sp.durationSec;
      // `auto` resolves to a beat-appropriate transition at draw time, so the
      // window length follows the resolved move (e.g. 0.4s whip, 0.8s dip).
      const transitionWindow = transitionDurationFor(resolveSceneTransition(scene, 0), sceneDur);
      const frames = sp.frames;

      for (let k = 0; k < frames; k++) {
        if (worker.abortError) throw worker.abortError;
        // Stall guard: a healthy chunk renders a frame every few milliseconds
        // even while prep is busy. No frame for 90s means the encoder/GPU is
        // wedged — fail this attempt so the caller restarts the chunk instead
        // of sitting at "rendering" forever.
        if (Date.now() - worker.lastFrameAt > 90_000) {
          throw new Error(
            `Encoder stalled (no frame for ${Math.round((Date.now() - worker.lastFrameAt) / 1000)}s)`
          );
        }
        const sceneTime = k / fps;
        const timeLeft = sceneDur - sceneTime;
        const transitionProgress =
          transitionWindow > 0 && nextScene && timeLeft <= transitionWindow
            ? rise((transitionWindow - timeLeft) / transitionWindow)
            : 0;

        const drawStart = performance.now();
        drawRecapFrame(ctx, {
          scene,
          nextScene,
          sceneTime,
          transitionProgress,
          projectSettings: plan.settings,
          canvasWidth: plan.width,
          canvasHeight: plan.height,
          imagesCache: worker.imageCache
        });
        accDraw += performance.now() - drawStart;

        const encStart = performance.now();
        const videoFrame = new VideoFrameCtor(canvas, {
          timestamp: Math.round(localFrame * frameDurationMicros),
          duration: frameDurationMicros,
          alpha: 'discard'
        });
        encoder.encode(videoFrame, { keyFrame: localFrame % keyEvery === 0 });
        videoFrame.close();
        accEncode += performance.now() - encStart;
        localFrame++;
        accFrames++;
        worker.onFrame(localFrame);

        if (!encoderFailure && encoder.encodeQueueSize >= ENCODE_QUEUE_HIGH_WATER) {
          const waitStart = Date.now();
          renderDebug('queue:wait', {
            chunk: chunk.index,
            localFrame,
            q: encoder.encodeQueueSize,
            outputs: outputCount,
            dequeues: dequeueCount
          });
          // The predicate is RE-CHECKED after every wake: a spurious 'dequeue'
          // or a single output must not let the loop keep pushing frames, or
          // the queue snowballs (100+ queued 1080p frames = ~1 GB of GPU
          // memory and ever-growing latency).
          while (!encoderFailure && encoder.encodeQueueSize >= ENCODE_QUEUE_HIGH_WATER) {
            const reason = await new Promise<string>((resolve) => {
              let timer: any = null;
              let settled = false;
              const done = (why: string) => {
                if (settled) return;
                settled = true;
                if (timer !== null) {
                  clearTimeout(timer);
                  timer = null;
                }
                resolve(why);
              };
              drainWaiters.push(() => done('wake'));
              // Output / dequeue events normally wake this within milliseconds.
              // If the queue has not drained at all for 15s (wedged hardware
              // encoder or starved GPU process), fail this attempt so the
              // caller retries with a fresh encoder — and software H.264 as
              // fallback — instead of waiting forever. A hidden tab may
              // throttle this timer to ~1/min, which still bounds the stall.
              timer = setTimeout(() => {
                if (encoderFailure) return done('error');
                if (encoder.encodeQueueSize >= ENCODE_QUEUE_HIGH_WATER) {
                  encoderFailure = new Error('Encoder queue stalled (no output for 15s)');
                  return done('watchdog');
                }
                done('timeout');
              }, 15_000);
            });
            if (reason === 'watchdog') {
              renderDebug('queue:watchdog', {
                chunk: chunk.index,
                localFrame,
                q: encoder.encodeQueueSize
              });
            }
          }
          accWait += Date.now() - waitStart;
          renderDebug('queue:resume', {
            chunk: chunk.index,
            localFrame,
            waitedMs: Date.now() - waitStart,
            q: encoder.encodeQueueSize,
            outputs: outputCount,
            dequeues: dequeueCount
          });
        }
        if (encoderFailure) throw encoderFailure;

        // Periodic breadcrumb (~every 2s) so a stall can be diagnosed from
        // scratch/render_debug.log: how fast frames advance, queue depth,
        // elapsed time, where the main thread spent it, and tab visibility.
        if (Date.now() - lastDebugAt >= 2000) {
          const n = Math.max(1, accFrames);
          renderDebug('frame', {
            chunk: chunk.index,
            localFrame,
            chunkFrames: chunk.frames,
            q: encoder.encodeQueueSize,
            outputs: outputCount,
            dequeues: dequeueCount,
            elapsedMs: Date.now() - encodeStartedAt,
            globalScene: sp.globalIndex,
            avgMs: {
              img: +(accImage / n).toFixed(1),
              draw: +(accDraw / n).toFixed(1),
              enc: +(accEncode / n).toFixed(1),
              wait: +(accWait / n).toFixed(1),
              yield: +(accYield / n).toFixed(1)
            },
            framesSinceLog: accFrames
          });
          lastDebugAt = Date.now();
          accImage = accDraw = accEncode = accWait = accYield = 0;
          accFrames = 0;
          checkTooSlow();
        }

        const isSecond = localFrame % fps === 0;
        if (isSecond) hooks?.onSecond?.(sp.globalIndex);
        if (isSecond || localFrame % yieldEvery === 0) {
          const yStart = performance.now();
          await yieldNow();
          accYield += performance.now() - yStart;
        }
      }
    }
    checkTooSlow();

    renderDebug('chunk:flush-start', {
      chunk: chunk.index,
      localFrame,
      q: encoder.encodeQueueSize,
      elapsedMs: Date.now() - encodeStartedAt
    });
    await withTimeout(encoder.flush(), 60_000, 'Encoder flush timed out');
    if (encoderFailure) throw encoderFailure;
    renderDebug('chunk:flush-done', {
      chunk: chunk.index,
      localFrame,
      elapsedMs: Date.now() - encodeStartedAt
    });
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
  if (!buffer || buffer.byteLength === 0) throw new Error('Render chunk produced no video data.');
  return new Blob([buffer], { type: 'video/mp4' });
}

interface ServerChunkInfo {
  key?: string;
  bytes?: number;
  durationSec?: number;
  scenes?: number;
}

interface ServerRenderStatus {
  final: { url: string; bytes: number; durationSec: number; parts: number } | null;
  chunks: Record<string, ServerChunkInfo>;
}

async function fetchRenderStatus(plan: RenderPlan, keys: string[]): Promise<ServerRenderStatus> {
  const res = await fetchWithTimeout(
    '/api/render/status',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: plan.projectId, renderId: plan.renderId, keys })
    },
    20_000,
    'Render status check'
  );
  const data = await res.json().catch(() => ({} as any));
  if (!res.ok) {
    throw new Error(data?.error || `Could not read render status (HTTP ${res.status}).`);
  }
  return {
    final: data.final && typeof data.final === 'object' ? data.final : null,
    chunks: data.chunks && typeof data.chunks === 'object' ? data.chunks : {}
  };
}

/** Mutable encoder choice so a hardware→software fallback sticks across chunks. */
interface EncoderConfigHolder {
  current: EncoderConfigChoice;
  /** Original fastest config, re-probed after a temporary fallback (see saveChunk). */
  primary?: EncoderConfigChoice;
  /** When the encoder last fell back, for the re-probe interval. */
  switchedAt?: number;
}

function createRenderSession(plan: RenderPlan, cfgOrHolder: EncoderConfigChoice | EncoderConfigHolder) {
  const holder: EncoderConfigHolder | null =
    'current' in cfgOrHolder ? cfgOrHolder : { current: cfgOrHolder };
  const { projectId, renderId, fps, width, height } = plan;
  const inlineAudioByScene = new Map<string, { url: string; value: string | undefined }>();
  const manifestAudioUrl = async (scene: RecapScene): Promise<string | undefined> => {
    const key = String(scene.id || '');
    const url = String(scene.audioUrl || '').trim();
    const cached = inlineAudioByScene.get(key);
    if (cached && cached.url === url) return cached.value;
    let value: string | undefined = url || undefined;
    if (url.startsWith('blob:')) {
      // Server-side ffmpeg cannot read a tab-local blob URL: send those bytes
      // inline (usually only older projects that have not persisted clips).
      const res = await fetchWithTimeout(url, {}, 30_000, 'Narration audio read');
      if (!res.ok) throw new Error(`Could not read narration audio for scene "${scene.id}".`);
      const blob = await res.blob();
      value = await new Promise<string>((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result || ''));
        fr.onerror = () => reject(fr.error || new Error('Could not read narration blob.'));
        fr.readAsDataURL(blob);
      });
    }
    inlineAudioByScene.set(key, { url, value });
    return value;
  };

  // Every server call is time-bounded: a request that hangs must surface as an
  // error the loop can retry, never freeze the render silently.
  const postJson = async (url: string, body: unknown, timeoutMs = 30_000, label = 'Render request') => {
    const res = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      },
      timeoutMs,
      label
    );
    const data = await res.json().catch(() => ({} as any));
    return { ok: res.ok, status: res.status, data };
  };

  const uploadChunk = async (uploadUrl: string, blob: Blob): Promise<void> => {
    const res = await fetchWithTimeout(
      uploadUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'video/mp4' },
        body: blob
      },
      300_000,
      'Chunk upload'
    );
    const data = await res.json().catch(() => ({} as any));
    if (!res.ok) throw new Error(data?.error || `Could not save render chunk (HTTP ${res.status}).`);
  };

  /**
   * Prepare, encode and upload ONE content-keyed chunk.
   * Returns false when the server already had this exact chunk (skipped).
   */
  const saveChunk = async (
    chunk: RenderChunkPlan,
    worker: EncodeWorker,
    hooks?: EncodeHooks & { onEncoding?: () => void; onUploading?: () => void }
  ): Promise<boolean> => {
    if (worker.abortError) throw worker.abortError;
    const manifestScenes: Array<{ audioUrl?: string; durationSec: number }> = [];
    for (const sp of chunk.scenes) {
      manifestScenes.push({
        audioUrl: await manifestAudioUrl(sp.scene),
        durationSec: sp.durationSec
      });
    }
    const manifest = {
      fps,
      width,
      height,
      durationSec: chunk.durationSec,
      scenes: manifestScenes
    };
    const prepareBody = { projectId, key: chunk.key, manifest };
    const prepareOnce = () => postJson('/api/render/chunk/prepare', prepareBody);

    if (worker.abortError) throw worker.abortError;
    const prepared = await prepareOnce();
    if (!prepared.ok) {
      throw new Error(prepared.data?.error || `Could not prepare render chunk ${chunk.index + 1} (HTTP ${prepared.status}).`);
    }
    if (prepared.data?.skip) {
      renderDebug('chunk:skip', { chunk: chunk.index, key: chunk.key });
      return false;
    }
    const uploadUrl = String(prepared.data?.uploadUrl || '');
    if (!uploadUrl) throw new Error(`Server did not return an upload URL for render chunk ${chunk.index + 1}.`);
    let activeCfg = holder.current;
    // A fallback may have been triggered by a temporary condition (tab hidden /
    // screen locked overnight). Once the tab is visible again, probe the
    // original fastest encoder again at most every 10 minutes; if it is still
    // slow/broken the retry below falls straight back to the reliable config.
    if (holder.primary && holder.current !== holder.primary) {
      const visible = typeof document !== 'undefined' && document.visibilityState === 'visible';
      const sinceSwitch = Date.now() - (holder.switchedAt ?? 0);
      if (visible && sinceSwitch > 10 * 60_000) {
        renderDebug('chunk:encoder-reprobe', {
          chunk: chunk.index,
          from: holder.current.label || holder.current.codec,
          to: holder.primary.label || holder.primary.codec
        });
        activeCfg = holder.primary;
        holder.current = holder.primary;
      }
    }
    renderDebug('chunk:prepared', { chunk: chunk.index, key: chunk.key, enc: activeCfg.label || activeCfg.codec });

    hooks?.onEncoding?.();

    // Encode with one retry: a transient encoder hiccup restarts only this
    // chunk. If the hardware encoder was the one stalling (or crawling), the
    // retry switches to the software H.264 config (slower but reliable) and
    // that choice sticks for the following chunks via the holder.
    let blob: Blob | null = null;
    let lastEncodeError: any = null;
    for (let attempt = 0; attempt < 2 && !blob; attempt++) {
      try {
        blob = await encodeChunkVideo(plan, chunk, activeCfg, worker, hooks);
      } catch (err: any) {
        lastEncodeError = err;
        if (worker.abortError) throw err;
        renderDebug('chunk:encode-retry', {
          chunk: chunk.index,
          attempt,
          enc: activeCfg.label || activeCfg.codec,
          error: String(err?.message || err)
        });
        if (attempt === 0) {
          console.warn(`[Render] Chunk ${chunk.index + 1} encode retry:`, err?.message || err);
          if (activeCfg.fallback) {
            console.warn('[Render] Switching to fallback H.264 encoder for retry and later chunks.');
            activeCfg = activeCfg.fallback;
            holder.current = activeCfg;
            holder.switchedAt = Date.now();
          }
          worker.onFrame(0);
          await sleep(600);
        }
      }
    }
    if (!blob) {
      throw new Error(`Chunk ${chunk.index + 1} could not be encoded: ${lastEncodeError?.message || lastEncodeError}`);
    }
    if (worker.abortError) throw worker.abortError;

    hooks?.onUploading?.();

    let uploaded = false;
    let lastUploadError: any = null;
    for (let attempt = 0; attempt < 2 && !uploaded; attempt++) {
      try {
        if (attempt === 0) {
          await uploadChunk(uploadUrl, blob);
        } else {
          // Re-prepare: the first upload may have left a partial raw file.
          const retryPrepare = await prepareOnce();
          if (retryPrepare.ok && retryPrepare.data?.skip) {
            uploaded = true;
          } else if (retryPrepare.ok && retryPrepare.data?.uploadUrl) {
            await uploadChunk(String(retryPrepare.data.uploadUrl), blob);
            uploaded = true;
          } else {
            throw new Error(retryPrepare.data?.error || `HTTP ${retryPrepare.status}`);
          }
        }
        uploaded = true;
      } catch (err: any) {
        lastUploadError = err;
        if (attempt === 0) {
          console.warn(`[Render] Chunk ${chunk.index + 1} upload retry:`, err?.message || err);
          await sleep(1500);
        }
      }
    }
    if (!uploaded) {
      throw new Error(`Chunk ${chunk.index + 1} could not be saved: ${lastUploadError?.message || lastUploadError}`);
    }
    renderDebug('chunk:uploaded', {
      chunk: chunk.index,
      key: chunk.key,
      bytes: blob.size,
      enc: activeCfg.label || activeCfg.codec
    });
    return true;
  };

  const finalize = async (): Promise<ExportRenderRef> => {
    // Concatenating a 7h+ final can take many minutes on the server: no short
    // client timeout here (45 min ceiling only so a dead connection can't hang
    // the export UI forever).
    const res = await postJson(
      '/api/render/finalize',
      {
        projectId,
        renderId,
        keys: plan.chunks.map((c) => c.key)
      },
      45 * 60_000,
      'Final video join'
    );
    if (!res.ok) {
      throw new Error(res.data?.error || `Could not join the render chunks (HTTP ${res.status}).`);
    }
    return {
      url: String(res.data.url || `/api/render/final?projectId=${encodeURIComponent(projectId)}&renderId=${encodeURIComponent(renderId)}`),
      renderId,
      bytes: Number(res.data.bytes) || 0,
      durationSec: Number(res.data.durationSec) || plan.totalFrames / fps,
      parts: Number(res.data.parts) || plan.chunks.length,
      fileName: `${plan.fileNameBase}_1080p_recap.mp4`
    };
  };

  return { plan, saveChunk, finalize };
}

/**
 * Low-memory 1080p exporter (content-keyed chunks).
 *
 * Encodes VIDEO ONLY in short scene-aligned chunks with WebCodecs + mp4-muxer
 * (freeing every chunk as soon as it is uploaded), uploads each chunk to the
 * Studio server, where ffmpeg muxes that chunk's narration audio and finally
 * joins all chunks losslessly. Peak tab memory is one ~2 minute chunk (~200 MB).
 *
 * Progress is resumable at chunk granularity: chunks are stored on the server
 * under content hashes of their own scenes/settings, so refreshing the tab,
 * restarting the server, or continuing after an interruption skips every chunk
 * that is already rendered — including chunks rendered in the background while
 * blanking / TTS were still running (see renderReadyChunks).
 */
/**
 * Single-flight guard for a full export. Two exports running at once in the
 * same tab (e.g. Step 5 unmounted and mounted again while the first render is
 * still running) used to double the number of encoders, duplicate chunks and
 * starve the CPU — every encoder then crawled and fell back to software.
 * A second caller now joins the already-running export and receives the same
 * progress and final result.
 */
let activeExportRun: Promise<ExportRenderRef> | null = null;
const exportProgressListeners = new Set<(progress: ExportProgress) => void>();
const EXPORT_LOCK_NAME = 'recap-export-1080p';

/** True while this tab already has a 1080p export in progress. */
export function isExportRunning(): boolean {
  return activeExportRun !== null;
}

function runWithExportLock(fn: () => Promise<ExportRenderRef>): Promise<ExportRenderRef> {
  // Web Locks also serialise exports across tabs/windows of the same origin:
  // a second tab waits instead of rendering the same chunks in parallel, and
  // takes over automatically if the rendering tab is closed/refreshed.
  const locks = typeof navigator !== 'undefined' ? (navigator as any).locks : null;
  if (locks && typeof locks.request === 'function') {
    try {
      return locks.request(EXPORT_LOCK_NAME, { mode: 'exclusive' }, () => fn()) as Promise<ExportRenderRef>;
    } catch {
      // fall through to the unlocked path
    }
  }
  return fn();
}

export async function export1080pVideo(
  project: RecapProject,
  fps = 30,
  onProgress?: (progress: ExportProgress) => void
): Promise<ExportRenderRef> {
  if (onProgress) exportProgressListeners.add(onProgress);
  try {
    let run = activeExportRun;
    if (!run) {
      run = runWithExportLock(() => runExport1080pVideo(project, fps)).finally(() => {
        if (activeExportRun === run) activeExportRun = null;
      });
      activeExportRun = run;
    } else {
      renderDebug('export:shared-run', {});
    }
    return await run;
  } finally {
    if (onProgress) exportProgressListeners.delete(onProgress);
  }
}

async function runExport1080pVideo(project: RecapProject, fps = 30): Promise<ExportRenderRef> {
  const plan = buildRenderPlan(project, fps);
  const { chunks, scenePlans, totalFrames, fps: safeFps, renderId } = plan;
  const totalChunks = chunks.length;
  const fileName = `${plan.fileNameBase}_1080p_recap.mp4`;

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
    const payload: ExportProgress = {
      currentFrame: Math.min(totalFrames, Math.max(0, Math.round(framesDone))),
      totalFrames,
      percent,
      currentSceneIndex: sceneIndex,
      status
    };
    for (const listener of exportProgressListeners) {
      try {
        listener(payload);
      } catch {
        // a listener must never break the render
      }
    }
  };

  const cfg = await chooseEncoderConfig(plan);

  // Resume: reuse finished chunks / a finished final from an earlier attempt.
  report(0, 0, 'Checking for an unfinished render to resume...');
  const serverStatus = await fetchRenderStatus(plan, chunks.map((c) => c.key));
  if (serverStatus.final) {
    report(totalFrames, scenePlans.length - 1, '1080p MP4 is ready (resumed finished render).', 100);
    return {
      url: serverStatus.final.url,
      renderId,
      bytes: Number(serverStatus.final.bytes) || 0,
      durationSec: Number(serverStatus.final.durationSec) || totalFrames / safeFps,
      parts: Number(serverStatus.final.parts) || totalChunks,
      fileName
    };
  }

  const finishedKeys = new Set<string>();
  for (const key of Object.keys(serverStatus.chunks)) finishedKeys.add(key);
  const pendingChunks = chunks.filter((c) => !finishedKeys.has(c.key));
  const resumedChunkCount = totalChunks - pendingChunks.length;
  let framesCommitted = 0;
  for (const chunk of chunks) {
    if (finishedKeys.has(chunk.key)) framesCommitted += chunk.frames;
  }

  if (resumedChunkCount > 0) {
    const lastResumed = [...chunks].reverse().find((c) => finishedKeys.has(c.key));
    report(
      framesCommitted,
      lastResumed ? lastResumed.startScene + lastResumed.scenes.length - 1 : 0,
      `Resumed: ${resumedChunkCount}/${totalChunks} chunks already rendered (${Math.round((framesCommitted / totalFrames) * 100)}%)`
    );
  }

  // Shared encoder holder for the whole export: remembers the primary fastest
  // config so a temporary fallback can be retried once the tab is visible.
  const encoderHolder: EncoderConfigHolder = { current: cfg, primary: cfg };
  if (pendingChunks.length > 0) {
    const session = createRenderSession(plan, encoderHolder);
    let abortError: any = null;
    let nextPending = 0;
    const inFlightByWorker = new Map<number, number>();
    const inflightFrames = () => {
      let sum = 0;
      for (const n of inFlightByWorker.values()) sum += n;
      return sum;
    };

    // Up to RENDER_CONCURRENCY chunks encode at the same time (a single WebCodecs
    // session does not saturate the GPU's H.264 encoder, and while one chunk is
    // uploading/muxing the other keeps encoding). Chunks are claimed in
    // ascending order and each is committed on the server the moment its upload
    // completes, so a refresh/crash only loses the chunk that was in flight.
    const runWorker = async (workerId: number): Promise<void> => {
      const worker = createEncodeWorker(plan.width, plan.height, workerId, () => abortError, (n) =>
        inFlightByWorker.set(workerId, n)
      );
      try {
        while (!abortError) {
          const pendingIdx = nextPending++;
          if (pendingIdx >= pendingChunks.length) break;
          const chunk = pendingChunks[pendingIdx];
          try {
            await session.saveChunk(chunk, worker, {
              onEncoding: () =>
                report(
                  framesCommitted + inflightFrames(),
                  chunk.startScene,
                  `Rendering chunk ${chunk.index + 1}/${totalChunks} — starting at scene ${chunk.startScene + 1}/${scenePlans.length}...`
                ),
              onSecond: (globalSceneIndex) =>
                report(
                  framesCommitted + inflightFrames(),
                  globalSceneIndex,
                  `Rendering chunk ${chunk.index + 1}/${totalChunks} — scene ${globalSceneIndex + 1}/${scenePlans.length} (1080p, low-memory)`
                ),
              onUploading: () =>
                report(
                  framesCommitted + inflightFrames(),
                  chunk.startScene + chunk.scenes.length - 1,
                  `Saving chunk ${chunk.index + 1}/${totalChunks} to the Studio server (audio mux + H.264 copy)...`
                )
            });
            inFlightByWorker.delete(workerId);
            framesCommitted += chunk.frames;
            finishedKeys.add(chunk.key);
            // Free this chunk's decoded panels; the next chunk loads its own on demand.
            worker.imageCache.clear();
            report(
              framesCommitted + inflightFrames(),
              chunk.startScene + chunk.scenes.length - 1,
              `Saved chunk ${chunk.index + 1}/${totalChunks} on the server (${Math.round((framesCommitted / totalFrames) * 100)}%)`
            );
          } catch (err: any) {
            if (!abortError) abortError = err;
            throw err;
          }
        }
      } finally {
        inFlightByWorker.delete(workerId);
      }
    };

    const workerCount = Math.max(1, Math.min(RENDER_CONCURRENCY, pendingChunks.length));
    const outcomes = await Promise.allSettled(
      Array.from({ length: workerCount }, (_, i) => runWorker(i))
    );
    const failed = outcomes.find(
      (outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected'
    );
    if (failed) throw failed.reason;
  }

  // Join all chunks losslessly on the server.
  report(totalFrames, scenePlans.length - 1, 'Joining rendered chunks into the final 1080p MP4 (lossless concat)...', 99);
  const sessionForFinalize = createRenderSession(plan, cfg);
  const ref = await sessionForFinalize.finalize();
  report(totalFrames, scenePlans.length - 1, '1080p MP4 ready — stored on the Studio server.', 100);
  return ref;
}

// --- Background incremental rendering during prep ---------------------------

export interface BackgroundRenderProgress {
  /** Chunks already rendered on the server for the current timeline. */
  chunksDone: number;
  totalChunks: number;
  framesDone: number;
  totalFrames: number;
  /** True while a chunk is being encoded/uploaded right now. */
  rendering: boolean;
  /** Human-readable live activity / last retry reason (shown in the banner). */
  status?: string;
}

export interface BackgroundRenderOptions {
  /** Return true to stop (the caller's pipeline stage changed or the tab unmounted). */
  isCancelled?: () => boolean;
  onProgress?: (progress: BackgroundRenderProgress) => void;
  /** How long to idle when no chunk is ready yet. */
  pollMs?: number;
}

/** A scene is final for rendering once its blanked panel and (if narrated) final audio are committed. */
function isScenePreparedForRender(scene: RecapScene | null | undefined): boolean {
  if (!scene || !scene.imageUrl) return false;
  if (!isBubbleBatchDone(scene)) return false;
  if ((scene.narration || '').trim() && !scene.audioUrl) return false;
  return true;
}

/**
 * Measures main-thread responsiveness from a tiny Web Worker (whose own timer
 * is not throttled by a hidden tab): it pings the page every 200 ms and reports
 * the round-trip latency, i.e. how long any task (encoder output callback,
 * React render, blanking step) has to wait behind long synchronous work.
 * Reported as 'main-lag' breadcrumbs in scratch/render_debug.log.
 */
interface StudioActivityMark {
  label: string;
  start: number;
  end: number | null;
}

const studioActivityLog: StudioActivityMark[] = [];
const activeStudioMarks = new Map<string, number>();

/**
 * Diagnostics: bracket a potentially heavy synchronous section so the
 * 'longtask' breadcrumbs can say what the main thread was doing while it was
 * blocked (blanking a panel, persisting, a React render, ...).
 */
export function markStudioActivity(label: string, active: boolean): void {
  if (typeof performance === 'undefined') return;
  const now = performance.now();
  if (active) {
    if (!activeStudioMarks.has(label)) activeStudioMarks.set(label, now);
    return;
  }
  const start = activeStudioMarks.get(label);
  if (start === undefined) return;
  activeStudioMarks.delete(label);
  studioActivityLog.push({ label, start, end: now });
  if (studioActivityLog.length > 400) studioActivityLog.shift();
}

function activityOverlapping(start: number, end: number, now: number): string | null {
  let best: string | null = null;
  let bestOverlap = 0;
  const consider = (label: string, s: number, e: number) => {
    const overlap = Math.min(end, e) - Math.max(start, s);
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      best = label;
    }
  };
  for (const mark of studioActivityLog) consider(mark.label, mark.start, mark.end ?? now);
  for (const [label, s] of activeStudioMarks) consider(label + '*', s, now);
  return best && bestOverlap >= (end - start) * 0.25 ? best : null;
}

function startMainLagProbe(): () => void {
  let ltObserver: PerformanceObserver | null = null;
  try {
    if (typeof PerformanceObserver !== 'undefined') {
      ltObserver = new PerformanceObserver((list) => {
        const now = performance.now();
        for (const entry of list.getEntries()) {
          const dur = (entry as any).duration || 0;
          if (dur < 200) continue;
          const start = entry.startTime;
          renderDebug('longtask', {
            ms: Math.round(dur),
            activity: activityOverlapping(start, start + dur, now),
            name: entry.name
          });
        }
      });
      ltObserver.observe({ entryTypes: ['longtask'] });
    }
  } catch {
    ltObserver = null;
  }
  const stopLongTasks = () => {
    try {
      ltObserver?.disconnect();
    } catch {}
  };
  if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
    return stopLongTasks;
  }
  try {
    const src = `
      let pending = null, maxRtt = 0, sumRtt = 0, n = 0, lastReport = Date.now();
      self.onmessage = (e) => {
        const d = e.data || {};
        if (d.type === 'pong' && pending !== null) {
          const rtt = Date.now() - pending;
          pending = null;
          if (rtt > maxRtt) maxRtt = rtt;
          sumRtt += rtt; n++;
        }
      };
      setInterval(() => {
        const now = Date.now();
        if (pending === null) { pending = now; self.postMessage({ type: 'ping' }); }
        if (now - lastReport >= 2000) {
          self.postMessage({
            type: 'report',
            maxRtt,
            avgRtt: n ? Math.round(sumRtt / n) : 0,
            n,
            stuckMs: pending === null ? 0 : now - pending
          });
          maxRtt = 0; sumRtt = 0; n = 0; lastReport = now;
        }
      }, 200);
    `;
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    const w = new Worker(url);
    w.onmessage = (e) => {
      const d = e.data || {};
      if (d.type === 'ping') w.postMessage({ type: 'pong' });
      else if (d.type === 'report') renderDebug('main-lag', d);
    };
    return () => {
      stopLongTasks();
      try { w.terminate(); } catch {}
      try { URL.revokeObjectURL(url); } catch {}
    };
  } catch {
    return stopLongTasks;
  }
}

/**
 * A chunk is ready when every scene inside it is prepared AND the first scene
 * of the next chunk is prepared too (its panel/camera motion is drawn in this
 * chunk's last transition tail, and its final fields are part of this chunk's
 * content key). The very last chunk has no next scene.
 */
function isChunkReady(plan: RenderPlan, chunk: RenderChunkPlan): boolean {
  for (const sp of chunk.scenes) {
    if (!isScenePreparedForRender(sp.scene)) return false;
  }
  const nextIndex = chunk.startScene + chunk.scenes.length;
  if (nextIndex < plan.scenePlans.length && !isScenePreparedForRender(plan.scenePlans[nextIndex].scene)) {
    return false;
  }
  return true;
}

/**
 * Render content-keyed chunks in the background as soon as their scenes are
 * blanked and voiced, while blanking/TTS are still working through the rest of
 * the timeline. Runs one chunk at a time and cooperatively yields the main
 * thread every few frames, so prep keeps making progress alongside it.
 *
 * Every finished chunk is stored on the server under its content key right
 * away: a refresh (or a cancelled loop) only loses the single chunk that was in
 * flight, and calling this again resumes with the next missing ready chunk.
 * Never finalizes — the normal export does that once all chunks exist.
 */
export async function renderReadyChunks(
  getProject: () => RecapProject,
  fps = 30,
  options: BackgroundRenderOptions = {}
): Promise<void> {
  if (typeof window === 'undefined') return;
  const cancelled = () => !!options.isCancelled?.();
  const pollMs = Math.max(500, Number(options.pollMs) || 2500);

  renderDebug('bg:loop-start', { fps });
  let cfg: EncoderConfigChoice | null = null;
  try {
    cfg = await chooseEncoderConfig(buildRenderPlan(getProject(), fps));
  } catch (err: any) {
    console.warn('[Render] Background chunk rendering unavailable:', err?.message || err);
    renderDebug('bg:unavailable', { error: String(err?.message || err) });
    return;
  }
  renderDebug('bg:encoder-chosen', {
    enc: cfg.label || cfg.codec,
    hw: cfg.preferHardware,
    fallback: cfg.fallback ? cfg.fallback.label || cfg.fallback.codec : null
  });
  // Held across chunks so a hardware→software fallback sticks.
  const encoderHolder: EncoderConfigHolder = { current: cfg };

  const onVisibility = () => renderDebug('visibility', { state: document.visibilityState });
  document.addEventListener('visibilitychange', onVisibility);
  const stopLagProbe = startMainLagProbe();

  const confirmed = new Set<string>();
  let worker: EncodeWorker | null = null;
  let lastSig = '';
  let lastCoreSig = '';
  let lastEmitAt = 0;
  let lastReadySig = '';
  let failCount = 0;
  let liveStatus = '';

  const emit = (plan: RenderPlan, rendering: boolean) => {
    let done = 0;
    let frames = 0;
    for (const c of plan.chunks) {
      if (confirmed.has(c.key)) {
        done++;
        frames += c.frames;
      }
    }
    const sig = `${done}/${plan.chunks.length}/${frames}/${rendering}/${liveStatus}`;
    if (sig === lastSig) return;
    // React state updates in the Studio are expensive (4881-scene timeline),
    // so status-only changes (the per-second "encoding … scene N" text) are
    // throttled to once every 5 s; real progress / start / stop events go out
    // immediately.
    const coreSig = `${done}/${plan.chunks.length}/${frames}/${rendering}`;
    const now = Date.now();
    const coreChanged = coreSig !== lastCoreSig;
    if (!coreChanged && now - lastEmitAt < 5000) return;
    lastSig = sig;
    lastCoreSig = coreSig;
    lastEmitAt = now;
    options.onProgress?.({
      chunksDone: done,
      totalChunks: plan.chunks.length,
      framesDone: frames,
      totalFrames: plan.totalFrames,
      rendering,
      status: liveStatus || undefined
    });
  };

  while (!cancelled()) {
    let plan: RenderPlan;
    try {
      plan = buildRenderPlan(getProject(), fps);
    } catch {
      await sleep(pollMs);
      continue;
    }

    // Keep only confirmations that still belong to the live timeline.
    const planKeys = new Set(plan.chunks.map((c) => c.key));
    for (const k of [...confirmed]) if (!planKeys.has(k)) confirmed.delete(k);

    const ready: RenderChunkPlan[] = [];
    for (const chunk of plan.chunks) {
      if (isChunkReady(plan, chunk)) ready.push(chunk);
    }
    if (ready.length === 0) {
      liveStatus = '';
      emit(plan, false);
      await sleep(pollMs);
      continue;
    }

    // Ask the server which ready chunks already exist only when the set of
    // ready chunks changed (new scenes finished prep, or a refresh reset our
    // in-memory confirmations). While idle this makes zero network requests.
    const readySig = ready.map((c) => c.key).join(',');
    if (readySig !== lastReadySig) {
      try {
        const status = await fetchRenderStatus(plan, ready.map((c) => c.key));
        for (const key of Object.keys(status.chunks)) confirmed.add(key);
        lastReadySig = readySig;
      } catch (err: any) {
        liveStatus = `status check failed, retrying: ${err?.message || err}`;
        emit(plan, false);
        await sleep(Math.max(pollMs, 4000));
        continue;
      }
    }

    const next = ready.find((c) => !confirmed.has(c.key));
    if (!next) {
      liveStatus = '';
      emit(plan, false);
      await sleep(pollMs);
      continue;
    }
    if (cancelled()) break;

    const totalChunks = plan.chunks.length;
    const chunkLabel = `chunk ${next.index + 1}/${totalChunks}`;
    renderDebug('bg:chunk-start', {
      chunk: next.index,
      key: next.key,
      frames: next.frames,
      failCount
    });
    try {
      if (!worker) {
        const abortToken = { aborted: true };
        worker = createEncodeWorker(plan.width, plan.height, 0, () => (cancelled() ? abortToken : null), () => {});
      }
      worker.imageCache.clear();
      liveStatus = `encoding ${chunkLabel} — scenes ${next.startScene + 1}-${next.startScene + next.scenes.length}`;
      emit(plan, true);
      const session = createRenderSession(plan, encoderHolder);
      const rendered = await session.saveChunk(next, worker, {
        onEncoding: () => {
          liveStatus = `encoding ${chunkLabel} — scenes ${next.startScene + 1}-${next.startScene + next.scenes.length}`;
          emit(plan, true);
        },
        onSecond: (globalSceneIndex) => {
          liveStatus = `encoding ${chunkLabel} — scene ${globalSceneIndex + 1}/${plan.scenePlans.length}`;
          emit(plan, true);
        },
        onUploading: () => {
          liveStatus = `saving ${chunkLabel} to the server (audio mux + H.264 copy)`;
          emit(plan, true);
        }
      });
      worker.imageCache.clear();
      if (rendered) {
        confirmed.add(next.key);
      }
      failCount = 0;
      liveStatus = '';
      renderDebug('bg:chunk-done', { chunk: next.index, rendered });
      emit(plan, false);
    } catch (err: any) {
      if (worker) worker.imageCache.clear();
      if (cancelled()) break;
      // Drop the canvas/encoder state and start the next attempt fresh: a
      // wedged hardware encoder or stalled image load should not poison every
      // following chunk.
      worker = null;
      failCount = Math.min(failCount + 1, 5);
      const detail = err?.message || String(err);
      console.warn(
        `[Render] Background ${chunkLabel} failed (attempt ${failCount}, will retry):`,
        detail
      );
      renderDebug('bg:chunk-error', { chunk: next.index, failCount, error: detail });
      liveStatus = `${chunkLabel} failed (${detail}) — retrying`;
      emit(plan, false);
      await sleep(Math.min(60_000, 4000 * Math.pow(2, failCount - 1)));
    }
  }
  document.removeEventListener('visibilitychange', onVisibility);
  stopLagProbe();
  renderDebug('bg:loop-end', {});
}
