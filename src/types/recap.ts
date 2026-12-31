/**
 * Structured physical read of a panel.
 *
 * A prose caption ("he salutes") is an interpretation and is often wrong: an
 * arm drawn back with a clenched fist is a wind-up, not a salute. These fields
 * record mechanics instead, so the writer and the audit can reason about
 * motion using the neighbouring panels.
 */
export interface ActionRead {
  /** Resolved physical action ("throws a punch", "salutes"), lowercase verb phrase. */
  action?: string;
  /** Torso / weight / stance. */
  pose?: string;
  /** Hand shape and position ("right fist clenched at hip"). */
  hands?: string;
  /** Which way the body / gaze is aimed. */
  facing?: string;
  /** Who is touching or holding whom. */
  contact?: string;
  /** Visible motion evidence: speed lines, impact burst, dust, off-balance. */
  motionCues?: string[];
  /** What the eyes are aimed at. */
  lookTarget?: string;
  /** What physically changed between the previous panel and this one. */
  transition?: string;
  /** 0..1 when the reader gave one. */
  confidence?: number;
  /** Who resolved the action: the vision model or the deterministic cue reader. */
  source?: 'vision' | 'cue';
}

export interface ComicPanel {
  id: string;
  originalUrl: string;
  proxiedUrl: string;
  sourceChapterIndex?: number;
  width?: number;
  height?: number;
  aspectRatio?: number; // width / height
  isVerticalStrip?: boolean;
  /** Fraction of dark pixels. A bubble-only crop sits near zero. */
  inkRatio?: number;
  /** True when the crop is almost pure paper with a few strokes: no artwork. */
  isNearBlank?: boolean;
  /** Share of the frame that is real artwork, not paper or flat black. */
  artDensity?: number;
  /** Share of the frame taken up by a blanked balloon / caption hole. */
  blankHoleRatio?: number;
  /** Distinct quantised colours; balloon/caption cards sit far below real art. */
  colorBins?: number;
  /** Structured physical read; preferred over prose for action beats. */
  actionRead?: ActionRead;
  /** Free quality gate verdict (see utils/panelQuality.ts). */
  qualityVerdict?: 'keep' | 'text-card' | 'blank-hole' | 'sliver' | 'flat' | 'duplicate';
  /** Why the gate rejected it, for the slicing log. */
  qualityReason?: string;
  /**
   * Pure speech-bubble panel on a dark / empty background: kept as dialogue
   * evidence, but selection must prefer the adjacent drawn artwork panel.
   */
  bubbleOnly?: boolean;
  /** Wide-frame warning; the panel is kept, not deleted. */
  aspectWarning?: string;
  /**
   * Page provenance (Phase B). `sliceTop` / `sliceBottom` are the crop's content
   * bounds in source-page pixel space after gutter trim, so page-level OCR text
   * can be assigned to the exact panel that contains it.
   */
  sourcePageUrl?: string;
  /** Every page that overlaps this crop (more than one when pages were seam-stitched). */
  sourcePageUrls?: string[];
  /** Y offset of each `sourcePageUrls` entry inside the composite/page image. */
  sourcePageOffsets?: number[];
  sliceTop?: number;
  sliceBottom?: number;
}

export type CameraMotion = 
  | 'auto'
  | 'pan-down' 
  | 'pan-up'
  | 'zoom-in' 
  | 'zoom-out' 
  | 'pan-left' 
  | 'pan-right' 
  | 'drift' 
  | 'static';

export type SceneTransition = 
  | 'auto'
  | 'cross-fade' 
  | 'hard-cut'
  | 'flash-cut' 
  | 'dip-to-black'
  | 'whip-zoom' 
  | 'whip-left'
  | 'slide-up'
  | 'slide-down'
  | 'zoom-through'
  | 'blur-dissolve'
  | 'slash-wipe'
  | 'glitch-reset';

