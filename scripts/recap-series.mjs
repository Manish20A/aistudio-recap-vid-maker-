#!/usr/bin/env node
/**
 * Recap Studio — Series Workspace helper (resumable, chapter-at-a-time).
 *
 * Keeps one master manifest for a multi-chapter series, tracks each chapter's
 * Agent Mode session, copies finalized chapter outputs into the series folder,
 * and rebuilds one combined Studio project.json so the whole series can be
 * imported into the Studio (Header -> Import Project) as a single timeline.
 *
 *   node scripts/recap-series.mjs status
 *   node scripts/recap-series.mjs ingest <label> [--wait]      e.g. ingest 0
 *   node scripts/recap-series.mjs ingest-pending [--concurrency 2] [--limit N] [--retry-failed]
 *   node scripts/recap-series.mjs sync                          refresh statuses, copy finalized chapters, rebuild project
 *   node scripts/recap-series.mjs rebuild                       rebuild combined project.json only
 *
 * Every command is idempotent: safe to re-run after a crash / lost connection.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateProjectIntegrity, formatProjectIntegrityError } from '../src/utils/projectIntegrity.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE_URL = (process.env.RECAP_STUDIO_URL || 'http://localhost:5174').replace(/\/$/, '');
const SLUG = process.env.RECAP_SERIES_SLUG || 'a-princess-is-raised-after-death';
const SERIES_DIR = path.join(ROOT, 'scratch', 'series', SLUG);
const MANIFEST_FILE = path.join(SERIES_DIR, 'manifest.json');
const CHAPTERS_DIR = path.join(SERIES_DIR, 'chapters');
const COMBINED_FILE = path.join(SERIES_DIR, 'project.json');
const LOG_FILE = path.join(SERIES_DIR, 'series.log');
const STATE_FILE = path.join(SERIES_DIR, 'STATE.md');
const POLL_MS = 4000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

function log(msg) {
  const line = `[${nowIso()}] ${msg}`;
  try {
    fs.mkdirSync(SERIES_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, line + '\n', 'utf-8');
  } catch {}
  console.error(line);
}

function parseArgv(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else {
        const k = a.slice(2);
        const n = argv[i + 1];
        if (n !== undefined && !n.startsWith('--')) {
          flags[k] = n;
          i++;
        } else flags[k] = true;
      }
    } else positional.push(a);
  }
  return { positional, flags };
}

function loadManifest() {
  return JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf-8').replace(/^\uFEFF/, ''));
}

function saveManifest(m) {
  m.updatedAt = Date.now();
  const tmp = MANIFEST_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(m, null, 2) + '\n', 'utf-8');
  fs.renameSync(tmp, MANIFEST_FILE);
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Cross-process lock so the ingest queue and sync never clobber each other. */
function withManifestLock(fn) {
  const lockFile = MANIFEST_FILE + '.lock';
  let fd = null;
  for (let i = 0; i < 400; i++) {
    try {
      fd = fs.openSync(lockFile, 'wx');
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const age = Date.now() - fs.statSync(lockFile).mtimeMs;
        if (age > 10000) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch {}
      sleepSync(50);
    }
  }
  if (fd === null) throw new Error('manifest lock timeout');
  try {
    fs.writeSync(fd, String(process.pid));
  } catch {}
  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(lockFile);
    } catch {}
  }
}

/** Reload the latest manifest under lock, apply the mutation, save. Returns the saved manifest. */
function updateManifest(mutator) {
  return withManifestLock(() => {
    const fresh = loadManifest();
    const out = mutator(fresh) || fresh;
    saveManifest(out);
    return out;
  });
}

const STATUS_RANK = { pending: 0, failed: 1, preparing:2, ready: 3, finalized: 4 };

/**
 * Merge fresh chapter state into a manifest entry without downgrading progress.
 * A different session ID may take over when the stored one is not finalized and
 * the incoming one is at least as far along (e.g. ingest retried a failed chapter).
 */
function mergeChapterState(f, t) {
  if (!t || !t.sessionId) {
    if ((STATUS_RANK[t?.status] ?? 0) >= (STATUS_RANK[f.status] ?? 0)) Object.assign(f, t);
    return;
  }
  if (f.sessionId && f.sessionId !== t.sessionId) {
    if (f.status === 'finalized') return;
    const oldRank = STATUS_RANK[f.status] ?? 0;
    const newRank = STATUS_RANK[t.status] ?? 0;
    if (newRank < oldRank) return;
    Object.assign(f, t);
    delete f.integrityOk;
    delete f.integrityError;
    return;
  }
  if (!f.sessionId) f.sessionId = t.sessionId;
  if ((STATUS_RANK[t.status] ?? 0) >= (STATUS_RANK[f.status] ?? 0) || f.sessionId === t.sessionId) {
    Object.assign(f, t);
  }
}

