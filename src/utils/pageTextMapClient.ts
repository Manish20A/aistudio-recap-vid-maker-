import type {
  PageTextKeyScheme,
  PageTextMap,
  PageTextPayload,
  PanelPageText,
  RecapScene
} from '../types/recap';
import { buildChapterTextLedger, ledgerContextBlock } from './textLedger';
import { isPrintedSetupLine, printedSetupText } from './printedSetup';
import { resilientFetch } from './resilientFetch';

/**
 * A printed setup caption still stranded in a page's orphan lines.
 *
 * This happens when a page's first slice was a promo / header strip that has
 * since been pruned: the caption sits between that strip and the first story
 * frame, so a map built with the strip present never attaches it to a panel.
 * The recap still needs that line to open the chapter.
 */
export function setupTextFromOrphanLines(map: PageTextMap | undefined): string {
  if (!map?.lines?.length) return '';
  const orphans = map.lines
    .filter(
      (line) =>
        line.assignment === 'orphan' &&
        line.kind !== 'promo' &&
        line.kind !== 'system'
    )
    .slice()
    .sort((a, b) => (a.y || 0) - (b.y || 0));
  if (!orphans.length) return '';
  const groups: Array<typeof orphans> = [];
  for (const line of orphans) {
    const group = groups[groups.length - 1];
    const previous = group?.[group.length - 1];
    // Same 200px caption-block gap the page map uses: a distant title/credits
    // line is its own block and must not be glued onto the caption.
    if (group && previous && (line.y || 0) - (previous.y || 0) <= 220) {
      group.push(line);
    } else {
      groups.push([line]);
    }
  }
  for (const group of groups) {
    const joined = group
      .map((line) => line.text || '')
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!isPrintedSetupLine(joined)) continue;
    const setup = printedSetupText(joined);
    if (setup) return setup;
  }
  return '';
}

/**
 * New maps key every panel by the scene's chapter-wide `sourceIndex`.
 *
 * The slicer's `panelIndex` is a batch position and can repeat on one page (a
 * legacy slicing artifact): two scenes then share one map entry and both read
 * the first frame's text. `sourceIndex` is unique, so each crop keeps its own
 * text. Maps built before this scheme carry no `keyScheme` and are re-read.
 */
export const PAGE_TEXT_KEY_SCHEME: PageTextKeyScheme = 'sourceIndex';

/** The key a scene has inside a map built with the given key scheme. */
export function scenePageTextKey(
  scene: RecapScene,
  scheme: PageTextKeyScheme = PAGE_TEXT_KEY_SCHEME
): number | null {
  if (scheme === 'sourceIndex' && typeof scene?.sourceIndex === 'number') {
    return scene.sourceIndex;
  }
  if (typeof scene?.panelIndex === 'number') return scene.panelIndex;
  if (typeof scene?.sourceIndex === 'number') return scene.sourceIndex;
  return null;
}

export interface PageTextPageRequest {
  url: string;
  /** What `panels[].panelIndex` carries; absent means legacy `panelIndex`. */
  keyScheme?: PageTextKeyScheme;
  panels: Array<{ panelIndex: number; top: number; bottom: number }>;
}

/**
 * Turns chapter scenes into one request per source page.
 *
 * Crops keep page-relative slice bounds. A seam-stitched crop can span two
 * pages, so the composite Y is converted to page-local Y with each page's
 * offset before the request is sent.
 */
export function buildPageTextRequests(scenes: RecapScene[]): PageTextPageRequest[] {
  const byPage = new Map<string, Map<number, { top: number; bottom: number }>>();

  for (const scene of scenes || []) {
    if (!scene || !scene.sourcePageUrl) continue;
    const top = scene.sliceTop;
    const bottom = scene.sliceBottom;
    if (typeof top !== 'number' || typeof bottom !== 'number' || bottom <= top) continue;

    const panelIndex = scenePageTextKey(scene, PAGE_TEXT_KEY_SCHEME);
    if (typeof panelIndex !== 'number') continue;

    const urls =
      scene.sourcePageUrls && scene.sourcePageUrls.length
        ? scene.sourcePageUrls
        : [scene.sourcePageUrl];
    const offsets = scene.sourcePageOffsets;

    urls.forEach((url, i) => {
      if (!url) return;
      const offset = offsets && offsets.length === urls.length ? offsets[i] || 0 : 0;
      // A stitched composite knows where the next page begins, so a crop that
      // crosses the seam can be clipped to the part that belongs to this page.
      const pageLimit =
        offsets && offsets.length === urls.length && i + 1 < urls.length
          ? offsets[i + 1]
          : Number.POSITIVE_INFINITY;
      const pageTop = Math.max(0, top - offset);
      const pageBottom = Math.min(bottom, pageLimit) - offset;
      if (pageBottom <= 0) return;

      const panels = byPage.get(url) || new Map<number, { top: number; bottom: number }>();
      const existing = panels.get(panelIndex);
      if (existing) {
        existing.top = Math.min(existing.top, pageTop);
        existing.bottom = Math.max(existing.bottom, pageBottom);
      } else {
        panels.set(panelIndex, { top: pageTop, bottom: pageBottom });
      }
      byPage.set(url, panels);
    });
  }

  return Array.from(byPage.entries()).map(([url, panels]) => ({
    url,
    keyScheme: PAGE_TEXT_KEY_SCHEME,
    panels: Array.from(panels.entries())
      .map(([panelIndex, range]) => ({ panelIndex, top: range.top, bottom: range.bottom }))
      .sort((a, b) => a.top - b.top)
  }));
}

