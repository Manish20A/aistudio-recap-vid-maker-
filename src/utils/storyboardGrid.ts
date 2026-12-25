/**
 * Storyboard Composite Grid Generator
 * Combines comic panels into bulk, numbered storyboard contact sheets.
 * This allows Gemini Computer Vision to inspect multiple sequential scenes in a single multimodal call,
 * preserving story context, saving tokens, and ensuring 100% accurate scene-to-narration synchronization.
 */

import type { ActionRead } from '../types/recap';

export interface StoryboardBatch {
  batchIndex: number;
  sceneIndices: number[];
  compositeImageUrl: string;
  scenes?: Array<{
    index: number;
    ocrText?: string;
    visualDescription?: string;
    titleFoldedText?: string;
    charactersPresent?: string[];
    actionRead?: ActionRead;
    /** Pure speech-bubble panel: kept as dialogue evidence, never preferred over artwork. */
    bubbleOnly?: boolean;
  }>;
}

/**
 * Loads an image URL into an HTMLImageElement safely (handling CORS/proxy if needed)
 */
function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';

    // If it's a remote URL and not a data URL or blob, proxy it if needed
    let finalUrl = url;
    if (url.startsWith('http://') || url.startsWith('https://')) {
      if (!url.includes('/api/proxy-image')) {
        finalUrl = `/api/proxy-image?url=${encodeURIComponent(url)}`;
      }
    }

    img.onload = () => resolve(img);
    img.onerror = () => {
      // Retry once without proxy or with fallback if it failed
      if (finalUrl !== url) {
        const fallbackImg = new Image();
        fallbackImg.onload = () => resolve(fallbackImg);
        fallbackImg.onerror = (e) => reject(e);
        fallbackImg.src = url;
      } else {
        reject(new Error(`Failed to load image for storyboard: ${url.slice(0, 60)}...`));
      }
    };
    img.src = finalUrl;
  });
}

/**
 * Stitches a batch of scenes into a single high-resolution numbered storyboard grid.
 * Stamping clear [ SCENE #X ] badges directly on each panel so Gemini Vision never confuses scenes.
 */