/** Merge a chapter's fresh local state into the on-disk manifest without downgrading progress. */
function persistChapter(ch) {
  return updateManifest((fresh) => {
    const f = fresh.chapters.find((c) => c.idPrefix === ch.idPrefix);
    if (!f) return fresh;
    mergeChapterState(f, ch);
    return fresh;
  });
}

const SESSIONS_DIR = path.join(ROOT, 'scratch', 'agent_sessions');

/** Newest local session for a chapter's source URL (covers retries whose ID never reached the manifest). */
function findBestLocalSession(ch) {
  if (!ch.url || !fs.existsSync(SESSIONS_DIR)) return null;
  const want = String(ch.url).replace(/\/+$/, '');
  let best = null;
  for (const name of fs.readdirSync(SESSIONS_DIR)) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, name, 'session.json'), 'utf-8').replace(/^\uFEFF/, ''));
      const url = String(s?.source?.url || '').replace(/\/+$/, '');
      if (!url || url !== want) continue;
      const rank = STATUS_RANK[s.status] ?? 0;
      if (s.status === 'failed') continue;
      if (!best || rank > best.rank || (rank === best.rank && (s.updatedAt || 0) > best.updatedAt)) {
        best = { id: s.id || name, status: s.status, rank, updatedAt: s.updatedAt || 0 };
      }
    } catch {}
  }
  return best;
}

async function api(pathname, { method = 'GET', body, text = false, allow404 = false } = {}) {
  const headers = {};
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = text ? 'text/plain; charset=utf-8' : 'application/json';
    payload = text ? body : JSON.stringify(body);
  }
  const res = await fetch(`${BASE_URL}${pathname}`, { method, headers, body: payload });
  if (res.status === 404 && allow404) return { status: 404, json: null, text: '' };
  const raw = await res.text();
  let json = null;
  try {
    json = raw ? JSON.parse(raw) : {};
  } catch {
    json = { raw };
  }
  if (!res.ok) {
    const msg = json?.message || json?.error || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.json = json;
    throw err;
  }
  return { status: res.status, json, text: raw };
}

function chapterDir(ch) {
  return path.join(CHAPTERS_DIR, ch.idPrefix);
}

function findChapter(m, label) {
  const needle = String(label).replace(/^ch(?:apter)?[\s._-]*/i, '').trim();
  const ch = m.chapters.find(
    (c) => c.label === needle || c.chapterTitle === String(label) || c.idPrefix === String(label).toLowerCase()
  );
  if (!ch) throw new Error(`Unknown chapter "${label}". Valid labels: ${m.chapters.map((c) => c.label).join(', ')}`);
  return ch;
}

function applySessionToChapter(ch, session) {
  if (!session) return;
  ch.status = session.status;
  if (session.counts) {
    ch.scenes = session.counts.scenes ?? ch.scenes ?? null;
    ch.kept = session.counts.kept ?? ch.kept ?? null;
    ch.narrated = session.counts.narrated ?? ch.narrated ?? null;
    ch.estSeconds = session.counts.estSeconds ?? ch.estSeconds ?? null;
  }
  if (session.validation) {
    ch.validationOk = !!session.validation.ok;
    ch.validationErrors = session.validation.errorCount ?? 0;
    ch.validationWarnings = session.validation.warningCount ?? 0;
  }
  if (session.error) ch.error = session.error;
  else if (session.status !== 'failed') ch.error = null;
  if (session.finalizedAt) ch.finalizedAt = session.finalizedAt;
  if (session.status === 'preparing' && session.progress) {
    const p = session.progress;
    ch.progress = `${p.phase || '?'} ${p.current ?? 0}/${p.total ?? 0} ${p.message || ''}`.trim();
  } else {
    ch.progress = '';
  }
  ch.updatedAt = Date.now();
}

function parseFinalScriptFromProject(project) {
  return (project.scenes || []).map((s, i) => ({
    sceneId: s.id,
    narration: s.narration || '',
    duration: s.duration || 0,
    visual: s.visualDescription || '',
    characters: s.charactersPresent || []
  }));
}

function writeNarrationMd(ch, m, project) {
  const rows = project.scenes || [];
  const lines = [];
  lines.push(`# ${m.seriesTitle} — ${ch.chapterTitle}`);
  lines.push('');
  lines.push(`- Session: \`${ch.sessionId}\``);
  lines.push(`- Source: ${ch.url}`);
  lines.push(`- Scenes: ${rows.length} (silent holds: ${rows.filter((s) => !s.narration).length})`);
  lines.push(`- Estimated runtime: ${Math.round(rows.reduce((a, s) => a + (Number(s.duration) || 0), 0))}s`);
  lines.push('');
  rows.forEach((s, i) => {
    lines.push(`## Scene ${i + 1} (${s.id}) — ${Number(s.duration || 0).toFixed(1)}s`);
    if (s.visualDescription) lines.push(`*Beat: ${s.visualDescription}*`);
    lines.push(s.narration ? s.narration : '*(silent hold)*');
    lines.push('');
  });
  fs.writeFileSync(path.join(chapterDir(ch), 'narration.md'), lines.join('\n'), 'utf-8');
}

