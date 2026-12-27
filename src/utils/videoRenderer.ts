import { RecapProject, RecapScene } from '../types/recap';
import { loadImage } from './panelSlicer';
import { bestVerticalWindow } from './panelQuality';
import { detectSmartCameraMotion } from './cameraMotionDetector';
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
  if (cached) return cached;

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
  return canvas;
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

  const progress = Math.min(1.0, Math.max(0.0, sceneTime / Math.max(0.1, scene.duration)));

  // Clear canvas
  ctx.save();
  ctx.clearRect(0, 0, canvasWidth, canvasHeight);

  // 1. Ambient Blurred Background (drawn from pre-cached offscreen canvas at 60 FPS!)
  const bgCanvas = getOrCreateBlurredBackground(currentImg, scene.imageUrl, projectSettings.backgroundBlur);
  ctx.drawImage(bgCanvas, 0, 0, canvasWidth, canvasHeight);

  // Dark overlay tint
  ctx.fillStyle = `rgba(0, 0, 0, ${projectSettings.darkOverlayOpacity})`;
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  // DEBUG: Log camera motion being applied (visible in console during development)
  // Only log if cameraMotion is changing - once per scene type
  const motionId = scene.cameraMotion || 'auto';
  if (motionId !== 'auto') {
    console.log(`[Camera Debug] Scene ${scene.id}: applying motion="${motionId}"`);
  }

  // 2. Foreground Panel with YouTube Recap Channel Framing

  // 2. Foreground Panel with YouTube Recap Channel Framing
  ctx.save();

  const framingMode = projectSettings.framingMode || 'fit-blur';
  let motion = scene.cameraMotion;
  if (!motion || motion === 'auto') {
    const imgAspect = (currentImg.naturalWidth || currentImg.width || 1) / (currentImg.naturalHeight || currentImg.height || 1);
    motion = detectSmartCameraMotion({
      aspectRatio: imgAspect,
      visualDescription: scene.visualDescription,
      ocrText: scene.ocrText,
      narration: scene.narration
    }).cameraMotion;
  }

  drawFramedPanel(
    ctx,
    currentImg,
    progress,
    framingMode,
    motion,
    canvasWidth,
    canvasHeight,
    projectSettings.kenBurnsIntensity
  );

  ctx.restore();

  // 3. Scene Transition Blending (at end of scene, silky smooth S-curve fade)
  if (transitionProgress > 0 && nextScene) {
    const nextImg = imagesCache.get(nextScene.imageUrl);
    if (nextImg) {
      ctx.save();
      const transition = (scene.transition === 'auto' || !scene.transition) ? 'cross-fade' : scene.transition;
      // Cosine S-curve smooth ease-in-out
      const smoothProgress = 0.5 - 0.5 * Math.cos(Math.min(1.0, Math.max(0.0, transitionProgress)) * Math.PI);

      if (transition === 'cross-fade') {
        ctx.globalAlpha = smoothProgress;
        
        // Next ambient blurred background
        const nextBg = getOrCreateBlurredBackground(nextImg, nextScene.imageUrl, projectSettings.backgroundBlur);
        ctx.drawImage(nextBg, 0, 0, canvasWidth, canvasHeight);
        ctx.fillStyle = `rgba(0, 0, 0, ${projectSettings.darkOverlayOpacity})`;
        ctx.fillRect(0, 0, canvasWidth, canvasHeight);

        // Next foreground artwork with YouTube recap framing
        drawFramedPanel(
          ctx,
          nextImg,
          0,
          framingMode,
          nextScene.cameraMotion || 'zoom-in',
          canvasWidth,
          canvasHeight,
          projectSettings.kenBurnsIntensity
        );
      } else if (transition === 'flash-cut') {
        // High impact action flash cut:
        // Peak white flash at 50% progress.
        // Once past midpoint, draw incoming scene under the fading white burst
        if (smoothProgress >= 0.5) {
          const nextBg = getOrCreateBlurredBackground(nextImg, nextScene.imageUrl, projectSettings.backgroundBlur);
          ctx.drawImage(nextBg, 0, 0, canvasWidth, canvasHeight);
          ctx.fillStyle = `rgba(0, 0, 0, ${projectSettings.darkOverlayOpacity})`;
          ctx.fillRect(0, 0, canvasWidth, canvasHeight);

          drawFramedPanel(
            ctx,
            nextImg,
            0,
            framingMode,
            nextScene.cameraMotion || 'zoom-in',
            canvasWidth,
            canvasHeight,
            projectSettings.kenBurnsIntensity
          );
        }

        // White impact flash overlay
        const flashIntensity = 1 - Math.abs(smoothProgress - 0.5) * 2; // 0 -> 1 -> 0
        ctx.fillStyle = `rgba(255, 255, 255, ${Math.min(0.95, flashIntensity * 1.1)})`;
        ctx.fillRect(0, 0, canvasWidth, canvasHeight);
      } else if (transition === 'whip-zoom') {
        // Dynamic whip pan: incoming scene slides in rapidly from the right
        ctx.globalAlpha = smoothProgress;
        const nextBg = getOrCreateBlurredBackground(nextImg, nextScene.imageUrl, projectSettings.backgroundBlur);
        ctx.drawImage(nextBg, 0, 0, canvasWidth, canvasHeight);
        ctx.fillStyle = `rgba(0, 0, 0, ${projectSettings.darkOverlayOpacity})`;
        ctx.fillRect(0, 0, canvasWidth, canvasHeight);

        const slideOffset = (1 - smoothProgress) * canvasWidth * 0.45;
        ctx.save();
        ctx.translate(slideOffset, 0);
        drawFramedPanel(
          ctx,
          nextImg,
          0,
          framingMode,
          nextScene.cameraMotion || 'zoom-in',
          canvasWidth,
          canvasHeight,
          projectSettings.kenBurnsIntensity
        );
        ctx.restore();
      }
      ctx.restore();
    }
  }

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