export type SfxType = 
  | 'none'
  | 'whoosh'
  | 'dramatic_chord'
  | 'sword_clash'
  | 'tension_riser';

export interface StoryCharacter {
  name: string;
  role: string;
  appearanceOrPower?: string;
}

export interface CharacterRelationship {
  targetName: string;
  relationType: 'ally' | 'rival' | 'enemy' | 'family' | 'accomplice' | 'master' | 'servant' | 'unknown';
  description: string;
}

export interface CharacterPowerUpState {
  stateId: string;
  name: string;
  triggerScenes?: number[];
  hairChange?: string;
  eyeChange?: string;
  auraOrEnergy?: string;
  clothingChange?: string;
  description: string;
}

export interface CharacterArcProgression {
  sceneNumber: number;
  triggerEvent: string;
  emotionalShift: string;
}

export interface CharacterDossierItem {
  id: string;
  name: string;
  canonicalName?: string;
  aliases?: string[];
  role: 'protagonist' | 'antagonist' | 'supporting' | 'monster';
  personality?: string;
  motivations?: string;
  conflicts?: string;
  characterArc?: string;
  relationships?: CharacterRelationship[];
  baseVisuals: {
    gender?: 'male' | 'female' | 'monster' | 'unknown';
    hair?: string;
    eyeColor?: string;
    facialFeatures?: string;
    clothingDescription?: string;
    keyIdentifiers: string[];
  };
  powerUpStates?: CharacterPowerUpState[];
  arcProgression?: CharacterArcProgression[];
  wardrobes?: Array<{
    outfitId: string;
    description: string;
    sceneIndices?: number[];
    visualSignature?: string;
  }>;
}

export interface StoryBeat {
  beat: string;
  description: string;
}

export interface ChapterStoryArc {
  seriesTitle?: string;
  genreTone: string;
  synopsis: string;
  characters: StoryCharacter[];
  keyMoments: StoryBeat[];
  fullNarrativeFlow: string;
  extractedDialogue?: string[];
  panelSummaries?: {
    panelIndex: number;
    visualDescription: string;
    ocrText?: string;
    characters?: string[];
    actionRead?: ActionRead;
  }[];
  analyzedPageCount: number;
}

export interface SubtitleWord {
  word: string;
  start: number; // in seconds relative to scene start
  end: number;
}