async function refreshChapter(ch, m, { copy = true } = {}) {
  if (!ch.sessionId) {
    if (ch.status !== 'pending') ch.status = 'pending';
    return;
  }
  let r;
  try {
    r = await api(`/api/agent/sessions/${encodeURIComponent(ch.sessionId)}`, { allow404: true });
  } catch (err) {
    log(`refresh ${ch.chapterTitle}: ${err.message}`);
    return;
  }
  if (r.status === 404) {
    ch.status = 'failed';
    ch.error = 'session_not_found (re-ingest needed)';
    ch.progress = '';
    return;
  }
  const session = r.json?.session;
  applySessionToChapter(ch, session);
  if (session.status !== 'finalized' || !copy) return;

  fs.mkdirSync(chapterDir(ch), { recursive: true });
  try {
    const proj = (await api(`/api/agent/sessions/${encodeURIComponent(ch.sessionId)}/project`)).json;
    const integrity = validateProjectIntegrity(proj);
    if (!integrity.ok) {
      // Never cache a broken chapter project (placeholder narration, missing
      // artwork, zero scenes) in the series workspace.
      ch.integrityOk = false;
      ch.integrityError = formatProjectIntegrityError(integrity, 2);
      log(`SKIP copy ${ch.chapterTitle}: ${ch.integrityError}`);
      return;
    }
    ch.integrityOk = true;
    ch.integrityError = null;
    fs.writeFileSync(path.join(chapterDir(ch), 'project.json'), JSON.stringify(proj), 'utf-8');
    writeNarrationMd(ch, m, proj);
    for (const [file, name] of [
      ['decisions.json', 'decisions.json'],
      ['script.jsonl', 'script.jsonl'],
      ['validation.json', 'validation.json']
    ]) {
      try {
        const t = (await api(`/api/agent/sessions/${encodeURIComponent(ch.sessionId)}/files/${file}`, { text: true })).text;
        fs.writeFileSync(path.join(chapterDir(ch), name), t, 'utf-8');
      } catch {}
    }
  } catch (err) {
    log(`copy artifacts ${ch.chapterTitle}: ${err.message}`);
  }
}

/* ------------------------------------------------------------------------- */
/* Combined project builder                                                   */
/* ------------------------------------------------------------------------- */

function rangeTitle(labels, total) {
  const first = labels[0];
  const last = labels[labels.length - 1];
  if (labels.length === total) return `All Chapters (${first}–${last})`;
  return `Chapters ${first}–${last} (${labels.length}/${total} finalized)`;
}

/**
 * Load one finalized chapter's project, preferring the live session (source of
 * truth) and falling back to the cached copy in chapters/<label>/. Returns null
 * when the chapter is not finalized or its project fails the integrity gate, so
 * placeholder / artwork-less chapters can never enter the combined timeline.
 */
async function loadFinalChapterProject(ch) {
  if (ch.status !== 'finalized' || !ch.sessionId) return null;
  let project = null;
  try {
    const r = await api(`/api/agent/sessions/${encodeURIComponent(ch.sessionId)}/project`, { allow404: false });
    project = r.json;
  } catch (err) {
    if (err.status === 422) {
      log(`SKIP Ch ${ch.label}: live project rejected: ${err.json?.message || err.message}`);
      return null;
    }
    // Server unreachable or non-422 error: fall back to the cached copy.
  }
  if (!project) {
    const cached = path.join(chapterDir(ch), 'project.json');
    if (fs.existsSync(cached)) {
      try {
        project = JSON.parse(fs.readFileSync(cached, 'utf-8'));
      } catch {
        project = null;
      }
    }
  }
  if (!project) {
    log(`SKIP Ch ${ch.label}: no readable finalized project`);
    return null;
  }
  const integrity = validateProjectIntegrity(project);
  if (!integrity.ok) {
    log(`SKIP Ch ${ch.label}: ${formatProjectIntegrityError(integrity, 2)}`);
    return null;
  }
  return project;
}

