/**
 * Panel quality gate regression checks (no browser, no model calls).
 *
 * The real bug this guards: on a stitched strip, a dark starry two-character
 * artwork panel measured artDensity 0.158 (below the 0.16 floor because night
 * pixels sit under the flat-black cut) and was dropped as `text-card`, while
 * two giant speech balloons on black (P045/P046) survived and were the only
 * candidates in that stretch. The gate now:
 *   - keeps full-bleed dark artwork when it has real edges and palette detail,
 *   - keeps bubble-only frames as dialogue evidence but flags them `bubbleOnly`
 *     so scene selection prefers the drawn panel next to them,
 *   - still rejects text cards, stickers, captions and low-detail cards,
 *   - mirrors the same rules in scripts/agent_artifacts.py (Agent Mode).
 *
 * Run: npx tsx verify_panel_quality.ts  (or npm run verify:quality)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  classifyPanelQuality,
  PANEL_QUALITY_THRESHOLDS
} from './src/utils/panelQuality.js';
import type { PanelQualityMetrics } from './src/utils/panelQuality.js';

let checks = 0;
let failures = 0;
const failedLabels: string[] = [];
const check = (label: string, actual: unknown, expected: unknown) => {
  checks++;
  if (JSON.stringify(actual) === JSON.stringify(expected)) return;
  failures++;
  failedLabels.push(label);
  console.log(`FAIL ${label} -> got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);
};
const checkTrue = (label: string, cond: boolean, detail?: unknown) => {
  checks++;
  if (cond) return;
  failures++;
  failedLabels.push(label);
  console.log(`FAIL ${label}${detail !== undefined ? ` -> ${JSON.stringify(detail)}` : ''}`);
};

const root = process.cwd();

const baseMetrics: PanelQualityMetrics = {
  aspect: 0.72,
  artDensity: 0.5,
  largestArtMass: 0.3,
  blankHoleRatio: 0,
  darkRatio: 0.2,
  paperRatio: 0.05,
  edgeDensity: 0.14,
  colorBins: 140,
  hash: '0123456789abcdef'
};
const withMetrics = (over: Partial<PanelQualityMetrics>): PanelQualityMetrics => ({
  ...baseMetrics,
  ...over
});
const verdictOf = (m: PanelQualityMetrics) => {
  const q = classifyPanelQuality(m);
  return { verdict: q.verdict, bubbleOnly: q.bubbleOnly === true };
};

// Real measurements from scratch/agent_sessions/ag-mxyttjn5-a934 (pages 010+011).
const starryArtwork = withMetrics({
  aspect: 1.46,
  artDensity: 0.15816326530612246,
  largestArtMass: 0.12670068027210885,
  blankHoleRatio: 0,
  darkRatio: 0.8418367346938775,
  paperRatio: 0,
  edgeDensity: 0.0639172335600907,
  colorBins: 61
});
const bubbleA = withMetrics({
  aspect: 0.592,
  artDensity: 0.47,
  largestArtMass: 0.468,
  blankHoleRatio: 0.004,
  darkRatio: 0.525,
  paperRatio: 0.004,
  edgeDensity: 0.161,
  colorBins: 82
});
const bubbleB = withMetrics({
  aspect: 0.718,
  artDensity: 0.319,
  largestArtMass: 0.29,
  blankHoleRatio: 0,
  darkRatio: 0.68,
  paperRatio: 0.001,
  edgeDensity: 0.106,
  colorBins: 66
});
const realArtwork = withMetrics({
  aspect: 0.443,
  artDensity: 0.508,
  largestArtMass: 0.288,
  blankHoleRatio: 0,
  darkRatio: 0.492,
  paperRatio: 0,
  edgeDensity: 0.174,
  colorBins: 130
});

const cases: Array<{ name: string; metrics: PanelQualityMetrics; verdict: string; bubbleOnly: boolean }> = [
  { name: 'starry artwork on a dark background', metrics: starryArtwork, verdict: 'keep', bubbleOnly: false },
  { name: 'starburst bubble P045 on black', metrics: bubbleA, verdict: 'keep', bubbleOnly: true },
  { name: 'starburst bubble P046 on black', metrics: bubbleB, verdict: 'keep', bubbleOnly: true },
  { name: 'drawn scene P047', metrics: realArtwork, verdict: 'keep', bubbleOnly: false },
  {
    name: 'red bubble lettering on black (small largest art mass)',
    metrics: withMetrics({
      artDensity: 0.30,
      largestArtMass: 0.067,
      darkRatio: 0.82,
      paperRatio: 0,
      edgeDensity: 0.12,
      colorBins: 120
    }),
    verdict: 'text-card',
    bubbleOnly: false
  },
  {
    name: 'flat caption card',
    metrics: withMetrics({
      artDensity: 0.05,
      largestArtMass: 0.04,
      darkRatio: 0.9,
      paperRatio: 0,
      edgeDensity: 0.02,
      colorBins: 150
    }),
    verdict: 'text-card',
    bubbleOnly: false
  },
  {
    name: 'recruiting card on black (largest art mass 0.087)',
    metrics: withMetrics({
      artDensity: 0.20,
      largestArtMass: 0.087,
      darkRatio: 0.7,
      paperRatio: 0,
      edgeDensity: 0.10,
      colorBins: 120
    }),
    verdict: 'text-card',
    bubbleOnly: false
  },
  {
    name: 'cover sticker on a blank page',
    metrics: withMetrics({
      artDensity: 0.187,
      largestArtMass: 0.061,
      darkRatio: 0.813,
      paperRatio: 0,
      edgeDensity: 0.118,
      colorBins: 139
    }),
    verdict: 'text-card',
    bubbleOnly: false
  },
  {
    name: 'dark low-palette card (38 colour bins) gets no dark-art allowance',
    metrics: withMetrics({
      artDensity: 0.13,
      largestArtMass: 0.12,
      darkRatio: 0.8,
      paperRatio: 0,
      edgeDensity: 0.12,
      colorBins: 38
    }),
    verdict: 'text-card',
    bubbleOnly: false
  },
  {
    name: 'sparse dark artwork meets the dark-art allowance',
    metrics: withMetrics({
      artDensity: 0.12,
      largestArtMass: 0.105,
      darkRatio: 0.6,
      paperRatio: 0,
      edgeDensity: 0.045,
      colorBins: 45
    }),
    verdict: 'keep',
    bubbleOnly: false
  },
  {
    name: 'bubble frame with a blanked hole is still a blank-hole discard',
    metrics: withMetrics({
      ...bubbleA,
      blankHoleRatio: 0.40
    }),
    verdict: 'blank-hole',
    bubbleOnly: false
  }
];

console.log('# classifyPanelQuality');
for (const c of cases) {
  check(c.name, verdictOf(c.metrics), { verdict: c.verdict, bubbleOnly: c.bubbleOnly });
}

console.log('# ranking prefers artwork over bubbles');
const starryQ = classifyPanelQuality(starryArtwork);
const bubbleAQ = classifyPanelQuality(bubbleA);
const bubbleBQ = classifyPanelQuality(bubbleB);
const realQ = classifyPanelQuality(realArtwork);
checkTrue('starry artwork keeps a positive score', starryQ.score > 0, starryQ.score);
checkTrue('bubble-only frame keeps a positive evidence score', bubbleAQ.score > 0, bubbleAQ.score);
checkTrue('starry artwork outranks the bubble frame', starryQ.score > bubbleAQ.score, [starryQ.score, bubbleAQ.score]);
checkTrue('drawn scene outranks the bubble frame', realQ.score > bubbleAQ.score, [realQ.score, bubbleAQ.score]);
checkTrue('bubble-only reason tells selection to prefer adjacent artwork', /prefer the adjacent artwork panel/i.test(bubbleAQ.reason), bubbleAQ.reason);
check('bubble-only flag set on bubble frames and absent on restored artwork', bubbleAQ.bubbleOnly === true && starryQ.bubbleOnly === undefined, true);
checkTrue('bubble-only score is reduced well below raw artwork score', bubbleBQ.score > 0 && bubbleBQ.score < 0.2, bubbleBQ.score);
check('bubble-only flag omitted on artwork', starryQ.bubbleOnly === undefined && realQ.bubbleOnly === undefined, true);

// ---------------------------------------------------------------------------
// Python Agent Mode parity: same thresholds, same verdicts (incl. bubbleOnly).
// ---------------------------------------------------------------------------
console.log('# Agent Mode Python parity');
const py = spawnSync(
  process.env.PYTHON || 'python',
  [
    '-c',
    [
      "import json, sys",
      "sys.path.insert(0, 'scripts')",
      'import agent_artifacts as aa',
      'payload = json.load(sys.stdin)',
      'out = {"thresholds": aa.PANEL_QUALITY_THRESHOLDS, "results": []}',
      'for m in payload:',
      '    r = aa.classify_panel_quality(m)',
      '    out["results"].append({"verdict": r["verdict"], "bubbleOnly": bool(r.get("bubbleOnly"))})',
      'print(json.dumps(out))'
    ].join('\n')
  ],
  {
    cwd: root,
    input: JSON.stringify(cases.map((c) => c.metrics)),
    encoding: 'utf-8',
    timeout: 60000
  }
);
if (py.status !== 0) {
  checks++;
  failures++;
  failedLabels.push('python parity harness runs');
  console.log(`FAIL python parity harness runs -> status=${py.status} stderr=${(py.stderr || '').slice(0, 400)}`);
} else {
  const parsed = JSON.parse(py.stdout.trim().split(/\r?\n/).pop() || '{}');
  check('python thresholds mirror TS thresholds', parsed.thresholds, PANEL_QUALITY_THRESHOLDS);
  check(
    'python classify_panel_quality verdicts + bubbleOnly match TS',
    parsed.results,
    cases.map((c) => ({ verdict: c.verdict, bubbleOnly: c.bubbleOnly }))
  );
}

// ---------------------------------------------------------------------------
// Wiring: flag survives slicing, Agent Mode brief/manifest, and docs.
// ---------------------------------------------------------------------------
console.log('# flag wiring');
const slicer = fs.readFileSync(path.join(root, 'src/utils/panelSlicer.ts'), 'utf8');
checkTrue('panelSlicer copies quality.bubbleOnly onto the panel result', slicer.includes('...(quality?.bubbleOnly ? { bubbleOnly: true } : {})'));
const types = fs.readFileSync(path.join(root, 'src/types/recap.ts'), 'utf8');
checkTrue('ComicPanel + RecapScene carry bubbleOnly', (types.match(/bubbleOnly\?: boolean;/g) || []).length >= 2);
const storyboard = fs.readFileSync(path.join(root, 'src/utils/storyboardGrid.ts'), 'utf8');
checkTrue('storyboard scene payload carries bubbleOnly', storyboard.includes('...(s.bubbleOnly ? { bubbleOnly: true } : {})'));
const app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
checkTrue('App copies bubbleOnly onto scenes', app.includes('bubbleOnly: panel.bubbleOnly') && (app.match(/bubbleOnly: s\.bubbleOnly/g) || []).length >= 2);
const gemini = fs.readFileSync(path.join(root, 'src/server/geminiService.ts'), 'utf8');
checkTrue('native script pipeline threads bubbleOnly from storyboards to editorial rank', gemini.includes('storyboardBubbleOnly') && gemini.includes('if (storyboardBubbleOnly.has(i)) found.bubbleOnly = true') && gemini.includes('bubbleOnly: candidate.found?.bubbleOnly === true'));
const rules = fs.readFileSync(path.join(root, 'src/server/scriptRules.ts'), 'utf8');
checkTrue('scriptRules caps bubbleOnly panels below plot tier', rules.includes('return panel.bubbleOnly ? Math.min(score, 1) : score'));
checkTrue('scriptRules penalises bubbleOnly in editorial rank', rules.includes('if (panel.bubbleOnly) rank -= 5'));
const agentMode = fs.readFileSync(path.join(root, 'src/server/agentMode.ts'), 'utf8');
checkTrue('agentMode flags bubble-only scenes and briefs the agent', agentMode.includes("flags.push('bubble-only')") && agentMode.includes('if (panel?.bubbleOnly === true) scene.bubbleOnly = true') && agentMode.includes('Flag `bubble-only`'));
const agentCore = fs.readFileSync(path.join(root, 'src/server/agentCore.ts'), 'utf8');
checkTrue('agent prompt carries artwork-over-bubbles rule', agentCore.includes('Prefer drawn artwork over speech bubbles') && agentCore.includes('Show the drawing, not the balloon'));
for (const rel of ['AGENTS.md', '.opencode/skills/recap-viral-script/SKILL.md', '.claude/skills/recap-viral-script/SKILL.md']) {
  const src = fs.readFileSync(path.join(root, rel), 'utf8');
  checkTrue(`${rel} tells the agent to prefer drawn artwork over bubble-only panels`, /bubble-only/i.test(src) && /artwork/i.test(src) && /dialogue/i.test(src));
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`} — ${checks} checks`);
if (failures > 0) {
  console.log('Failed checks:');
  for (const label of failedLabels) console.log(` - ${label}`);
  process.exit(1);
}