export interface RecapScene {
  id: string;
  panelId?: string;
  panelIndex?: number;
  /**
   * Stable position of this panel in the chapter's sliced panel sequence.
   * Unlike panelIndex (which is rewritten whenever scenes are reordered or
   * deleted), sourceIndex never changes, so panels trimmed by the story budget
   * can be merged back into the right place on the next script pass.
   */
  sourceIndex?: number;
  imageUrl: string; // The active cropped panel slice (displayed in video player, preview, canvas)
  originalImageUrl?: string; // The uncleaned cropped panel slice
  uncleanedImageUrl?: string; // The uncleaned cropped panel slice with dialogue intact
  fullStripSourceUrl?: string; // Reference to the full raw comic strip/page if applicable
  /** Page provenance for page-level text mapping (see ComicPanel). */
  sourcePageUrl?: string;
  sourcePageUrls?: string[];
  sourcePageOffsets?: number[];
  sliceTop?: number;
  sliceBottom?: number;
  narration: string;
  duration: number; // in seconds
  audioUrl?: string; // audio blob or data URL
  wordTimings?: SubtitleWord[];
  cameraMotion: CameraMotion;
  transition: SceneTransition;
  /**
   * True when the operator picked this transition by hand in Scene Inspector.
   * The automatic "upgrade transitions" helper never overwrites manual picks.
   */
  transitionManual?: boolean;
  /**
   * True when the smart director chose this transition (including its
   * `cross-fade` / `whip-zoom` picks). Keeps the legacy-upgrade helper
   * idempotent: those picks are never mistaken for legacy auto values.
   */
  transitionSmart?: boolean;
  sfx: SfxType;
  intensity?: 'low' | 'medium' | 'high' | 'climax';
  splitPointPercent?: number;
  aspectRatio?: number; // width / height
  /** Pixel dimensions of the sliced frame, when known (aspect gate/export). */
  width?: number;
  height?: number;
  ocrText?: string; // extracted speech bubbles or dialogue text
  ocrScanned?: boolean; // OCR has already run on this panel (even if it found no text)
  visualDescription?: string; // computer vision description of scene action
  charactersPresent?: string[]; // characters visible in this scene
  isSpeechBubbleCleaned?: boolean; // whether speech bubble text has been whited out/cleaned
  /**
   * Version of the resumable "Blank All Speech Bubbles" batch pass that has
   * completed this scene. Persisted with the scene so a refresh or a second
   * click skips finished panels and continues from the remaining ones, even
   * when no visible change was needed.
   */
  bubbleBatchVersion?: string;
  isMarginsTrimmed?: boolean; // whether blank gutter borders were trimmed
  isFlaggedForDeletion?: boolean; // whether AI flagged this scene as duplicate/filler
  flagReason?: string; // reason for flagging (e.g. "Duplicate reaction of previous scene", "Empty filler")
  isDuplicate?: boolean; // whether the panel is duplicate of an adjacent scene
  titleFoldedText?: string; // folded title card or lore text from preceding pruned screen
  /** Fraction of dark pixels in the slice (see ComicPanel.inkRatio). */
  inkRatio?: number;
  /** Near-pure paper with no artwork — a bubble fragment, not a scene. */
  isNearBlank?: boolean;
  /** Share of the frame that is artwork (see PanelQualityMetrics). */
  artDensity?: number;
  /** Share of the frame that is a blanked balloon / caption hole. */
  blankHoleRatio?: number;
  /** Distinct quantised colours (see PanelQualityMetrics.colorBins). */
  colorBins?: number;
  /** Structured physical read (motion mechanics, transition from the panel before). */
  actionRead?: ActionRead;
  /** Pixel-quality verdict from the slicing gate. */
  qualityVerdict?: 'keep' | 'text-card' | 'blank-hole' | 'sliver' | 'flat' | 'duplicate';
  qualityReason?: string;
  /** Pure speech-bubble panel (no drawn scene); prefer an adjacent artwork panel. */
  bubbleOnly?: boolean;
  /** Wide-frame warning; the scene is kept, not deleted. */
  aspectWarning?: string;
}

export interface ChapterInfo {
  title: string;
  url: string;
  selected: boolean;
}

export interface ScrapedChapter {
  seriesTitle: string;
  chapterTitle: string;
  url: string;
  imageUrls: string[];
  allChapters?: ChapterInfo[];
}

export type BgmTheme = 
  | 'epic_action'
  | 'dark_suspense'
  | 'hype_combat'
  | 'ambient_lore'
  | 'none';

/**
 * The studio renders exactly one narrator: the enrolled cloned voice on the
 * local Kokoro server. Kept as `string` because projects saved before the
 * clone-only change still carry old Edge ids — those are migrated to
 * 'cloned_voice' on load (see projectStorage.loadProjectFromStorage).
 */
export type NarratorVoice = 'cloned_voice' | string;

export type AIProvider = 'local' | 'cloud';

/**
 * Humor / voice of the recap script. 'auto' (the default) reads the chapter's
 * own mood and picks the joke style; the others force it.
 */
export type StoryTone = 'auto' | 'edgy' | 'dark' | 'serious' | 'wholesome';

export interface YouTubePackaging {
  titles: { title: string; hookScore: number; angle: string }[];
  description: string;
  tags: string[];
  thumbnailBanners?: string[];
  /**
   * User-authored upload overrides, persisted with the project. When present
   * they take priority over the AI-generated title/description/tags for every
   * upload (manual or the automatic Run Everything upload), including after a
   * refresh. Regenerating the AI packaging clears them.
   */
  customTitle?: string;
  customDescription?: string;
  customTags?: string[];
  customUpdatedAt?: number;
}


