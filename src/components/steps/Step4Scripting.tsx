import React, { useState } from 'react';
import { 
  FileText, 
  Volume2, 
  Sparkles, 
  ArrowRight, 
  ArrowLeft, 
  RefreshCw, 
  Sliders, 
  Play, 
  Check, 
  Music,
  Plus,
  Scissors,
  Users,
  Trash2,
  Crop,
  Zap,
  AlertTriangle,
  ExternalLink
} from 'lucide-react';
import { RecapProject, RecapScene } from '../../types/recap';
import { isBubbleBatchDone } from '../../utils/batchAssets';
import { VideoPlayer } from '../VideoPlayer';
import { SceneInspector } from '../SceneInspector';
import { Timeline } from '../Timeline';
import { Pass1SceneLedger } from '../Pass1SceneLedger';
import { CharacterDossierSheet } from '../CharacterDossierSheet';

interface Step4ScriptingProps {
  project: RecapProject;
  onUpdateProject: (p: RecapProject) => void;
  onRegenerateTTS: (sceneIndex: number) => Promise<void>;
  onCleanAllSpeechBubbles: () => void;
  onSynthesizeAllVoices?: () => Promise<void>;
  /**
   * One-click pipeline: blank bubbles + voice panels in parallel, then render
   * the 1080p video and upload it to YouTube as Unlisted. Resumable.
   */
  onRunEverything?: () => Promise<void> | void;
  /** True while the Run Everything prep pass is running in this tab. */
  isAutoPipelineRunning?: boolean;
  onRegenerateFullScript: () => Promise<void>;
  onAutoSliceStrips?: () => Promise<void>;
  /** Upgrade legacy auto/cross-fade/whip-zoom transitions to smart varied ones. */
  onUpgradeTransitions?: () => void;
  onPurgeJunkCards?: () => Promise<void>;
  onSplitScene: (index: number) => Promise<void>;
  onMergeScene: (index: number) => Promise<void>;
  onDeleteScene: (index: number) => void;
  onMoveScene: (index: number, direction: 'left' | 'right') => void;
  onAddScene: () => void;
  onProceedToExport: () => void;
  onBack: () => void;
  isGeneratingTTS: boolean;
  isGeneratingScript: boolean;
  /** True while the resumable "Blank All Speech Bubbles" batch is running. */
  isCleaningBubbles?: boolean;
  statusMessage: string;
  aiProviderStatus?: {
    gemini: boolean;
    nvidia: boolean;
    openrouter: boolean;
    checking: boolean;
  };
}

