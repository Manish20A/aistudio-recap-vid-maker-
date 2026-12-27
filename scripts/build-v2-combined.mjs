#!/usr/bin/env node
/**
 * Build ONE combined Studio timeline for the v2 series folder:
 *   series/a-princess-is-raised-after-death-v2/chapters/chXX/project.json
 *
 * - Auto-discovers every chXX folder that is present (currently ch00..ch44).
 *   New chapters dropped into that folder are appended automatically on re-run.
 * - Prepends the 2-second intro image (kept exactly as supplied) at scene 0.
 * - Keeps the original per-chapter scene imageUrls; run
 *   `node scripts/build-v2-panels.mjs && python scripts/crop-v2-panels.py` first
 *   to rebuild the panel cache served by /api/agent/sessions/<id>/panels/<file>.
 *
 * Usage: npx tsx scripts/build-v2-combined.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateProjectIntegrity, formatProjectIntegrityError } from '../src/utils/projectIntegrity.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SLUG = 'a-princess-is-raised-after-death-v2';
const V2 = path.join(ROOT, 'series', SLUG);
const CHAPTERS_DIR = path.join(V2, 'chapters');
const MANIFEST_FILE = path.join(V2, 'manifest.json');
const OUT_TRACKED = path.join(V2, 'combined-project.json');
const OUT_SCRATCH = path.join(ROOT, 'scratch', 'series', SLUG, 'project.json');
const INTRO_REL = `/series/${SLUG}/intro.png`;
const INTRO_FILE = path.join(ROOT, 'public', 'series', SLUG, 'intro.png');
const INTRO_SECONDS = 2;
const INTRO_W = 1408;
const INTRO_H = 768;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, ''));
}

if (!fs.existsSync(INTRO_FILE)) throw new Error(`Intro image missing: ${INTRO_FILE}`);
const manifest = fs.existsSync(MANIFEST_FILE) ? readJson(MANIFEST_FILE) : {};

const dirs = fs
  .readdirSync(CHAPTERS_DIR)
  .filter((d) => /^ch\d+$/.test(d))
  .sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)));

const parts = [];
for (const dir of dirs) {
  const file = path.join(CHAPTERS_DIR, dir, 'project.json');
  if (!fs.existsSync(file)) {
    console.warn(`SKIP ${dir}: no project.json`);
    continue;
  }
  const project = readJson(file);
  const integrity = validateProjectIntegrity(project);
  if (!integrity.ok) throw new Error(`${dir} failed integrity: ${formatProjectIntegrityError(integrity, 5)}`);
  const meta = (manifest.chapters || []).find((c) => c.idPrefix === dir) || {};
  const label = meta.label || String(Number(dir.slice(2)));
  const chapterTitle = meta.chapterTitle || project.chapterTitle || `Chapter ${label}`;
  parts.push({ dir, label, chapterTitle, project, sourceUrl: meta.url || project.sourceUrl || '' });
}
if (!parts.length) throw new Error('No chapters found to combine');

const first = parts[0].project;
const introScene = {
  id: 'intro-image',
  panelId: 'INTRO',
  panelIndex: 0,
  sourceIndex: 0,
  imageUrl: INTRO_REL,
  originalImageUrl: INTRO_REL,
  uncleanedImageUrl: INTRO_REL,
  fullStripSourceUrl: '',
  sourcePageUrl: '',
  sourcePageUrls: [],
  sourcePageOffsets: [],
  narration: '',
  duration: INTRO_SECONDS,
  audioUrl: '',
  cameraMotion: 'static',
  transition: 'cross-fade',
  sfx: 'none',
  intensity: 'low',
  aspectRatio: INTRO_W / INTRO_H,
  width: INTRO_W,
  height: INTRO_H,
  ocrText: '',
  ocrScanned: false,
  visualDescription: 'Opening series title image (2-second intro, kept exactly as supplied).',
  charactersPresent: [],
  isSpeechBubbleCleaned: false,
  isMarginsTrimmed: false,
  isFlaggedForDeletion: false,
  inkRatio: 0,
  artDensity: 0,
  blankHoleRatio: 0,
  colorBins: 0,
  chapterLabel: 'Intro',
  chapterTitle: 'Intro',
  isIntro: true
};

const scenes = [introScene];
const sceneLedger = [
  {
    sceneIndex: 0,
    panelIndex: 0,
    label: 'Intro (2s title image)',
    visualDescription: introScene.visualDescription,
    ocrText: '',
    characters: [],
    keep: true,
    narrativeValue: 'high',
    continuity: { whatJustHappened: '', whatIsHappeningNow: '', whyIsThisHere: '', whereIsThisLeading: '', sceneTransitionType: 'opening' }
  }
];
const chaptersMeta = [];
const dropped = [];
const keyMoments = [];
const characters = [];
const charSeen = new Set();
const flows = [];
let panels = 0;
let slicedPanels = 0;
let prunedBeforeScript = 0;
let analyzedPages = 0;
let factChars = 0;
let factCount = 0;

for (const { dir, label, chapterTitle, project, sourceUrl } of parts) {
  const base = scenes.length;
  const start = base;
  const chScenes = project.scenes || [];
  for (const s of chScenes) {
    const idx = scenes.length;
    scenes.push({
      ...s,
      id: `${dir}-${s.id}`,
      panelIndex: idx,
      sourceIndex: idx,
      chapterLabel: label,
      chapterTitle,
      chapterDir: dir,
      transition: s.transition || 'cross-fade',
      sfx: s.sfx || 'none'
    });
  }
  for (const l of project.sceneLedger || []) {
    sceneLedger.push({
      ...l,
      sceneIndex: sceneLedger.length,
      panelIndex: sceneLedger.length,
      label: `Ch ${label} — ${String(l.label || '').replace(/^Scene\s*/i, 'Scene ')}`,
      chapterLabel: label
    });
  }
  const cov = project.scriptCoverage || {};
  for (const d of cov.dropped || []) {
    dropped.push({ panelIndex: Number(d.panelIndex || 0) + base - 1, reason: `[Ch ${label}] ${d.reason || 'dropped'}` });
  }
  panels += Number(cov.panels || project.slicedPanelCount || 0);
  slicedPanels += Number(cov.slicedPanels || project.slicedPanelCount || 0);
  prunedBeforeScript += Number(cov.prunedBeforeScript || 0);
  const arc = project.chapterStoryArc || {};
  analyzedPages += Number(arc.analyzedPageCount || 0);
  for (const km of arc.keyMoments || []) keyMoments.push(km);
  for (const c of arc.characters || []) {
    const key = String(c.name || '').toLowerCase();
    if (!key || charSeen.has(key)) continue;
    charSeen.add(key);
    characters.push(c);
  }
  if (arc.fullNarrativeFlow) flows.push(`[Ch ${label}] ${arc.fullNarrativeFlow}`);
  const cb = cov.characterBible || {};
  factChars += Number(cb.characters || 0);
  factCount += Number(cb.facts || 0);

  const chSeconds = chScenes.reduce((a, s) => a + (Number(s.duration) || 0), 0);
  chaptersMeta.push({
    order: chaptersMeta.length + 1,
    label,
    chapterTitle,
    chapterDir: dir,
    sessionId: /\/sessions\/([^/]+)\//.exec(chScenes[0]?.imageUrl || '')?.[1] || null,
    sourceUrl,
    startSceneIndex: start,
    sceneCount: chScenes.length,
    narratedCount: chScenes.filter((s) => String(s.narration || '').trim()).length,
    estSeconds: Math.round(chSeconds),
    words: chScenes.reduce((a, s) => a + String(s.narration || '').trim().split(/\s+/).filter(Boolean).length, 0)
  });
}

const labels = parts.map((p) => p.label);
const range =
  labels.length > 1 ? `${labels[0]}–${labels[labels.length - 1]}` : labels[0];
const totalSeconds = scenes.reduce((a, s) => a + (Number(s.duration) || 0), 0);
const firstSec = parts[0].project;
const combined = {
  ...first,
  id: `project-series-${SLUG}`,
  seriesTitle: manifest.seriesTitle || first.seriesTitle || 'A Princess Is Raised After Death',
  chapterTitle: `All Chapters (${range})`,
  sourceUrl: parts[0].sourceUrl,
  thumbnailUrl: scenes[1]?.imageUrl || INTRO_REL,
  scenes,
  sceneLedger,
  slicedPanelCount: slicedPanels + 1,
  scriptCoverage: {
    panels: panels + 1,
    scenes: scenes.length,
    dropped,
    slicedPanels: slicedPanels + 1,
    prunedBeforeScript,
    toneApplied: first.scriptCoverage?.toneApplied || 'auto',
    scriptWarnings: [],
    characterBible: { characters: factChars, facts: factCount, state: 0 }
  },
  chapterStoryArc: {
    seriesTitle: manifest.seriesTitle || first.seriesTitle || 'A Princess Is Raised After Death',
    genreTone: first.chapterStoryArc?.genreTone || 'auto',
    synopsis: manifest.seriesSynopsis || `${manifest.seriesTitle || first.seriesTitle}: one combined recap covering chapters ${range}.`,
    characters,
    keyMoments,
    fullNarrativeFlow: flows.join(' ').slice(0, 8000),
    analyzedPageCount: analyzedPages
  },
  seriesKey: SLUG,
  intro: { imageUrl: INTRO_REL, durationSeconds: INTRO_SECONDS, startSceneIndex: 0, width: INTRO_W, height: INTRO_H },
  chapterMarkers: chaptersMeta,
  chapters: chaptersMeta,
  targetMinutes: Math.max(1, Math.round(totalSeconds / 60)),
  updatedAt: Date.now()
};

const integrity = validateProjectIntegrity(combined);
if (!integrity.ok) {
  fs.writeFileSync(path.join(ROOT, 'scratch', 'v2_combined.invalid.json'), JSON.stringify(combined), 'utf-8');
  throw new Error(`Combined project failed integrity: ${formatProjectIntegrityError(integrity, 8)}`);
}
fs.mkdirSync(path.dirname(OUT_SCRATCH), { recursive: true });
const json = JSON.stringify(combined);
fs.writeFileSync(OUT_TRACKED, json, 'utf-8');
fs.writeFileSync(OUT_SCRATCH, json, 'utf-8');

const summary = {
  ok: true,
  chapters: parts.length,
  firstChapter: parts[0].label,
  lastChapter: parts[parts.length - 1].label,
  introSeconds: INTRO_SECONDS,
  scenes: scenes.length,
  narrated: integrity.narrated,
  silent: integrity.silent,
  estSeconds: Math.round(totalSeconds),
  estMinutes: +(totalSeconds / 60).toFixed(1),
  words: scenes.reduce((a, s) => a + String(s.narration || '').trim().split(/\s+/).filter(Boolean).length, 0),
  trackedProject: path.relative(ROOT, OUT_TRACKED),
  scratchProject: path.relative(ROOT, OUT_SCRATCH)
};
fs.writeFileSync(path.join(ROOT, 'scratch', 'v2_combined_summary.json'), JSON.stringify(summary, null, 2), 'utf-8');
console.log(JSON.stringify(summary, null, 2));