async function rebuildCombined(m) {
  const finalized = m.chapters.filter((c) => c.status === 'finalized');
  const skipped = [];
  const parts = [];
  for (const ch of finalized) {
    const project = await loadFinalChapterProject(ch);
    if (project) {
      parts.push({ ch, project });
      // Keep the per-chapter cache in sync with the live valid project, and
      // refresh its narration.md so the workspace never serves stale text.
      try {
        fs.mkdirSync(chapterDir(ch), { recursive: true });
        fs.writeFileSync(path.join(chapterDir(ch), 'project.json'), JSON.stringify(project), 'utf-8');
        writeNarrationMd(ch, m, project);
        ch.integrityOk = true;
        ch.integrityError = null;
      } catch {}
    } else {
      skipped.push({ label: ch.label, sessionId: ch.sessionId });
      ch.integrityOk = false;
      ch.integrityError = ch.integrityError || 'project failed integrity check';
      // Never leave a broken chapter copy on disk: quarantine it so verify and
      // any manual inspection cannot mistake it for a good chapter.
      const cached = path.join(chapterDir(ch), 'project.json');
      if (fs.existsSync(cached)) {
        try {
          const bad = JSON.parse(fs.readFileSync(cached, 'utf-8'));
          if (!validateProjectIntegrity(bad).ok) {
            fs.renameSync(cached, cached + '.invalid');
            log(`Quarantined invalid cached chapter project: chapters/${path.basename(chapterDir(ch))}/project.json.invalid`);
          }
        } catch {}
      }
    }
  }
  if (parts.length === 0) {
    console.log(JSON.stringify({ ok: false, reason: 'no valid finalized chapters yet', skipped, combined: null }));
    return null;
  }
  const first = parts[0].project;
  const scenes = [];
  const sceneLedger = [];
  const dropped = [];
  const keyMoments = [];
  const characters = [];
  const charSeen = new Set();
  const flows = [];
  const chaptersMeta = [];
  let panels = 0;
  let slicedPanels = 0;
  let prunedBeforeScript = 0;
  let analyzedPages = 0;
  let factChars = 0;
  let factCount = 0;

  for (const { ch, project } of parts) {
    const base = scenes.length;
    const start = base;
    for (const s of project.scenes || []) {
      const idx = scenes.length;
      scenes.push({
        ...s,
        id: `${ch.idPrefix}-${s.id}`,
        panelIndex: idx,
        chapterLabel: ch.label,
        chapterTitle: ch.chapterTitle,
        transition: s.transition || 'cross-fade',
        sfx: s.sfx || 'none'
      });
    }
    for (const l of project.sceneLedger || []) {
      sceneLedger.push({
        ...l,
        sceneIndex: sceneLedger.length,
        panelIndex: sceneLedger.length,
        label: `Ch ${ch.label} · ${String(l.label || '').replace(/^Scene\s*/i, 'Scene ')}`
      });
    }
    const cov = project.scriptCoverage || {};
    for (const d of cov.dropped || []) {
      dropped.push({ panelIndex: Number(d.panelIndex || 0) + base, reason: `[Ch ${ch.label}] ${d.reason || 'dropped'}` });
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
    if (arc.fullNarrativeFlow) flows.push(`[Ch ${ch.label}] ${arc.fullNarrativeFlow}`);
    const cb = cov.characterBible || {};
    factChars += Number(cb.characters || 0);
    factCount += Number(cb.facts || 0);

    const chScenes = project.scenes || [];
    const chSeconds = chScenes.reduce((a, s) => a + (Number(s.duration) || 0), 0);
    chaptersMeta.push({
      order: ch.order,
      label: ch.label,
      chapterTitle: ch.chapterTitle,
      sessionId: ch.sessionId,
      sourceUrl: ch.url,
      startSceneIndex: start,
      sceneCount: chScenes.length,
      narratedCount: chScenes.filter((s) => s.narration).length,
      estSeconds: Math.round(chSeconds),
      finalizedAt: ch.finalizedAt || null
    });
  }

  const labels = parts.map((p) => p.ch.label);
  const totalSeconds = scenes.reduce((a, s) => a + (Number(s.duration) || 0), 0);
  const combined = {
    ...first,
    id: `project-series-${m.seriesSlug}`,
    seriesTitle: m.seriesTitle,
    chapterTitle: rangeTitle(labels, m.chapters.length),
    sourceUrl: finalized[0].url,
    thumbnailUrl: scenes[0]?.imageUrl,
    scenes,
    sceneLedger,
    slicedPanelCount: slicedPanels,
    scriptCoverage: {
      panels,
      scenes: scenes.length,
      dropped,
      slicedPanels,
      prunedBeforeScript,
      toneApplied: first.scriptCoverage?.toneApplied || 'auto',
      scriptWarnings: [],
      characterBible: { characters: factChars, facts: factCount, state: 0 }
    },
    chapterStoryArc: {
      seriesTitle: m.seriesTitle,
      genreTone: first.chapterStoryArc?.genreTone || 'auto',
      synopsis:
        m.seriesSynopsis ||
        `${m.seriesTitle} — full recap covering chapters ${labels.join(', ')}.`,
      characters,
      keyMoments,
      fullNarrativeFlow: flows.join(' ').slice(0, 4000),
      analyzedPageCount: analyzedPages
    },
    seriesKey: m.seriesSlug,
    chapterMarkers: chaptersMeta,
    chapters: chaptersMeta,
    targetMinutes: Math.max(1, Math.round(totalSeconds / 60)),
    updatedAt: Date.now()
  };

  // Final gate: never replace a good combined project with a broken one.
  const integrity = validateProjectIntegrity(combined);
  if (!integrity.ok) {
    const badFile = COMBINED_FILE + '.invalid.json';
    try {
      fs.writeFileSync(badFile, JSON.stringify(combined), 'utf-8');
    } catch {}
    log(`ABORT combined rebuild: ${formatProjectIntegrityError(integrity, 3)}`);
    console.log(JSON.stringify({ ok: false, reason: 'integrity_failed', message: formatProjectIntegrityError(integrity, 3), integrity, skipped, badFile }));
    return { ok: false, reason: 'integrity_failed', message: formatProjectIntegrityError(integrity, 3), skipped };
  }

  const tmp = COMBINED_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(combined), 'utf-8');
  fs.renameSync(tmp, COMBINED_FILE);
  log(`combined project rebuilt: ${parts.length}/${m.chapters.length} chapters, ${scenes.length} scenes, ~${Math.round(totalSeconds)}s${skipped.length ? `, skipped invalid: ${skipped.map((s) => s.label).join(', ')}` : ''}`);
  return { ok: true, combined: COMBINED_FILE, chapters: parts.length, scenes: scenes.length, narrated: integrity.narrated, estSeconds: Math.round(totalSeconds), skipped };
}

