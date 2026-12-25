import React, { useState, useEffect, useRef } from 'react';
import { 
  Scissors, 
  Layers, 
  ArrowRight, 
  ArrowLeft, 
  Plus, 
  Trash2, 
  Merge, 
  Sparkles, 
  Eye, 
  MoveLeft, 
  MoveRight, 
  X,
  Maximize2,
  CheckCircle2,
  LayoutGrid,
  Grid3X3,
  Sliders,
  AlertCircle,
  Film,
  ZoomIn,
  BookOpen,
  Users,
  ChevronDown,
  ChevronUp,
  RefreshCw,
  MessageSquare,
  Wand2,
  Undo2,
  Crop,
  AlertTriangle
} from 'lucide-react';
import { RecapScene, ChapterStoryArc } from '../../types/recap';
import { 
  isScanlationCreditImage, 
  isScanlationOrPromoText, 
  sanitizeRecapNarration,
  autoPruneAndFormatScenes,
  isScanlationCreditPage 
} from '../../utils/scanlationCleaner';
import { cleanSpeechBubblesInImage, cleanAndCropScenePanel, trimPanelMargins } from '../../utils/speechBubbleCleaner';
import { inspectPanel } from '../../utils/panelQuality';
import { 
  isImageUrlFillerOrEmpty,
  autoSliceStripToRecapScenes,
  smartCropSceneToRecap16x9,
  autoSliceAllProjectStrips,
  downsampleImageForVision
} from '../../utils/panelSlicer';
import { ManualCropModal } from '../ManualCropModal';

interface Step3PanelSlicingProps {
  scenes: RecapScene[];
  chapterStoryArc?: ChapterStoryArc;
  onReanalyzeChapterArc?: () => Promise<void>;
  onExtractScenesVision?: () => Promise<void>;
  onUpdateScenes: (scenes: RecapScene[]) => void;
  onSplitScene: (index: number) => Promise<void>;
  onMergeScene: (index: number) => Promise<void>;
  onDeleteScene: (index: number) => void;
  onMoveScene: (index: number, direction: 'left' | 'right') => void;
  onProceedToScripting: () => Promise<void>;
  onBack: () => void;
  isProcessing: boolean;
  statusMessage: string;
  errorMessage?: string | null;
  onClearError?: () => void;
  aiProviderStatus?: {
    gemini: boolean;
    nvidia: boolean;
    openrouter: boolean;
    checking: boolean;
  };
}