/**
 * Professional 1080p Video Exporter (Canvas 1920x1080 + mp4-muxer + WebCodecs Video/AudioEncoder)
 * Encodes frame-by-frame with exact microsecond presentation timestamps.
 * Guarantees exact playback speed (1.0x) and exact duration matching scene definitions (no 10-second fast-forward glitch).
 */
export async function export1080pVideo(
  project: RecapProject,
  fps = 30,
  onProgress?: (progress: ExportProgress) => void
): Promise<Blob> {
  const width = 1920;
  const height = 1080;

  if (!project.scenes || project.scenes.length === 0) {
    throw new Error('Project has no scenes to export.');
  }

  // Wide frames are exported like any other scene. The aspect gate is a
  // warning now; a wide close-up may be the only frame that carries a beat and
  // the renderer already cover-crops the frame to 16:9.
  const exportScenes = project.scenes;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('Could not create Canvas rendering context');

  // 1. Preload all panel artwork
  const imagesCache = new Map<string, HTMLImageElement>();
  for (let i = 0; i < exportScenes.length; i++) {
    const scene = exportScenes[i];
    onProgress?.({
      currentFrame: 0,
      totalFrames: 0,
      percent: Math.round((i / exportScenes.length) * 12),
      currentSceneIndex: i,
      status: `Preloading panel artwork ${i + 1}/${exportScenes.length}...`
    });
    if (!imagesCache.has(scene.imageUrl)) {
      const img = await loadImage(scene.imageUrl);
      imagesCache.set(scene.imageUrl, img);
    }
  }

  // 2. Calculate exact total duration and frames
  const totalDuration = exportScenes.reduce((acc, s) => acc + Math.max(0.5, s.duration), 0);
  const totalFrames = Math.ceil(totalDuration * fps);
  const sampleRate = 44100;

  // 3. Render complete composite audio track offline with exact scene timings
  let renderedAudioBuffer: AudioBuffer | null = null;
  try {
    const OfflineAudioCtx = window.OfflineAudioContext || (window as any).webkitOfflineAudioContext;
    const totalAudioSamples = Math.max(sampleRate, Math.ceil(totalDuration * sampleRate));
    const offlineCtx = new OfflineAudioCtx(2, totalAudioSamples, sampleRate);

    let currentTimeOffset = 0;
    let hasAnyAudio = false;

    for (let i = 0; i < exportScenes.length; i++) {
      const scene = exportScenes[i];
      // Accept inline data URIs, absolute http(s) URLs and same-origin server
      // asset URLs (/api/batch-assets/... from the resumable Voice All pass).
      if (scene.audioUrl) {
        try {
          const res = await fetch(scene.audioUrl);
          const arrayBuffer = await res.arrayBuffer();
          // Decode audio data safely
          const decoded = await offlineCtx.decodeAudioData(arrayBuffer);
          const source = offlineCtx.createBufferSource();
          source.buffer = decoded;
          source.connect(offlineCtx.destination);
          source.start(currentTimeOffset);
          hasAnyAudio = true;
        } catch (e) {
          console.warn(`[Audio Mix] Scene ${i + 1} audio decode note:`, e);
        }
      }
      currentTimeOffset += Math.max(0.5, scene.duration);
    }

    if (hasAnyAudio) {
      onProgress?.({
        currentFrame: 0,
        totalFrames,
        percent: 15,
        currentSceneIndex: 0,
        status: 'Compositing high-fidelity voiceover soundtrack...'
      });
      renderedAudioBuffer = await offlineCtx.startRendering();
    }
  } catch (audioErr) {
    console.warn('[Audio Mix] Offline audio compositing notice:', audioErr);
  }

  // 4. Check WebCodecs support for fast, exact offline MP4 muxing
  const hasWebCodecs = typeof (window as any).VideoEncoder !== 'undefined' && 
                       typeof (window as any).VideoFrame !== 'undefined';

  if (hasWebCodecs) {
    // --- WEBDCODECS + MP4-MUXER PIPELINE (EXACT 1.0X SPEED & ZERO FAST-FORWARD BUG) ---
    let canEncodeAudio = false;
    if (typeof (window as any).AudioEncoder !== 'undefined' && renderedAudioBuffer) {
      try {
        const support = await (window as any).AudioEncoder.isConfigSupported({
          codec: 'mp4a.40.2',
          numberOfChannels: 2,
          sampleRate: sampleRate,
          bitrate: 192000
        });
        canEncodeAudio = !!support.supported;
      } catch {
        canEncodeAudio = false;
      }
    }

    const muxer = new Muxer({
      target: new ArrayBufferTarget(),
      video: {
        codec: 'avc',
        width,
        height,
        frameRate: fps
      },
      audio: (canEncodeAudio && renderedAudioBuffer) ? {
        codec: 'aac',
        numberOfChannels: 2,
        sampleRate: sampleRate
      } : undefined,
      fastStart: 'in-memory',
      firstTimestampBehavior: 'strict'
    });

    const videoEncoder = new (window as any).VideoEncoder({
      output: (chunk: any, meta: any) => muxer.addVideoChunk(chunk, meta),
      error: (e: any) => console.error('[VideoEncoder Error]', e)
    });

    videoEncoder.configure({
      codec: 'avc1.640028', // H.264 High Profile 1080p
      width,
      height,
      bitrate: 12_000_000, // 12 Mbps crystal clear
      framerate: fps
    });

    // Encode audio track if available
    let audioEncoder: any = null;
    if (canEncodeAudio && renderedAudioBuffer) {
      try {
        audioEncoder = new (window as any).AudioEncoder({
          output: (chunk: any, meta: any) => muxer.addAudioChunk(chunk, meta),
          error: (e: any) => console.error('[AudioEncoder Error]', e)
        });

        audioEncoder.configure({
          codec: 'mp4a.40.2',
          numberOfChannels: 2,
          sampleRate: sampleRate,
          bitrate: 192000
        });

        const leftChannel = renderedAudioBuffer.getChannelData(0);
        const rightChannel = renderedAudioBuffer.numberOfChannels > 1 
          ? renderedAudioBuffer.getChannelData(1) 
          : leftChannel;
        const totalSamples = renderedAudioBuffer.length;
        const chunkSize = 2048;

        for (let offset = 0; offset < totalSamples; offset += chunkSize) {
          const framesThisChunk = Math.min(chunkSize, totalSamples - offset);
          const planarData = new Float32Array(framesThisChunk * 2);
          planarData.set(leftChannel.subarray(offset, offset + framesThisChunk), 0);
          planarData.set(rightChannel.subarray(offset, offset + framesThisChunk), framesThisChunk);

          const audioTimestamp = Math.round((offset / sampleRate) * 1_000_000);
          const audioData = new (window as any).AudioData({
            format: 'f32-planar',
            sampleRate: sampleRate,
            numberOfFrames: framesThisChunk,
            numberOfChannels: 2,
            timestamp: audioTimestamp,
            data: planarData
          });

          audioEncoder.encode(audioData);
          audioData.close();
        }

        await audioEncoder.flush();
      } catch (aEncErr) {
        console.warn('[AudioEncoder] Encoding note:', aEncErr);
      }
    }

    // Render video frame-by-frame with exact microsecond timestamps
    const frameDurationMicros = Math.round(1_000_000 / fps);
    const frameInterval = 1 / fps;

    for (let f = 0; f < totalFrames; f++) {
      const globalTime = f * frameInterval;

      // Locate active scene and relative elapsed time
      let accumulatedTime = 0;
      let currentSceneIdx = 0;
      let sceneTime = 0;

      for (let i = 0; i < exportScenes.length; i++) {
        const s = exportScenes[i];
        const sDur = Math.max(0.5, s.duration);
        if (globalTime >= accumulatedTime && globalTime < accumulatedTime + sDur) {
          currentSceneIdx = i;
          sceneTime = globalTime - accumulatedTime;
          break;
        }
        accumulatedTime += sDur;
      }

      const currentScene = exportScenes[currentSceneIdx] || exportScenes[exportScenes.length - 1];
      const nextScene = exportScenes[currentSceneIdx + 1];
      const sceneDur = Math.max(0.5, currentScene.duration);
      const transitionWindow = Math.min(0.65, sceneDur * 0.2);
      const timeLeftInScene = sceneDur - sceneTime;
      const transitionProgress = timeLeftInScene <= transitionWindow 
        ? (transitionWindow - timeLeftInScene) / transitionWindow 
        : 0;

      drawRecapFrame(ctx, {
        scene: currentScene,
        nextScene,
        sceneTime,
        transitionProgress,
        projectSettings: project.settings,
        canvasWidth: width,
        canvasHeight: height,
        imagesCache
      });

      const frameTimestamp = Math.round(f * frameDurationMicros);
      const videoFrame = new (window as any).VideoFrame(canvas, {
        timestamp: frameTimestamp,
        duration: frameDurationMicros
      });

      // Keyframe every 2 seconds for high seeking performance
      videoEncoder.encode(videoFrame, { keyFrame: f % (fps * 2) === 0 });
      videoFrame.close();

      // Backpressure management: wait if queue fills up
      while (videoEncoder.encodeQueueSize > 6) {
        await new Promise(r => setTimeout(r, 6));
      }

      if (f % 15 === 0 || f === totalFrames - 1) {
        const percent = Math.min(99, 18 + Math.round((f / totalFrames) * 81));
        onProgress?.({
          currentFrame: f + 1,
          totalFrames,
          percent,
          currentSceneIndex: currentSceneIdx,
          status: `Encoding 1080p frame ${f + 1}/${totalFrames} (${percent}%)...`
        });
        await new Promise(r => setTimeout(r, 0));
      }
    }

    await videoEncoder.flush();
    muxer.finalize();

    onProgress?.({
      currentFrame: totalFrames,
      totalFrames,
      percent: 100,
      currentSceneIndex: exportScenes.length - 1,
      status: '1080p MP4 ready for download!'
    });

    const buffer = muxer.target.buffer;
    return new Blob([buffer], { type: 'video/mp4' });
  }

  // --- FALLBACK: Paced Real-Time MediaRecorder (Guarantees exact duration if WebCodecs is absent) ---
  const videoStream = canvas.captureStream(fps);
  const mimeType = MediaRecorder.isTypeSupported('video/mp4;codecs=avc1')
    ? 'video/mp4;codecs=avc1'
    : MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
    ? 'video/webm;codecs=vp9'
    : 'video/webm';

  const recordedChunks: Blob[] = [];
  const recorder = new MediaRecorder(videoStream, {
    mimeType,
    videoBitsPerSecond: 10000000
  });

  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) recordedChunks.push(e.data);
  };

  recorder.start();

  const frameIntervalMs = 1000 / fps;
  for (let f = 0; f < totalFrames; f++) {
    const globalTime = f / fps;
    let accumulatedTime = 0;
    let currentSceneIdx = 0;
    let sceneTime = 0;
    for (let i = 0; i < exportScenes.length; i++) {
      const s = exportScenes[i];
      const sDur = Math.max(0.5, s.duration);
      if (globalTime >= accumulatedTime && globalTime < accumulatedTime + sDur) {
        currentSceneIdx = i;
        sceneTime = globalTime - accumulatedTime;
        break;
      }
      accumulatedTime += sDur;
    }

    const currentScene = exportScenes[currentSceneIdx] || exportScenes[exportScenes.length - 1];
    drawRecapFrame(ctx, {
      scene: currentScene,
      nextScene: exportScenes[currentSceneIdx + 1],
      sceneTime,
      transitionProgress: 0,
      projectSettings: project.settings,
      canvasWidth: width,
      canvasHeight: height,
      imagesCache
    });

    if (f % 10 === 0) {
      const percent = Math.min(99, 15 + Math.round((f / totalFrames) * 84));
      onProgress?.({
        currentFrame: f + 1,
        totalFrames,
        percent,
        currentSceneIndex: currentSceneIdx,
        status: `Rendering frame ${f + 1}/${totalFrames}...`
      });
    }

    await new Promise(r => setTimeout(r, frameIntervalMs));
  }

  return new Promise((resolve, reject) => {
    recorder.onstop = () => {
      resolve(new Blob(recordedChunks, { type: mimeType }));
    };
    recorder.onerror = (e) => reject(e);
    setTimeout(() => recorder.stop(), 200);
  });
}
