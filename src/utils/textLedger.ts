import type {
  PageTextKeyScheme,
  PageTextKind,
  PageTextMap,
  RecapScene
} from '../types/recap';
import { isPrintedSetupLine } from './printedSetup';

/**
 * Chapter-level text ledger.
 *
 * Image selection and text preservation used to be the same decision: when a
 * panel was rejected for its pixels, its printed dialogue vanished with it. This
 * ledger is built from the page-level OCR (which reads the whole page, not the
 * surviving crops) plus the OCR of panels that were removed from the video. It
 * records every line in reading order and marks whether the line is already
 * carried by a kept scene or survives only as continuity context.
 *
 * The ledger is deliberately independent of the visual gate. A line is never
 * deleted because its frame was dropped; it is marked `context` and handed to
 * the story editor as background, not as a beat to narrate.
 */

export type TextLedgerStatus = 'panel' | 'orphan' | 'dropped-panel' | 'card';

export interface ChapterTextLedgerEntry {
  /** Reading order across the chapter. */
  order: number;
  pageUrl: string;
  y: number;
  x: number;
  text: string;
  kind: PageTextKind;
  status: TextLedgerStatus;
  /** True when a kept scene already owns this line. */
  ownedByScene: boolean;
  /** Why the line is context instead of a narrated beat. */
  reason?: string;
}

export interface BuildChapterTextLedgerInput {
  /** Scenes that will be (or were) shown in the video, in reading order. */
  scenes: RecapScene[];
  maps: PageTextMap[] | undefined;
  /**
   * Scenes removed before scripting (cards, blank slices, duplicates, budget
   * trims). Their crop OCR is context even when the page OCR missed it.
   */
  droppedScenes?: RecapScene[];
}

const CARD_REASON = 'title / credits / promo card — removed from video and script';
const DROPPED_REASON = 'frame removed from the video — text kept for continuity';
const ORPHAN_REASON = 'printed outside every kept frame — continuity context';

const CARD_TITLE_RE =
  /^\s*(?:chapter|episode|ch\.?|ep\.?|season|act|part|prologue|epilogue)\s*(?:\d+|[ivxlcdm]+|[a-z]+)?\b/i;
const END_CARD_RE =
  /\b(?:to\s+be\s+continued|end\s+of\s+(?:chapter|episode|season|volume)|next\s+chapter|next\s+episode|see\s+you\s+next(?:\s+time)?|thanks?\s+for\s+reading|thank\s+you\s+for\s+reading)\b/i;
const META_CARD_RE =
  /^(?:title\s*card|chapter\s*card|prologue\s*card|end\s*card|blank|none|n\/a)$/i;

/**
 * A printed line is card text when it is a chapter title, an end notice or a
 * promo. In-universe dialogue is never card text, even if it mentions a
 * "chapter"; only non-speech line kinds are tested.
 */
function looksLikeCardLine(text: string, kind: PageTextKind): boolean {
  if (kind === 'promo') return true;
  if (kind === 'dialogue' || kind === 'monologue') return false;
  const value = (text || '').trim();
  if (!value) return false;
  if (END_CARD_RE.test(value) && value.length <= 140) return true;
  if (META_CARD_RE.test(value)) return true;
  if (CARD_TITLE_RE.test(value) && value.split(/\s+/).filter(Boolean).length <= 6) return true;
  return false;
}

/** A dropped panel that is explicitly described as a card, not a story frame. */
function looksLikeCardScene(scene: RecapScene): boolean {
  // A legend / time-skip / world caption is the page's narrator, so its text is
  // never discarded as card text even if its frame was dropped for its pixels.
  if (isPrintedSetupLine(scene.ocrText)) return false;
  const signal = `${scene.visualDescription || ''} ${scene.flagReason || ''}`.toLowerCase();
  if (
    /\b(?:title\s*card|chapter\s*(?:cover|title)|credits?\s*(?:card|page)|end\s*card|promo(?:tional)?\s*(?:card|page)|outro|intro\s*card)\b/.test(
      signal
    )
  ) {
    return true;
  }
  const ocr = (scene.ocrText || '').trim();
  return !!ocr && looksLikeCardLine(ocr, 'unknown');
}