export const Step4Scripting: React.FC<Step4ScriptingProps> = ({
  project,
  onUpdateProject,
  onRegenerateTTS,
  onSynthesizeAllVoices,
  onRegenerateFullScript,
  onAutoSliceStrips,
  onUpgradeTransitions,
  onPurgeJunkCards,
  onCleanAllSpeechBubbles,
  onRunEverything,
  isAutoPipelineRunning = false,
  onSplitScene,
  onMergeScene,
  onDeleteScene,
  onMoveScene,
  onAddScene,
  onProceedToExport,
  onBack,
  isGeneratingTTS,
  isGeneratingScript,
  isCleaningBubbles = false,
  statusMessage,
  aiProviderStatus = { gemini: false, nvidia: false, openrouter: false, checking: true }
}) => {
  const [selectedSceneIndex, setSelectedSceneIndex] = useState<number>(0);
  const [activeTab, setActiveTab] = useState<'pass2-studio' | 'pass1-ledger' | 'character-dossier'>('pass2-studio');

  const selectedScene = project.scenes[selectedSceneIndex] || project.scenes[0] || null;
  const ledgerCount = project.sceneLedger?.length || project.scenes.length;

  // Audio readiness: export is only reachable once every narrated scene is voiced.
  const narratedScenes = project.scenes.filter(s => (s.narration || '').trim());
  const voicedCount = narratedScenes.filter(s => !!s.audioUrl).length;
  const missingVoices = narratedScenes.length - voicedCount;

  // Batch progress is derived from the saved scenes on every render, so after a
  // refresh the buttons still show exactly how many panels are done/remaining.
  const bubbleDoneCount = project.scenes.filter(s => isBubbleBatchDone(s)).length;
  const bubbleRemaining = project.scenes.length - bubbleDoneCount;

  // Run Everything pipeline state (persisted on the project).
  const autoPipeline = project.autoPipeline;
  const pipelineStage = autoPipeline?.stage;
  const prepRemaining = bubbleRemaining + missingVoices;
  const everythingDone = pipelineStage === 'done' && prepRemaining === 0;
  const autoPipelineInProgress = isAutoPipelineRunning;
  // Stage values that mean the last pipeline stopped before finishing its work:
  // blocked prep, a failed render/upload, or a refresh in the middle of a run.
  const autoPipelineResumable =
    !everythingDone &&
    !autoPipelineInProgress &&
    (pipelineStage === 'paused' ||
      pipelineStage === 'error' ||
      pipelineStage === 'render' ||
      pipelineStage === 'uploading' ||
      (pipelineStage === 'prep' && prepRemaining > 0));

  const runEverythingLabel = (() => {
    if (autoPipelineInProgress) {
      return `Running Everything… (blank ${bubbleDoneCount}/${project.scenes.length} · voice ${voicedCount}/${narratedScenes.length})`;
    }
    if (everythingDone) {
      return 'Everything Done — Uploaded to YouTube (Unlisted)';
    }
    if (autoPipelineResumable) {
      if (prepRemaining === 0) {
        return pipelineStage === 'uploading'
          ? 'Continue Everything (Resume Upload)'
          : 'Continue Everything (Render + Upload)';
      }
      return `Continue Everything (${bubbleRemaining} blank · ${missingVoices} voice left)`;
    }
    return 'Run Everything: Blank + Voice + Render + Upload (Unlisted)';
  })();

  const runEverythingDisabled =
    !onRunEverything ||
    autoPipelineInProgress ||
    everythingDone ||
    isGeneratingScript ||
    isGeneratingTTS ||
    isCleaningBubbles ||
    project.scenes.length === 0;

  const runEverythingTitle = (() => {
    if (everythingDone) {
      return 'All panels are blanked and voiced, and the video is uploaded to YouTube as Unlisted.';
    }
    if (autoPipelineInProgress) {
      return 'Blanking speech bubbles and voicing panels in parallel while the 1080p video chunks render in the background as soon as their scenes are ready. Every finished panel and rendered chunk is saved, so a refresh continues from where it stopped.';
    }
    if (autoPipelineResumable) {
      return 'Resumes from the last finished step: only panels still missing blanking or voice are processed (chunks already rendered in the background are kept), then the remaining chunks render and the video uploads to YouTube as Unlisted. Finished panels and chunks are never redone.';
    }
    return 'One click: blank all speech bubbles AND voice all panels in parallel while the 1080p video renders in the background chunk by chunk (chunks already rendered are reused), then finish the final video and upload it to YouTube as Unlisted. Progress is saved per panel and per chunk, so you can refresh or stop and continue later.';
  })();

  const pipelineNote = autoPipeline?.error || autoPipeline?.message || '';
  // A persisted pause message can go stale: the remaining panels may have been
  // finished afterwards with "Continue Voicing" / "Continue Blanking" (those
  // save scenes but do not run the pipeline). Never tell the user panels are
  // still pending when the live project says prep is complete.
  const prepPauseIsStale =
    !autoPipelineInProgress &&
    prepRemaining === 0 &&
    (pipelineStage === 'paused' || pipelineStage === 'error') &&
    /still to (blank|voice)|still pending/i.test(pipelineNote);
  const shownPipelineNote = prepPauseIsStale
    ? 'Prep is complete — every panel is blanked and voiced. Click "Continue Everything (Render + Upload)" to render the 1080p video and upload it to YouTube as Unlisted.'
    : pipelineNote;

  return (
    <div className="max-w-7xl mx-auto py-5 flex flex-col gap-5">
      
      {/* Step Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-gray-800 pb-3">
        <div>
          <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-purple-500/10 border border-purple-500/30 text-purple-300 text-xs font-bold mb-1">
            <FileText className="w-3.5 h-3.5" />
            <span>Step 4: AI Scripting & Narration Studio</span>
          </div>
          <h2 className="text-xl sm:text-2xl font-black text-white">
            Review Narration, Voiceover & 16:9 Presentation
          </h2>
          <p className="text-xs text-gray-400 mt-0.5">
            Crafted in the voice of top recap channels. Edit any line, regenerate voiceover in 1 click, or preview camera pan and motion.
          </p>
          {project.chapterStoryArc && (
            <div className="flex items-center gap-2 mt-1.5 flex-wrap">
              <span className="inline-flex items-center gap-1 text-[11px] px-2.5 py-0.5 rounded-md bg-blue-500/10 border border-blue-500/30 text-blue-300 font-medium">
                <Sparkles className="w-3 h-3 text-blue-400" />
                Story Arc Grounded: {project.chapterStoryArc.genreTone}
              </span>
              <span className="text-[11px] text-gray-400 truncate max-w-lg hidden sm:inline">
                {project.chapterStoryArc.synopsis}
              </span>
            </div>
          )}

          {/* Coverage report: panels in -> scenes out, with every skip explained. */}
          {project.scriptCoverage && (() => {
            const cov = project.scriptCoverage!;
            const sliced = cov.slicedPanels || cov.panels;
            // Honest denominator: scenes / sliced panels. Reporting scenes /
            // panels-shown-to-the-AI read "100%" while most of the chapter had
            // already been dropped before scripting.
            const pct = sliced > 0 ? Math.round((cov.scenes / sliced) * 100) : 0;
            const drops = cov.dropped || [];
            const warnings = cov.identityWarnings || [];
            const scriptWarnings = cov.scriptWarnings || [];
            const pruned = cov.prunedBeforeScript || Math.max(0, sliced - cov.panels);
            return (
              <div className="flex items-center gap-2 mt-1.5 flex-wrap text-[11px]">
                <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md border font-semibold ${
                  pct >= 85
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                    : 'bg-amber-500/10 border-amber-500/30 text-amber-300'
                }`}>
                  Coverage: {cov.scenes} of {sliced} sliced panels became scenes ({pct}%)
                </span>
                {pruned > 0 && (
                  <span className="text-gray-500">
                    {pruned} panel{pruned === 1 ? '' : 's'} left out before scripting (pruning / blank / text-card gates)
                  </span>
                )}
                {drops.length > 0 && (
                  <details className="text-gray-400">
                    <summary className="cursor-pointer hover:text-gray-200">
                      {drops.length} skipped — view reasons
                    </summary>
                    <ul className="mt-1 space-y-0.5 text-[10px] text-gray-500 max-h-64 overflow-y-auto">
                      {drops.map((d) => (
                        <li key={d.panelIndex}>
                          Panel #{d.panelIndex + 1}: {d.reason}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                {warnings.length > 0 && (
                  <details className="text-amber-300/80">
                    <summary className="cursor-pointer hover:text-amber-200">
                      {warnings.length} cast-label warning{warnings.length === 1 ? '' : 's'}
                    </summary>
                    <ul className="mt-1 space-y-0.5 text-[10px] text-amber-300/70">
                      {warnings.map((w, i) => <li key={i}>{w}</li>)}
                    </ul>
                  </details>
                )}
                {scriptWarnings.length > 0 && (
                  <details className="text-sky-300/80">
                    <summary className="cursor-pointer hover:text-sky-200">
                      {scriptWarnings.length} script warning{scriptWarnings.length === 1 ? '' : 's'}
                    </summary>
                    <ul className="mt-1 space-y-0.5 text-[10px] text-sky-300/70">
                      {scriptWarnings.map((w, i) => <li key={i}>{w}</li>)}
                    </ul>
                  </details>
                )}
              </div>
            );
          })()}
        </div>

        <div className="flex flex-col sm:flex-row items-start sm:items-center gap-2 sm:gap-3">
            {/* AI Provider Status Indicators */}
            <div className="hidden sm:flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-gray-900/50 border border-gray-800">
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

            {/* Narrator Voice Selector */}
            <div className="flex items-center gap-1.5 bg-gray-900 border border-gray-800 rounded-lg px-2 py-1.5 text-xs">
              <Volume2 className="w-3.5 h-3.5 text-purple-400" />
              <select
                value={project.settings.voice}
                onChange={(e) => {
                  onUpdateProject({
                    ...project,
                    settings: { ...project.settings, voice: e.target.value }
                  });
                }}
                className="bg-transparent text-gray-200 text-xs font-semibold focus:outline-none cursor-pointer pr-1"
              >
                <option value="en-US-AndrewNeural" className="bg-gray-900 text-white">Andrew (Ultra-Natural • Top YouTube)</option>
                <option value="en-US-BrianNeural" className="bg-gray-900 text-white">Brian (Expressive Storyteller)</option>
                <option value="en-US-ChristopherNeural" className="bg-gray-900 text-white">Christopher (Cinematic Deep)</option>
                <option value="en-US-GuyNeural" className="bg-gray-900 text-white">Guy (Action & Combat)</option>
                <option value="en-US-AvaNeural" className="bg-gray-900 text-white">Ava (Natural Expressive)</option>
                <option value="en-US-EricNeural" className="bg-gray-900 text-white">Eric (Calm Steady)</option>
              </select>
            </div>

            <button
              onClick={onBack}
              className="px-3 py-1.5 rounded-lg bg-gray-900 hover:bg-gray-800 border border-gray-800 text-gray-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Back to Slicing
            </button>

            {onAutoSliceStrips && (
              <button
                onClick={onAutoSliceStrips}
                disabled={isGeneratingScript}
                title="Auto-slice any multi-panel vertical strips so each scene panel is displayed one by one"
                className="px-3 py-1.5 rounded-lg bg-gray-900 hover:bg-gray-800 border border-gray-700 text-gray-300 hover:text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
              >
                <Scissors className="w-3.5 h-3.5 text-amber-400" />
                <span>Slice Strips</span>
              </button>
            )}

            {onUpgradeTransitions && (
              <button
                onClick={onUpgradeTransitions}
                disabled={isGeneratingScript || isGeneratingTTS}
                title="Upgrade legacy auto / cross-fade / whip-zoom transitions to beat-aware, non-repeating moves (manual picks are kept). Changes the export timeline hash, so re-render to see them."
                className="px-3 py-1.5 rounded-lg bg-gray-900 hover:bg-amber-950/40 border border-amber-500/30 text-gray-300 hover:text-amber-200 text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
              >
                <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                <span>Upgrade Transitions</span>
              </button>
            )}

            {onPurgeJunkCards && (
              <button
                onClick={onPurgeJunkCards}
                disabled={isGeneratingScript}
                title="Instantly detect and purge anti-scraper warnings, website detection cards, age ratings, and blank scenes"
                className="px-3 py-1.5 rounded-lg bg-gray-900 hover:bg-red-950/40 border border-gray-700 hover:border-red-500/40 text-gray-300 hover:text-red-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5 text-red-400" />
                <span>Purge Junk & Cards</span>
              </button>
            )}

            {onRunEverything && (
              <>
                <button
                  id="run-everything-btn"
                  onClick={() => void onRunEverything()}
                  disabled={runEverythingDisabled}
                  title={runEverythingTitle}
                  className={`px-4 py-2 rounded-xl text-xs font-extrabold flex items-center gap-1.5 shadow-lg transition-all cursor-pointer disabled:cursor-not-allowed disabled:shadow-none ${
                    everythingDone
                      ? 'bg-emerald-500/15 border border-emerald-500/50 text-emerald-300'
                      : autoPipelineResumable
                        ? 'bg-gradient-to-r from-amber-500 to-orange-600 hover:from-amber-400 hover:to-orange-500 text-black shadow-amber-500/20 disabled:opacity-80'
                        : 'bg-gradient-to-r from-amber-500 to-orange-600 hover:from-amber-400 hover:to-orange-500 text-black shadow-amber-500/20 disabled:opacity-50'
                  }`}
                >
                  {everythingDone ? (
                    <Check className="w-3.5 h-3.5" />
                  ) : (
                    <Zap className={`w-3.5 h-3.5 ${autoPipelineInProgress ? 'animate-pulse' : ''}`} />
                  )}
                  <span>{runEverythingLabel}</span>
                </button>
                {everythingDone && autoPipeline?.uploadedUrl && (
                  <a
                    href={autoPipeline.uploadedUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="px-3 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-300 text-xs font-semibold flex items-center gap-1.5 transition-colors"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    Open on YouTube (Unlisted)
                  </a>
                )}
              </>
            )}

            <button
              onClick={onCleanAllSpeechBubbles}
              disabled={isGeneratingScript || isGeneratingTTS || bubbleRemaining === 0}
              title={
                bubbleRemaining === 0
                  ? `All ${project.scenes.length} panels are already blanked and saved`
                  : bubbleDoneCount > 0
                    ? `Resume — ${bubbleDoneCount}/${project.scenes.length} panels done. Continues with the remaining ${bubbleRemaining}; finished panels are never redone.`
                    : 'Blank speech bubble text (white box) in all scenes. Progress is saved per panel, so a refresh or second click continues where it left off.'
              }
              className="px-3 py-1.5 rounded-lg bg-gray-900 hover:bg-violet-950/40 border border-violet-500/40 text-gray-300 hover:text-violet-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
            >
              <Crop className={`w-3.5 h-3.5 text-violet-400 ${isCleaningBubbles ? 'animate-pulse' : ''}`} />
              <span>
                {isCleaningBubbles
                  ? `Blanking Bubbles... (${bubbleDoneCount}/${project.scenes.length})`
                  : bubbleRemaining === 0
                    ? `All Bubbles Blanked (${project.scenes.length}/${project.scenes.length})`
                    : bubbleDoneCount > 0
                      ? `Continue Blanking Bubbles (${bubbleRemaining} left)`
                      : 'Blank All Speech Bubbles'}
              </span>
            </button>

            <button
              onClick={() => onRegenerateFullScript()}
              disabled={isGeneratingScript}
              title="Re-run EasyOCR and Vision across scenes, purge promo cards, fold title cards, and regenerate grounded recap narration"
              className="px-3.5 py-1.5 rounded-lg bg-gradient-to-r from-amber-500/20 to-amber-600/20 hover:from-amber-500/30 hover:to-amber-600/30 border border-amber-500/50 text-amber-300 hover:text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-all shadow"
            >
              <RefreshCw className={`w-3.5 h-3.5 text-amber-400 ${isGeneratingScript ? 'animate-spin' : ''}`} />
              <span>{isGeneratingScript ? 'Pruning & Re-Scripting...' : `Re-Analyze & Prune Script (${project.scenes.length} Scenes)`}</span>
            </button>

            {onSynthesizeAllVoices && (
              <button
                onClick={onSynthesizeAllVoices}
                disabled={isGeneratingTTS || isGeneratingScript || missingVoices === 0}
                title={
                  missingVoices === 0
                    ? `All ${narratedScenes.length} narrated panels already have cloned-voice audio`
                    : voicedCount > 0
                      ? `Resume — ${voicedCount}/${narratedScenes.length} narrated panels voiced. Continues with the remaining ${missingVoices}; finished panels are never redone.`
                      : 'Voice every narrated panel. Each finished clip is saved, so a refresh or second click continues where it left off.'
                }
                className="px-3 py-1.5 rounded-lg bg-purple-900/40 hover:bg-purple-800/60 border border-purple-600/50 text-purple-200 text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
              >
                <Volume2 className={`w-3.5 h-3.5 ${isGeneratingTTS ? 'animate-pulse text-purple-400' : ''}`} />
                <span>
                  {isGeneratingTTS
                    ? `Voicing Panels... (${voicedCount}/${narratedScenes.length})`
                    : missingVoices === 0
                      ? `All Panels Voiced (${narratedScenes.length}/${narratedScenes.length})`
                      : voicedCount > 0
                        ? `Continue Voicing (${missingVoices} left)`
                        : 'Voice All Panels'}
                </span>
              </button>
            )}

            <span
              title={
                missingVoices > 0
                  ? 'Export stays locked until these scenes are voiced; proceeding generates them first'
                  : 'Every narrated scene has cloned-voice audio'
              }
              className={`px-2 py-1 rounded-md border text-[11px] font-bold whitespace-nowrap ${
                missingVoices > 0
                  ? 'bg-amber-500/10 border-amber-500/40 text-amber-300'
                  : 'bg-emerald-500/10 border-emerald-500/40 text-emerald-300'
              }`}
            >
              {missingVoices > 0 ? `${missingVoices} need voice` : `${voicedCount}/${narratedScenes.length} voiced`}
            </span>

            <button
              onClick={onProceedToExport}
              disabled={isGeneratingTTS}
              className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-black font-extrabold text-xs flex items-center gap-1.5 shadow-lg shadow-amber-500/20 cursor-pointer transition-all disabled:opacity-50"
            >
              <span>{missingVoices > 0 ? 'Generate Audio & Export' : 'Proceed to Export & YouTube'}</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Run Everything pipeline status: last message / error from the persisted stage */}
        {autoPipeline && !autoPipelineInProgress && shownPipelineNote && (
          <div
            className={`p-3 rounded-xl border text-xs flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 ${
              pipelineStage === 'done'
                ? 'bg-emerald-500/10 border-emerald-500/40 text-emerald-200'
                : prepPauseIsStale
                  ? 'bg-sky-500/10 border-sky-500/40 text-sky-100'
                  : pipelineStage === 'paused' || pipelineStage === 'error'
                    ? 'bg-amber-500/10 border-amber-500/40 text-amber-200'
                    : 'bg-sky-500/10 border-sky-500/40 text-sky-100'
            }`}
          >
            <div className="flex items-start gap-2">
              {pipelineStage === 'done' ? (
                <Check className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              ) : prepPauseIsStale ? (
                <Check className="w-4 h-4 text-sky-400 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              )}
              <span>
                <span className="font-bold">Run Everything:</span> {shownPipelineNote}
              </span>
            </div>
            {autoPipeline.uploadedUrl && (
              <a
                href={autoPipeline.uploadedUrl}
                target="_blank"
                rel="noreferrer"
                className="px-3 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-300 text-xs font-semibold flex items-center gap-1.5 shrink-0"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                Open on YouTube (Unlisted)
              </a>
            )}
          </div>
        )}

        {/* Two-Pass Workspace Mode Switcher Tabs */}
        <div className="flex items-center gap-2 border-b border-gray-800 pb-2">
        <button
          id="pass2-studio-tab-btn"
          onClick={() => setActiveTab('pass2-studio')}
          className={`px-3.5 py-1.5 rounded-lg text-xs font-bold flex items-center gap-2 cursor-pointer transition-all ${
            activeTab === 'pass2-studio'
              ? 'bg-purple-600 text-white shadow-md shadow-purple-600/30'
              : 'bg-gray-900 border border-gray-800 text-gray-400 hover:text-white hover:bg-gray-800'
          }`}
        >
          <FileText className="w-3.5 h-3.5" />
          <span>Pass 2: Video Player & Script Studio ({project.scenes.length} Scenes)</span>
        </button>

        <button
          id="pass1-ledger-tab-btn"
          onClick={() => setActiveTab('pass1-ledger')}
          className={`px-3.5 py-1.5 rounded-lg text-xs font-bold flex items-center gap-2 cursor-pointer transition-all ${
            activeTab === 'pass1-ledger'
              ? 'bg-amber-500 text-black shadow-md shadow-amber-500/30 font-black'
              : 'bg-gray-900 border border-gray-800 text-gray-400 hover:text-amber-300 hover:bg-gray-800'
          }`}
        >
          <Sparkles className="w-3.5 h-3.5 text-amber-400" />
          <span>Pass 1: Scene Ledger & Descriptions ({ledgerCount} Panels Labeled)</span>
        </button>

        <button
          id="character-dossier-tab-btn"
          onClick={() => setActiveTab('character-dossier')}
          className={`px-3.5 py-1.5 rounded-lg text-xs font-bold flex items-center gap-2 cursor-pointer transition-all ${
            activeTab === 'character-dossier'
              ? 'bg-blue-600 text-white shadow-md shadow-blue-600/30'
              : 'bg-gray-900 border border-gray-800 text-gray-400 hover:text-blue-300 hover:bg-gray-800'
          }`}
        >
          <Users className="w-3.5 h-3.5 text-blue-400" />
          <span>Character Sheet & Wardrobe ({project.characterDossier?.length ?? 0} Cast)</span>
        </button>
      </div>

      {/* Status banner */}
      {(isGeneratingTTS || isGeneratingScript) && statusMessage && (
        <div className="p-3.5 rounded-xl bg-purple-500/10 border border-purple-500/30 text-purple-200 text-xs flex items-center gap-2.5 animate-pulse">
          <div className="w-3.5 h-3.5 border-2 border-purple-400 border-t-transparent rounded-full animate-spin shrink-0" />
          <span className="font-medium">{statusMessage}</span>
        </div>
      )}

      {/* Tab 1: Pass 1 Scene Ledger & Descriptions Area */}
      {activeTab === 'pass1-ledger' && (
        <Pass1SceneLedger
          project={project}
          onUpdateProject={onUpdateProject}
          onRegenerateScriptFromLedger={onRegenerateFullScript}
          isGeneratingScript={isGeneratingScript}
          onSwitchToPass2={() => setActiveTab('pass2-studio')}
        />
      )}

      {/* Tab 3: Character Sheet & Wardrobe Dossier */}
      {activeTab === 'character-dossier' && (
        <CharacterDossierSheet
          project={project}
          onUpdateProject={onUpdateProject}
          onSwitchToStudio={() => setActiveTab('pass2-studio')}
        />
      )}

      {/* Tab 2: Pass 2 Video Player & Script Studio */}
      {activeTab === 'pass2-studio' && (
        <>
          {/* Video Player & Inspector Split */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* Left: 16:9 Canvas Player */}
            <div className="lg:col-span-7">
              <VideoPlayer
                project={project}
                currentSceneIndex={selectedSceneIndex}
                onSelectScene={setSelectedSceneIndex}
                onUpdateSettings={(s) => onUpdateProject({ ...project, settings: s })}
              />
            </div>

            {/* Right: Scene Inspector & TTS generator */}
            <div className="lg:col-span-5">
              <SceneInspector
                scene={selectedScene}
                sceneIndex={selectedSceneIndex}
                totalScenes={project.scenes.length}
                onUpdateScene={(updated) => {
                  const sc = [...project.scenes];
                  sc[selectedSceneIndex] = updated;
                  onUpdateProject({ ...project, scenes: sc });
                }}
                onSplitScene={onSplitScene}
                onMergeScene={onMergeScene}
                onDeleteScene={onDeleteScene}
                onRegenerateTTS={onRegenerateTTS}
                isGeneratingTTS={isGeneratingTTS}
              />
            </div>
          </div>

          {/* Storyboard Timeline */}
          <Timeline
            scenes={project.scenes}
            selectedIndex={selectedSceneIndex}
            onSelectScene={setSelectedSceneIndex}
            onDeleteScene={onDeleteScene}
            onMoveScene={onMoveScene}
            onSplitScene={onSplitScene}
            onMergeScene={onMergeScene}
            onAddScene={onAddScene}
          />
        </>
      )}

    </div>
  );
};