export interface SceneLedgerItem {
  sceneIndex: number;
  panelIndex: number;
  label: string;
  visualDescription: string;
  ocrText: string;
  characters: string[];
  keep: boolean;
  flagReason?: string;
  narrativeValue?: 'high' | 'medium' | 'low' | 'prune_recommended';
  valuePillarScores?: {
    plot?: number;
    emotion?: number;
    conflict?: number;
    pacing?: number;
    setupPayoff?: number;
    atmosphericPacing?: number;
    visualUniqueness?: number;
  };
  titleFoldedText?: string;
  /** Physical read used to write and audit this panel's beat. */
  actionRead?: ActionRead;
  continuity?: {
    whatJustHappened: string;
    whatIsHappeningNow: string;
    whereIsThisLeading: string;
    sceneTransitionType: 'continuous_action' | 'scene_cut' | 'reaction_shot' | 'micro_sliver' | 'quiet_beat';
  };
  bannedAssumptions?: string[];
}

export interface ScriptCoverage {
  /** Panels the vision pass actually inspected. */
  panels: number;
  /** Panels that became narrated scenes. */
  scenes: number;
  /** Panels intentionally left out, with the reason. */
  dropped: Array<{ panelIndex: number; reason: string }>;
  /** Cast-label problems the scriptwriter left behind. */
  identityWarnings?: string[];
  /** Panels produced by slicing, before OCR / pruning removed any. */
  slicedPanels?: number;
  /** Panels removed in Step 3 (promo, blank, credits) before scripting. */
  prunedBeforeScript?: number;
  /** Scene count the story-budget pass aimed for. */
  budgetTarget?: number;
  /** Panels removed by the story-budget pass (texture beats over quota). */
  budgetDropped?: number;
  /** Tone the script pass applied ('auto' means mood-derived). */
  toneApplied?: string;
  /** Non-fatal notes from the punch-up pass: retries, skipped batches, name fixes. */
  scriptWarnings?: string[];
  /** Character-bible coverage: how many people/facts the panels supported. */
  characterBible?: { characters: number; facts: number; state: number };
}

/**
 * Page-level text layer (Phase B).
 *
 * Crops are the visual layer; printed text is a sidecar. A webtoon page can
 * carry dialogue, monologue, narration boxes, signs and system messages that a
 * panel crop cuts through or trims away, so the full page is OCR'd once and
 * each line is assigned to the crop whose slice range contains it. Lines that
 * fall outside every kept crop survive as orphan context instead of vanishing.
 */
export type PageTextKind =
  | 'dialogue'
  | 'monologue'
  | 'caption'
  | 'system'
  | 'sfx'
  | 'sign'
  | 'name'
  | 'promo'
  | 'unknown';

export interface PageTextLine {
  text: string;
  /** Top of the text box in page pixels. */
  y: number;
  x: number;
  /** Text-box height in page pixels, when the OCR engine measured it. */
  h?: number;
  confidence: number;
  kind: PageTextKind;
  /** Crop whose slice range contains the line, or null for a page gap. */
  panelIndex: number | null;
  assignment: 'panel' | 'orphan';
}

/**
 * Compact page text for one scene, sent to the planner/writer.
 *
 * `text` is what the uncropped page printed inside this crop; `gap` is the
 * printed text a few pixels outside it, which the crop cut off. Both are
 * evidence, never something to paste into narration.
 */
export interface PanelPageText {
  /** Position of the scene in the batch that the script request sent. */
  panelIndex: number;
  text: string;
  gap?: string;
}