/** Verify the combined project file (and chapter copies) without rebuilding. */
function cmdVerify() {
  const files = [];
  if (fs.existsSync(COMBINED_FILE)) {
    try {
      const project = JSON.parse(fs.readFileSync(COMBINED_FILE, 'utf-8'));
      const integrity = validateProjectIntegrity(project);
      files.push({
        file: path.relative(ROOT, COMBINED_FILE),
        ok: integrity.ok,
        scenes: integrity.scenes,
        narrated: integrity.narrated,
        silent: integrity.silent,
        placeholderCount: integrity.placeholderCount,
        ...(integrity.ok ? {} : { message: formatProjectIntegrityError(integrity, 3), errors: integrity.errors.slice(0, 8) })
      });
    } catch (err) {
      files.push({ file: path.relative(ROOT, COMBINED_FILE), ok: false, message: `unreadable: ${err.message}` });
    }
  } else {
    files.push({ file: path.relative(ROOT, COMBINED_FILE), ok: false, message: 'missing' });
  }
  // Chapter copies that are present should also be valid (report only).
  if (fs.existsSync(CHAPTERS_DIR)) {
    for (const name of fs.readdirSync(CHAPTERS_DIR)) {
      const file = path.join(CHAPTERS_DIR, name, 'project.json');
      if (!fs.existsSync(file)) continue;
      try {
        const integrity = validateProjectIntegrity(JSON.parse(fs.readFileSync(file, 'utf-8')));
        files.push({ file: path.relative(ROOT, file), ok: integrity.ok, scenes: integrity.scenes, narrated: integrity.narrated, ...(integrity.ok ? {} : { message: formatProjectIntegrityError(integrity, 2) }) });
      } catch (err) {
        files.push({ file: path.relative(ROOT, file), ok: false, message: `unreadable: ${err.message}` });
      }
    }
  }
  const ok = files.every((f) => f.ok);
  console.log(JSON.stringify({ ok, files }, null, 2));
  return ok;
}

/* ------------------------------------------------------------------------- */
/* STATE.md (handoff guide for resuming in a brand-new chat)                  */
/* ------------------------------------------------------------------------- */

