import type {
  PageTextKeyScheme,
  PageTextKind,
  PageTextLine,
  PageTextMap
} from '../types/recap.js';
import type { LocalOCRRow } from './localOcrService.js';
import { isPrintedSetupLine } from '../utils/printedSetup.js';
import { isScanlationOrPromoText } from '../utils/scanlationCleaner.js';

/**
 * A crop's vertical range on one source page, in page pixels.
 * `panelIndex` is the chapter-wide index the app already uses.
 */
export interface PagePanelRange {
  panelIndex: number;
  top: number;
  bottom: number;
}

export interface BuildPageTextMapInput {
  sourcePageUrl: string;
  rows: LocalOCRRow[];
  panels: PagePanelRange[];
  pageWidth?: number;
  pageHeight?: number;
  generatedAt?: number;
  error?: string;
  /** What the `panels[].panelIndex` values mean; echoed on the built map. */
  keyScheme?: PageTextKeyScheme;
}

/** Lines within this many pixels of a crop are kept as neighbour context. */
const NEIGHBOR_GAP_PX = 220;
const MAX_NEIGHBOR_CHARS = 420;

const PROMO_RE = /(rolia|discord|patreon|ko-?fi|buymeacoffee|read\s+(this|more|at)|support\s+(us|the)|translator|proofreader|typesetter|scans?|scanlation|qimanhwa|merger\s+announcement|bic\s+news|joined\s+forces|chapter\s+drops?|premium\s+quality|exclusive(?:ly)?\s+(?:from|on)\s+(?:qi|our|the)|chapter\s+\d+|https?:\/\/|www\.|\.com|\.org|subscribe|like\s+and)/i;
const SYSTEM_RE = /(\[.*?\]|system|level\s*\d|quest|skill|status|warning|notification|you\s+have\s+(earned|gained|obtained)|reward)/i;
const NAME_WORD_RE = /^[A-Z][a-z'’-]+$|^[A-Z]+$/;
const SIGN_RE = /\b(?:village|street|road|avenue|district|city|town|county|school|academy|hospital|clinic|station|market|shop|store|hotel|cafe|restaurant|tower|gate|bridge|park|palace|manor|estate|library|bank|guild|island|mountain|forest|river)\b/i;
const TIME_CUE_RE = /\b(?:later|earlier|years?|days?|weeks?|months?|hours?|minutes?|ago|centur(?:y|ies)|decades?)\b/i;
const FIRST_PERSON_RE = /^(i|i'm|i’ve|i've|i'll|i’ll|my|me|we|we're|our)\b/i;

/**
 * Cheap, deterministic typing. It only needs to separate "this is spoken",
 * "this is a narration box", "this is a system window", "this is a sign/name",
 * and "this is scanlation junk" — the writer decides what to do with it later.
 */
export function classifyPageTextLine(text: string): PageTextKind {
  const value = (text || '').trim();
  if (!value) return 'unknown';
  if (PROMO_RE.test(value)) return 'promo';
  if (SYSTEM_RE.test(value)) return 'system';

  const words = value.split(/\s+/).filter(Boolean);
  const lettersOnly = value.replace(/[^A-Za-z]/g, '');
  const allCaps = !!lettersOnly && lettersOnly === lettersOnly.toUpperCase();

  if ((value.endsWith('?') || value.endsWith('!') || /["“”]/.test(value)) && words.length >= 2) {
    return 'dialogue';
  }

  // A short place label ("FLOSS VILLAGE", "RED GATE") is scenery, not a person.
  // A time cue in the same line makes it a caption, not a sign.
  if (words.length <= 4 && SIGN_RE.test(value) && !TIME_CUE_RE.test(value)) {
    return 'sign';
  }

  // Only call something a name when every word is clean Title Case or ALL CAPS.
  // Mixed OCR garbage ("ARe You Doing") must not become a cast candidate.
  const looksLikeName =
    words.length <= 3 &&
    words.every((word) => NAME_WORD_RE.test(word)) &&
    !(allCaps && words.length >= 3);
  if (looksLikeName && (words.length >= 2 || lettersOnly.length >= 5)) {
    return 'name';
  }

  if (allCaps && words.length === 1 && lettersOnly.length <= 4) {
    return 'sfx';
  }
  if (allCaps && words.length > 1) {
    return 'caption';
  }
  if (words.length >= 3 && FIRST_PERSON_RE.test(value)) {
    return 'monologue';
  }
  if (words.length >= 5) {
    return 'caption';
  }
  if (allCaps) {
    return 'sfx';
  }
  return 'unknown';
}

function lineCenter(row: LocalOCRRow): number {
  const height = Number.isFinite(row.h) ? Number(row.h) : 0;
  return row.y + Math.max(0, height) / 2;
}

function pickPanel(
  center: number,
  panels: PagePanelRange[]
): PagePanelRange | null {
  let best: PagePanelRange | null = null;
  let bestHeight = Number.POSITIVE_INFINITY;
  for (const panel of panels) {
    if (!Number.isFinite(panel.top) || !Number.isFinite(panel.bottom)) continue;
    if (panel.bottom <= panel.top) continue;
    if (center < panel.top || center > panel.bottom) continue;
    const height = panel.bottom - panel.top;
    if (height < bestHeight) {
      best = panel;
      bestHeight = height;
    }
  }
  return best;
}

/** Scanlation / site-banner lines never reach a panel's spoken text. */
function isPromoLine(line: PageTextLine): boolean {
  return line.kind === 'promo' || isScanlationOrPromoText(line.text, 0);
}

function joinLines(lines: PageTextLine[]): string {
  const sorted = lines.slice().sort((a, b) => a.y - b.y || a.x - b.x);
  // OCR sometimes returns a very low-confidence junk row ("manitv [ntcdcd T")
  // between two clean caption lines. When the crop has at least one confident
  // read, a row below this floor is dropped instead of being joined into the
  // sentence that will be voiced.
  const JUNK_CONFIDENCE = 0.35;
  const hasConfidentLine = sorted.some((line) => (line.confidence ?? 0) >= 0.5);
  const kept = hasConfidentLine
    ? sorted.filter((line) => (line.confidence ?? 0) >= JUNK_CONFIDENCE)
    : sorted;
  return kept
    .map((line) => line.text)
    .join(' ')
    .trim();
}

/**
 * Assigns every OCR line to the crop whose slice contains it, keeps the rest as
 * orphan text, and gives each crop a short neighbour block for continuity.
 */
export function buildPageTextMap(input: BuildPageTextMapInput): PageTextMap {
  const panels = (input.panels || [])
    .filter(
      (panel) =>
        Number.isFinite(panel.top) &&
        Number.isFinite(panel.bottom) &&
        panel.bottom > panel.top
    )
    .sort((a, b) => a.top - b.top);

  const lines: PageTextLine[] = (input.rows || [])
    .filter((row) => (row.text || '').trim())
    .map((row) => {
      const center = lineCenter(row);
      const owner = pickPanel(center, panels);
      return {
        text: row.text.trim(),
        y: Math.round(Number(row.y) || 0),
        x: Math.round(Number(row.x) || 0),
        h: Number.isFinite(row.h) ? Math.round(Number(row.h)) : undefined,
        confidence: Math.round((Number(row.conf) || 0) * 1000) / 1000,
        kind: classifyPageTextLine(row.text),
        panelIndex: owner ? owner.panelIndex : null,
        assignment: owner ? ('panel' as const) : ('orphan' as const)
      };
    })
    .sort((a, b) => a.y - b.y || a.x - b.x);

  const panelLines = new Map<number, PageTextLine[]>();
  const orphans: PageTextLine[] = [];
  for (const line of lines) {
    if (line.assignment === 'panel' && line.panelIndex !== null) {
      const bucket = panelLines.get(line.panelIndex) || [];
      bucket.push(line);
      panelLines.set(line.panelIndex, bucket);
    } else {
      orphans.push(line);
    }
  }

  // A chapter can open on a printed legend that sits *above* the first crop
  // ("DECADES AGO THE WORLD SUDDENLY UNDERWENT A STRANGE TRANSFORMATION"). It is
  // outside every slice, so it used to live only in orphanText and the script
  // never voiced it. Join the contiguous block above the first panel and, when
  // the block reads as the page's own narrator, attach it to that panel.
  if (panels.length) {
    // A page can open with a site banner / merger notice in a top strip and
    // the chapter's printed caption sits between that strip and the first
    // story frame. The strip is not the story's opening: skip leading panels
    // whose lines are all promo before choosing where the top caption belongs,
    // or the caption stays a page orphan and never reaches the recap.
    const isPromoOnlyPanel = (panelIndex: number): boolean => {
      const lines = panelLines.get(panelIndex) || [];
      if (lines.length === 0) return false;
      return lines.every(isPromoLine);
    };
    const first = panels.find((panel) => !isPromoOnlyPanel(panel.panelIndex)) || panels[0];
    const above = orphans
      .filter((line) => !isPromoLine(line) && line.kind !== 'system')
      .map((line) => ({
        line,
        center: lineCenter({
          y: line.y,
          x: line.x,
          h: line.h,
          text: line.text,
          conf: line.confidence
        })
      }))
      .filter((item) => item.center < first.top)
      .sort((a, b) => a.center - b.center);

    // Lines of one caption box are close together; a title/credits block sits
    // hundreds of pixels away and must not be glued onto the caption.
    const SETUP_BLOCK_GAP_PX = 200;
    const groups: Array<Array<{ line: PageTextLine; center: number }>> = [];
    for (const item of above) {
      const group = groups[groups.length - 1];
      const previous = group?.[group.length - 1];
      if (group && previous && item.center - previous.center <= SETUP_BLOCK_GAP_PX) {
        group.push(item);
      } else {
        groups.push([item]);
      }
    }
    const setup = groups.find((group) =>
      isPrintedSetupLine(joinLines(group.map((item) => item.line)))
    );
    if (setup) {
      const bucket = panelLines.get(first.panelIndex) || [];
      for (const { line } of setup) {
        line.panelIndex = first.panelIndex;
        line.assignment = 'panel';
        bucket.push(line);
        const orphanIndex = orphans.indexOf(line);
        if (orphanIndex >= 0) orphans.splice(orphanIndex, 1);
      }
      panelLines.set(first.panelIndex, bucket);
    }
  }

  const panelText: Record<string, string> = {};
  for (const [panelIndex, bucket] of panelLines) {
    // A page header strip can fall inside the first crop's slice range, so the
    // crop's bucket holds both the scanlation banner and the real caption.
    // Drop the promo rows; the caption (attached above) is all that is spoken.
    panelText[String(panelIndex)] = joinLines(bucket.filter((line) => !isPromoLine(line)));
  }

  const neighborText: Record<string, string> = {};
  const gapText: Record<string, string> = {};
  panels.forEach((panel, i) => {
    const before = panels[i - 1];
    const after = panels[i + 1];
    const pieces: string[] = [];
    const gapPieces: string[] = [];

    if (before) {
      const text = panelText[String(before.panelIndex)];
      if (text) pieces.push(text);
    }
    if (after) {
      const text = panelText[String(after.panelIndex)];
      if (text) pieces.push(text);
    }
    for (const orphan of orphans) {
      if (isPromoLine(orphan)) continue;
      const center = lineCenter({
        y: orphan.y,
        x: orphan.x,
        h: orphan.h,
        text: orphan.text,
        conf: orphan.confidence
      });
      const nearTop = Math.abs(center - panel.top) <= NEIGHBOR_GAP_PX;
      const nearBottom = Math.abs(center - panel.bottom) <= NEIGHBOR_GAP_PX;
      if (nearTop || nearBottom) {
        pieces.push(orphan.text);
        gapPieces.push(orphan.text);
      }
    }

    if (pieces.length) {
      const unique = Array.from(new Set(pieces));
      neighborText[String(panel.panelIndex)] = unique.join(' ').slice(0, MAX_NEIGHBOR_CHARS).trim();
    }
    if (gapPieces.length) {
      const unique = Array.from(new Set(gapPieces));
      gapText[String(panel.panelIndex)] = unique.join(' ').slice(0, MAX_NEIGHBOR_CHARS).trim();
    }
  });

  const chars = lines.reduce((sum, line) => sum + line.text.length, 0);
  const orphanChars = orphans.reduce((sum, line) => sum + line.text.length, 0);

  return {
    sourcePageUrl: input.sourcePageUrl,
    pageWidth: input.pageWidth,
    pageHeight: input.pageHeight,
    generatedAt: input.generatedAt || Date.now(),
    keyScheme: input.keyScheme || 'panelIndex',
    lines,
    panelText,
    orphanText: orphans.map((line) => line.text),
    gapText,
    neighborText,
    stats: {
      lines: lines.length,
      assigned: lines.length - orphans.length,
      orphans: orphans.length,
      chars,
      orphanChars,
      lowConfidence: lines.filter((line) => line.confidence < 0.45).length
    },
    error: input.error
  };
}

export interface PageTextSummary {
  pages: number;
  lines: number;
  assigned: number;
  orphans: number;
  orphanCharPct: number;
  lowConfidence: number;
  errors: number;
}

/** Aggregate numbers for the Character Sheet audit panel. */
export function summarizePageTextMaps(maps: PageTextMap[] | undefined): PageTextSummary {
  const list = maps || [];
  const lines = list.reduce((sum, map) => sum + (map.stats?.lines || 0), 0);
  const assigned = list.reduce((sum, map) => sum + (map.stats?.assigned || 0), 0);
  const orphans = list.reduce((sum, map) => sum + (map.stats?.orphans || 0), 0);
  const chars = list.reduce((sum, map) => sum + (map.stats?.chars || 0), 0);
  const orphanChars = list.reduce((sum, map) => sum + (map.stats?.orphanChars || 0), 0);
  return {
    pages: list.length,
    lines,
    assigned,
    orphans,
    orphanCharPct: chars > 0 ? Math.round((1000 * orphanChars) / chars) / 10 : 0,
    lowConfidence: list.reduce((sum, map) => sum + (map.stats?.lowConfidence || 0), 0),
    errors: list.filter((map) => !!map.error).length
  };
}