export interface PageTextPayload {
  panels: PanelPageText[];
  /** Printed name / sign / system strings seen on this chapter's pages. */
  printedNames: string[];
  stats: {
    lines: number;
    orphans: number;
    chars: number;
    orphanChars: number;
  };
  /**
   * Ordered printed lines from frames that are not in the video (dropped or
   * pruned panels, and lines printed outside every kept crop).
   *
   * This is continuity evidence, not narration: the treatment/planner prompts
   * use it to keep the story coherent while never making it a beat.
   */
  context?: string;
  /** How many context lines the block above contains. */
  contextLines?: number;
}

/**
 * Which scene number the map's `panelText` / `gapText` / `neighborText` keys
 * are. `panelIndex` (legacy, absent) is the slicer's batch position, which can
 * repeat across pages; `sourceIndex` is the chapter-wide unique scene number.
 */
export type PageTextKeyScheme = 'panelIndex' | 'sourceIndex';

export interface PageTextMap {
  sourcePageUrl: string;
  pageWidth?: number;
  pageHeight?: number;
  generatedAt: number;
  /** Absent maps were built with legacy `panelIndex` keys. */
  keyScheme?: PageTextKeyScheme;
  lines: PageTextLine[];
  /** scene key (see `keyScheme`) -> page lines whose centre falls inside that crop. */
  panelText: Record<string, string>;
  /** Lines printed outside every kept crop (dialogue, captions, signs...). */
  orphanText: string[];
  /**
   * panelIndex -> only the orphan lines physically next to that crop.
   *
   * This is the bubble the crop clipped: it belongs to this beat, so it is safe
   * to hand to the writer. It never contains the next crop's dialogue.
   */
  gapText?: Record<string, string>;
  /**
   * panelIndex -> neighbouring crop text + gap lines. Audit/debug only.
   *
   * The neighbouring crop's dialogue belongs to the previous or next beat. If
   * it reached the writer as "gap", the model narrated the next scene early,
   * so the prompt payload uses `gapText` instead.
   */
  neighborText: Record<string, string>;
  stats: {
    lines: number;
    assigned: number;
    orphans: number;
    chars: number;
    orphanChars: number;
    lowConfidence: number;
  };
  error?: string;
}

/**
 * Rolling story state. The writer gets this with every batch so scene 40 knows
 * what happened in scene 12: who is in the room, what is still unresolved, who
 * is bleeding, and where the last line left off. It is rewritten by the planner
 * once per chapter and then updated deterministically from the panel facts.
 */
export interface StoryMemoryState {
  location: string;
  present: string[];
  lastAction: string;
  injuries: string[];
  openThreads: string[];
  nextMustContinueFrom: string;
  /**
   * The previous chapter's prose treatment. Chapter 2 starts with the story so
   * far instead of a blank slate, so the narrator can say why a scene matters
   * rather than guessing from a still frame.
   */
  treatmentSummary?: string;
}

/**
 * One person, one identity. The source usually prints no names, so the studio
 * assigns one; `assigned` marks it as a stand-in that must never be treated as
 * canon. `epithet` is the stable fallback for side characters.
 */
export interface CharacterRegistryEntry {
  id: string;
  /** Full form, used on first introduction ("Kim Jae-min"). */
  name: string;
  /** Short form used afterwards ("Jae-min"). */
  shortName: string;
  role: 'protagonist' | 'antagonist' | 'authority' | 'side';
  assigned: boolean;
  epithet?: string;
  appearance?: string;
  firstScene: number;
  /** Labels the vision pass used for this person ("the man in the suit"). */
  aliases: string[];
}

/** Provenance of a character-bible fact, using the reconstruction vocabulary. */
export type BibleEvidenceType = 'observed' | 'stated' | 'inferred' | 'unknown';

/**
 * What kind of fact the panels support. Abilities, goals and relationships are
 * durable (they carry to the next chapter); state is chapter-scoped.
 */
export type BibleFactKind = 'ability' | 'goal' | 'relationship' | 'state';