function normalize(value: string | undefined): string {
  return (value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Page order from the scenes that reference each page. */
function orderedPageUrls(
  scenes: RecapScene[],
  maps: PageTextMap[]
): PageTextMap[] {
  const byUrl = new Map<string, PageTextMap>();
  for (const map of maps) {
    if (map?.sourcePageUrl) byUrl.set(map.sourcePageUrl, map);
  }
  const ordered: PageTextMap[] = [];
  const seen = new Set<string>();
  for (const scene of scenes) {
    const urls = scene?.sourcePageUrls?.length
      ? scene.sourcePageUrls
      : scene?.sourcePageUrl
        ? [scene.sourcePageUrl]
        : [];
    for (const url of urls) {
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const map = byUrl.get(url);
      if (map) ordered.push(map);
    }
  }
  for (const map of maps) {
    if (!map?.sourcePageUrl || seen.has(map.sourcePageUrl)) continue;
    seen.add(map.sourcePageUrl);
    ordered.push(map);
  }
  return ordered;
}

function sceneOrder(scene: RecapScene, fallback: number): number {
  if (typeof scene.sourceIndex === 'number') return scene.sourceIndex;
  if (typeof scene.panelIndex === 'number') return scene.panelIndex;
  return fallback;
}

/**
 * The key this scene has inside a page map built with the given scheme. Mirrors
 * `scenePageTextKey` in pageTextMapClient (kept local to avoid an import cycle).
 */
function sceneKey(
  scene: RecapScene,
  scheme: PageTextKeyScheme,
  fallback: number
): number {
  if (scheme === 'sourceIndex' && typeof scene.sourceIndex === 'number') {
    return scene.sourceIndex;
  }
  if (typeof scene.panelIndex === 'number') return scene.panelIndex;
  if (typeof scene.sourceIndex === 'number') return scene.sourceIndex;
  return fallback;
}

function keySet(
  scenes: RecapScene[],
  scheme: PageTextKeyScheme,
  filter?: (scene: RecapScene) => boolean
): Set<number> {
  const keys = new Set<number>();
  scenes.forEach((scene, index) => {
    if (!scene) return;
    if (filter && !filter(scene)) return;
    keys.add(sceneKey(scene, scheme, index));
  });
  return keys;
}

/**
 * Builds every printed line the chapter contains, in order, tagged with whether
 * the line reached the video (a kept panel) or only survives as context.
 */
export function buildChapterTextLedger(
  input: BuildChapterTextLedgerInput
): ChapterTextLedgerEntry[] {
  const scenes = (input.scenes || []).filter(Boolean);
  const orderedMaps = orderedPageUrls(scenes, input.maps || []);
  const pageRank = new Map<string, number>();
  orderedMaps.forEach((map, index) => {
    if (map?.sourcePageUrl && !pageRank.has(map.sourcePageUrl)) {
      pageRank.set(map.sourcePageUrl, index);
    }
  });
  const entries: ChapterTextLedgerEntry[] = [];
  const seen = new Set<string>();
  // A line is only "carried by a scene" when the panel that owns it is still in
  // the video. Page maps are built from the pre-prune list, so a line can be
  // assigned to a panel that was later dropped; that line must survive as
  // context instead of disappearing with its frame. Both key schemes are
  // indexed because stored maps may be legacy `panelIndex` maps.
  const droppedScenesList = (input.droppedScenes || []).filter(Boolean);
  const keptByScheme: Record<PageTextKeyScheme, Set<number>> = {
    sourceIndex: keySet(scenes, 'sourceIndex'),
    panelIndex: keySet(scenes, 'panelIndex')
  };
  // Panels that were dropped (even though they may still be in the scene list
  // passed here). Their assigned lines are context, not voiced beats.
  const droppedByScheme: Record<PageTextKeyScheme, Set<number>> = {
    sourceIndex: keySet(droppedScenesList, 'sourceIndex'),
    panelIndex: keySet(droppedScenesList, 'panelIndex')
  };
  // Dropped panels that are explicitly title/credits/end cards. Every line that
  // belongs to one of these is card text: it is excluded from the video, the
  // script AND the continuity context.
  const cardByScheme: Record<PageTextKeyScheme, Set<number>> = {
    sourceIndex: keySet(droppedScenesList, 'sourceIndex', looksLikeCardScene),
    panelIndex: keySet(droppedScenesList, 'panelIndex', looksLikeCardScene)
  };

  for (const map of orderedMaps) {
    const scheme: PageTextKeyScheme =
      map.keyScheme === 'sourceIndex' ? 'sourceIndex' : 'panelIndex';
    const keptPanelKeys = keptByScheme[scheme];
    const droppedPanelKeys = droppedByScheme[scheme];
    const cardPanelKeys = cardByScheme[scheme];
    const lines = [...(map.lines || [])].sort((a, b) => a.y - b.y || a.x - b.x);
    for (const line of lines) {
      const text = (line.text || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const key = normalize(text);
      if (!key || seen.has(key)) continue;
      seen.add(key);

      const assigned = line.assignment === 'panel';
      const ownerIndex = typeof line.panelIndex === 'number' ? line.panelIndex : null;
      const isCard =
        looksLikeCardLine(text, line.kind) ||
        (ownerIndex !== null && cardPanelKeys.has(ownerIndex));
      const ownerIsKept =
        ownerIndex === null
          ? assigned
          : keptPanelKeys.has(ownerIndex) && !droppedPanelKeys.has(ownerIndex);
      const owned = !isCard && assigned && ownerIsKept;
      let status: TextLedgerStatus;
      let reason: string | undefined;
      if (isCard) {
        status = 'card';
        reason = CARD_REASON;
      } else if (owned) {
        status = 'panel';
      } else if (assigned) {
        status = 'dropped-panel';
        reason = DROPPED_REASON;
      } else {
        status = 'orphan';
        reason = ORPHAN_REASON;
      }
      entries.push({
        order: 0,
        pageUrl: map.sourcePageUrl,
        y: line.y,
        x: line.x,
        text,
        kind: line.kind,
        status,
        ownedByScene: owned,
        reason
      });
    }
  }

  // Crop OCR from removed frames. The page map is built from the surviving
  // crops, so a dropped panel's own dialogue may not appear in it at all.
  const dropped = (input.droppedScenes || [])
    .filter(Boolean)
    .map((scene, index) => ({ scene, order: sceneOrder(scene, index) }))
    .sort((a, b) => a.order - b.order);
  for (const { scene } of dropped) {
    const text = (scene.ocrText || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    // Do not resurrect a card's text just because its frame was dropped.
    if (looksLikeCardScene(scene) || looksLikeCardLine(text, 'unknown')) continue;
    const key = normalize(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    entries.push({
      order: 0,
      pageUrl: scene.sourcePageUrl || '',
      y: typeof scene.sliceTop === 'number' ? scene.sliceTop : 0,
      x: 0,
      text,
      kind: 'unknown',
      status: 'dropped-panel',
      ownedByScene: false,
      reason: DROPPED_REASON
    });
  }

  entries.sort((a, b) => {
    // Preserve the chapter's page order (the order the scenes referenced the
    // pages), not the lexicographic URL order. Page URLs often lack zero
    // padding, so "page-10" would otherwise sort before "page-2".
    const rankA = pageRank.get(a.pageUrl);
    const rankB = pageRank.get(b.pageUrl);
    if (rankA !== undefined || rankB !== undefined) {
      const left = rankA ?? Number.MAX_SAFE_INTEGER;
      const right = rankB ?? Number.MAX_SAFE_INTEGER;
      if (left !== right) return left - right;
    }
    if (a.pageUrl !== b.pageUrl) return a.pageUrl.localeCompare(b.pageUrl);
    return a.y - b.y || a.x - b.x;
  });
  entries.forEach((entry, index) => {
    entry.order = index;
  });
  return entries;
}

/** Lines that are context only: dropped frames, orphans, and cards. */
export function ledgerContextEntries(
  entries: ChapterTextLedgerEntry[]
): ChapterTextLedgerEntry[] {
  return entries.filter((entry) => !entry.ownedByScene);
}

/**
 * Compact, ordered block for the treatment/planning prompts.
 *
 * It is explicitly labelled as context so the model uses the missing panel
 * dialogue to keep continuity and motivation straight without turning it into a
 * narrated beat (the frame is not in the video).
 */
export function ledgerContextBlock(
  entries: ChapterTextLedgerEntry[],
  maxChars = 2400
): string {
  const context = ledgerContextEntries(entries).filter((entry) => entry.status !== 'card');
  if (context.length === 0) return '';

  const lines: string[] = [];
  let used = 0;
  for (const entry of context) {
    const kind = entry.kind && entry.kind !== 'unknown' ? `${entry.kind}: ` : '';
    const line = `- ${kind}${entry.text}`;
    if (used + line.length > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length === 0) return '';

  return `CONTEXT FROM FRAMES NOT SHOWN IN THE VIDEO (do not narrate these as their own beat; use them to keep the story, speakers and continuity correct):
${lines.join('\n')}`;
}