export const Step3PanelSlicing: React.FC<Step3PanelSlicingProps> = ({
  scenes,
  chapterStoryArc,
  onReanalyzeChapterArc,
  onExtractScenesVision,
  onUpdateScenes,
  onSplitScene,
  onMergeScene,
  onDeleteScene,
  onMoveScene,
  onProceedToScripting,
  onBack,
  isProcessing,
  statusMessage,
  errorMessage,
  onClearError,
  aiProviderStatus = { gemini: false, nvidia: false, openrouter: false, checking: true }
}) => {
  const [selectedPanelIdx, setSelectedPanelIdx] = useState<number>(0);
  const [lightboxImageUrl, setLightboxImageUrl] = useState<string | null>(null);
  const [cropModalSceneIdx, setCropModalSceneIdx] = useState<number | null>(null);
  const [cardDensity, setCardDensity] = useState<'large' | 'compact' | 'flow'>('large');
  const [showInspector, setShowInspector] = useState<boolean>(false);
  const [showStoryArc, setShowStoryArc] = useState<boolean>(true);
  const [isCleaningBubbles, setIsCleaningBubbles] = useState<boolean>(false);
  const [isAutoCurating, setIsAutoCurating] = useState<boolean>(false);
  const [isAutoSlicing, setIsAutoSlicing] = useState<boolean>(false);
  const [cleanProgress, setCleanProgress] = useState<string>('');

  const handleAutoSliceAllStrips = async () => {
    setIsAutoSlicing(true);
    setCleanProgress('Scanning for vertical strips to slice into recap scenes...');
    try {
      const { updatedScenes, slicedCount } = await autoSliceAllProjectStrips(scenes, (cur, tot) => {
        setCleanProgress(`Slicing scene ${cur} of ${tot}...`);
      });
      if (slicedCount > 0) {
        onUpdateScenes(updatedScenes);
      }
    } catch (err) {
      console.warn('Auto slice all strips error:', err);
    } finally {
      setIsAutoSlicing(false);
      setCleanProgress('');
    }
  };

  const handleSliceSingleStrip = async (idx: number) => {
    const target = scenes[idx];
    if (!target) return;
    try {
      const slices = await autoSliceStripToRecapScenes(target);
      if (slices.length > 1) {
        const next = [...scenes];
        next.splice(idx, 1, ...slices);
        onUpdateScenes(next);
      }
    } catch (err) {
      console.warn('Slice single strip error:', err);
    }
  };

  const handleSmartCropSingleStrip = async (idx: number) => {
    const target = scenes[idx];
    if (!target) return;
    try {
      const cropped = await smartCropSceneToRecap16x9(target);
      const next = [...scenes];
      next[idx] = cropped;
      onUpdateScenes(next);
    } catch (err) {
      console.warn('Smart crop error:', err);
    }
  };

  const flaggedScenes = scenes.filter(s => s.isFlaggedForDeletion || s.isDuplicate);

  const handleDeleteAllFlagged = () => {
    const kept = scenes.filter(s => !s.isFlaggedForDeletion && !s.isDuplicate);
    onUpdateScenes(kept);
  };

  const handleDismissAllFlagged = () => {
    const dismissed = scenes.map(s => ({
      ...s,
      isFlaggedForDeletion: false,
      isDuplicate: false
    }));
    onUpdateScenes(dismissed);
  };

  const handleSaveCrop = (croppedUrl: string) => {
    if (cropModalSceneIdx === null || !scenes[cropModalSceneIdx]) return;
    const updated = [...scenes];
    updated[cropModalSceneIdx] = {
      ...updated[cropModalSceneIdx],
      imageUrl: croppedUrl,
      uncleanedImageUrl: croppedUrl,
      originalImageUrl: croppedUrl,
      isSpeechBubbleCleaned: false
    };
    onUpdateScenes(updated);
    setCropModalSceneIdx(null);
  };

  const areAnyBubblesCleaned = scenes.some(s => s.isSpeechBubbleCleaned);

  // Clean or restore dialogue text inside speech bubbles across all scenes
  const handleToggleAllSpeechBubbles = async () => {
    if (areAnyBubblesCleaned) {
      const restored = scenes.map(s => ({
        ...s,
        imageUrl: s.uncleanedImageUrl || s.imageUrl,
        isSpeechBubbleCleaned: false
      }));
      onUpdateScenes(restored);
      return;
    }

    setIsCleaningBubbles(true);
    setCleanProgress('Cleaning speech bubbles (0%)...');
    try {
      const updated = [...scenes];
      for (let i = 0; i < updated.length; i++) {
        const sc = updated[i];
        setCleanProgress(`Cleaning speech bubbles in panel ${i + 1} of ${updated.length}...`);
        const original = sc.uncleanedImageUrl || sc.imageUrl;
        const cleaned = await cleanSpeechBubblesInImage(original);
        updated[i] = {
          ...sc,
          uncleanedImageUrl: original,
          originalImageUrl: original,
          imageUrl: cleaned,
          isSpeechBubbleCleaned: true
        };
      }
      onUpdateScenes(updated);
    } catch (err) {
      console.warn('Batch speech bubble cleaning error:', err);
    } finally {
      setIsCleaningBubbles(false);
      setCleanProgress('');
    }
  };

  // Clean or restore speech bubbles for the currently inspected scene
  const handleToggleSelectedBubble = async () => {
    const sc = scenes[selectedPanelIdx];
    if (!sc) return;

    if (sc.isSpeechBubbleCleaned) {
      const updated = [...scenes];
      updated[selectedPanelIdx] = {
        ...sc,
        imageUrl: sc.uncleanedImageUrl || sc.imageUrl,
        isSpeechBubbleCleaned: false
      };
      onUpdateScenes(updated);
    } else {
      setIsCleaningBubbles(true);
      try {
        const original = sc.uncleanedImageUrl || sc.imageUrl;
        const cleaned = await cleanSpeechBubblesInImage(original);
        const updated = [...scenes];
        updated[selectedPanelIdx] = {
          ...sc,
          uncleanedImageUrl: original,
          originalImageUrl: original,
          imageUrl: cleaned,
          isSpeechBubbleCleaned: true
        };
        onUpdateScenes(updated);
      } finally {
        setIsCleaningBubbles(false);
      }
    }
  };

  // Trim black/white outer margin bands from selected scene
  const handleTrimSelectedMargins = async () => {
    const sc = scenes[selectedPanelIdx];
    if (!sc) return;
    setIsAutoCurating(true);
    try {
      const trimmed = await trimPanelMargins(sc.imageUrl);
      const updated = [...scenes];
      updated[selectedPanelIdx] = {
        ...sc,
        imageUrl: trimmed,
        isMarginsTrimmed: true
      };
      onUpdateScenes(updated);
    } finally {
      setIsAutoCurating(false);
    }
  };

  // Auto-curate: Purge promo slides, purge empty void/filler scenes, and auto-trim margins
  const handleAutoCurateAndTrim = async () => {
    setIsAutoCurating(true);
    setCleanProgress('Scanning scenes for unwanted promo panels, empty void fillers & margins...');
    try {
      // 1. Purge scanlation promo slides AND empty void filler panels (such as Scene #24)
      const candidateScenes: RecapScene[] = [];
      for (let i = 0; i < scenes.length; i++) {
        const s = scenes[i];
        if (
          isScanlationCreditImage(s.imageUrl) || 
          isScanlationOrPromoText(s.narration) ||
          isScanlationOrPromoText(s.ocrText || '') ||
          isScanlationOrPromoText(s.visualDescription || '')
        ) {
          continue;
        }

        // Check if slice is an empty dark void or flat filler
        const isVoid = await isImageUrlFillerOrEmpty(s.imageUrl);
        if (isVoid) {
          continue;
        }

        candidateScenes.push(s);
      }

      // 1b. Free quality gate on the CLEANED image (after bubble blanking).
      // This is the pass that catches the white cards: a panel whose only ink was
      // a speech balloon, a caption box or a billboard, once its dialogue is
      // blanked, is paper with a hole in it. It is not a scene.
      const gatedScenes: RecapScene[] = [];
      let previousHash: string | undefined;
      for (let i = 0; i < candidateScenes.length; i++) {
        const s = candidateScenes[i];
        const img = new Image();
        img.crossOrigin = 'anonymous';
        let aspectWarning = s.aspectWarning;
        let activeScene = s;
        try {
          const loadInto = (url: string) =>
            new Promise<void>((resolve) => {
              img.onload = () => resolve();
              img.onerror = () => resolve();
              img.src = url;
            });
          await loadInto(s.imageUrl);
          let quality = inspectPanel(img, previousHash);
          if (quality && quality.verdict !== 'keep') {
            // Salvage before dropping: a panel can fail the gate only because a
            // speech-bubble band dominates the frame. Re-run the composite
            // (blank bubble text, crop the risky bubble band off, trim the
            // remaining non-artwork bands) on the unclean source and keep the
            // scene if the tightly cropped artwork passes the gate.
            const source = s.uncleanedImageUrl || s.originalImageUrl || s.imageUrl;
            try {
              const salvaged = await cleanAndCropScenePanel(source, { trim: true, bubbleCropFallback: true });
              if (salvaged.changed && salvaged.imageUrl !== s.imageUrl) {
                await loadInto(salvaged.imageUrl);
                const retry = inspectPanel(img, previousHash);
                if (retry && retry.verdict === 'keep') {
                  activeScene = {
                    ...s,
                    imageUrl: salvaged.imageUrl,
                    uncleanedImageUrl: source,
                    originalImageUrl: source,
                    isSpeechBubbleCleaned: true
                  };
                  quality = retry;
                }
              }
            } catch (salvageErr) {
              console.warn(`[PanelQuality] Scene ${i + 1} salvage crop failed:`, salvageErr);
            }
          }
          if (quality && quality.verdict !== 'keep') {
            console.info(`[PanelQuality] Scene ${i + 1} dropped: ${quality.verdict} — ${quality.reason}`);
            continue;
          }
          if (quality) {
            previousHash = quality.metrics.hash;
            aspectWarning = quality.aspectWarning || aspectWarning;
          }
        } catch {
          // Unreadable image: keep it rather than lose a beat to a fetch error.
        }
        gatedScenes.push(aspectWarning ? { ...activeScene, aspectWarning } : activeScene);
      }

      // 2. Auto-trim blank outer margins so artwork fills each scene
      const trimmedScenes: RecapScene[] = [];
      for (let i = 0; i < gatedScenes.length; i++) {
        setCleanProgress(`Auto-trimming margins for scene ${i + 1} of ${gatedScenes.length}...`);
        const sc = gatedScenes[i];
        const trimmed = await trimPanelMargins(sc.imageUrl);
        trimmedScenes.push({
          ...sc,
          panelIndex: i,
          imageUrl: trimmed,
          isMarginsTrimmed: true
        });
      }

      onUpdateScenes(trimmedScenes);
    } catch (err) {
      console.warn('Auto curate error:', err);
    } finally {
      setIsAutoCurating(false);
      setCleanProgress('');
    }
  };

  const promoPanelsCount = scenes.filter(s => 
    isScanlationCreditImage(s.imageUrl) || 
    isScanlationOrPromoText(s.narration) ||
    isScanlationOrPromoText(s.ocrText || '') ||
    isScanlationOrPromoText(s.visualDescription || '')
  ).length;

  const [isAutoPruning, setIsAutoPruning] = useState(false);
  const [pruneNotification, setPruneNotification] = useState<string | null>(null);

  const handleAutoPruneAndOcr = async () => {
    if (scenes.length === 0) return;
    setIsAutoPruning(true);
    setCleanProgress('Scanning dialogue & text via local EasyOCR...');
    try {
      const current = [...scenes];
      const batchSize = 8;
      for (let i = 0; i < current.length; i += batchSize) {
        const batch = current.slice(i, i + batchSize);
        setCleanProgress(`Scanning text (panels ${i + 1}–${Math.min(i + batchSize, current.length)} of ${current.length})...`);
        const downsampledPanels = await Promise.all(
          batch.map(async (s, offset) => {
            const rawUrl = s.uncleanedImageUrl || s.imageUrl || s.originalImageUrl || '';
            const lightUrl = rawUrl.startsWith('data:image') ? await downsampleImageForVision(rawUrl, 800) : rawUrl;
            return {
              index: i + offset,
              imageUrl: lightUrl
            };
          })
        );
        const res = await fetch('/api/ocr-batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ panels: downsampledPanels })
        });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.results)) {
            data.results.forEach((r: any) => {
              if (r.text && current[r.index]) {
                const ex = current[r.index].ocrText || '';
                current[r.index].ocrText = ex ? `${ex} ${r.text}` : r.text;
              }
            });
          }
        }
      }

      setCleanProgress('Purging scanlation credits & folding title cards...');
      const { prunedScenes, prunedCount } = await autoPruneAndFormatScenes(current);
      if (prunedCount > 0) {
        onUpdateScenes(prunedScenes);
        setPruneNotification(`✓ Successfully purged ${prunedCount} unnecessary / promo scenes! (Surviving: ${prunedScenes.length} scenes)`);
        setTimeout(() => setPruneNotification(null), 7000);
      } else {
        onUpdateScenes(current);
        setPruneNotification(`✓ Verified: All ${current.length} panels are valid story scenes!`);
        setTimeout(() => setPruneNotification(null), 5000);
      }
    } catch (err: any) {
      console.warn('Auto prune error:', err);
    } finally {
      setIsAutoPruning(false);
      setCleanProgress('');
    }
  };

  const handlePurgePromoPanels = () => {
    const cleanScenes = scenes.filter((s, idx) => 
      !isScanlationCreditImage(s.imageUrl) && 
      !isScanlationCreditPage(s.ocrText || '', idx) &&
      !isScanlationOrPromoText(s.narration) && 
      !isScanlationOrPromoText(s.ocrText || '') && 
      !isScanlationOrPromoText(s.visualDescription || '')
    );
    if (cleanScenes.length > 0 && cleanScenes.length < scenes.length) {
      onUpdateScenes(cleanScenes);
    }
  };

  // AUTOMATED WORKFLOW TRIGGERS:
  // Auto-purges promo panels, auto-curates margins, and auto-cleans speech bubbles without manual clicking
  const autoPurgedRef = useRef(false);
  const autoCuratedRef = useRef(false);
  const autoCleanedRef = useRef(false);

  useEffect(() => {
    if (promoPanelsCount > 0 && !autoPurgedRef.current) {
      autoPurgedRef.current = true;
      handlePurgePromoPanels();
    }
  }, [promoPanelsCount]);

  useEffect(() => {
    const hasUntrimmed = scenes.some(s => !s.isMarginsTrimmed);
    if (hasUntrimmed && scenes.length > 0 && !isAutoCurating && !autoCuratedRef.current) {
      autoCuratedRef.current = true;
      handleAutoCurateAndTrim();
    }
  }, [scenes.length]);

  const activeScene = scenes[selectedPanelIdx] || scenes[0];

  return (
    <div className="max-w-7xl mx-auto py-5 flex flex-col gap-5">
      
      {/* Step Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-gray-800 pb-3">
        <div>
          <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs font-bold mb-1">
            <Scissors className="w-3.5 h-3.5" />
            <span>Step 3: Panel Slicing & Scene Editing</span>
          </div>
          <h2 className="text-xl sm:text-2xl font-black text-white">
            Storyboard & Sliced Panels Sequence
          </h2>
          <p className="text-xs text-gray-400 mt-0.5">
            Panels were automatically cropped at comic gaps and blank margins were trimmed. Review, split, or reorder scenes before AI scripting.
          </p>
        </div>

        {/* AI Provider Status Indicators */}
        <div className="hidden sm:flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-gray-900/50 border border-gray-800 mb-2 sm:mb-0">
          {aiProviderStatus.checking ? (
            <div className="flex items-center gap-1.5">
              <div className="w-1.5 h-1.5 bg-amber-400 rounded-full animate-pulse"></div>
              <span className="text-[10px] text-gray-400">Checking providers...</span>
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <div className="flex items-center gap-0.5">
                <span className={`w-1.5 h-1.5 rounded-full ${aiProviderStatus.gemini ? 'bg-emerald-400' : 'bg-gray-600'}`}></span>
                <span className="text-[10px] text-gray-400">Gemini</span>
              </div>
              <div className="flex items-center gap-0.5">
                <span className={`w-1.5 h-1.5 rounded-full ${aiProviderStatus.nvidia ? 'bg-blue-400' : 'bg-gray-600'}`}></span>
                <span className="text-[10px] text-gray-400">NVIDIA</span>
              </div>
              <div className="flex items-center gap-0.5">
                <span className={`w-1.5 h-1.5 rounded-full ${aiProviderStatus.openrouter ? 'bg-purple-400' : 'bg-gray-600'}`}></span>
                <span className="text-[10px] text-gray-400">OpenRouter</span>
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={onBack}
            disabled={isProcessing}
            className="px-3 py-1.5 rounded-lg bg-gray-900 hover:bg-gray-800 border border-gray-800 text-gray-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Back
          </button>

          <button
            onClick={() => onProceedToScripting()}
            disabled={isProcessing || scenes.length === 0}
            className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-black font-extrabold text-xs flex items-center gap-1.5 shadow-lg shadow-amber-500/20 cursor-pointer disabled:opacity-50 transition-all"
          >
            {isProcessing ? (
              <>
                <div className="w-3.5 h-3.5 border-2 border-black border-t-transparent rounded-full animate-spin" />
                <span>Generating Script & Proceeding...</span>
              </>
            ) : (
              <>
                <span>Generate Script & Continue</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </>
            )}
          </button>
        </div>
      </div>

      {/* Error Message */}
      {errorMessage && (
        <div className="p-3.5 rounded-xl bg-red-500/10 border border-red-500/30 text-red-200 text-xs flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            <span className="font-medium">{errorMessage}</span>
          </div>
          {onClearError && (
            <button
              onClick={onClearError}
              className="text-gray-400 hover:text-white p-1 rounded hover:bg-gray-800 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      )}

      {/* AI Pre-Slicing Story Arc & Characters Banner */}
      {chapterStoryArc && (
        <div className="rounded-xl border border-blue-500/20 bg-gradient-to-br from-blue-950/30 via-gray-900/40 to-indigo-950/20 p-4 transition-all">
          <div className="flex items-center justify-between gap-3 mb-2">
            <div className="flex items-center gap-2">
              <span className="flex items-center justify-center w-6 h-6 rounded-lg bg-blue-500/20 border border-blue-500/40 text-blue-300">
                <Sparkles className="w-3.5 h-3.5" />
              </span>
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold text-blue-300 tracking-wide uppercase">AI Pre-Slicing Analysis Grounding</span>
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-blue-500/10 border border-blue-500/30 text-blue-200">
                    {chapterStoryArc.genreTone}
                  </span>
                </div>
                <p className="text-xs text-gray-300 font-medium line-clamp-1">
                  {chapterStoryArc.synopsis}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {onExtractScenesVision && (
                <button
                  onClick={onExtractScenesVision}
                  disabled={isProcessing}
                  title="Extract dialogue text and visual actions from each panel using AI Vision"
                  className="px-2.5 py-1 rounded-lg bg-blue-900/40 hover:bg-blue-800/60 border border-blue-600/50 text-blue-200 text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Eye className={`w-3 h-3 ${isProcessing ? 'animate-spin' : ''}`} />
                  <span className="hidden sm:inline">Scan Vision & OCR</span>
                </button>
              )}
              {onReanalyzeChapterArc && (
                <button
                  onClick={onReanalyzeChapterArc}
                  disabled={isProcessing}
                  title="Re-run AI Vision analysis across raw chapter screens"
                  className="px-2.5 py-1 rounded-lg bg-gray-900/80 hover:bg-gray-800 border border-gray-700/60 text-gray-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3 h-3 ${isProcessing ? 'animate-spin' : ''}`} />
                  <span className="hidden sm:inline">Re-Analyze Arc</span>
                </button>
              )}
              <button
                onClick={() => setShowStoryArc(!showStoryArc)}
                className="p-1 rounded-lg hover:bg-gray-800/80 text-gray-400 hover:text-white cursor-pointer"
              >
                {showStoryArc ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {showStoryArc && (
            <div className="pt-3 border-t border-blue-500/15 flex flex-col gap-3 text-xs">
              {/* Characters detected */}
              {chapterStoryArc.characters && chapterStoryArc.characters.length > 0 && (
                <div>
                  <span className="text-[11px] font-semibold text-gray-400 flex items-center gap-1 mb-1.5">
                    <Users className="w-3 h-3 text-blue-400" />
                    Characters Identified in Chapter Screens:
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {chapterStoryArc.characters.map((char, cIdx) => (
                      <div
                        key={cIdx}
                        className="px-2.5 py-1 rounded-lg bg-gray-900/90 border border-gray-800 text-gray-200 flex items-center gap-1.5"
                      >
                        <span className="font-bold text-amber-300">{char.name}</span>
                        <span className="text-[10px] text-gray-400">({char.role})</span>
                        {char.appearanceOrPower && (
                          <span className="text-[10px] text-gray-500 truncate max-w-[200px]">· {char.appearanceOrPower}</span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Extracted Speech / Dialogue */}
              {chapterStoryArc.extractedDialogue && chapterStoryArc.extractedDialogue.length > 0 && (
                <div>
                  <span className="text-[11px] font-semibold text-cyan-300 flex items-center gap-1 mb-1.5">
                    <Sparkles className="w-3 h-3 text-cyan-400" />
                    Key Dialogue & Speech Bubbles Captured:
                  </span>
                  <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                    {chapterStoryArc.extractedDialogue.map((quote, qIdx) => (
                      <div
                        key={qIdx}
                        className="px-2 py-0.5 rounded bg-cyan-950/40 border border-cyan-800/40 text-cyan-200 text-[11px]"
                      >
                        "{quote}"
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Story Beats progression */}
              {chapterStoryArc.keyMoments && chapterStoryArc.keyMoments.length > 0 && (
                <div>
                  <span className="text-[11px] font-semibold text-gray-400 flex items-center gap-1 mb-1.5">
                    <BookOpen className="w-3 h-3 text-indigo-400" />
                    Chapter Plot Flow (Analyzed Prior to Slicing):
                  </span>
                  <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-2">
                    {chapterStoryArc.keyMoments.map((moment, mIdx) => (
                      <div
                        key={mIdx}
                        className="p-2 rounded-lg bg-gray-900/80 border border-gray-800/80 flex flex-col gap-1"
                      >
                        <div className="flex items-center gap-1.5">
                          <span className="w-4 h-4 rounded-full bg-blue-500/20 text-blue-300 font-bold text-[10px] flex items-center justify-center">
                            {mIdx + 1}
                          </span>
                          <span className="font-bold text-gray-200 text-[11px]">{moment.beat}</span>
                        </div>
                        <p className="text-[11px] text-gray-400 line-clamp-2 leading-relaxed">
                          {moment.description}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <p className="text-[11px] text-blue-300/80 italic mt-0.5">
                ✓ Sliced panels will be scripted scene-by-scene in Step 4 matching both what is visibly on screen and this overall narrative arc.
              </p>
            </div>
          )}
        </div>
      )}

      {/* AI Flagged Duplicate & Filler Scenes Review Banner */}
      {flaggedScenes.length > 0 && (
        <div className="p-3.5 rounded-xl bg-amber-500/15 border border-amber-500/30 text-amber-200 text-xs flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 shadow-lg">
          <div className="flex items-center gap-2.5">
            <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0" />
            <div>
              <div className="flex items-center gap-2">
                <span className="font-bold text-white text-sm">
                  {flaggedScenes.length} Scene{flaggedScenes.length > 1 ? 's' : ''} Flagged by AI Vision
                </span>
                <span className="px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 font-bold text-[10px]">
                  Balanced Review
                </span>
              </div>
              <p className="text-[11px] text-amber-300/90 mt-0.5">
                Repetitive duplicate panels or transitional fillers were flagged to prevent redundant screen time. You can prune them in one click or inspect individually.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0 self-end sm:self-auto">
            <button
              onClick={handleDeleteAllFlagged}
              className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white font-bold text-xs flex items-center gap-1.5 cursor-pointer transition-colors shadow"
              title="Delete all scenes flagged as duplicate or filler"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Delete Flagged ({flaggedScenes.length})</span>
            </button>
            <button
              onClick={handleDismissAllFlagged}
              className="px-3 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-300 font-medium text-xs cursor-pointer transition-colors"
              title="Keep all flagged scenes"
            >
              Keep All
            </button>
          </div>
        </div>
      )}

      {/* Slicing Quick Stats & View Density Controls */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 bg-[#0f1117] border border-gray-800 rounded-xl p-3">
        <div className="flex items-center gap-4 text-xs">
          <div className="flex items-center gap-1.5">
            <span className="text-gray-400">Total Panels:</span>
            <span className="font-extrabold text-amber-400 text-sm">{scenes.length}</span>
          </div>
          <div className="w-px h-3.5 bg-gray-800" />
          <div className="flex items-center gap-1.5">
            <span className="text-gray-400">Cropping:</span>
            <span className="font-medium text-emerald-400">Gaps Auto-Detected</span>
          </div>
          <div className="w-px h-3.5 bg-gray-800" />
          <div className="flex items-center gap-1.5">
            <span className="text-gray-400">Estimated Video:</span>
            <span className="font-medium text-cyan-400">{(scenes.length * 4.5 / 60).toFixed(1)} mins</span>
          </div>
          <div className="w-px h-3.5 bg-gray-800 hidden md:block" />
          <div className="hidden md:flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-950/60 border border-emerald-500/40 text-emerald-300 text-[11px] font-semibold">
            <CheckCircle2 className="w-3 h-3 text-emerald-400" />
            <span>Auto: Purged Promos · Cleaned Bubbles · Large Cards</span>
          </div>
        </div>

        {/* View density and layout controls */}
        <div className="flex items-center gap-2">
          <div className="flex items-center bg-gray-900 border border-gray-800 rounded-lg p-0.5">
            <button
              onClick={() => setCardDensity('large')}
              className={`px-2.5 py-1 rounded text-xs font-semibold flex items-center gap-1 cursor-pointer transition-colors ${
                cardDensity === 'large' ? 'bg-amber-500 text-black font-bold' : 'text-gray-400 hover:text-white'
              }`}
              title="Large Cards (Spacious & Legible)"
            >
              <LayoutGrid className="w-3.5 h-3.5" />
              <span>Large Cards</span>
            </button>
            <button
              onClick={() => setCardDensity('compact')}
              className={`px-2.5 py-1 rounded text-xs font-semibold flex items-center gap-1 cursor-pointer transition-colors ${
                cardDensity === 'compact' ? 'bg-amber-500 text-black font-bold' : 'text-gray-400 hover:text-white'
              }`}
              title="Compact Grid"
            >
              <Grid3X3 className="w-3.5 h-3.5" />
              <span>Compact</span>
            </button>
            <button
              onClick={() => setCardDensity('flow')}
              className={`px-2.5 py-1 rounded text-xs font-semibold flex items-center gap-1 cursor-pointer transition-colors ${
                cardDensity === 'flow' ? 'bg-amber-500 text-black font-bold' : 'text-gray-400 hover:text-white'
              }`}
              title="Horizontal Filmstrip"
            >
              <Film className="w-3.5 h-3.5" />
              <span>Filmstrip</span>
            </button>
          </div>

          <button
            onClick={() => setShowInspector(!showInspector)}
            className={`px-2.5 py-1.5 rounded-lg border text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors ${
              showInspector 
                ? 'bg-gray-800 border-gray-700 text-amber-300' 
                : 'bg-gray-900 border-gray-800 text-gray-400 hover:text-white'
            }`}
          >
            <Eye className="w-3.5 h-3.5" />
            <span>{showInspector ? 'Hide Inspector' : 'Show Inspector'}</span>
          </button>

          {/* Clean Speech Bubbles Across All Panels */}
          <button
            onClick={handleToggleAllSpeechBubbles}
            disabled={isCleaningBubbles || scenes.length === 0}
            className={`px-2.5 py-1.5 rounded-lg border text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors ${
              areAnyBubblesCleaned
                ? 'bg-emerald-950/70 border-emerald-600 text-emerald-300 hover:bg-emerald-900/60'
                : 'bg-indigo-950/70 border-indigo-600/60 text-indigo-300 hover:bg-indigo-900/80'
            }`}
            title={areAnyBubblesCleaned ? "Restore original speech bubble text" : "Blank out dialogue in speech bubbles with clean white so artwork is clean for video recap"}
          >
            {areAnyBubblesCleaned ? (
              <>
                <Undo2 className="w-3.5 h-3.5 text-emerald-400" />
                <span>Restore Bubbles</span>
              </>
            ) : (
              <>
                <MessageSquare className={`w-3.5 h-3.5 text-indigo-400 ${isCleaningBubbles ? 'animate-spin' : ''}`} />
                <span>Clean Bubbles (Hide Text)</span>
              </>
            )}
          </button>

          {/* Auto-Curate & Trim Margins */}
          <button
            onClick={handleAutoCurateAndTrim}
            disabled={isAutoCurating || scenes.length === 0}
            className="px-2.5 py-1.5 rounded-lg bg-amber-950/60 border border-amber-600/50 text-amber-300 hover:bg-amber-900/60 text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
            title="Auto-trim blank gutter margins and purge scanlation credit slides"
          >
            <Wand2 className={`w-3.5 h-3.5 text-amber-400 ${isAutoCurating ? 'animate-spin' : ''}`} />
            <span>Auto-Curate & Trim</span>
          </button>

          {/* Auto-Slice Strips to Panels */}
          <button
            onClick={handleAutoSliceAllStrips}
            disabled={isAutoSlicing || scenes.length === 0}
            className="px-2.5 py-1.5 rounded-lg bg-cyan-950/70 border border-cyan-600/60 text-cyan-300 hover:bg-cyan-900/80 text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
            title="Automatically detect long vertical strips and slice them into clean individual recap panels"
          >
            <Scissors className={`w-3.5 h-3.5 text-cyan-400 ${isAutoSlicing ? 'animate-spin' : ''}`} />
            <span>{isAutoSlicing ? 'Slicing Strips...' : 'Auto-Slice Strips'}</span>
          </button>

          {/* Auto-Prune Promos & Text Cards (EasyOCR + Title Folding) */}
          <button
            onClick={handleAutoPruneAndOcr}
            disabled={isAutoPruning || isProcessing || scenes.length === 0}
            className="px-3 py-1.5 rounded-lg bg-red-950/60 hover:bg-red-900/80 border border-red-500/60 text-red-300 hover:text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-all shadow-md shadow-red-950/40"
            title="Scan dialogue with EasyOCR, purge scanlator/credits cards, and fold title cards into the story"
          >
            <Trash2 className={`w-3.5 h-3.5 text-red-400 ${isAutoPruning ? 'animate-spin' : ''}`} />
            <span>{isAutoPruning ? 'Pruning Cards...' : 'Auto-Prune Promos & Cards'}</span>
          </button>
        </div>
      </div>

      {/* Prune Notification Banner */}
      {pruneNotification && (
        <div className="p-3 rounded-xl bg-emerald-950/50 border border-emerald-500/50 text-emerald-200 text-xs font-bold flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{pruneNotification}</span>
        </div>
      )}

      {/* Progress / Status Banners */}
      {cleanProgress && (
        <div className="p-3 rounded-xl bg-indigo-950/80 border border-indigo-600/60 text-indigo-200 text-xs flex items-center gap-2.5 animate-pulse">
          <div className="w-3.5 h-3.5 border-2 border-indigo-400 border-t-transparent rounded-full animate-spin shrink-0" />
          <span className="font-semibold">{cleanProgress}</span>
        </div>
      )}

      {/* Processing Status Banner */}
      {isProcessing && statusMessage && (
        <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex items-center gap-2.5 animate-pulse">
          <div className="w-3.5 h-3.5 border-2 border-amber-400 border-t-transparent rounded-full animate-spin shrink-0" />
          <span className="font-medium">{statusMessage}</span>
        </div>
      )}

      {/* Main Workspace: Optional Left Inspector + Spacious Storyboard Grid */}
      <div className={`grid grid-cols-1 ${showInspector ? 'lg:grid-cols-12' : 'grid-cols-1'} gap-5 items-start`}>
        
        {/* Left: Selected Panel Inspector with Split / Merge / Motion Controls */}
        {showInspector && (
          <div className="lg:col-span-4 bg-[#0f1117] border border-gray-800 rounded-xl p-4 flex flex-col gap-3 shadow-xl sticky top-4">
            <div className="flex items-center justify-between border-b border-gray-800 pb-2">
              <span className="text-xs font-bold text-gray-300 flex items-center gap-1.5">
                <Eye className="w-3.5 h-3.5 text-amber-500" />
                Panel #{selectedPanelIdx + 1} Inspector
              </span>

              <button
                onClick={() => setLightboxImageUrl(activeScene?.imageUrl)}
                className="text-[11px] text-gray-400 hover:text-white flex items-center gap-1 cursor-pointer bg-gray-900 hover:bg-gray-800 px-2 py-1 rounded border border-gray-800"
              >
                <Maximize2 className="w-3 h-3" />
                Full View
              </button>
            </div>

            {/* Panel Artwork Box with uncropped preview */}
            <div className="relative w-full h-72 sm:h-80 bg-black rounded-lg border border-gray-800 overflow-hidden flex items-center justify-center p-2">
              {activeScene?.imageUrl ? (
                <img
                  src={activeScene.imageUrl}
                  alt={`Panel ${selectedPanelIdx + 1}`}
                  className="max-w-full max-h-full object-contain"
                />
              ) : (
                <span className="text-xs text-gray-500">No panel selected</span>
              )}

              <div className="absolute top-2 left-2 px-2 py-0.5 rounded bg-black/80 text-[11px] font-bold text-amber-400 border border-amber-500/30">
                Scene #{selectedPanelIdx + 1} of {scenes.length}
              </div>
            </div>

            {/* Flagged duplicate/filler notice in inspector */}
            {(activeScene?.isFlaggedForDeletion || activeScene?.isDuplicate) && (
              <div className="p-2.5 rounded-lg bg-amber-500/15 border border-amber-500/30 text-amber-200 text-xs flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                  <span className="text-[11px] font-medium">{activeScene.flagReason || 'Flagged duplicate/filler'}</span>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => onDeleteScene(selectedPanelIdx)}
                    className="px-2 py-0.5 rounded bg-red-600 hover:bg-red-500 text-white text-[10px] font-bold cursor-pointer"
                  >
                    Delete
                  </button>
                  <button
                    onClick={() => {
                      const updated = [...scenes];
                      updated[selectedPanelIdx] = { ...updated[selectedPanelIdx], isFlaggedForDeletion: false, isDuplicate: false };
                      onUpdateScenes(updated);
                    }}
                    className="px-2 py-0.5 rounded bg-gray-800 hover:bg-gray-700 text-gray-300 text-[10px] font-medium cursor-pointer"
                  >
                    Keep
                  </button>
                </div>
              </div>
            )}

            {/* Manual Split & Merge Actions */}
            <div className="flex flex-col gap-2 pt-1">
              <span className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">
                Panel Tools
              </span>

              {/* Clean Speech Bubble, Trim Margins & Manual Crop Quick Tools */}
              <div className="grid grid-cols-3 gap-1.5">
                <button
                  onClick={handleToggleSelectedBubble}
                  disabled={isCleaningBubbles}
                  className={`px-2 py-2 rounded-lg border text-xs font-bold flex flex-col items-center justify-center gap-1 cursor-pointer transition-colors ${
                    activeScene?.isSpeechBubbleCleaned
                      ? 'bg-emerald-950/50 border-emerald-500/50 text-emerald-300 hover:bg-emerald-900/50'
                      : 'bg-indigo-950/40 border-indigo-500/40 text-indigo-300 hover:bg-indigo-900/50'
                  }`}
                  title={activeScene?.isSpeechBubbleCleaned ? "Restore original speech bubble text" : "Blank out dialogue in speech bubbles for this panel"}
                >
                  {activeScene?.isSpeechBubbleCleaned ? (
                    <>
                      <Undo2 className="w-3.5 h-3.5 text-emerald-400" />
                      <span className="text-[10px]">Undo Bubbles</span>
                    </>
                  ) : (
                    <>
                      <MessageSquare className={`w-3.5 h-3.5 text-indigo-400 ${isCleaningBubbles ? 'animate-spin' : ''}`} />
                      <span className="text-[10px]">Clean Bubbles</span>
                    </>
                  )}
                </button>

                <button
                  onClick={handleTrimSelectedMargins}
                  disabled={isAutoCurating}
                  className="px-2 py-2 rounded-lg bg-gray-900 hover:bg-gray-800 border border-gray-700/80 text-gray-200 text-xs font-bold flex flex-col items-center justify-center gap-1 cursor-pointer transition-colors"
                  title="Auto-trim black/white empty margins to ensure artwork fills canvas"
                >
                  <Scissors className="w-3.5 h-3.5 text-amber-400" />
                  <span className="text-[10px]">Trim Margins</span>
                </button>

                <button
                  onClick={() => setCropModalSceneIdx(selectedPanelIdx)}
                  className="px-2 py-2 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/40 text-amber-300 text-xs font-bold flex flex-col items-center justify-center gap-1 cursor-pointer transition-colors"
                  title="Manually crop or trim panel margins"
                >
                  <Crop className="w-3.5 h-3.5 text-amber-400" />
                  <span className="text-[10px]">Manual Crop</span>
                </button>
              </div>

              {/* Split, Merge & Slice Tools */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  onClick={() => handleSliceSingleStrip(selectedPanelIdx)}
                  className="px-2.5 py-1.5 rounded-lg bg-cyan-500/10 hover:bg-cyan-500/20 border border-cyan-500/40 text-cyan-300 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                  title="Auto-slice this tall strip into multiple distinct recap scenes"
                >
                  <Scissors className="w-3.5 h-3.5" />
                  Slice into Panels
                </button>

                <button
                  onClick={() => handleSmartCropSingleStrip(selectedPanelIdx)}
                  className="px-2.5 py-1.5 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/40 text-amber-300 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                  title="Smart-crop this tall scene to a clean 16:9 recap action shot"
                >
                  <Crop className="w-3.5 h-3.5" />
                  Smart 16:9 Crop
                </button>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <button
                  onClick={() => onSplitScene(selectedPanelIdx)}
                  className="px-3 py-2 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/40 text-amber-300 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                  title="Split this panel horizontally into two separate scenes"
                >
                  <Scissors className="w-3.5 h-3.5" />
                  Split Panel (50%)
                </button>

                <button
                  onClick={() => onMergeScene(selectedPanelIdx)}
                  disabled={selectedPanelIdx >= scenes.length - 1}
                  className="px-3 py-2 rounded-lg bg-blue-500/10 hover:bg-blue-500/20 border border-blue-500/40 text-blue-300 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer transition-colors disabled:opacity-40"
                  title="Stitch vertically with the next panel"
                >
                  <Merge className="w-3.5 h-3.5" />
                  Merge with Next
                </button>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <button
                  onClick={() => onMoveScene(selectedPanelIdx, 'left')}
                  disabled={selectedPanelIdx === 0}
                  className="py-1.5 rounded-lg bg-gray-900 hover:bg-gray-800 border border-gray-800 text-gray-300 text-xs flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40"
                >
                  <MoveLeft className="w-3 h-3" />
                  Move Earlier
                </button>

                <button
                  onClick={() => onMoveScene(selectedPanelIdx, 'right')}
                  disabled={selectedPanelIdx >= scenes.length - 1}
                  className="py-1.5 rounded-lg bg-gray-900 hover:bg-gray-800 border border-gray-800 text-gray-300 text-xs flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40"
                >
                  <MoveRight className="w-3 h-3" />
                  Move Later
                </button>

                <button
                  onClick={() => onDeleteScene(selectedPanelIdx)}
                  disabled={scenes.length <= 1}
                  className="py-1.5 rounded-lg bg-red-950/40 hover:bg-red-900/60 border border-red-500/40 text-red-300 text-xs flex items-center justify-center gap-1 cursor-pointer disabled:opacity-40"
                >
                  <Trash2 className="w-3 h-3" />
                  Delete
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Right / Full: Storyboard Sequence */}
        <div className={`${showInspector ? 'lg:col-span-8' : 'col-span-1'} bg-[#0f1117] border border-gray-800 rounded-xl p-4 flex flex-col gap-3 shadow-xl`}>
          <div className="flex items-center justify-between border-b border-gray-800 pb-2.5">
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold text-gray-200">
                Timeline Storyboard Sequence
              </span>
              <span className="px-2 py-0.5 rounded bg-gray-900 border border-gray-800 text-[10px] text-gray-400 font-mono">
                {scenes.length} scenes
              </span>
            </div>

            <span className="text-[11px] text-gray-400">
              Click any panel to inspect or split
            </span>
          </div>

          {/* Flow View: Horizontal Scrollable Timeline */}
          {cardDensity === 'flow' && (
            <div className="flex items-start gap-4 overflow-x-auto pb-4 pt-1 scrollbar-thin scrollbar-thumb-gray-700">
              {scenes.map((scene, idx) => {
                const isSelected = idx === selectedPanelIdx;
                return (
                  <div
                    key={scene.id || idx}
                    onClick={() => setSelectedPanelIdx(idx)}
                    className={`shrink-0 w-64 rounded-xl border bg-black overflow-hidden cursor-pointer transition-all flex flex-col ${
                      isSelected
                        ? 'border-amber-500 ring-2 ring-amber-500/50 shadow-xl scale-[1.01]'
                        : 'border-gray-800 hover:border-gray-700'
                    }`}
                  >
                    <div className="relative w-full h-72 bg-black flex items-center justify-center p-2">
                      <img
                        src={scene.imageUrl}
                        alt={`Scene ${idx + 1}`}
                        className="max-w-full max-h-full object-contain"
                      />
                      <div className="absolute top-2 left-2 px-2 py-0.5 rounded bg-black/80 text-[10px] font-bold text-white border border-gray-700">
                        #{idx + 1}
                      </div>
                    </div>

                    <div className="p-2.5 bg-gray-950 border-t border-gray-800 flex items-center justify-between">
                      <div className="flex items-center gap-1">
                        <span className="text-[10px] font-mono text-gray-400">Panel {idx + 1}</span>
                        {(scene.isFlaggedForDeletion || scene.isDuplicate) && (
                          <span className="px-1.5 py-0.2 rounded bg-amber-500 text-black text-[8px] font-extrabold">
                            ⚠️ Duplicate
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          onClick={(e) => { e.stopPropagation(); setCropModalSceneIdx(idx); }}
                          className="p-1 rounded bg-gray-800 hover:bg-gray-700 text-amber-300 cursor-pointer"
                          title="Crop Panel Margins"
                        >
                          <Crop className="w-3 h-3" />
                        </button>
                        <button
                          onClick={(e) => { e.stopPropagation(); onSplitScene(idx); }}
                          className="p-1 rounded bg-amber-500/20 hover:bg-amber-500/40 text-amber-300 cursor-pointer"
                          title="Split"
                        >
                          <Scissors className="w-3 h-3" />
                        </button>
                        <button
                          onClick={(e) => { e.stopPropagation(); onMergeScene(idx); }}
                          disabled={idx >= scenes.length - 1}
                          className="p-1 rounded bg-blue-500/20 hover:bg-blue-500/40 text-blue-300 cursor-pointer disabled:opacity-30"
                          title="Merge"
                        >
                          <Merge className="w-3 h-3" />
                        </button>
                        <button
                          onClick={(e) => { e.stopPropagation(); onDeleteScene(idx); }}
                          disabled={scenes.length <= 1}
                          className="p-1 rounded bg-red-500/20 hover:bg-red-500/40 text-red-300 cursor-pointer disabled:opacity-30"
                          title="Delete"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Grid View: Large (Spacious) or Compact */}
          {cardDensity !== 'flow' && (
            <div className={`grid ${
              cardDensity === 'large'
                ? showInspector
                  ? 'grid-cols-1 sm:grid-cols-2 xl:grid-cols-3'
                  : 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-4'
                : showInspector
                  ? 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4'
                  : 'grid-cols-3 sm:grid-cols-4 lg:grid-cols-5'
            } gap-3.5 max-h-[720px] overflow-y-auto p-1 scrollbar-thin scrollbar-thumb-gray-700`}>
              {scenes.map((scene, idx) => {
                const isSelected = idx === selectedPanelIdx;

                return (
                  <div
                    key={scene.id || idx}
                    onClick={() => setSelectedPanelIdx(idx)}
                    className={`group relative rounded-xl border bg-black overflow-hidden cursor-pointer transition-all flex flex-col ${
                      isSelected
                        ? 'border-amber-500 ring-2 ring-amber-500/50 shadow-xl scale-[1.01]'
                        : (scene.isFlaggedForDeletion || scene.isDuplicate)
                        ? 'border-amber-500/60 bg-amber-950/20 hover:border-amber-400'
                        : 'border-gray-800 hover:border-gray-700'
                    }`}
                  >
                    {/* Artwork Container - uncropped with object-contain */}
                    <div className={`relative w-full ${
                      cardDensity === 'large' ? 'h-64 sm:h-72' : 'h-44 sm:h-48'
                    } bg-[#080808] flex items-center justify-center p-2`}>
                      <img
                        src={scene.imageUrl}
                        alt={`Scene ${idx + 1}`}
                        className="max-w-full max-h-full object-contain"
                        loading="lazy"
                      />

                      {/* Top Badges */}
                      <div className="absolute top-2 left-2 flex items-center gap-1">
                        <span className="px-2 py-0.5 rounded bg-black/85 text-[10px] font-bold text-white border border-gray-700">
                          #{idx + 1}
                        </span>
                        {(scene.isFlaggedForDeletion || scene.isDuplicate) && (
                          <span className="px-1.5 py-0.5 rounded bg-amber-500 text-black text-[9px] font-extrabold flex items-center gap-0.5" title={scene.flagReason || 'Duplicate panel'}>
                            ⚠️ Duplicate
                          </span>
                        )}
                        {scene.isSpeechBubbleCleaned && (
                          <span className="px-1.5 py-0.5 rounded bg-indigo-950/90 text-[9px] font-bold text-indigo-300 border border-indigo-500/50">
                            Text Blanked
                          </span>
                        )}
                        {scene.isMarginsTrimmed && (
                          <span className="px-1.5 py-0.5 rounded bg-amber-950/90 text-[9px] font-bold text-amber-300 border border-amber-500/50">
                            Trimmed
                          </span>
                        )}
                      </div>

                      {/* Hover Full Zoom Button */}
                      <button
                        onClick={(e) => { e.stopPropagation(); setLightboxImageUrl(scene.imageUrl); }}
                        className="absolute top-2 right-2 p-1.5 rounded-lg bg-black/80 text-gray-300 hover:text-white opacity-0 group-hover:opacity-100 transition-opacity"
                        title="Zoom Image"
                      >
                        <ZoomIn className="w-3.5 h-3.5" />
                      </button>

                      {/* Hover Quick Actions Bar */}
                      <div className="absolute inset-x-2 bottom-2 bg-black/90 backdrop-blur-xs border border-gray-700 rounded-lg p-1.5 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-between gap-1">
                        <span className="text-[10px] text-gray-300 font-bold pl-1">Scene #{idx + 1}</span>
                        <div className="flex items-center gap-1">
                          <button
                            onClick={(e) => { e.stopPropagation(); setCropModalSceneIdx(idx); }}
                            title="Crop Panel Margins"
                            className="p-1 rounded bg-gray-800 hover:bg-gray-700 text-amber-300 cursor-pointer"
                          >
                            <Crop className="w-3 h-3" />
                          </button>
                          <button
                            onClick={(e) => { e.stopPropagation(); onSplitScene(idx); }}
                            title="Split Panel into Two"
                            className="px-2 py-1 rounded bg-amber-500 hover:bg-amber-400 text-black font-bold text-[10px] flex items-center gap-1 cursor-pointer"
                          >
                            <Scissors className="w-2.5 h-2.5" />
                            <span>Split</span>
                          </button>
                          <button
                            onClick={(e) => { e.stopPropagation(); onMergeScene(idx); }}
                            title="Merge with Next"
                            disabled={idx >= scenes.length - 1}
                            className="p-1 rounded bg-blue-600 hover:bg-blue-500 text-white cursor-pointer disabled:opacity-30"
                          >
                            <Merge className="w-3 h-3" />
                          </button>
                          <button
                            onClick={(e) => { e.stopPropagation(); onDeleteScene(idx); }}
                            title="Delete Panel"
                            disabled={scenes.length <= 1}
                            className="p-1 rounded bg-red-600 hover:bg-red-500 text-white cursor-pointer disabled:opacity-30"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Bottom Metadata Bar */}
                    <div className="px-3 py-2 bg-gray-950 border-t border-gray-800 flex items-center justify-between text-[11px]">
                      <span className="text-gray-400 font-mono">Panel #{idx + 1}</span>
                      <div className="flex items-center gap-1.5">
                        <span className="px-1.5 py-0.5 rounded bg-gray-900 border border-gray-800 text-[10px] text-gray-400">
                          {scene.cameraMotion || 'zoom-in'}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

      </div>

      {/* Manual Crop Modal */}
      {cropModalSceneIdx !== null && scenes[cropModalSceneIdx] && (
        <ManualCropModal
          isOpen={true}
          imageUrl={scenes[cropModalSceneIdx].uncleanedImageUrl || scenes[cropModalSceneIdx].imageUrl}
          sceneTitle={`Panel #${cropModalSceneIdx + 1}`}
          onClose={() => setCropModalSceneIdx(null)}
          onSaveCrop={handleSaveCrop}
        />
      )}

      {/* Lightbox Zoom Modal */}
      {lightboxImageUrl && (
        <div
          className="fixed inset-0 z-50 bg-black/90 backdrop-blur-xs flex items-center justify-center p-4 cursor-zoom-out"
          onClick={() => setLightboxImageUrl(null)}
        >
          <div className="relative max-w-5xl max-h-[92vh] overflow-hidden" onClick={(e) => e.stopPropagation()}>
            <button
              onClick={() => setLightboxImageUrl(null)}
              className="absolute top-3 right-3 p-2 rounded-full bg-black/80 text-white hover:bg-gray-800 cursor-pointer border border-gray-700"
            >
              <X className="w-5 h-5" />
            </button>
            <img
              src={lightboxImageUrl}
              alt="Zoomed Panel"
              className="max-w-full max-h-[88vh] object-contain rounded-xl border border-gray-800 shadow-2xl"
            />
          </div>
        </div>
      )}

    </div>
  );
};
