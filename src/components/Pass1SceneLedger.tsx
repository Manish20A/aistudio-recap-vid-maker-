import React, { useMemo, useState } from 'react';
import { 
  Sparkles, 
  FileText, 
  RefreshCw, 
  Check, 
  AlertTriangle, 
  Copy, 
  Eye, 
  ShieldCheck, 
  Filter,
  Layers,
  ArrowRight,
  BookOpen
} from 'lucide-react';
import { RecapProject, SceneLedgerItem, RecapScene } from '../types/recap';

interface Pass1SceneLedgerProps {
  project: RecapProject;
  onUpdateProject: (p: RecapProject) => void;
  onRegenerateScriptFromLedger: () => Promise<void>;
  isGeneratingScript: boolean;
  onSwitchToPass2: () => void;
}

export const Pass1SceneLedger: React.FC<Pass1SceneLedgerProps> = ({
  project,
  onUpdateProject,
  onRegenerateScriptFromLedger,
  isGeneratingScript,
  onSwitchToPass2
}) => {
  const [filterMode, setFilterMode] = useState<'all' | 'kept' | 'pruned'>('all');
  const [copiedNotification, setCopiedNotification] = useState(false);
  // The ledger can hold ~5000 panels. Rendering every card (with an <img>, two
  // textareas and O(n) lookups each) on every Studio re-render starved the
  // background renderer; only a page at a time is mounted now.
  const LEDGER_PAGE = 40;
  const [visibleCount, setVisibleCount] = useState(LEDGER_PAGE);

  // Derive ledger items either from explicit project.sceneLedger or from scenes
  const rawLedger: SceneLedgerItem[] = (project.sceneLedger && project.sceneLedger.length > 0)
    ? project.sceneLedger
    : project.scenes.map((s, idx) => ({
        sceneIndex: idx,
        panelIndex: s.panelIndex ?? idx,
        label: `[ SCENE #${idx + 1} ]`,
        visualDescription: s.visualDescription || 'Story action progression',
        ocrText: s.ocrText || '',
        characters: s.charactersPresent || ['Protagonist'],
        keep: !s.isFlaggedForDeletion,
        flagReason: s.flagReason || '',
        titleFoldedText: s.titleFoldedText || ''
      }));

  const filteredItems = rawLedger.filter(item => {
    if (filterMode === 'kept') return item.keep;
    if (filterMode === 'pruned') return !item.keep;
    return true;
  });

  const keptCount = rawLedger.filter(i => i.keep).length;
  const prunedCount = rawLedger.filter(i => !i.keep).length;

  // Precomputed lookups (rebuilt only when the underlying arrays change) so
  // rendering N visible cards is O(N) instead of O(N * totalScenes).
  const rawIndexByKey = useMemo(() => {
    const map = new Map<string, number>();
    rawLedger.forEach((r, i) => map.set(`${r.panelIndex}:${r.sceneIndex}`, i));
    return map;
  }, [rawLedger]);
  const sceneByPanelIndex = useMemo(() => {
    const map = new Map<number, RecapScene>();
    for (const s of project.scenes) {
      if (s.panelIndex !== undefined && !map.has(s.panelIndex)) map.set(s.panelIndex, s);
    }
    return map;
  }, [project.scenes]);
  const shownItems = filteredItems.slice(0, visibleCount);

  const handleUpdateItem = (index: number, updates: Partial<SceneLedgerItem>) => {
    const updatedLedger = [...rawLedger];
    const target = { ...updatedLedger[index], ...updates };
    updatedLedger[index] = target;

    // Also mirror to active scenes if matching panelIndex exists
    const updatedScenes = project.scenes.map(s => {
      if (s.panelIndex === target.panelIndex || (s.panelIndex === undefined && target.sceneIndex === project.scenes.indexOf(s))) {
        return {
          ...s,
          visualDescription: target.visualDescription,
          ocrText: target.ocrText,
          charactersPresent: target.characters,
          titleFoldedText: target.titleFoldedText,
          isFlaggedForDeletion: !target.keep,
          flagReason: target.flagReason
        };
      }
      return s;
    });

    onUpdateProject({
      ...project,
      scenes: updatedScenes,
      sceneLedger: updatedLedger,
      updatedAt: Date.now()
    });
  };

  const handleCopyMarkdown = () => {
    const mdLines = [
      `# Pass 1 Scene Ledger: ${project.seriesTitle} (${project.chapterTitle})`,
      `Total Panels Scanned: ${rawLedger.length} | Kept Story Scenes: ${keptCount} | Pruned Cards: ${prunedCount}\n`,
      '---\n'
    ];

    rawLedger.forEach(item => {
      mdLines.push(`### ${item.label} (Panel #${item.panelIndex})`);
      mdLines.push(`- **Status**: ${item.keep ? '✅ Kept (Story Scene)' : `⚠️ Pruned (${item.flagReason || 'Title Card/Promo'})`}`);
      if (item.titleFoldedText) {
        mdLines.push(`- **Folded Lore Context**: "${item.titleFoldedText}"`);
      }
      mdLines.push(`- **Visual Action**: ${item.visualDescription || 'Story action progression'}`);
      mdLines.push(`- **Speech Bubbles (OCR)**: ${item.ocrText ? `"${item.ocrText}"` : 'None'}`);
      mdLines.push(`- **Characters**: ${(item.characters && item.characters.length > 0) ? item.characters.join(', ') : 'Protagonist'}`);
      mdLines.push('');
    });

    navigator.clipboard.writeText(mdLines.join('\n')).then(() => {
      setCopiedNotification(true);
      setTimeout(() => setCopiedNotification(false), 2500);
    });
  };

  return (
    <div className="flex flex-col gap-4">
      {/* Top Banner & Action Controls */}
      <div className="bg-gradient-to-r from-amber-500/10 via-purple-500/10 to-blue-500/10 border border-amber-500/30 rounded-xl p-4 flex flex-col md:flex-row items-start md:items-center justify-between gap-4 shadow-lg">
        <div className="flex items-start gap-3">
          <div className="w-9 h-9 rounded-lg bg-amber-500/20 border border-amber-500/40 flex items-center justify-center shrink-0 mt-0.5">
            <BookOpen className="w-5 h-5 text-amber-400" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-bold text-white uppercase tracking-wider">
                Pass 1: Vision, Dialogue & Scene Descriptions Ledger
              </h3>
              <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30">
                Ground Truth for Pass 2
              </span>
            </div>
            <p className="text-xs text-gray-300 mt-1 max-w-2xl leading-relaxed">
              Every panel is scanned and labeled with its visual action and speech bubbles below. The AI uses these exact descriptions as its ground truth to generate the high-retention recap narration in Pass 2.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5 shrink-0 flex-wrap">
          <button
            onClick={handleCopyMarkdown}
            className="px-3 py-1.5 rounded-lg bg-gray-900 hover:bg-gray-800 border border-gray-700 text-gray-300 hover:text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            {copiedNotification ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-400" />
                <span className="text-emerald-400">Copied Markdown!</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5 text-gray-400" />
                <span>Copy Ledger</span>
              </>
            )}
          </button>

          <button
            onClick={onRegenerateScriptFromLedger}
            disabled={isGeneratingScript}
            className="px-4 py-2 rounded-xl bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-black font-extrabold text-xs flex items-center gap-1.5 shadow-lg shadow-amber-500/20 cursor-pointer disabled:opacity-50 transition-all"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isGeneratingScript ? 'animate-spin' : ''}`} />
            <span>{isGeneratingScript ? 'Writing Pass 2 Script...' : '⚡ Generate Pass 2 Script from Ledger'}</span>
          </button>

          <button
            onClick={onSwitchToPass2}
            className="px-3.5 py-2 rounded-xl bg-purple-600 hover:bg-purple-500 text-white font-bold text-xs flex items-center gap-1.5 shadow-md shadow-purple-600/20 cursor-pointer transition-all"
          >
            <span>View Pass 2 Studio</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Filter Tabs */}
      <div className="flex items-center justify-between border-b border-gray-800 pb-2.5">
        <div className="flex items-center gap-2">
          <button
            onClick={() => setFilterMode('all')}
            className={`px-3 py-1 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
              filterMode === 'all'
                ? 'bg-gray-800 text-white border border-gray-700'
                : 'text-gray-400 hover:text-gray-200'
            }`}
          >
            All Panels ({rawLedger.length})
          </button>
          <button
            onClick={() => setFilterMode('kept')}
            className={`px-3 py-1 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
              filterMode === 'kept'
                ? 'bg-emerald-950/80 text-emerald-300 border border-emerald-700/60'
                : 'text-gray-400 hover:text-emerald-300'
            }`}
          >
            Kept Story Scenes ({keptCount})
          </button>
          <button
            onClick={() => setFilterMode('pruned')}
            className={`px-3 py-1 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
              filterMode === 'pruned'
                ? 'bg-amber-950/80 text-amber-300 border border-amber-700/60'
                : 'text-gray-400 hover:text-amber-300'
            }`}
          >
            Pruned Cards / Promos ({prunedCount})
          </button>
        </div>

        <span className="text-[11px] text-gray-500 hidden sm:inline">
          Showing {filteredItems.length} of {rawLedger.length} panels
        </span>
      </div>

      {/* Ledger Cards Grid */}
      <div className="flex flex-col gap-3">
        {shownItems.map((item, idx) => {
          const originalIndex = rawIndexByKey.get(`${item.panelIndex}:${item.sceneIndex}`) ?? -1;
          const activeIndex = originalIndex !== -1 ? originalIndex : idx;
          const matchingScene = sceneByPanelIndex.get(item.panelIndex) || project.scenes[item.sceneIndex];
          const imgUrl = matchingScene?.imageUrl || matchingScene?.uncleanedImageUrl || matchingScene?.originalImageUrl || '';

          return (
            <div
              key={`ledger-${item.panelIndex}-${item.sceneIndex}`}
              className={`rounded-xl border p-3.5 flex flex-col md:flex-row gap-4 transition-all ${
                item.keep
                  ? 'bg-gray-950/80 border-gray-800 hover:border-gray-700'
                  : 'bg-gray-950/40 border-gray-850 opacity-75'
              }`}
            >
              {/* Left Column: Panel Thumbnail & Badges */}
              <div className="flex flex-col gap-2 w-full md:w-40 shrink-0">
                <div className="relative w-full h-44 bg-black rounded-lg border border-gray-800 overflow-hidden flex items-center justify-center">
                  {imgUrl ? (
                    <img
                      src={imgUrl}
                      alt={item.label}
                      className="w-full h-full object-contain"
                    />
                  ) : (
                    <div className="text-gray-600 text-xs font-mono">No Image</div>
                  )}
                  <div className="absolute top-1.5 left-1.5 px-2 py-0.5 rounded bg-black/80 border border-amber-500/40 text-amber-300 text-[10px] font-black tracking-wider">
                    {item.label}
                  </div>
                </div>

                {/* Keep / Prune Toggle */}
                <button
                  onClick={() => handleUpdateItem(activeIndex, { keep: !item.keep, flagReason: item.keep ? 'User marked as prune' : '' })}
                  className={`w-full py-1 px-2 rounded text-[11px] font-bold flex items-center justify-center gap-1.5 cursor-pointer transition-colors border ${
                    item.keep
                      ? 'bg-emerald-950/40 border-emerald-700/60 text-emerald-300 hover:bg-emerald-950/70'
                      : 'bg-amber-950/40 border-amber-700/60 text-amber-300 hover:bg-amber-950/70'
                  }`}
                >
                  {item.keep ? (
                    <>
                      <Check className="w-3 h-3 text-emerald-400" />
                      <span>Kept (Story Scene)</span>
                    </>
                  ) : (
                    <>
                      <AlertTriangle className="w-3 h-3 text-amber-400" />
                      <span>Pruned ({item.flagReason || 'Card/Promo'})</span>
                    </>
                  )}
                </button>
              </div>

              {/* Right Column: Ground Truth Visual Description & Dialogue */}
              <div className="flex-1 flex flex-col gap-2.5">
                {/* Header row with character & status */}
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-black text-amber-400 tracking-wide">
                      {item.label}
                    </span>
                    <span className="text-[11px] text-gray-400 font-mono">
                      Panel Index #{item.panelIndex}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <span className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide">Characters:</span>
                    <input
                      type="text"
                      value={(item.characters || []).join(', ')}
                      onChange={(e) => {
                        const splitted = e.target.value.split(',').map(s => s.trim()).filter(Boolean);
                        handleUpdateItem(activeIndex, { characters: splitted });
                      }}
                      placeholder="e.g. Protagonist, Guild Leader"
                      className="bg-gray-900 border border-gray-800 rounded px-2 py-0.5 text-xs text-blue-300 placeholder-gray-600 focus:outline-none focus:border-blue-500 w-44"
                    />
                  </div>
                </div>

                {/* Folded Title / Lore Notice if applicable */}
                {item.titleFoldedText && (
                  <div className="p-2 rounded-lg bg-blue-950/40 border border-blue-800/50 text-blue-200 text-xs flex items-center gap-2">
                    <span className="font-bold text-blue-400 uppercase text-[10px] tracking-wider shrink-0">Folded Lore:</span>
                    <span className="italic font-medium">"{item.titleFoldedText}"</span>
                  </div>
                )}

                {/* Visual Action Description (Ground Truth) */}
                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold text-gray-300 uppercase tracking-wide flex items-center gap-1.5">
                    <Sparkles className="w-3 h-3 text-cyan-400" />
                    <span>Visual Action (What is actually happening on screen):</span>
                  </label>
                  <textarea
                    rows={2}
                    value={item.visualDescription || ''}
                    onChange={(e) => handleUpdateItem(activeIndex, { visualDescription: e.target.value })}
                    placeholder="Describe the visible characters, poses, weapons, and action in this panel..."
                    className="w-full bg-gray-900 border border-gray-800 focus:border-cyan-500 rounded-lg p-2 text-xs text-gray-200 placeholder-gray-600 focus:outline-none focus:ring-1 focus:ring-cyan-500 transition-colors resize-none leading-relaxed"
                  />
                </div>

                {/* Speech Bubbles / OCR Dialogue */}
                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold text-gray-300 uppercase tracking-wide flex items-center gap-1.5">
                    <FileText className="w-3 h-3 text-amber-400" />
                    <span>Extracted Dialogue / Speech Bubbles (OCR):</span>
                  </label>
                  <textarea
                    rows={2}
                    value={item.ocrText || ''}
                    onChange={(e) => handleUpdateItem(activeIndex, { ocrText: e.target.value })}
                    placeholder="Extracted speech bubbles, sound effects, or captions..."
                    className="w-full bg-gray-900 border border-gray-800 focus:border-amber-500 rounded-lg p-2 text-xs text-blue-200 placeholder-gray-600 focus:outline-none focus:ring-1 focus:ring-amber-500 transition-colors resize-none leading-relaxed"
                  />
                </div>

                {/* 3-Level Continuity & Negative Constraints */}
                {item.continuity && (
                  <div className="flex flex-col gap-1.5 p-2 rounded-lg bg-gray-950/70 border border-gray-800 text-[11px] leading-relaxed">
                    <div className="flex items-center gap-1.5 text-cyan-400 font-bold uppercase tracking-wider text-[9px]">
                      <ArrowRight className="w-3 h-3" />
                      <span>3-Level Narrative Progression (Continuous Aperture)</span>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-gray-300">
                      <div className="bg-gray-900/80 p-1.5 rounded border border-gray-800/80">
                        <span className="text-[9px] text-gray-500 font-bold uppercase block">1. Just Happened:</span>
                        <span className="text-gray-300 text-[10px]">{item.continuity.whatJustHappened}</span>
                      </div>
                      <div className="bg-gray-900/80 p-1.5 rounded border border-cyan-900/40">
                        <span className="text-[9px] text-cyan-400 font-bold uppercase block">2. Happening Now:</span>
                        <span className="text-gray-200 text-[10px]">{item.continuity.whatIsHappeningNow}</span>
                      </div>
                      <div className="bg-gray-900/80 p-1.5 rounded border border-gray-800/80">
                        <span className="text-[9px] text-indigo-400 font-bold uppercase block">3. Leading Toward:</span>
                        <span className="text-gray-300 text-[10px]">{item.continuity.whereIsThisLeading}</span>
                      </div>
                    </div>
                    {item.bannedAssumptions && item.bannedAssumptions.length > 0 && (
                      <div className="flex items-center gap-1.5 mt-0.5 text-[10px] text-rose-300 bg-rose-950/30 px-2 py-0.5 rounded border border-rose-900/40">
                        <span className="font-bold uppercase tracking-wider text-[9px] text-rose-400">Banned Assumptions:</span>
                        <span>{item.bannedAssumptions.join(' • ')}</span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {filteredItems.length > shownItems.length && (
          <div className="flex items-center justify-center gap-2 py-2">
            <button
              onClick={() => setVisibleCount((n) => n + LEDGER_PAGE)}
              className="px-4 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-200 text-xs font-bold cursor-pointer"
            >
              Show {Math.min(LEDGER_PAGE, filteredItems.length - shownItems.length)} more
              ({filteredItems.length - shownItems.length} remaining)
            </button>
            <button
              onClick={() => setVisibleCount(filteredItems.length)}
              className="px-3 py-1.5 rounded-lg bg-gray-900 border border-gray-800 hover:bg-gray-800 text-gray-400 text-xs font-semibold cursor-pointer"
            >
              Show all ({filteredItems.length})
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