function writeState(m) {
  const total = m.chapters.length;
  const count = (s) => m.chapters.filter((c) => c.status === s).length;
  const finalized = m.chapters.filter((c) => c.status === 'finalized');
  const ready = m.chapters.filter((c) => c.status === 'ready');
  const pending = m.chapters.filter((c) => !c.sessionId);
  const combinedExists = fs.existsSync(COMBINED_FILE);
  const combined = combinedExists ? JSON.parse(fs.readFileSync(COMBINED_FILE, 'utf-8')) : null;
  const nextReady = ready[0];
  const nextPending = pending[0];

  const rows = m.chapters.map((c) => {
    const done = c.status === 'finalized';
    const stat = done ? `finalized · ${c.kept}/${c.scenes} scenes · ~${c.estSeconds}s` : c.status;
    return `| ${c.order} | ${c.label} | ${stat} | ${c.sessionId ? '`' + c.sessionId + '`' : '—'} |`;
  });

  const md = `# Series Workspace — ${m.seriesTitle}

**Progress: ${finalized.length}/${total} finalized · ${ready.length} ingested/ready to script · ${pending.length} not ingested · ${count('preparing')} preparing · ${count('failed')} failed**

- Combined Studio project: ${combinedExists ? '`' + path.relative(ROOT, COMBINED_FILE) + '`' : 'not built yet'}${combined ? ` (${combined.scenes?.length || 0} scenes, ${combined.chapterTitle})` : ''}
- Manifest: \`${path.relative(ROOT, MANIFEST_FILE)}\`
- Per-chapter deliverables: \`scratch/series/${SLUG}/chapters/<chXX>/narration.md\` (+ project.json, decisions.json, script.jsonl)
- Last sync: ${nowIso()}

## Current pointer
- Next chapter ready to script: ${nextReady ? `**Chapter ${nextReady.label}** (session \`${nextReady.sessionId}\`)` : 'none'}
- Next chapter to ingest: ${nextPending ? `**Chapter ${nextPending.label}**` : 'none'}
- OpenStudio: ${BASE_URL}

## Resume instructions (for the agent, in a fresh chat)
User says "continue" → do this, in order:

1. \`node scripts/recap-series.mjs sync\` (refreshes session statuses, copies finalized chapters, rebuilds combined \`project.json\`).
2. \`node scripts/recap-series.mjs status\` → find the next \`ready\` chapter (or \`ingest <label>\` the next pending chapter first, then \`status --wait\` for it: \`node scripts/recap-agent.mjs status --session <id> --wait --timeout-s 1800\`).
3. Script THAT ONE chapter with quality (do not batch chapters in one go):
   - \`node scripts/recap-agent.mjs brief --session <id>\` (contact sheets index + OCR hints).
   - Read the contact sheets as IMAGES (\`scratch/agent_sessions/<id>/sheets/sheet-XX.jpg\`, 3×3 numbered cells) — OCR hints can be wrong; artwork is the source of truth.
   - Read \`scratch/series/${SLUG}/STORY_BIBLE.md\` for running characters/terms/continuity from earlier chapters, and update it after the chapter if needed.
   - Write \`scratch/series/${SLUG}/chapters/<chXX>/decisions.json\` (storyBible, drops, beats with weights) and \`script.jsonl\` (one \`{"sceneId":"Sxx","narration":"..."}\` per kept scene).
   - Apply the user's ULTIMATE MANHWA RECAP rules: strong hook; cause→effect continuity; scene-to-scene transitions; no panel-by-panel description; no repeated phrasing; no invented events/dialogue; preserve context (merge beats into adjacent scenes, never drop scenes just because a line is hard); drop ONLY scanlation credits, promos, title/date cards, ad banners, blank/transition filler; match narration length to scene duration (roughly 10–17 words for ~5s); end with a hook that makes viewers want the next chapter.
   - \`node scripts/recap-agent.mjs save-decisions <decisions.json> --session <id>\`
   - \`node scripts/recap-agent.mjs submit <script.jsonl> --session <id>\`
   - \`node scripts/recap-agent.mjs validate --session <id>\` → fix every error (rewrite \`unclean_line\` as active third-person narrative, e.g. "Leo remembers …", not fragments/staging; never leave a kept scene blank; never narrate a dropped scene). Re-submit until \`ok: true\` with 0 errors.
   - \`node scripts/recap-agent.mjs finalize --session <id>\`
4. \`node scripts/recap-series.mjs sync\` → copies narration.md + project.json, rebuilds combined project.
5. Tell the user the chapter result briefly, then stop and wait for "continue" (or continue with the next chapter only if they asked for multiple).

## Ingesting all chapters into the timeline (resumable queue)
- \`node scripts/recap-series.mjs ingest-pending --concurrency 2\` (run in background; idempotent; logs to \`scratch/series/${SLUG}/ingest.log\`). Re-run after any interruption to pick up where it stopped.

## Studio loading
- Whole series so far: Studio → Header → **Import Project** → \`scratch/series/${SLUG}/project.json\`.
- One chapter: AI Agent Mode → **Load in Studio** on that chapter's finalized session card.

## Chapter tracker
| # | Ch | Status | Session |
|---|---|---|---|
${rows.join('\n')}
`;
  fs.writeFileSync(STATE_FILE, md, 'utf-8');
}

/* ------------------------------------------------------------------------- */
/* Commands                                                                   */
/* ------------------------------------------------------------------------- */