export async function fetchPageTextMaps(
  requests: PageTextPageRequest[],
  options?: { force?: boolean; signal?: AbortSignal }
): Promise<PageTextMap[]> {
  if (!requests.length) return [];
  const res = await resilientFetch('/api/page-text-map', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pages: requests, force: !!options?.force }),
    signal: options?.signal
  }, { signal: options?.signal });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Page text map failed (${res.status}): ${detail.slice(0, 180)}`);
  }
  const data = await res.json();
  return Array.isArray(data?.pages) ? (data.pages as PageTextMap[]) : [];
}

/** Every page URL the current scene list actually refers to. */
export function pageTextRequestUrls(requests: PageTextPageRequest[]): Set<string> {
  const urls = new Set<string>();
  for (const request of requests || []) {
    if (request?.url) urls.add(request.url);
  }
  return urls;
}

/**
 * True when the stored maps cannot describe the current scenes.
 *
 * The page URL is the identity of a read. A project that was re-imported keeps
 * its old `pageTextMaps`, and the old code returned them unconditionally: the
 * script then narrated a *different chapter's* dialogue while the current
 * chapter's captions were never read. A map for a page this chapter does not
 * have (or a page with no map) means the read has to happen again.
 */
export function pageTextMapsNeedRefresh(
  maps: PageTextMap[] | undefined,
  requests: PageTextPageRequest[],
  options?: { maxAgeMs?: number; now?: number }
): boolean {
  if (!requests.length) return false;
  const stored = maps || [];
  if (!stored.length) return true;

  const current = pageTextRequestUrls(requests);
  const mapped = new Set<string>();
  for (const map of stored) {
    if (map?.sourcePageUrl) mapped.add(map.sourcePageUrl);
  }
  for (const url of mapped) {
    if (!current.has(url)) return true;
  }
  for (const url of current) {
    if (!mapped.has(url)) return true;
  }

  // Maps keyed by the legacy batch position (absent `keyScheme`) cannot serve
  // a request that numbers panels by their unique `sourceIndex`. Re-read the
  // page from the OCR cache so each crop gets its own text.
  if (
    requests.some((request) => request.keyScheme === 'sourceIndex') &&
    stored.some((map) => map.keyScheme !== 'sourceIndex')
  ) {
    return true;
  }

  // Same pages, but a read old enough that a re-scan (which hits the OCR cache)
  // is cheaper than trusting a map built before a page was replaced.
  const maxAge = options?.maxAgeMs ?? 24 * 60 * 60 * 1000;
  const now = options?.now ?? Date.now();
  if (stored.some((map) => now - (map.generatedAt || 0) > maxAge)) return true;

  // A map that left the chapter's printed setup caption stranded in its orphan
  // lines (because a top promo strip was present when it was built) has to be
  // re-read now that the server skips promo-only leading panels.
  return stored.some(
    (map) =>
      !Object.values(map.panelText || {}).some((text) => isPrintedSetupLine(text)) &&
      setupTextFromOrphanLines(map).length > 0
  );
}

/** HTTP URLs whose read should survive a merge (all of them by default). */
function keepUrlSet(
  options?: { keepUrls?: Set<string> | string[] }
): Set<string> | undefined {
  if (!options?.keepUrls) return undefined;
  return options.keepUrls instanceof Set
    ? options.keepUrls
    : new Set(options.keepUrls);
}

/** Replaces maps for the same page and keeps the chapter's reading order. */
export function mergePageTextMaps(
  existing: PageTextMap[] | undefined,
  incoming: PageTextMap[],
  options?: { keepUrls?: Set<string> | string[] }
): PageTextMap[] {
  const keep = keepUrlSet(options);
  const byUrl = new Map<string, PageTextMap>();
  for (const map of existing || []) {
    if (!map?.sourcePageUrl) continue;
    // Drop maps left over from another chapter instead of carrying them into
    // the script prompt forever.
    if (keep && !keep.has(map.sourcePageUrl)) continue;
    byUrl.set(map.sourcePageUrl, map);
  }
  for (const map of incoming || []) {
    if (map?.sourcePageUrl) byUrl.set(map.sourcePageUrl, map);
  }
  return Array.from(byUrl.values());
}

function clampText(value: string | undefined, max: number): string {
  const clean = (value || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  // Never cut a line mid-word: a truncated bubble ("...you have to") reads as
  // broken OCR and the writer drops the rest of the sentence. Prefer the last
  // sentence end, then the last word boundary inside the budget.
  const window = clean.slice(0, max);
  const sentenceEnd = Math.max(window.lastIndexOf('. '), window.lastIndexOf('! '), window.lastIndexOf('? '));
  if (sentenceEnd > max * 0.55) return window.slice(0, sentenceEnd + 1).trim();
  const wordEnd = window.lastIndexOf(' ');
  return (wordEnd > max * 0.65 ? window.slice(0, wordEnd) : window).trim();
}

export interface BuildPageTextPayloadOptions {
  /**
   * Panels removed before scripting. Their crop OCR joins the page orphans in
   * the continuity context so a dropped frame never takes its dialogue with it.
   */
  droppedScenes?: RecapScene[];
  /** Cap for the continuity-context block (default 2400 characters). */
  maxContextChars?: number;
}

/**
 * Builds the compact page text the planner and writer receive.
 *
 * The map is keyed by the slicer's panel index, but the script request numbers
 * panels by their position in the batch, so the lookup is translated here.
 * A scene whose page was never mapped is simply left out; the writer then works
 * from crop OCR alone, exactly as before.
 */
export function buildPageTextPayload(
  scenes: RecapScene[],
  maps: PageTextMap[] | undefined,
  options?: BuildPageTextPayloadOptions
): PageTextPayload {
  const panels: PanelPageText[] = [];
  const printedNames: string[] = [];
  const firstSceneSeenOnPage = new Set<PageTextMap>();
  const byUrl = new Map<string, PageTextMap>();
  for (const map of maps || []) {
    if (map?.sourcePageUrl) byUrl.set(map.sourcePageUrl, map);
  }

  (scenes || []).forEach((scene, index) => {
    if (!scene) return;
    const map =
      (scene.sourcePageUrl && byUrl.get(scene.sourcePageUrl)) ||
      (scene.sourcePageUrls || []).map((url) => byUrl.get(url)).find(Boolean) ||
      undefined;
    if (!map) return;

    // Look up with the scheme the map was actually built with: a stale legacy
    // map still answers by `panelIndex`, a new one by `sourceIndex`.
    const scheme: PageTextKeyScheme =
      map.keyScheme === 'sourceIndex' ? 'sourceIndex' : 'panelIndex';
    const key = String(scenePageTextKey(scene, scheme) ?? index);
    // Long captions are common on manhwa pages; the old 260/180 caps cut them
    // mid-sentence and the writer lost the rest of the reveal.
    let text = clampText(map.panelText?.[key], 700);
    // The opening caption can be stranded as a page orphan when a promo strip
    // used to be the page's first slice. Give it to the first scripted scene on
    // that page — never to a later silent frame, which would repeat the caption.
    if (!text && !firstSceneSeenOnPage.has(map)) {
      text = setupTextFromOrphanLines(map);
    }
    firstSceneSeenOnPage.add(map);
    // Only the orphan lines next to this crop are handed to the writer. The
    // neighbouring crop's dialogue belongs to the previous or next beat; when
    // it was sent as "gap", the model narrated the next scene early.
    const gap = clampText(map.gapText?.[key], 320);
    // Only keep the gap when it carries something the crop text does not.
    const gapOnly = gap && !text.includes(gap) ? gap : '';
    if (!text && !gapOnly) return;
    panels.push({ panelIndex: index, text, gap: gapOnly || undefined });
  });

  const seenNames = new Set<string>();
  for (const map of maps || []) {
    for (const line of map.lines || []) {
      if (line.kind !== 'name' && line.kind !== 'system' && line.kind !== 'sign') continue;
      const value = clampText(line.text, 60);
      const key = value.toLowerCase();
      if (!value || seenNames.has(key)) continue;
      seenNames.add(key);
      printedNames.push(value);
    }
  }

  const stats = (maps || []).reduce(
    (acc, map) => ({
      lines: acc.lines + (map.stats?.lines || 0),
      orphans: acc.orphans + (map.stats?.orphans || 0),
      chars: acc.chars + (map.stats?.chars || 0),
      orphanChars: acc.orphanChars + (map.stats?.orphanChars || 0)
    }),
    { lines: 0, orphans: 0, chars: 0, orphanChars: 0 }
  );

  // Chapter-wide ledger: every printed line, including the ones whose frame was
  // dropped. The context block keeps their dialogue available for continuity
  // without turning it into a narrated beat.
  const ledger = buildChapterTextLedger({
    scenes,
    maps,
    droppedScenes: options?.droppedScenes
  });
  const context = ledgerContextBlock(ledger, options?.maxContextChars ?? 2400);
  const contextLines = ledger.filter((entry) => !entry.ownedByScene && entry.status !== 'card').length;

  return {
    panels,
    printedNames: printedNames.slice(0, 24),
    stats,
    context: context || undefined,
    contextLines: context ? contextLines : 0
  };
}

/** Words that carry no story signal; they are ignored by the coverage check. */
const COVERAGE_STOP_WORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'any', 'can', 'had',
  'her', 'was', 'one', 'our', 'out', 'day', 'get', 'has', 'him', 'his', 'how',
  'its', 'may', 'new', 'now', 'old', 'see', 'two', 'who', 'boy', 'did', 'she',
  'use', 'way', 'were', 'what', 'when', 'with', 'this', 'that', 'from', 'have',
  'they', 'will', 'your', 'just', 'like', 'then', 'than', 'them', 'into', 'over',
  'some', 'more', 'very', 'also', 'been', 'here', 'there', 'about', 'would',
  'could', 'should', 'what', 'said', 'says', 'tell', 'told', 'know', 'well',
  'back', 'down', 'only', 'even', 'still', 'your', 'mine', 'ours'
]);

function coverageTokens(text: string): string[] {
  return (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s']/g, ' ')
    .split(/\s+/)
    .map((token) => token.replace(/^'+|'+$/g, ''))
    .filter((token) => token.length >= 3 && !COVERAGE_STOP_WORDS.has(token));
}

/**
 * Non-blocking coverage report (B7).
 *
 * A printed line that no crop kept only reached the audience if the narration
 * reflects it. This looks for lines whose content words never appear in any
 * written scene and reports them as a warning — never as a hard failure.
 */
export function pageTextCoverageWarnings(
  scenes: Array<{ narration?: string }>,
  maps: PageTextMap[] | undefined,
  options?: { minOrphanLines?: number; minMissPercent?: number }
): string[] {
  const list = maps || [];
  if (list.length === 0) return [];
  const minOrphanLines = options?.minOrphanLines ?? 3;
  const minMissPercent = options?.minMissPercent ?? 45;

  const narrative = new Set<string>();
  for (const scene of scenes || []) {
    for (const token of coverageTokens(scene?.narration || '')) narrative.add(token);
  }
  if (narrative.size === 0) return [];

  const warnings: string[] = [];
  let orphanTotal = 0;
  const pageMisses: Array<{ page: string; missed: number; total: number }> = [];

  for (const map of list) {
    const questionLines = (map.lines || []).filter(
      (line) =>
        line.assignment === 'orphan' &&
        ['dialogue', 'monologue', 'caption', 'system', 'name', 'sign'].includes(line.kind)
    );
    if (questionLines.length === 0) continue;
    orphanTotal += questionLines.length;

    let missed = 0;
    for (const line of questionLines) {
      const tokens = coverageTokens(line.text);
      if (tokens.length === 0) continue;
      const reflected = tokens.some((token) => narrative.has(token));
      if (!reflected) missed++;
    }
    if (missed > 0) {
      const file = (map.sourcePageUrl || '').split('/').pop()?.split('?')[0] || 'page';
      pageMisses.push({ page: file, missed, total: questionLines.length });
    }
  }

  if (orphanTotal < minOrphanLines) return warnings;

  const missedTotal = pageMisses.reduce((sum, entry) => sum + entry.missed, 0);
  const missPercent = Math.round((100 * missedTotal) / orphanTotal);
  if (missPercent >= minMissPercent) {
    warnings.push(
      `Page text: ${missedTotal} of ${orphanTotal} printed lines outside crops were not reflected in the narration (${missPercent}%). Review the Page Text Audit in the Character Sheet.`
    );
  }

  for (const entry of pageMisses.sort((a, b) => b.missed - a.missed).slice(0, 3)) {
    if (entry.missed < minOrphanLines) continue;
    warnings.push(
      `${entry.page}: ${entry.missed} printed line(s) outside the crops are missing from the narration.`
    );
  }

  return warnings.slice(0, 4);
}