export interface CharacterBibleFact {
  kind: BibleFactKind;
  /** The panel-grounded text. Never a guess presented as a fact. */
  text: string;
  evidence: BibleEvidenceType;
  /** Panel indices that support it (0-based, same as EditorPanel.index). */
  panelRefs: number[];
  /** For a relationship: the other person's name/handle. */
  with?: string;
  /**
   * False when an `unknown` fact was checked against the panels and they do not
   * support it. Such a fact must never be narrated as a fact.
   */
  confirmed?: boolean;
}

export interface CharacterBibleEntry {
  id: string;
  name: string;
  shortName?: string;
  role?: string;
  aliases: string[];
  appearance?: string;
  /** Durable, series-scoped facts: ability, goal, relationship. */
  facts: CharacterBibleFact[];
  /** Chapter-scoped facts: condition, location, last action. */
  state: CharacterBibleFact[];
  /** First/last panel of the chapter where this person appears (-1 if absent). */
  firstPanel: number;
  lastPanel: number;
}

/**
 * Character bible: what the panels establish about each person.
 *
 * `series` is durable memory handed to the next chapter; `chapter` is this
 * chapter's reading and is the only place transient state is meaningful. Every
 * fact keeps its provenance so narration can never promote a guess to a fact.
 */
export interface CharacterBible {
  series: CharacterBibleEntry[];
  chapter: CharacterBibleEntry[];
}

export interface CharacterReferenceReport {
  characters: Array<{
    id: string;
    name: string;
    shortName: string;
    epithet?: string;
    fullNameUses: number;
    shortNameUses: number;
    epithetUses: number;
    pronounUses: number;
    total: number;
  }>;
  flags: Array<{
    scene: number;
    kind:
      | 'ambiguous-pronoun'
      | 'handle-drift'
      | 'repeated-opener'
      | 'duplicate-line'
      | 'ungrounded'
      | 'action-mismatch'
      | 'character-placeholder'
      | 'name-mismatch';
    detail: string;
  }>;
  generatedAt: number;
}

export type AutoPipelineStage = 'prep' | 'render' | 'uploading' | 'done' | 'paused' | 'error';

/**
 * One-click "Run Everything" pipeline state, persisted with the project so a
 * refresh can continue where it stopped:
 *   prep      -> blank bubbles + voice panels in parallel (per-panel persisted)
 *   render    -> Step5Export renders the 1080p video and uploads it as Unlisted
 *   uploading -> the rendered file is being sent to YouTube
 *   done      -> uploaded; uploadedUrl keeps the link
 *   paused/error -> stopped; the Run Everything button reads "Continue Everything"
 */
export interface AutoPipelineState {
  startedAt: number;
  privacy: 'unlisted' | 'private' | 'public';
  stage: AutoPipelineStage;
  message?: string;
  error?: string;
  uploadedUrl?: string;
  uploadedAt?: number;
  /**
   * Render + server-side YouTube upload job ids while the video is rendering
   * or uploading. Persisted so a browser refresh (or network loss) re-attaches
   * to the same resumable upload instead of starting from 0 bytes.
   */
  renderId?: string;
  uploadId?: string;
  updatedAt: number;
}