export async function createStoryboardComposite(
  scenes: { index: number; imageUrl: string; uncleanedImageUrl?: string; originalImageUrl?: string; ocrText?: string; visualDescription?: string; titleFoldedText?: string; charactersPresent?: string[]; actionRead?: ActionRead; bubbleOnly?: boolean }[],
  batchIndex: number
): Promise<StoryboardBatch> {
  if (scenes.length === 0) {
    throw new Error('No scenes provided for storyboard composite');
  }

  // Pre-load all scene images (prefer uncleaned cropped slice so dialogue/speech bubbles are visible for AI Vision!)
  const loadedImages: { index: number; img: HTMLImageElement }[] = [];
  for (const s of scenes) {
    try {
      const sourceUrl = s.uncleanedImageUrl || s.imageUrl;
      const img = await loadImage(sourceUrl);
      loadedImages.push({ index: s.index, img });
    } catch (err) {
      console.warn(`Storyboard image load warning for scene ${s.index}:`, err);
    }
  }

  if (loadedImages.length === 0) {
    throw new Error('Failed to load any images for storyboard composite');
  }

  const count = loadedImages.length;
  // Determine grid dimensions
  // 1-2 scenes: 1 or 2 columns, 1 row
  // 3-4 scenes: 2 columns, 2 rows
  // 5-6 scenes: 2 columns, 3 rows (ideal for manhwa panels)
  let cols = 2;
  let rows = 3;
  if (count === 1) {
    cols = 1;
    rows = 1;
  } else if (count === 2) {
    cols = 2;
    rows = 1;
  } else if (count <= 4) {
    cols = 2;
    rows = 2;
  } else if (count <= 6) {
    cols = 2;
    rows = 3;
  } else {
    cols = 3;
    rows = Math.ceil(count / 3);
  }

  const cellWidth = 420;
  const cellHeight = 600;
  const canvasWidth = cols * cellWidth;
  const canvasHeight = rows * cellHeight;

  const canvas = document.createElement('canvas');
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D context unavailable');
  }

  // Deep neutral background
  ctx.fillStyle = '#0B0F19';
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  // Render each scene into its grid cell
  for (let i = 0; i < count; i++) {
    const { index: sceneIndex, img } = loadedImages[i];
    const col = i % cols;
    const row = Math.floor(i / cols);
    const cellX = col * cellWidth;
    const cellY = row * cellHeight;

    // Fill cell background
    ctx.fillStyle = '#111827';
    ctx.fillRect(cellX, cellY, cellWidth, cellHeight);

    // Calculate scaling to fit image inside cell while preserving aspect ratio
    const imgAspect = img.naturalWidth / img.naturalHeight;
    const cellAspect = cellWidth / cellHeight;

    let drawW = cellWidth;
    let drawH = cellHeight;
    let drawX = cellX;
    let drawY = cellY;

    if (imgAspect > cellAspect) {
      drawW = cellWidth;
      drawH = cellWidth / imgAspect;
      drawY = cellY + (cellHeight - drawH) / 2;
    } else {
      drawH = cellHeight;
      drawW = cellHeight * imgAspect;
      drawX = cellX + (cellWidth - drawW) / 2;
    }

    // Draw the comic panel artwork
    ctx.drawImage(img, drawX, drawY, drawW, drawH);

    // Draw cell divider border
    ctx.strokeStyle = '#374151';
    ctx.lineWidth = 4;
    ctx.strokeRect(cellX, cellY, cellWidth, cellHeight);

    // DRAW NUMBERED BADGE: High-contrast crimson banner with bold white text
    // E.g. [ SCENE #1 ], [ SCENE #2 ]
    const badgeW = 200;
    const badgeH = 40;
    const badgeX = cellX + 12;
    const badgeY = cellY + 12;

    // Shadow for legibility
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
    ctx.shadowBlur = 8;
    ctx.shadowOffsetX = 1;
    ctx.shadowOffsetY = 1;

    // Background pill/rectangle
    ctx.fillStyle = '#DC2626'; // Vivid Crimson Red
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(badgeX, badgeY, badgeW, badgeH, 8) : ctx.rect(badgeX, badgeY, badgeW, badgeH);
    ctx.fill();

    // Border
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Badge Text
    ctx.fillStyle = '#FFFFFF';
    ctx.font = 'bold 20px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`[ SCENE #${sceneIndex + 1} ]`, badgeX + badgeW / 2, badgeY + badgeH / 2);
    ctx.restore();
  }

  // Export composite as high-quality JPEG
  const compositeImageUrl = canvas.toDataURL('image/jpeg', 0.88);
  const sceneIndices = loadedImages.map(item => item.index);

  return {
    batchIndex,
    sceneIndices,
    compositeImageUrl,
    scenes: scenes.map(s => ({
      index: s.index,
      ocrText: s.ocrText,
      visualDescription: s.visualDescription,
      titleFoldedText: s.titleFoldedText,
      charactersPresent: s.charactersPresent,
      actionRead: s.actionRead,
      ...(s.bubbleOnly ? { bubbleOnly: true } : {})
    }))
  };
}

/**
 * Creates bulk storyboard composites for scenes in batches (6 scenes per composite: 2 cols x 3 rows).
 * Accurately covers all scenes sequentially with bold [SCENE #X] markers.
 */
export async function createAllStoryboardComposites(
  scenes: { index: number; imageUrl: string; uncleanedImageUrl?: string; originalImageUrl?: string; ocrText?: string; visualDescription?: string; titleFoldedText?: string; charactersPresent?: string[]; actionRead?: ActionRead; bubbleOnly?: boolean }[],
  batchSize = 6,
  onProgress?: (current: number, total: number, message: string) => void,
  maxBatches?: number
): Promise<StoryboardBatch[]> {
  const storyboards: StoryboardBatch[] = [];
  const selectedBatches: { batchIndex: number; scenes: typeof scenes }[] = [];
  
  for (let b = 0; b < scenes.length; b += batchSize) {
    if (maxBatches && selectedBatches.length >= maxBatches) break;
    selectedBatches.push({
      batchIndex: Math.floor(b / batchSize),
      scenes: scenes.slice(b, b + batchSize)
    });
  }

  const totalBatches = selectedBatches.length;

  for (let i = 0; i < totalBatches; i++) {
    const item = selectedBatches[i];
    const bStart = item.scenes[0]?.index ?? 0;
    const bEnd = item.scenes[item.scenes.length - 1]?.index ?? bStart;

    if (onProgress) {
      onProgress(
        i + 1,
        totalBatches,
        `Creating storyboard contact sheet ${i + 1} of ${totalBatches} (Scenes #${bStart + 1} - #${bEnd + 1})...`
      );
    }

    try {
      const sb = await createStoryboardComposite(item.scenes, item.batchIndex);
      storyboards.push(sb);
    } catch (err) {
      console.warn(`Error generating storyboard composite batch ${item.batchIndex}:`, err);
    }
  }

  return storyboards;
}
