/**
 * Real-chapter benchmark capture CLI.
 *
 * Scores one or more saved editor results against the same eight dimensions the
 * pipeline uses. The pure builders live in `src/server/realBenchmarkCapture.ts`
 * so `verify_real_benchmark_capture.ts` can test them without a provider.
 *
 * Usage:
 *   npx tsx capture_real_benchmark.ts
 *   npx tsx capture_real_benchmark.ts --chapter=scratch/real-chapter-full-7.json --chapter=scratch/real-chapter-full-8.json
 *   npx tsx capture_real_benchmark.ts --genre=drama --target-minutes=9
 *
 * Run with: npx tsx capture_real_benchmark.ts  (or npm run benchmark:capture)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { aggregateBenchmarks, type ScriptBenchmarkReport } from './src/server/scriptBenchmark.js';
import {
  captureRealChapter,
  panelsFrom,
  type CapturedChapter,
  type RealCaptureChecks
} from './src/server/realBenchmarkCapture.js';

interface CapturedRun {
  name: string;
  report: ScriptBenchmarkReport;
  narratedScenes: number;
  checks: RealCaptureChecks;
}

function arg(name: string, fallback = ''): string {
  const prefix = `--${name}=`;
  const hit = process.argv.slice(2).find((value) => value.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : fallback;
}

function args(name: string): string[] {
  const prefix = `--${name}=`;
  return process.argv
    .slice(2)
    .filter((value) => value.startsWith(prefix))
    .map((value) => value.slice(prefix.length).trim())
    .filter(Boolean);
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(resolve(process.cwd(), path), 'utf8')) as T;
}

function printChapter(captured: CapturedRun): void {
  const { report } = captured;
  console.log(`\n=== ${captured.name} ===`);
  console.log(`Scenes: ${captured.narratedScenes} voiced | Overall: ${report.overall}/100 (${report.grade})`);
  const entries = Object.entries(report.scores) as Array<[string, { score: number; detail: string }]>;
  for (const [name, score] of entries) {
    console.log(`  ${name.padEnd(12)} ${String(score.score).padStart(3)}  ${score.detail}`);
  }
  if (captured.checks.verification) {
    const v = captured.checks.verification;
    console.log(
      `  verifier     ${String(v.groundingScore).padStart(3)}  ` +
      `${v.temporalLeaks} temporal leak(s), ${v.inferenceAsFact} inference(s), ` +
      `${v.unsupportedNumbers} unsupported number(s)`
    );
  }
}

const panelPath = arg('panels', 'debug_scenes.json');
if (!existsSync(resolve(process.cwd(), panelPath))) {
  console.error(`Panel file not found: ${panelPath}`);
  process.exit(1);
}
const panels = panelsFrom(readJson<any>(panelPath));
if (panels.length === 0) {
  console.error(`No panels found in ${panelPath}`);
  process.exit(1);
}

const defaultChapters = ['scratch/real-chapter-full-8.json', 'scratch/real-chapter-treatment.json']
  .filter((path) => existsSync(resolve(process.cwd(), path)));
const chapterPaths = args('chapter').length > 0 ? args('chapter') : defaultChapters.slice(0, 1);
if (chapterPaths.length === 0) {
  console.error(
    'No chapter result found. Pass --chapter=path/to/editor-result.json. ' +
    'validate_real_chapter.ts writes one to scratch/real-chapter-treatment.json.'
  );
  process.exit(1);
}

const genre = arg('genre', 'real');
const targetMinutes = Number.parseFloat(arg('target-minutes', '9')) || 9;
console.log(`Panels: ${panels.length} | genre: ${genre} | target: ${targetMinutes} min`);
console.log('Scores captured editor narration (pre-doctor) with the pipeline benchmark.');

const captures: CapturedRun[] = chapterPaths.map((path) => {
  const result = captureRealChapter(
    readJson<CapturedChapter>(path),
    panels,
    { genre, targetMinutes }
  );
  return {
    name: path,
    report: result.report,
    narratedScenes: result.scenes.length,
    checks: result.checks
  };
});
for (const captured of captures) printChapter(captured);

const aggregate = captures.length > 1
  ? aggregateBenchmarks(captures.map((captured) => captured.report))
  : undefined;
if (aggregate) {
  console.log(`\n=== Aggregate (${aggregate.chapters} chapter(s)) ===`);
  console.log(`Overall: ${aggregate.overall}/100 (${aggregate.grade})`);
  console.log(`Weakest: ${aggregate.weakest ?? 'none'} | Strongest: ${aggregate.strongest ?? 'none'}`);
  for (const entry of aggregate.byGenre) {
    console.log(`  ${entry.genre.padEnd(12)} ${String(entry.overall).padStart(3)} (${entry.grade}) — ${entry.chapters} chapter(s)`);
  }
}

const output = {
  capturedAt: new Date().toISOString(),
  panelFile: panelPath,
  genre,
  targetMinutes,
  chapters: captures.map((captured) => ({
    name: captured.name,
    narratedScenes: captured.narratedScenes,
    overall: captured.report.overall,
    grade: captured.report.grade,
    scores: captured.report.scores,
    characterFlags: captured.checks.characterFlags,
    verification: captured.checks.verification
  })),
  aggregate
};
const outPath = arg('out', 'scratch/benchmark-capture.json');
writeFileSync(resolve(process.cwd(), outPath), JSON.stringify(output, null, 2));
console.log(`\nSaved: ${outPath}`);