async function cmdStatus(m, flags) {
  const counts = {};
  for (const c of m.chapters) counts[c.status] = (counts[c.status] || 0) + 1;
  if (flags.json) {
    console.log(JSON.stringify({ series: m.seriesTitle, counts, chapters: m.chapters.map((c) => ({ label: c.label, status: c.status, sessionId: c.sessionId, scenes: c.scenes, kept: c.kept, estSeconds: c.estSeconds, validationOk: c.validationOk, validationErrors: c.validationErrors, progress: c.progress, error: c.error })) }, null, 2));
    return;
  }
  console.log(`${m.seriesTitle} — ${m.chapters.length} chapters | ${Object.entries(counts).map(([k, v]) => `${k}:${v}`).join(' ')}`);
  for (const c of m.chapters) {
    const extra = c.status === 'finalized' ? `${c.kept}/${c.scenes} scenes ~${c.estSeconds}s` : c.status === 'preparing' ? (c.progress || 'preparing') : c.error || '';
    console.log(`${String(c.order).padStart(2, '0')}  Ch ${c.label.padEnd(4)}  ${String(c.status).padEnd(9)}  ${c.sessionId || '-'.padEnd(16)}  ${extra}`);
  }
}

function newChapterSession(ch, m) {
  return api('/api/agent/sessions', {
    method: 'POST',
    body: { sourceType: 'url', url: ch.url, seriesTitle: m.seriesTitle, chapterTitle: ch.chapterTitle }
  }).then((r) => r.json.session);
}

async function cmdIngest(m, label, flags) {
  const ch = findChapter(m, label);
  if (ch.sessionId) {
    const r = await api(`/api/agent/sessions/${encodeURIComponent(ch.sessionId)}`, { allow404: true });
    if (r.status !== 404) {
      console.log(JSON.stringify({ chapter: ch.label, alreadyIngested: true, sessionId: ch.sessionId, status: r.json.session.status }));
      return;
    }
    ch.sessionId = null;
  }
  const session = await newChapterSession(ch, m);
  ch.sessionId = session.id;
  ch.status = 'preparing';
  ch.error = null;
  applySessionToChapter(ch, session);
  updateManifest((fresh) => {
    const f = fresh.chapters.find((c) => c.idPrefix === ch.idPrefix);
    if (f && !f.sessionId) Object.assign(f, ch);
    return fresh;
  });
  log(`ingest Ch ${ch.label} -> ${session.id}`);
  if (flags.wait) {
    const done = await waitForSession(ch.sessionId);
    applySessionToChapter(ch, done);
    persistChapter(ch);
    log(`Ch ${ch.label} ${done.status}${done.error ? ' ' + done.error : ''}`);
  }
  console.log(JSON.stringify({ chapter: ch.label, sessionId: ch.sessionId, status: ch.status }));
}

async function waitForSession(id, timeoutMs = 30 * 60 * 1000) {
  const started = Date.now();
  for (;;) {
    const r = await api(`/api/agent/sessions/${encodeURIComponent(id)}`);
    const s = r.json.session;
    if (s.status !== 'preparing') return s;
    if (Date.now() - started > timeoutMs) return s;
    await sleep(POLL_MS);
  }
}

async function cmdIngestPending(m, flags) {
  const concurrency = Math.max(1, Number(flags.concurrency) || 2);
  const limit = Number(flags.limit) > 0 ? Number(flags.limit) : Infinity;
  const retryFailed = !!flags['retry-failed'];

  // Reconcile current sessions first so a restart adopts in-flight jobs.
  log(`ingest-pending start (concurrency=${concurrency}, limit=${limit === Infinity ? 'all' : limit}, retryFailed=${retryFailed})`);
  for (const ch of m.chapters) {
    if (!ch.sessionId) {
      if (ch.status !== 'pending') ch.status = 'pending';
      continue;
    }
    const r = await api(`/api/agent/sessions/${encodeURIComponent(ch.sessionId)}`, { allow404: true });
    if (r.status === 404) {
      if (retryFailed) {
        ch.sessionId = null;
        ch.status = 'pending';
        ch.error = null;
      } else {
        ch.status = 'failed';
        ch.error = 'session_not_found';
      }
      persistChapter(ch);
      continue;
    }
    applySessionToChapter(ch, r.json.session);
    if (ch.status === 'failed' && retryFailed && !ch.finalizedAt) {
      ch.sessionId = null;
      ch.status = 'pending';
      ch.error = null;
    }
    persistChapter(ch);
  }

  const queue = m.chapters.filter((c) => !c.sessionId && c.status === 'pending');
  const startedThisRun = [];
  let cursor = 0;

  const worker = async () => {
    for (;;) {
      if (startedThisRun.length >= limit) return;
      const ch = queue[cursor++];
      if (!ch) return;
      startedThisRun.push(ch.label);
      let session = null;
      for (let attempt = 1; attempt <= 3 && !session; attempt++) {
        try {
          session = await newChapterSession(ch, m);
        } catch (err) {
          log(`ingest Ch ${ch.label} failed (attempt ${attempt}): ${err.message}; retrying in 15s`);
          await sleep(15000);
        }
      }
      if (!session) {
        ch.status = 'failed';
        ch.error = 'ingest request failed';
        persistChapter(ch);
        continue;
      }
      ch.sessionId = session.id;
      ch.status = 'preparing';
      ch.error = null;
      applySessionToChapter(ch, session);
      persistChapter(ch);
      log(`ingest Ch ${ch.label} -> ${session.id}`);
      // Wait for preparation to finish, tolerating server restarts.
      let s = session;
      for (;;) {
        try {
          const r = await api(`/api/agent/sessions/${encodeURIComponent(session.id)}`);
          s = r.json.session;
          if (s.status !== 'preparing') break;
        } catch (err) {
          log(`poll Ch ${ch.label}: ${err.message}`);
        }
        await sleep(POLL_MS);
      }
      applySessionToChapter(ch, s);
      persistChapter(ch);
      log(`Ch ${ch.label} -> ${s.status}${s.counts ? ` (${s.counts.scenes} scenes)` : ''}${s.error ? ` error=${s.error}` : ''}`);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, () => worker()));
  log(`ingest-pending done: started ${startedThisRun.length} this run`);
  const fresh = loadManifest();
  console.log(JSON.stringify({ started: startedThisRun, pendingRemaining: fresh.chapters.filter((c) => !c.sessionId).map((c) => c.label), counts: countByStatus(fresh) }));
}