export interface RecapProject {
  id: string;
  seriesTitle: string;
  chapterTitle: string;
  sourceUrl?: string;
  thumbnailUrl?: string;
  /**
   * Last AI-generated YouTube packaging (viral titles, description, tags).
   * Persisted with the project so the upload can send it after a reload.
   */
  youtubePackaging?: YouTubePackaging;
  /** One-click Run Everything pipeline state (persisted so it can resume). */
  autoPipeline?: AutoPipelineState;
  scenes: RecapScene[];
  sceneLedger?: SceneLedgerItem[];
  /** Panels produced by the slicer for this chapter, before any pruning. */
  slicedPanelCount?: number;
  /**
   * Panels the story budget trimmed (not promos — those never reach here).
   * They are kept out of the video but stay available, so pressing
   * "Re-Analyze & Prune Script" again starts from the full panel pool instead
   * of re-pruning an already-pruned timeline (which used to halve the chapter
   * on every run: 143 -> 59 -> 24 -> 8 -> 4 -> 2 scenes).
   */
  prunedPanels?: RecapScene[];
  /** Panels the user deleted on purpose. A re-run must never resurrect them. */
  removedPanelIds?: string[];
  /** Coverage report from the last script pass: panels in, scenes out, drops. */
  scriptCoverage?: ScriptCoverage;
  /** How the recap talks. Defaults to 'auto' (follows the chapter's mood). */
  tone?: StoryTone;
  /**
   * Display name -> spoken respelling, used only for the cloned voice.
   * "Taehyun" is shown on screen but Kokoro hears "Tay-hyun". Auto-seeded for
   * Korean-style names; the operator can override any entry.
   */
  pronunciations?: Record<string, string>;
  /**
   * Target fraction of sliced panels that survive into the final video.
   * 0.45 is the default "cut it to a third" setting.
   */
  storyDensity?: number;
  /**
   * Target finished-video length in minutes. The story budget is derived from
   * this, not from a fixed panel ratio: 9 minutes of 4.5s shots is ~120 panels,
   * which is what a single manhwa chapter actually holds.
   */
  targetMinutes?: number;
  /** Narration pace. 160 wpm is the pre-change default (~156 wpm) and reads naturally. */
  narrationWpm?: number;
  settings: {
    voice: NarratorVoice;
    voiceSpeed: number; // 0.8 - 1.9
    voicePitch: number; // -10 to +10
    bgmTheme: BgmTheme;
    bgmVolume: number; // 0.0 - 1.0
    sfxVolume: number; // 0.0 - 1.0
    duckingAmount: number; // e.g. 0.2
    backgroundBlur: number; // 10 - 50 px
    darkOverlayOpacity: number; // 0.1 - 0.7
    kenBurnsIntensity: number; // 1.02 - 1.20
    subtitlesEnabled: boolean;
    subtitleStyle: 'word-highlight' | 'classic';
    watermarkEnabled: boolean;
    watermarkText: string;
    watermarkOpacity: number;
    aspectRatio: '16:9' | '9:16';
    framingMode?: 'recap-pan-scan' | 'smart-crop' | 'fit-blur'; // YouTube recap channel framing standard
    /**
     * Opt-in: automatically upgrade legacy `auto` / `cross-fade` / `whip-zoom`
     * transitions to smart, varied ones on import and before rendering.
     * Default OFF so existing project timelines / render hashes stay intact.
     */
    autoUpgradeTransitions?: boolean;
    aiProvider?: AIProvider;
    automation?: {
      autoUploadEnabled: boolean; // default OFF
      autoGenerateThumbnail: boolean; // default OFF
      autoPublishPrivacy: 'unlisted' | 'private' | 'public'; // default unlisted
      autoSelectBestTitle: boolean; // default OFF
    };
  };
  chapterStoryArc?: ChapterStoryArc;
  characterDossier?: CharacterDossierItem[];
  /**
   * Locked cast for this series. Assigned names survive chapter to chapter;
   * a brand-new manhwa starts from an empty registry.
   */
  characterRegistry?: CharacterRegistryEntry[];
  /** Story state handed to the next chapter of the same series. */
  storyMemory?: StoryMemoryState;
  /** Durable character facts (series) plus this chapter's reading. */
  characterBible?: CharacterBible;
  /** Name/pronoun audit produced by the last script pass. */
  characterReferenceReport?: CharacterReferenceReport;
  /**
   * Page-level OCR sidecar for this chapter. One map per source page; never
   * carried across a new series import (chapter-scoped).
   */
  pageTextMaps?: PageTextMap[];
  /** When `pageTextMaps` was last refreshed. */
  pageTextGeneratedAt?: number;
  /** Stable series identity used to scope memory (URL or title). */
  seriesKey?: string;
  packaging?: YouTubePackaging;
  updatedAt: number;
}

