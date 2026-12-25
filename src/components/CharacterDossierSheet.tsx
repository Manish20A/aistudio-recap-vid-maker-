import React, { useState } from 'react';
import { 
  Users, 
  Shield, 
  Shirt, 
  Plus, 
  Trash2, 
  Sparkles, 
  Tag, 
  Eye, 
  ChevronRight, 
  ArrowRight, 
  X, 
  Swords, 
  Heart, 
  Compass, 
  UserCheck,
  Zap,
  ShieldCheck,
  AlertTriangle,
  FileText,
  RefreshCw
} from 'lucide-react';
import { CharacterDossierItem, CharacterRelationship, CharacterPowerUpState, RecapProject } from '../types/recap';
import { buildPageTextRequests, fetchPageTextMaps, mergePageTextMaps, pageTextCoverageWarnings, pageTextRequestUrls } from '../utils/pageTextMapClient';

interface CharacterDossierSheetProps {
  project: RecapProject;
  onUpdateProject: (p: RecapProject) => void;
  onSwitchToStudio?: () => void;
}

export const CharacterDossierSheet: React.FC<CharacterDossierSheetProps> = ({
  project,
  onUpdateProject,
  onSwitchToStudio
}) => {
  const initialDossier: CharacterDossierItem[] = project.characterDossier && project.characterDossier.length > 0
    ? project.characterDossier
    : [];

  const [dossier, setDossier] = useState<CharacterDossierItem[]>(initialDossier);
  const [selectedCharId, setSelectedCharId] = useState<string>(initialDossier[0]?.id || '');
  const [newTagInput, setNewTagInput] = useState<string>('');
  const [newAliasInput, setNewAliasInput] = useState<string>('');
  const [newOutfitName, setNewOutfitName] = useState<string>('');
  const [newOutfitScenes, setNewOutfitScenes] = useState<string>('');

  // Power-up / transformation state variables
  const [newFormName, setNewFormName] = useState<string>('');
  const [newFormScenes, setNewFormScenes] = useState<string>('');
  const [newFormHair, setNewFormHair] = useState<string>('');
  const [newFormEyes, setNewFormEyes] = useState<string>('');
  const [newFormAura, setNewFormAura] = useState<string>('');
  const [newFormClothing, setNewFormClothing] = useState<string>('');
  const [newFormDesc, setNewFormDesc] = useState<string>('');

  // Relationship input states
  const [relTarget, setRelTarget] = useState<string>('');
  const [relType, setRelType] = useState<CharacterRelationship['relationType']>('enemy');
  const [relDesc, setRelDesc] = useState<string>('');

  // Open-ended cast detection and search states
  const [isDetecting, setIsDetecting] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [roleFilter, setRoleFilter] = useState<'all' | 'protagonist' | 'antagonist' | 'supporting' | 'monster'>('all');
  const [scanNotification, setScanNotification] = useState<string | null>(null);
  const [isBuildingPageText, setIsBuildingPageText] = useState<boolean>(false);
  const [pageTextNote, setPageTextNote] = useState<string | null>(null);
  const [showAllPageText, setShowAllPageText] = useState<boolean>(false);
  const projectRef = React.useRef(project);
  React.useEffect(() => {
    projectRef.current = project;
  }, [project]);

  const handleScanNewCharacters = async () => {
    setIsDetecting(true);
    setScanNotification(null);
    try {
      const res = await fetch('/api/detect-characters', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          panels: project.scenes.map((s, idx) => ({
            panelIndex: s.panelIndex ?? idx,
            ocrText: s.ocrText,
            visualDescription: s.visualDescription
          })),
          existingDossier: dossier,
          seriesTitle: project.seriesTitle || 'Manhwa Chapter'
        })
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.characterDossier) && data.characterDossier.length > 0) {
          handleSaveDossier(data.characterDossier);
          const addedCount = data.addedCharacters?.length || (data.characterDossier.length - dossier.length);
          if (addedCount > 0) {
            setScanNotification(`Autonomous AI discovered and added ${addedCount} new character${addedCount > 1 ? 's' : ''}!`);
            if (data.addedCharacters?.[0]?.id) {
              setSelectedCharId(data.addedCharacters[0].id);
            }
          } else {
            setScanNotification('All characters across the story panels are already cataloged.');
          }
        }
      }
    } catch (err) {
      console.error('Failed to scan characters:', err);
      setScanNotification('Character scan encountered an error.');
    } finally {
      setIsDetecting(false);
      setTimeout(() => setScanNotification(null), 5000);
    }
  };

  // Keep dossier synced whenever project.characterDossier updates
  React.useEffect(() => {
    if (project.characterDossier) {
      setDossier(project.characterDossier);
      if (!project.characterDossier.some(c => c.id === selectedCharId) && project.characterDossier.length > 0) {
        setSelectedCharId(project.characterDossier[0].id);
      }
    }
  }, [project.characterDossier]);

  const activeChar = dossier.find(c => c.id === selectedCharId) || dossier[0];

  const pageTextMaps = project.pageTextMaps || [];
  const pageTextTotals = pageTextMaps.reduce(
    (acc, map) => ({
      lines: acc.lines + (map.stats?.lines || 0),
      assigned: acc.assigned + (map.stats?.assigned || 0),
      orphans: acc.orphans + (map.stats?.orphans || 0),
      chars: acc.chars + (map.stats?.chars || 0),
      orphanChars: acc.orphanChars + (map.stats?.orphanChars || 0),
      errors: acc.errors + (map.error ? 1 : 0)
    }),
    { lines: 0, assigned: 0, orphans: 0, chars: 0, orphanChars: 0, errors: 0 }
  );
  const orphanCharPct = pageTextTotals.chars > 0
    ? Math.round((1000 * pageTextTotals.orphanChars) / pageTextTotals.chars) / 10
    : 0;
  const printedNames = Array.from(
    new Set(
      pageTextMaps.flatMap(map =>
        (map.lines || [])
          .filter(line => line.kind === 'name' || line.kind === 'system')
          .map(line => line.text.replace(/\s+/g, ' ').trim())
      )
    )
  ).slice(0, 24);
  // B7: non-blocking report on printed lines the crops dropped that narration
  // still has not mentioned. Empty until the chapter has narration.
  const pageTextCoverage = pageTextCoverageWarnings(project.scenes, pageTextMaps);

  const handleBuildPageText = async (force = false) => {
    const requests = buildPageTextRequests(project.scenes);
    if (!requests.length) {
      setPageTextNote('No page coordinates on these scenes yet. Re-import or re-slice the chapter, then run this again.');
      return;
    }
    setIsBuildingPageText(true);
    setPageTextNote(`Reading ${requests.length} full page(s). Cached pages return fast; a cold run is slow.`);
    const runChapter = projectRef.current.chapterTitle;
    const runSeries = projectRef.current.seriesKey;
    try {
      const maps = await fetchPageTextMaps(requests, { force });
      const orphans = maps.reduce((sum, map) => sum + (map.stats?.orphans || 0), 0);
      const latest = projectRef.current;
      if (latest.chapterTitle === runChapter && latest.seriesKey === runSeries) {
        onUpdateProject({
          ...latest,
          pageTextMaps: mergePageTextMaps(latest.pageTextMaps, maps, {
            keepUrls: pageTextRequestUrls(requests)
          }),
          pageTextGeneratedAt: Date.now(),
          updatedAt: Date.now()
        });
        setPageTextNote(`Mapped ${maps.length} page(s) · ${orphans} orphan line(s).`);
      } else {
        setPageTextNote('Chapter changed while pages were being read; the old page map was discarded.');
      }
    } catch (err: any) {
      setPageTextNote(`Page text map failed: ${err?.message || err}`);
    } finally {
      setIsBuildingPageText(false);
    }
  };

  const handleSaveDossier = (updated: CharacterDossierItem[]) => {
    setDossier(updated);
    onUpdateProject({
      ...project,
      characterDossier: updated
    });
  };

  const handleAddCharacter = () => {
    const newId = `char_${Date.now()}`;
    const newChar: CharacterDossierItem = {
      id: newId,
      name: 'New Character',
      canonicalName: 'New Character',
      aliases: [],
      role: 'supporting',
      personality: 'Determined and observant; responds pragmatically to escalating stakes.',
      motivations: 'Surviving lethal opposition and discovering the truth.',
      conflicts: 'Navigating life-or-death challenges in the unfolding conflict.',
      characterArc: 'Evolves as hidden allegiances and powers come to light.',
      relationships: [],
      baseVisuals: {
        gender: 'unknown',
        hair: 'distinctive hair',
        keyIdentifiers: ['signature weapon / accessory']
      },
      wardrobes: [
        {
          outfitId: `outfit_${Date.now()}`,
          description: 'Standard signature attire',
          sceneIndices: []
        }
      ]
    };
    const updated = [...dossier, newChar];
    handleSaveDossier(updated);
    setSelectedCharId(newId);
  };

  const handleDeleteCharacter = (id: string) => {
    const updated = dossier.filter(c => c.id !== id);
    handleSaveDossier(updated);
    if (selectedCharId === id && updated.length > 0) {
      setSelectedCharId(updated[0].id);
    }
  };

  const handleUpdateActiveChar = (partial: Partial<CharacterDossierItem>) => {
    if (!activeChar) return;
    const updated = dossier.map(c => c.id === activeChar.id ? { ...c, ...partial } : c);
    handleSaveDossier(updated);
  };

  const handleAddTag = () => {
    if (!newTagInput.trim() || !activeChar) return;
    const currentTags = activeChar.baseVisuals.keyIdentifiers || [];
    if (!currentTags.includes(newTagInput.trim())) {
      handleUpdateActiveChar({
        baseVisuals: {
          ...activeChar.baseVisuals,
          keyIdentifiers: [...currentTags, newTagInput.trim()]
        }
      });
    }
    setNewTagInput('');
  };

  const handleRemoveTag = (tagToRemove: string) => {
    if (!activeChar) return;
    handleUpdateActiveChar({
      baseVisuals: {
        ...activeChar.baseVisuals,
        keyIdentifiers: (activeChar.baseVisuals.keyIdentifiers || []).filter(t => t !== tagToRemove)
      }
    });
  };

  const handleAddAlias = () => {
    if (!newAliasInput.trim() || !activeChar) return;
    const currentAliases = activeChar.aliases || [];
    if (!currentAliases.includes(newAliasInput.trim())) {
      handleUpdateActiveChar({
        aliases: [...currentAliases, newAliasInput.trim()]
      });
    }
    setNewAliasInput('');
  };

  const handleRemoveAlias = (aliasToRemove: string) => {
    if (!activeChar) return;
    handleUpdateActiveChar({
      aliases: (activeChar.aliases || []).filter(a => a !== aliasToRemove)
    });
  };

  const handleAddRelationship = () => {
    if (!relTarget.trim() || !activeChar) return;
    const currentRel = activeChar.relationships || [];
    const newRelationship: CharacterRelationship = {
      targetName: relTarget.trim(),
      relationType: relType,
      description: relDesc.trim() || `Tied to ${relTarget.trim()} in the story.`
    };
    handleUpdateActiveChar({
      relationships: [...currentRel, newRelationship]
    });
    setRelTarget('');
    setRelDesc('');
  };

  const handleRemoveRelationship = (idx: number) => {
    if (!activeChar) return;
    const currentRel = activeChar.relationships || [];
    handleUpdateActiveChar({
      relationships: currentRel.filter((_, i) => i !== idx)
    });
  };

  const handleAddOutfit = () => {
    if (!newOutfitName.trim() || !activeChar) return;
    const currentWardrobes = activeChar.wardrobes || [];
    const parsedScenes = newOutfitScenes
      .split(/[, ]+/)
      .map(s => parseInt(s.replace(/#/g, '').trim(), 10) - 1)
      .filter(n => !isNaN(n) && n >= 0);

    const newWardrobe = {
      outfitId: `outfit_${Date.now()}`,
      description: newOutfitName.trim(),
      sceneIndices: parsedScenes
    };
    handleUpdateActiveChar({
      wardrobes: [...currentWardrobes, newWardrobe]
    });
    setNewOutfitName('');
    setNewOutfitScenes('');
  };

  const handleRemoveOutfit = (outfitId: string) => {
    if (!activeChar) return;
    handleUpdateActiveChar({
      wardrobes: (activeChar.wardrobes || []).filter(w => w.outfitId !== outfitId)
    });
  };

  const handleAddPowerUp = () => {
    if (!activeChar || !newFormName.trim()) return;
    const parsedScenes = newFormScenes
      .split(/[,;\s]+/)
      .map(s => parseInt(s.replace(/[^0-9]/g, ''), 10))
      .filter(n => !isNaN(n) && n > 0)
      .map(n => n - 1);

    const newPowerUp: CharacterPowerUpState = {
      stateId: `state_${Date.now()}`,
      name: newFormName.trim(),
      triggerScenes: parsedScenes,
      hairChange: newFormHair.trim() || undefined,
      eyeChange: newFormEyes.trim() || undefined,
      auraOrEnergy: newFormAura.trim() || undefined,
      clothingChange: newFormClothing.trim() || undefined,
      description: newFormDesc.trim() || 'Power-up state with heightened combat senses and energy surge.'
    };

    handleUpdateActiveChar({
      powerUpStates: [...(activeChar.powerUpStates || []), newPowerUp]
    });
    setNewFormName('');
    setNewFormScenes('');
    setNewFormHair('');
    setNewFormEyes('');
    setNewFormAura('');
    setNewFormClothing('');
    setNewFormDesc('');
  };

  const handleRemovePowerUp = (stateId: string) => {
    if (!activeChar) return;
    handleUpdateActiveChar({
      powerUpStates: (activeChar.powerUpStates || []).filter(s => s.stateId !== stateId)
    });
  };

  const getRoleBadge = (role: string) => {
    switch (role) {
      case 'protagonist':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-black uppercase tracking-wider bg-amber-500/20 text-amber-300 border border-amber-500/40">
            Protagonist
          </span>
        );
      case 'antagonist':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-black uppercase tracking-wider bg-rose-500/20 text-rose-300 border border-rose-500/40">
            Antagonist
          </span>
        );
      case 'monster':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-black uppercase tracking-wider bg-purple-500/20 text-purple-300 border border-purple-500/40">
            Monster / Boss
          </span>
        );
      default:
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-black uppercase tracking-wider bg-blue-500/20 text-blue-300 border border-blue-500/40">
            Supporting
          </span>
        );
    }
  };

  const getRelationshipTypeBadge = (type: CharacterRelationship['relationType']) => {
    switch (type) {
      case 'enemy':
        return <span className="px-2 py-0.5 rounded text-[9px] font-bold uppercase bg-rose-500/20 text-rose-300 border border-rose-500/40">Enemy</span>;
      case 'accomplice':
        return <span className="px-2 py-0.5 rounded text-[9px] font-bold uppercase bg-orange-500/20 text-orange-300 border border-orange-500/40">Accomplice</span>;
      case 'family':
        return <span className="px-2 py-0.5 rounded text-[9px] font-bold uppercase bg-purple-500/20 text-purple-300 border border-purple-500/40">Family</span>;
      case 'ally':
        return <span className="px-2 py-0.5 rounded text-[9px] font-bold uppercase bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">Ally</span>;
      case 'rival':
        return <span className="px-2 py-0.5 rounded text-[9px] font-bold uppercase bg-amber-500/20 text-amber-300 border border-amber-500/40">Rival</span>;
      default:
        return <span className="px-2 py-0.5 rounded text-[9px] font-bold uppercase bg-gray-700 text-gray-300">{type}</span>;
    }
  };

  return (
    <div className="bg-gray-900/90 border border-gray-800 rounded-2xl p-5 shadow-2xl flex flex-col gap-6">
      
      {/* Banner Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 border-b border-gray-800/80 pb-4">
        <div>
          <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs font-bold mb-1">
            <Users className="w-3.5 h-3.5" />
            <span>Autonomous Character Sheet & Visual Dossier</span>
          </div>
          <h3 className="text-xl font-black text-white flex items-center gap-2">
            Cast Intelligence, Psychology & Wardrobe Tracking
          </h3>
          <p className="text-xs text-gray-400 mt-1 max-w-2xl">
            Autonomous multi-modal character discovery: identifies characters from visual evidence (hair, face, attire, weapons) and dialogue vocatives. Distinguishes costume shifts (e.g. noble flashback coats vs. combat wraps vs. bedroom attire) and ensures seamless pronoun cadence.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={handleScanNewCharacters}
            disabled={isDetecting}
            title="Scan entire chapter panels using multi-modal AI to discover any newly introduced characters"
            className="px-3 py-1.5 rounded-lg bg-gradient-to-r from-cyan-500/20 to-blue-500/20 hover:from-cyan-500/30 hover:to-blue-500/30 border border-cyan-500/40 text-cyan-300 hover:text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-all shadow"
          >
            <Sparkles className={`w-3.5 h-3.5 text-cyan-400 ${isDetecting ? 'animate-spin' : ''}`} />
            <span>{isDetecting ? 'Scanning Story...' : 'AI Scan for New Characters'}</span>
          </button>

          <button
            onClick={handleAddCharacter}
            className="px-3 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-200 text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            <Plus className="w-3.5 h-3.5 text-amber-400" />
            <span>Add Character</span>
          </button>

          {onSwitchToStudio && (
            <button
              onClick={onSwitchToStudio}
              className="px-3.5 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 text-white text-xs font-extrabold flex items-center gap-1.5 shadow-md shadow-purple-600/30 cursor-pointer transition-all"
            >
              <span>Back to Script Studio</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Locked cast + character reference audit (moved here from Step 4) */}
      {(project.characterRegistry?.length || project.characterReferenceReport) && (
        <div className="rounded-xl border border-gray-800 bg-gray-950/50 p-3.5">
          <div className="flex flex-wrap items-center gap-2 mb-2.5">
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            <span className="text-xs font-bold text-white">Locked Cast & Character Reference Audit</span>
            <span className="text-[10px] text-gray-500">
              One identity per person, locked for the series. A real name printed on the page replaces a stand-in.
            </span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              {(project.characterRegistry || []).map((entry) => (
                <div key={entry.id} className="flex items-center gap-2 text-[11px] min-w-0">
                  <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase shrink-0 ${
                    entry.role === 'protagonist'
                      ? 'bg-emerald-500/15 text-emerald-300'
                      : 'bg-gray-800 text-gray-400'
                  }`}>
                    {entry.role}
                  </span>
                  <span className="text-gray-200 font-semibold shrink-0">
                    {entry.name || entry.epithet || 'side character'}
                  </span>
                  {entry.role !== 'protagonist' && entry.epithet && entry.name && (
                    <span className="text-gray-500 shrink-0">/ {entry.epithet}</span>
                  )}
                  {entry.appearance && (
                    <span className="text-gray-600 truncate">— {entry.appearance}</span>
                  )}
                </div>
              ))}
              {!project.characterRegistry?.length && (
                <span className="text-[11px] text-gray-500">No cast locked yet.</span>
              )}
            </div>
            <div className="space-y-1.5">
              {(() => {
                const priority: Record<string, number> = {
                  'action-mismatch': 0,
                  'character-placeholder': 0,
                  'name-mismatch': 1,
                  ungrounded: 1,
                  'ambiguous-pronoun': 2,
                  'handle-drift': 3,
                  'duplicate-line': 4,
                  'repeated-opener': 5
                };
                const flags = [...(project.characterReferenceReport?.flags || [])]
                  .sort((a, b) => (priority[a.kind] ?? 9) - (priority[b.kind] ?? 9));
                return (
                  <>
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold text-gray-300">
                      <AlertTriangle className={`w-3.5 h-3.5 ${flags.length ? 'text-amber-400' : 'text-emerald-400'}`} />
                      {flags.length ? `${flags.length} reference flag(s)` : 'No reference issues'}
                    </div>
                    {flags.slice(0, 5).map((flag, i) => (
                      <div key={`${flag.scene}-${i}`} className="text-[10px] text-gray-400 leading-snug">
                        <span className="text-amber-300/90">Scene {flag.scene + 1}</span>
                        {' · '}{flag.kind}: {flag.detail}
                      </div>
                    ))}
                    {flags.length > 5 && (
                      <div className="text-[10px] text-gray-500">
                        +{flags.length - 5} more in the script warnings.
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {/* Page-level text audit (Phase B): what the full pages said vs what the crops kept */}
      <div className="rounded-xl border border-gray-800 bg-gray-950/50 p-3.5">
        <div className="flex flex-wrap items-center gap-2 mb-2.5">
          <FileText className="w-4 h-4 text-cyan-400" />
          <span className="text-xs font-bold text-white">Page Text Audit</span>
          <span className="text-[10px] text-gray-500">
            Full-page OCR sidecar. Lines inside a crop feed that scene; lines between crops survive as orphan context.
          </span>

          <div className="ml-auto flex items-center gap-2">
            {pageTextMaps.length > 0 && (
              <button
                onClick={() => handleBuildPageText(true)}
                disabled={isBuildingPageText}
                title="Re-read every page even if a cached OCR result exists"
                className="px-2.5 py-1 rounded-lg bg-gray-900 hover:bg-gray-800 border border-gray-700 text-gray-300 text-[11px] font-bold cursor-pointer disabled:opacity-50 transition-colors"
              >
                Force re-OCR
              </button>
            )}
            <button
              onClick={() => handleBuildPageText(false)}
              disabled={isBuildingPageText}
              title="OCR each full source page once and assign its lines to crops"
              className="px-2.5 py-1 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/40 text-cyan-300 text-[11px] font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isBuildingPageText ? 'animate-spin' : ''}`} />
              {isBuildingPageText ? 'Reading Pages…' : (pageTextMaps.length ? 'Refresh Page Text' : 'Read Full Pages')}
            </button>
          </div>
        </div>

        {pageTextNote && (
          <div className="mb-2.5 text-[11px] text-cyan-200/90 bg-cyan-950/30 border border-cyan-800/50 rounded-lg px-2.5 py-1.5">
            {pageTextNote}
          </div>
        )}

        {pageTextMaps.length === 0 ? (
          <div className="text-[11px] text-gray-500 leading-snug">
            No page map yet. Run Vision (it starts the page read automatically) or press <span className="text-gray-300 font-semibold">Read Full Pages</span>.
            Crops still drive the video; this only recovers the dialogue and narration they cut off.
          </div>
        ) : (
          <div className="space-y-2.5">
            <div className="flex flex-wrap gap-1.5 text-[10px]">
              <span className="px-2 py-0.5 rounded bg-gray-900 border border-gray-700 text-gray-300">
                {pageTextMaps.length} page(s)
              </span>
              <span className="px-2 py-0.5 rounded bg-gray-900 border border-gray-700 text-gray-300">
                {pageTextTotals.lines} lines
              </span>
              <span className="px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-700/40 text-emerald-300">
                {pageTextTotals.assigned} in crops
              </span>
              <span className={`px-2 py-0.5 rounded border ${
                pageTextTotals.orphans > 0
                  ? 'bg-amber-500/10 border-amber-700/40 text-amber-300'
                  : 'bg-gray-900 border-gray-700 text-gray-400'
              }`}>
                {pageTextTotals.orphans} orphan line(s) · {orphanCharPct}% of chars
              </span>
              {pageTextTotals.errors > 0 && (
                <span className="px-2 py-0.5 rounded bg-rose-500/10 border border-rose-700/40 text-rose-300">
                  {pageTextTotals.errors} page error(s)
                </span>
              )}
            </div>

            {printedNames.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] uppercase tracking-wide font-bold text-gray-500">Printed names / system</span>
                {printedNames.map((name, i) => (
                  <span key={`${name}-${i}`} className="px-2 py-0.5 rounded text-[10px] font-semibold bg-purple-500/10 border border-purple-700/40 text-purple-200">
                    {name}
                  </span>
                ))}
                <span className="text-[10px] text-gray-500">fed to character discovery</span>
              </div>
            )}

            {project.scenes.some(scene => (scene.narration || '').trim().length > 0) && (
              <div className={`text-[10px] rounded-lg px-2.5 py-1.5 border ${
                pageTextCoverage.length > 0
                  ? 'bg-amber-950/30 border-amber-800/50 text-amber-200'
                  : 'bg-emerald-950/20 border-emerald-800/40 text-emerald-300'
              }`}>
                {pageTextCoverage.length > 0 ? (
                  <ul className="space-y-0.5">
                    {pageTextCoverage.map((warning, i) => <li key={i}>· {warning}</li>)}
                  </ul>
                ) : (
                  <>Coverage: every printed line outside the crops is reflected in the narration.</>
                )}
              </div>
            )}

            <div className={`space-y-1.5 ${showAllPageText ? 'max-h-[26rem] overflow-y-auto pr-1' : ''}`}>
              {pageTextMaps.map((map, mapIndex) => {
                const fileName = (map.sourcePageUrl || '').split('/').pop()?.split('?')[0] || `page ${mapIndex + 1}`;
                const orphans = map.orphanText || [];
                const visible = showAllPageText ? orphans : orphans.slice(0, 4);
                return (
                  <div key={`${map.sourcePageUrl}-${mapIndex}`} className="rounded-lg bg-gray-900/70 border border-gray-800 px-2.5 py-2">
                    <div className="flex flex-wrap items-center gap-2 text-[10px]">
                      <span className="font-mono text-gray-300">{fileName}</span>
                      <span className="text-gray-500">
                        {map.stats?.lines || 0} lines · {map.stats?.assigned || 0} in crops
                      </span>
                      <span className={map.stats?.orphans ? 'text-amber-300' : 'text-gray-500'}>
                        {map.stats?.orphans || 0} orphan
                      </span>
                      {map.error && <span className="text-rose-300">error: {map.error}</span>}
                    </div>
                    {visible.length > 0 && (
                      <div className="mt-1 space-y-0.5">
                        {visible.map((line, lineIndex) => (
                          <div key={lineIndex} className="text-[10px] text-gray-400 leading-snug truncate" title={line}>
                            <span className="text-amber-400/70 mr-1">·</span>{line}
                          </div>
                        ))}
                        {orphans.length > 4 && !showAllPageText && (
                          <div className="text-[10px] text-gray-600">+{orphans.length - 4} more</div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {(pageTextMaps.length > 3 || pageTextTotals.orphans > 4) && (
              <button
                onClick={() => setShowAllPageText(v => !v)}
                className="text-[11px] font-semibold text-cyan-300 hover:text-cyan-200 cursor-pointer"
              >
                {showAllPageText ? 'Show summary only' : 'Show all pages and orphan lines'}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Autonomous Scan Notification Toast */}
      {scanNotification && (
        <div className="p-3 rounded-xl bg-cyan-950/40 border border-cyan-700/60 text-cyan-200 text-xs flex items-center gap-2 animate-fadeIn">
          <Sparkles className="w-4 h-4 text-cyan-400 shrink-0" />
          <span className="font-semibold">{scanNotification}</span>
        </div>
      )}

      {/* Main Grid: Left Roster, Right Dossier Details */}
      <div className="grid grid-cols-1 md:grid-cols-12 gap-5">
        
        {/* Left: Character List (4 cols) */}
        <div className="md:col-span-4 flex flex-col gap-2.5">
          <div className="flex items-center justify-between text-[11px] font-bold text-gray-400 uppercase tracking-wider px-1">
            <span>Discovered Cast ({dossier.length})</span>
            {dossier.length > 4 && (
              <span className="text-[10px] text-cyan-400 normal-case font-semibold">Expanded Ensemble</span>
            )}
          </div>

          {/* Search & Role Filter Bar */}
          <div className="flex flex-col gap-2 bg-gray-950/40 border border-gray-800/80 rounded-xl p-2.5">
            <input
              type="text"
              placeholder="Search cast by name or alias..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full bg-gray-900 border border-gray-800 rounded-lg px-2.5 py-1 text-xs text-gray-200 placeholder-gray-500 focus:outline-none focus:border-cyan-500"
            />
            <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
              {(['all', 'protagonist', 'antagonist', 'supporting', 'monster'] as const).map((r) => (
                <button
                  key={r}
                  onClick={() => setRoleFilter(r)}
                  className={`px-2 py-0.5 rounded text-[10px] font-bold capitalize transition-colors shrink-0 ${
                    roleFilter === r
                      ? 'bg-amber-500 text-black font-extrabold'
                      : 'bg-gray-900 text-gray-400 hover:text-gray-200 border border-gray-800'
                  }`}
                >
                  {r}
                </button>
              ))}
            </div>
          </div>

          {dossier.length === 0 ? (
            <div className="p-6 rounded-xl border border-dashed border-gray-800 text-center flex flex-col items-center gap-3 bg-gray-950/40">
              <Compass className="w-8 h-8 text-gray-600" />
              <div className="text-xs font-bold text-gray-400">No characters discovered yet</div>
              <p className="text-[11px] text-gray-500 max-w-xs">
                Run AI Story Analysis in the Studio, or click "AI Scan for New Characters" to autonomously detect figures across panels.
              </p>
              <button
                onClick={handleScanNewCharacters}
                disabled={isDetecting}
                className="mt-1 px-3 py-1.5 rounded-lg bg-cyan-500/20 border border-cyan-500/40 text-cyan-300 text-xs font-bold flex items-center gap-1.5 hover:bg-cyan-500/30 transition-colors"
              >
                <Sparkles className="w-3.5 h-3.5 text-cyan-400" />
                <span>Auto-Discover Cast</span>
              </button>
            </div>
          ) : (
            <div className="flex flex-col gap-2 max-h-[560px] overflow-y-auto pr-1 custom-scrollbar">
              {dossier
                .filter(char => {
                  const matchesRole = roleFilter === 'all' || char.role === roleFilter;
                  const matchesSearch = !searchQuery.trim() ||
                    char.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
                    (char.aliases && char.aliases.some(a => a.toLowerCase().includes(searchQuery.toLowerCase())));
                  return matchesRole && matchesSearch;
                })
                .map(char => {
                const isSelected = char.id === activeChar?.id;
                return (
                  <div
                    key={char.id}
                    onClick={() => setSelectedCharId(char.id)}
                    className={`p-3 rounded-xl border cursor-pointer transition-all flex items-center justify-between gap-3 ${
                      isSelected
                        ? 'bg-gradient-to-r from-amber-500/15 to-purple-500/10 border-amber-500/60 shadow-lg shadow-amber-500/5'
                        : 'bg-gray-950/60 hover:bg-gray-800/50 border-gray-800/80 text-gray-400 hover:text-gray-200'
                    }`}
                  >
                    <div className="flex flex-col gap-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className={`text-sm font-extrabold truncate ${isSelected ? 'text-white' : 'text-gray-200'}`}>
                          {char.name}
                        </span>
                        {getRoleBadge(char.role)}
                      </div>
                      <div className="text-[11px] text-gray-400 truncate">
                        {char.aliases && char.aliases.length > 0 ? char.aliases.join(', ') : 'No aliases'} • {char.wardrobes?.length || 0} Wardrobes
                      </div>
                    </div>

                    <ChevronRight className={`w-4 h-4 shrink-0 transition-transform ${isSelected ? 'text-amber-400 translate-x-0.5' : 'text-gray-600'}`} />
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right: Active Character Inspector & Wardrobe Sheet (8 cols) */}
        {activeChar ? (
          <div className="md:col-span-8 bg-gray-950/80 border border-gray-800/80 rounded-xl p-5 flex flex-col gap-6">
            
            {/* Top Details & Role */}
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-gray-800/60 pb-4">
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 rounded-xl bg-gradient-to-br from-amber-500/20 to-purple-500/20 border border-amber-500/30 flex items-center justify-center text-amber-400 font-black text-xl">
                  {activeChar.name.charAt(0)}
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={activeChar.name}
                      onChange={(e) => handleUpdateActiveChar({ name: e.target.value, canonicalName: e.target.value })}
                      className="text-lg font-black text-white bg-transparent border-b border-transparent hover:border-gray-700 focus:border-amber-500 focus:outline-none px-1"
                    />
                    {getRoleBadge(activeChar.role)}
                  </div>
                  <div className="text-[11px] text-gray-400 px-1 mt-0.5">
                    Canonical ID: <span className="font-mono text-gray-500">{activeChar.id}</span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <select
                  value={activeChar.role}
                  onChange={(e) => handleUpdateActiveChar({ role: e.target.value as any })}
                  className="bg-gray-900 border border-gray-700 text-gray-200 text-xs rounded-lg px-2.5 py-1.5 focus:outline-none cursor-pointer"
                >
                  <option value="protagonist">Protagonist</option>
                  <option value="antagonist">Antagonist / Traitor</option>
                  <option value="supporting">Supporting Ally</option>
                  <option value="monster">Monster / Boss</option>
                </select>

                <button
                  onClick={() => handleDeleteCharacter(activeChar.id)}
                  title="Remove Character"
                  className="p-1.5 rounded-lg bg-gray-900 hover:bg-rose-950/50 border border-gray-800 hover:border-rose-800 text-gray-400 hover:text-rose-300 cursor-pointer transition-colors"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Aliases & Honorifics */}
            <div className="flex flex-col gap-2">
              <span className="text-xs font-bold text-gray-300 uppercase tracking-wide flex items-center gap-1.5">
                <UserCheck className="w-3.5 h-3.5 text-amber-400" />
                Titles, Aliases & Honorifics
              </span>
              <div className="flex flex-wrap gap-2 items-center">
                {(activeChar.aliases || []).map((alias, aIdx) => (
                  <span
                    key={aIdx}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-gray-900 border border-gray-700 text-amber-300"
                  >
                    <span>{alias}</span>
                    <button
                      onClick={() => handleRemoveAlias(alias)}
                      className="hover:text-rose-400 ml-0.5 cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
                <div className="inline-flex items-center gap-1.5 bg-gray-900/60 border border-dashed border-gray-700 rounded-lg px-2 py-0.5">
                  <input
                    type="text"
                    placeholder="Add title/alias (e.g. Shadow King, Captain, The Traitor)..."
                    value={newAliasInput}
                    onChange={(e) => setNewAliasInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddAlias();
                      }
                    }}
                    className="text-xs text-gray-200 bg-transparent placeholder-gray-500 focus:outline-none w-48"
                  />
                  <button onClick={handleAddAlias} className="p-1 text-amber-400 hover:text-amber-300">
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>

            {/* Character Psychology & Motivations Grid */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 border-t border-gray-800/60 pt-4">
              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-bold text-gray-300 uppercase tracking-wide">Personality & Demeanor</label>
                <textarea
                  rows={2}
                  value={activeChar.personality || ''}
                  onChange={(e) => handleUpdateActiveChar({ personality: e.target.value })}
                  placeholder="Temperament, psychological demeanor..."
                  className="bg-gray-900/70 border border-gray-800 rounded-lg p-2.5 text-xs text-gray-200 focus:border-amber-500 focus:outline-none resize-none"
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-bold text-gray-300 uppercase tracking-wide">Core Motivations</label>
                <textarea
                  rows={2}
                  value={activeChar.motivations || ''}
                  onChange={(e) => handleUpdateActiveChar({ motivations: e.target.value })}
                  placeholder="What drives this character in this chapter..."
                  className="bg-gray-900/70 border border-gray-800 rounded-lg p-2.5 text-xs text-gray-200 focus:border-amber-500 focus:outline-none resize-none"
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-bold text-gray-300 uppercase tracking-wide">Central Conflicts</label>
                <textarea
                  rows={2}
                  value={activeChar.conflicts || ''}
                  onChange={(e) => handleUpdateActiveChar({ conflicts: e.target.value })}
                  placeholder="Dilemmas, mortality, betrayal, opposition..."
                  className="bg-gray-900/70 border border-gray-800 rounded-lg p-2.5 text-xs text-gray-200 focus:border-amber-500 focus:outline-none resize-none"
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-bold text-gray-300 uppercase tracking-wide">Character Arc</label>
                <textarea
                  rows={2}
                  value={activeChar.characterArc || ''}
                  onChange={(e) => handleUpdateActiveChar({ characterArc: e.target.value })}
                  placeholder="How this character transforms across the chapter..."
                  className="bg-gray-900/70 border border-gray-800 rounded-lg p-2.5 text-xs text-gray-200 focus:border-amber-500 focus:outline-none resize-none"
                />
              </div>
            </div>

            {/* Character Relationships */}
            <div className="flex flex-col gap-3 border-t border-gray-800/60 pt-4">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-gray-300 uppercase tracking-wide flex items-center gap-1.5">
                  <Heart className="w-3.5 h-3.5 text-rose-400" />
                  Relationships & Dynamics ({activeChar.relationships?.length || 0})
                </span>
                <span className="text-[11px] text-gray-500">
                  Defines bonds, rivalries, family, and conspiracies
                </span>
              </div>

              <div className="flex flex-col gap-2">
                {(activeChar.relationships || []).map((rel, rIdx) => (
                  <div key={rIdx} className="p-2.5 rounded-lg bg-gray-900 border border-gray-800 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className="text-xs font-bold text-white">{rel.targetName}</span>
                      {getRelationshipTypeBadge(rel.relationType)}
                      <span className="text-xs text-gray-400 truncate">{rel.description}</span>
                    </div>
                    <button
                      onClick={() => handleRemoveRelationship(rIdx)}
                      className="text-gray-500 hover:text-rose-400 p-1 cursor-pointer transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}

                {/* Add Relationship Form */}
                <div className="flex flex-col sm:flex-row items-center gap-2 bg-gray-900/40 border border-dashed border-gray-800 rounded-lg p-2 mt-1">
                  <input
                    type="text"
                    placeholder="Target Character Name..."
                    value={relTarget}
                    onChange={(e) => setRelTarget(e.target.value)}
                    className="flex-1 bg-gray-900 border border-gray-700 rounded px-2.5 py-1 text-xs text-gray-200 placeholder-gray-500 focus:outline-none"
                  />
                  <select
                    value={relType}
                    onChange={(e) => setRelType(e.target.value as any)}
                    className="bg-gray-900 border border-gray-700 rounded px-2 py-1 text-xs text-gray-200 focus:outline-none"
                  >
                    <option value="enemy">Enemy</option>
                    <option value="accomplice">Accomplice</option>
                    <option value="family">Family</option>
                    <option value="ally">Ally</option>
                    <option value="rival">Rival</option>
                    <option value="mentor">Mentor</option>
                    <option value="subordinate">Subordinate</option>
                  </select>
                  <input
                    type="text"
                    placeholder="Dynamic description..."
                    value={relDesc}
                    onChange={(e) => setRelDesc(e.target.value)}
                    className="flex-1 bg-gray-900 border border-gray-700 rounded px-2.5 py-1 text-xs text-gray-200 placeholder-gray-500 focus:outline-none"
                  />
                  <button
                    onClick={handleAddRelationship}
                    className="px-3 py-1 rounded bg-rose-900/40 hover:bg-rose-800/60 border border-rose-600/50 text-rose-200 text-xs font-bold cursor-pointer transition-colors shrink-0"
                  >
                    Add Bond
                  </button>
                </div>
              </div>
            </div>

            {/* Base Visual Identity & Traits */}
            <div className="flex flex-col gap-3 border-t border-gray-800/60 pt-4">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-gray-300 uppercase tracking-wide flex items-center gap-1.5">
                  <Eye className="w-3.5 h-3.5 text-amber-400" />
                  Visual Identifiers & Detailed Features
                </span>
                <div className="flex items-center gap-2">
                  <span className="text-[11px] text-gray-400">Gender:</span>
                  <select
                    value={activeChar.baseVisuals.gender}
                    onChange={(e) => handleUpdateActiveChar({
                      baseVisuals: { ...activeChar.baseVisuals, gender: e.target.value as any }
                    })}
                    className="bg-gray-900 border border-gray-700 text-gray-200 text-xs rounded px-2 py-0.5"
                  >
                    <option value="male">Male</option>
                    <option value="female">Female</option>
                    <option value="unknown">Unknown</option>
                  </select>
                </div>
              </div>

              {/* Explicit Visual Detail Inputs */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-gray-900/40 p-3 rounded-lg border border-gray-800/80">
                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold text-gray-400 uppercase tracking-wider">Hair Color & Style</label>
                  <input
                    type="text"
                    value={activeChar.baseVisuals.hair || ''}
                    onChange={(e) => handleUpdateActiveChar({
                      baseVisuals: { ...activeChar.baseVisuals, hair: e.target.value }
                    })}
                    placeholder="e.g. Messy jet-black hair, silver high ponytail..."
                    className="bg-gray-900 border border-gray-800 rounded px-2.5 py-1.5 text-xs text-gray-200 placeholder-gray-500 focus:outline-none focus:border-amber-500"
                  />
                </div>

                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold text-gray-400 uppercase tracking-wider">Eye Color</label>
                  <input
                    type="text"
                    value={activeChar.baseVisuals.eyeColor || ''}
                    onChange={(e) => handleUpdateActiveChar({
                      baseVisuals: { ...activeChar.baseVisuals, eyeColor: e.target.value }
                    })}
                    placeholder="e.g. Crimson red, sharp obsidian black, golden..."
                    className="bg-gray-900 border border-gray-800 rounded px-2.5 py-1.5 text-xs text-gray-200 placeholder-gray-500 focus:outline-none focus:border-amber-500"
                  />
                </div>

                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold text-gray-400 uppercase tracking-wider">Signature Attire / Clothing</label>
                  <input
                    type="text"
                    value={activeChar.baseVisuals.clothingDescription || ''}
                    onChange={(e) => handleUpdateActiveChar({
                      baseVisuals: { ...activeChar.baseVisuals, clothingDescription: e.target.value }
                    })}
                    placeholder="e.g. Dark tactical combat jacket with combat belt..."
                    className="bg-gray-900 border border-gray-800 rounded px-2.5 py-1.5 text-xs text-gray-200 placeholder-gray-500 focus:outline-none focus:border-amber-500"
                  />
                </div>

                <div className="flex flex-col gap-1">
                  <label className="text-[10px] font-bold text-gray-400 uppercase tracking-wider">Facial Features / Marks</label>
                  <input
                    type="text"
                    value={activeChar.baseVisuals.facialFeatures || ''}
                    onChange={(e) => handleUpdateActiveChar({
                      baseVisuals: { ...activeChar.baseVisuals, facialFeatures: e.target.value }
                    })}
                    placeholder="e.g. Scar over left eyebrow, cold piercing gaze..."
                    className="bg-gray-900 border border-gray-800 rounded px-2.5 py-1.5 text-xs text-gray-200 placeholder-gray-500 focus:outline-none focus:border-amber-500"
                  />
                </div>
              </div>

              {/* Tags Cloud */}
              <div className="flex flex-wrap gap-2 items-center">
                {activeChar.baseVisuals.keyIdentifiers.map((tag, tIdx) => (
                  <span
                    key={tIdx}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-gray-900 border border-gray-700 text-gray-200"
                  >
                    <Tag className="w-3 h-3 text-amber-400" />
                    <span>{tag}</span>
                    <button
                      onClick={() => handleRemoveTag(tag)}
                      className="hover:text-rose-400 ml-0.5 cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}

                {/* Add Tag Input */}
                <div className="inline-flex items-center gap-1.5 bg-gray-900/60 border border-dashed border-gray-700 rounded-lg px-2 py-0.5">
                  <input
                    type="text"
                    placeholder="Add visual trait (e.g. trenchcoat, gloves)..."
                    value={newTagInput}
                    onChange={(e) => setNewTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddTag();
                      }
                    }}
                    className="text-xs text-gray-200 bg-transparent placeholder-gray-500 focus:outline-none w-56"
                  />
                  <button
                    onClick={handleAddTag}
                    className="p-1 text-amber-400 hover:text-amber-300 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>

            {/* Wardrobes & Costumes (Clothes Changing) */}
            <div className="flex flex-col gap-3 border-t border-gray-800/60 pt-4">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-gray-300 uppercase tracking-wide flex items-center gap-1.5">
                  <Shirt className="w-3.5 h-3.5 text-purple-400" />
                  Costumes, Masks & Wardrobes ({activeChar.wardrobes?.length || 0})
                </span>
                <span className="text-[11px] text-gray-500">
                  Explains outfit changes across story progression
                </span>
              </div>

              <div className="flex flex-col gap-2.5">
                {(activeChar.wardrobes || []).map((w, wIdx) => (
                  <div
                    key={w.outfitId || wIdx}
                    className="p-3 rounded-lg bg-gray-900 border border-gray-800 flex items-start justify-between gap-3"
                  >
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-extrabold text-white">
                          Outfit #{wIdx + 1}
                        </span>
                        {w.sceneIndices && w.sceneIndices.length > 0 && (
                          <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-purple-500/20 text-purple-300 border border-purple-500/30">
                            Scenes: {w.sceneIndices.map(s => `#${s + 1}`).join(', ')}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-gray-300">
                        {w.description}
                      </p>
                    </div>

                    <button
                      onClick={() => handleRemoveOutfit(w.outfitId)}
                      className="text-gray-500 hover:text-rose-400 p-1 cursor-pointer transition-colors"
                      title="Delete outfit"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}

                {/* Add Outfit Input */}
                <div className="flex flex-col sm:flex-row items-center gap-2 mt-1">
                  <input
                    type="text"
                    placeholder="Costume description (e.g. Battle uniform, formal attire)..."
                    value={newOutfitName}
                    onChange={(e) => setNewOutfitName(e.target.value)}
                    className="flex-1 bg-gray-900/70 border border-gray-800 rounded-lg px-3 py-1.5 text-xs text-gray-200 placeholder-gray-500 focus:outline-none focus:border-purple-500"
                  />
                  <input
                    type="text"
                    placeholder="Scenes (e.g. 1, 2, 5)..."
                    value={newOutfitScenes}
                    onChange={(e) => setNewOutfitScenes(e.target.value)}
                    className="w-32 bg-gray-900/70 border border-gray-800 rounded-lg px-3 py-1.5 text-xs text-gray-200 placeholder-gray-500 focus:outline-none focus:border-purple-500"
                  />
                  <button
                    onClick={handleAddOutfit}
                    className="px-3 py-1.5 rounded-lg bg-purple-900/40 hover:bg-purple-800/60 border border-purple-600/50 text-purple-200 text-xs font-bold flex items-center gap-1 cursor-pointer transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add Outfit</span>
                  </button>
                </div>
              </div>
            </div>

            {/* Forms & Power-Up Transformations */}
            <div className="flex flex-col gap-3 border-t border-gray-800/60 pt-4">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-amber-300 uppercase tracking-wide flex items-center gap-1.5">
                  <Zap className="w-3.5 h-3.5 text-amber-400" />
                  Forms & Power-Up Transformations ({activeChar.powerUpStates?.length || 0})
                </span>
                <span className="text-[11px] text-gray-500">
                  Tracks visual shifts: hair color change, glowing eyes, dark energy auras, evolved clothing
                </span>
              </div>

              <div className="flex flex-col gap-2.5">
                {(activeChar.powerUpStates || []).map((form, fIdx) => (
                  <div
                    key={form.stateId || fIdx}
                    className="p-3 rounded-lg bg-gray-900/90 border border-amber-500/30 flex items-start justify-between gap-3 shadow-sm"
                  >
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-extrabold text-amber-300 flex items-center gap-1">
                          <Zap className="w-3 h-3 text-amber-400" />
                          {form.name}
                        </span>
                        {form.triggerScenes && form.triggerScenes.length > 0 && (
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30">
                            Trigger Scenes: {form.triggerScenes.map(s => `#${s + 1}`).join(', ')}
                          </span>
                        )}
                        {form.hairChange && (
                          <span className="text-[10px] px-2 py-0.5 rounded bg-gray-800 text-gray-300 border border-gray-700">
                            Hair: {form.hairChange}
                          </span>
                        )}
                        {form.eyeChange && (
                          <span className="text-[10px] px-2 py-0.5 rounded bg-rose-950/60 text-rose-300 border border-rose-800/60">
                            Eyes: {form.eyeChange}
                          </span>
                        )}
                        {form.auraOrEnergy && (
                          <span className="text-[10px] px-2 py-0.5 rounded bg-purple-950/60 text-purple-300 border border-purple-800/60">
                            Aura: {form.auraOrEnergy}
                          </span>
                        )}
                        {form.clothingChange && (
                          <span className="text-[10px] px-2 py-0.5 rounded bg-cyan-950/60 text-cyan-300 border border-cyan-800/60">
                            Attire: {form.clothingChange}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-gray-300">{form.description}</p>
                    </div>

                    <button
                      onClick={() => handleRemovePowerUp(form.stateId)}
                      className="text-gray-500 hover:text-rose-400 p-1 cursor-pointer transition-colors"
                      title="Delete transformation state"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}

                {/* Add Form / Transformation Inputs */}
                <div className="flex flex-col gap-2 bg-gray-900/50 p-3 rounded-lg border border-dashed border-gray-800 mt-1">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input
                      type="text"
                      placeholder="Form Name (e.g. Awakened State, Shadow Cloak)..."
                      value={newFormName}
                      onChange={(e) => setNewFormName(e.target.value)}
                      className="bg-gray-900 border border-gray-800 rounded px-2.5 py-1.5 text-xs text-gray-200 placeholder-gray-500 focus:outline-none focus:border-amber-500"
                    />
                    <input
                      type="text"
                      placeholder="Trigger Scenes (e.g. 3, 7)..."
                      value={newFormScenes}
                      onChange={(e) => setNewFormScenes(e.target.value)}
                      className="bg-gray-900 border border-gray-800 rounded px-2.5 py-1.5 text-xs text-gray-200 placeholder-gray-500 focus:outline-none focus:border-amber-500"
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                    <input
                      type="text"
                      placeholder="Hair Change (e.g. Turns silver)..."
                      value={newFormHair}
                      onChange={(e) => setNewFormHair(e.target.value)}
                      className="bg-gray-900 border border-gray-800 rounded px-2 py-1 text-xs text-gray-200 placeholder-gray-500 focus:outline-none focus:border-amber-500"
                    />
                    <input
                      type="text"
                      placeholder="Eye Shift (e.g. Glowing red)..."
                      value={newFormEyes}
                      onChange={(e) => setNewFormEyes(e.target.value)}
                      className="bg-gray-900 border border-gray-800 rounded px-2 py-1 text-xs text-gray-200 placeholder-gray-500 focus:outline-none focus:border-amber-500"
                    />
                    <input
                      type="text"
                      placeholder="Aura / Energy (e.g. Violet flame aura)..."
                      value={newFormAura}
                      onChange={(e) => setNewFormAura(e.target.value)}
                      className="bg-gray-900 border border-gray-800 rounded px-2 py-1 text-xs text-gray-200 placeholder-gray-500 focus:outline-none focus:border-amber-500"
                    />
                    <input
                      type="text"
                      placeholder="Clothing Shift (e.g. Torn coat)..."
                      value={newFormClothing}
                      onChange={(e) => setNewFormClothing(e.target.value)}
                      className="bg-gray-900 border border-gray-800 rounded px-2 py-1 text-xs text-gray-200 placeholder-gray-500 focus:outline-none focus:border-amber-500"
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      placeholder="Transformation description & combat effect..."
                      value={newFormDesc}
                      onChange={(e) => setNewFormDesc(e.target.value)}
                      className="flex-1 bg-gray-900 border border-gray-800 rounded px-2.5 py-1.5 text-xs text-gray-200 placeholder-gray-500 focus:outline-none focus:border-amber-500"
                    />
                    <button
                      onClick={handleAddPowerUp}
                      className="px-3.5 py-1.5 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/50 text-amber-300 text-xs font-bold flex items-center gap-1 cursor-pointer transition-colors shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add Form</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* Progressive Arc Evolution Timeline */}
            {activeChar.arcProgression && activeChar.arcProgression.length > 0 && (
              <div className="flex flex-col gap-2.5 border-t border-gray-800/60 pt-4">
                <span className="text-xs font-bold text-cyan-300 uppercase tracking-wide flex items-center gap-1.5">
                  <Compass className="w-3.5 h-3.5 text-cyan-400" />
                  Progressive Arc Evolution ({activeChar.arcProgression.length} Beats)
                </span>
                <div className="flex flex-col gap-2">
                  {activeChar.arcProgression.map((beat, bIdx) => (
                    <div key={bIdx} className="p-2.5 rounded-lg bg-gray-900 border border-cyan-900/40 flex items-start gap-3">
                      <span className="px-2 py-0.5 rounded text-[10px] font-extrabold bg-cyan-950 text-cyan-300 border border-cyan-800/50 shrink-0">
                        Scene #{beat.sceneNumber + 1}
                      </span>
                      <div className="flex flex-col gap-0.5">
                        <span className="text-xs font-semibold text-gray-200">{beat.triggerEvent}</span>
                        <span className="text-[11px] text-cyan-400 font-medium">Emotional Shift: {beat.emotionalShift}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Director's Logic Guarantee Banner */}
            <div className="p-3 rounded-lg bg-blue-500/10 border border-blue-500/20 text-blue-200 text-[11px] flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-blue-400 shrink-0" />
              <span>
                <strong>Pass 4 Director Rule:</strong> Once <em>{activeChar.name}</em> is established in a scene, the AI uses natural pronouns (<em>{activeChar.baseVisuals.gender === 'female' ? 'she / her' : 'he / him'}</em>) and aliases (<em>{activeChar.aliases && activeChar.aliases.length > 0 ? activeChar.aliases.join(', ') : 'the young warrior'}</em>) to maintain cinematic storytelling without repeating names.
              </span>
            </div>

          </div>
        ) : (
          <div className="md:col-span-8 p-10 text-center text-gray-500 text-sm">
            Select a character on the left or add a new one.
          </div>
        )}

      </div>
    </div>
  );
};