function countByStatus(m) {
  const counts = {};
  for (const c of m.chapters) counts[c.status] = (counts[c.status] || 0) + 1;
  return counts;
}

async function cmdSync(m, flags) {
  log('sync start');
  const touched = new Map();
  // Relink chapters whose stored session failed but a newer local session for the
  // same URL exists (ingest retries create a new session ID).
  for (const ch of m.chapters) {
    if (ch.status === 'finalized' && ch.finalizedAt) continue;
    const best = findBestLocalSession(ch);
    const curRank = STATUS_RANK[ch.status] ?? 0;
    if (best && best.id !== ch.sessionId && best.rank >= curRank) {
      log(`relink Ch ${ch.label}: ${ch.sessionId || '-'} (${ch.status}) -> ${best.id} (${best.status})`);
      ch.sessionId = best.id;
      ch.status = best.status;
      ch.error = null;
      ch.progress = '';
    }
  }
  for (const ch of m.chapters) {
    if (!ch.sessionId) continue;
    if (ch.status === 'finalized' && fs.existsSync(path.join(chapterDir(ch), 'project.json')) && !flags.full) continue;
    await refreshChapter(ch, m);
    touched.set(ch.idPrefix, { ...ch });
  }
  // Make sure every finalized chapter has its artifacts even if status was cached.
  for (const ch of m.chapters.filter((c) => c.status === 'finalized' && c.sessionId)) {
    if (!fs.existsSync(path.join(chapterDir(ch), 'project.json'))) {
      await refreshChapter(ch, m);
      touched.set(ch.idPrefix, { ...ch });
    }
  }
  const merged = updateManifest((fresh) => {
    for (const [k, t] of touched) {
      const f = fresh.chapters.find((c) => c.idPrefix === k);
      if (!f) continue;
      mergeChapterState(f, t);
    }
    fresh.lastSyncAt = Date.now();
    return fresh;
  });
  const combined = await rebuildCombined(merged);
  writeState(merged);
  console.log(JSON.stringify({ ok: combined ? !!combined.ok : false, counts: countByStatus(merged), combined: combined || null, state: path.relative(ROOT, STATE_FILE) }));
  if (combined && combined.ok === false) process.exitCode = 1;
}

async function main() {
  const { positional, flags } = parseArgv(process.argv.slice(2));
  const cmd = positional[0] || 'status';
  fs.mkdirSync(SERIES_DIR, { recursive: true });
  const m = loadManifest();
  switch (cmd) {
    case 'status':
      return cmdStatus(m, flags);
    case 'ingest':
      if (!positional[1]) throw new Error('Usage: recap-series.mjs ingest <label> [--wait]');
      return cmdIngest(m, positional[1], flags);
    case 'ingest-pending':
      return cmdIngestPending(m, flags);
    case 'sync':
      return cmdSync(m, flags);
    case 'rebuild': {
      const fresh = updateManifest((mm) => mm);
      const combined = await rebuildCombined(fresh);
      writeState(fresh);
      console.log(JSON.stringify(combined || { ok: false }));
      if (combined && combined.ok === false) process.exitCode = 1;
      return;
    }
    case 'verify': {
      const ok = cmdVerify();
      if (!ok) process.exitCode = 1;
      return;
    }
    default:
      throw new Error(`Unknown command "${cmd}"`);
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exitCode = 1;
});
