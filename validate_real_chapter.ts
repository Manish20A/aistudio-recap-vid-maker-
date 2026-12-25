/**
 * Real-chapter validation for the treatment-first narration.
 *
 * Uses the saved panels from debug_scenes.json (the actual Bad Business
 * chapter 1) and runs them through the real editor with the configured
 * providers. It does not re-run vision, so it isolates narration quality.
 *
 * Usage: npx tsx validate_real_chapter.ts
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

// Load .env before any module reads process.env.
const envPath = resolve(process.cwd(), '.env');
try {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    const value = match[2].replace(/^["']|["']$/g, '');
    if (!process.env[match[1]]) process.env[match[1]] = value;
  }
} catch {
  console.warn('No .env found; relying on the current environment.');
}

const { buildLlmChatFn } = await import('./src/server/geminiService.js');
const { buildOpenRouterChatFn } = await import('./src/server/openRouterPool.js');
const { editChapter } = await import('./src/server/storyEditor.js');

const raw = JSON.parse(readFileSync(resolve(process.cwd(), 'debug_scenes.json'), 'utf8'));
const sourceScenes: any[] = Array.isArray(raw.scenes) ? raw.scenes : [];

// The app's pixel gate (utils/panelQuality.ts) drops title cards, scanlation
// credits and text-only pages before the editor sees them. This harness has no
// pixels, so mirror the gate from the saved visual description; otherwise a
// title-card OCR ("MY BROTHER IS A VICIOUS DOG") leaks into the cast and
// premise and makes the validation look worse than production.
const TEXT_CARD_VISUAL = /\b(?:black and white (?:graphic|image|panel)|bold text|warning symbol|title card|text card|chapter title|scanlation|watermark|credit page|promo(?:tional)? page)\b/i;
const skippedTextCards = sourceScenes.filter((scene) => TEXT_CARD_VISUAL.test(String(scene.visual || '')));
if (skippedTextCards.length > 0) {
  console.log(
    `Skipping ${skippedTextCards.length} text-card panel(s): ` +
    skippedTextCards.map((scene) => `#${scene.panelIndex}`).join(', ')
  );
}

const panels = sourceScenes
  .map((scene) => ({
    index: Number(scene.panelIndex),
    visual: String(scene.visual || ''),
    ocr: String(scene.ocr || ''),
    characters: [] as string[]
  }))
  .filter((panel) => Number.isFinite(panel.index))
  .filter((panel) => !TEXT_CARD_VISUAL.test(panel.visual))
  .sort((a, b) => a.index - b.index);

if (panels.length === 0) {
  console.error('No panels found in debug_scenes.json');
  process.exit(1);
}

// `--limit=36` runs a slice first, so provider/writer fixes can be checked
// without paying for the whole chapter.
const limitArg = process.argv.find((arg) => arg.startsWith('--limit='));
const limit = limitArg ? Number.parseInt(limitArg.split('=')[1], 10) : 0;
const selectedPanels = limit > 0 ? panels.slice(0, limit) : panels;

// The app gives the editor the OpenRouter pool first (doctorChat) and retries
// on the full chain if that provider returns nothing. Mirror that here.
const withTimeout = (fn: NonNullable<ReturnType<typeof buildOpenRouterChatFn>>) =>
  async (messages: Array<{ role: string; content: string }>, model?: string) => {
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 120000));
    return Promise.race([fn(messages, model), timeout]);
  };
const providers = [buildOpenRouterChatFn(), buildLlmChatFn()]
  .filter(Boolean)
  .map((fn) => withTimeout(fn as NonNullable<ReturnType<typeof buildOpenRouterChatFn>>));
if (providers.length === 0) {
  console.error('No chat provider available. Check .env keys.');
  process.exit(1);
}

console.log(`Running ${selectedPanels.length} real panels through the treatment-first editor...`);
const started = Date.now();
const editorParams = {
  panels: selectedPanels,
  roster: [] as any[],
  chapterTitle: raw.seriesTitle ? `${raw.seriesTitle} — Chapter 1` : 'Chapter 1',
  seriesTitle: raw.seriesTitle || 'Bad Business',
  synopsis: undefined,
  tone: raw.tone || 'auto'
};
let result: Awaited<ReturnType<typeof editChapter>> = null;
// Mirror the app: try the treatment path on every provider before accepting
// the legacy beat writer.
for (const provider of providers) {
  result = await editChapter(provider as any, editorParams, { legacyFallback: false });
  if (result) break;
  console.warn('Treatment pass returned no story; trying the next provider chain.');
}
if (!result) {
  for (const provider of providers) {
    result = await editChapter(provider as any, editorParams, { treatmentFirst: false });
    if (result) break;
    console.warn('Provider returned no story; trying the next provider chain.');
  }
}
const elapsed = Math.round((Date.now() - started) / 1000);

if (!result) {
  console.error('Editor returned nothing.');
  process.exit(1);
}

mkdirSync(resolve(process.cwd(), 'scratch'), { recursive: true });
writeFileSync(
  resolve(process.cwd(), 'scratch', 'real-chapter-treatment.json'),
  JSON.stringify(result, null, 2)
);

const words = (text: string) => (text || '').split(/\s+/).filter(Boolean).length;
// The editor has two shapes: the treatment-first path returns per-panel
// narration, the legacy path returns beats whose text covers their panels.
// Validation must report whichever one actually ran instead of showing zeros.
const treatmentNarration = result.panelNarration || [];
const beatNarration = (result.beats || []).flatMap((beat) =>
  (beat.text || '').trim()
    ? beat.panels.map((panel) => ({ panel, text: beat.text || '' }))
    : []
);
const narration = treatmentNarration.length > 0 ? treatmentNarration : beatNarration;
const voiced = narration.filter((entry) => entry.text.trim());
const totalWords = treatmentNarration.length > 0
  ? voiced.reduce((sum, entry) => sum + words(entry.text), 0)
  : (result.beats || []).reduce((sum, beat) => sum + words(beat.text || ''), 0);

console.log(`\nDone in ${elapsed}s`);
console.log(`Path: ${treatmentNarration.length > 0 ? 'treatment-first' : 'legacy beats'}`);
console.log(`Cast: ${result.cast.length}`);
console.log(`Scenes: ${result.treatment?.scenes.length ?? 0}`);
console.log(`Segments: ${result.segments?.length ?? 0}`);
console.log(`Beats: ${result.beats?.length ?? 0}`);
console.log(`Voiced panels: ${voiced.length}/${narration.length}  (${totalWords} words)`);
console.log(`Treatment summary words: ${words(result.treatment?.summary || '')}`);
console.log('\n=== TREATMENT SUMMARY ===');
console.log(result.treatment?.summary || '(none)');
console.log('\n=== CAUSAL CHAIN ===');
for (const link of result.treatment?.causalChain || []) console.log(`- ${link}`);
console.log('\n=== STATE CHANGES ===');
for (const change of result.treatment?.stateChanges || []) console.log(`- ${change}`);
console.log('\n=== NARRATION (first 45 voiced panels) ===');
for (const entry of voiced.slice(0, 45)) console.log(`#${entry.panel}: ${entry.text}`);
console.log('\nFull result saved to scratch/real-chapter-treatment.json');
