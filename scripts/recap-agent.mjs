#!/usr/bin/env node
/**
 * Recap Studio — Agent Mode CLI.
 *
 * Token-frugal helper for external coding agents (OpenCode / Codex /
 * Antigravity) and for humans driving Agent Mode from a terminal. Every
 * command prints compact JSON (except `prompt` / `brief`, which print
 * Markdown). Files stay on disk / on the server; the CLI never dumps the
 * whole session unless you ask it to.
 *
 *   node scripts/recap-agent.mjs <command> [args] [options]
 *
 * Base URL:     RECAP_STUDIO_URL     (default http://localhost:5174)
 * Session:      --session <id>       or env RECAP_AGENT_SESSION
 *
 * Commands:
 *   ingest <url> [--wait]                          start a session from a manga chapter URL
 *   ingest-files <paths...> [--wait]               start a session from images / zip / cbz
 *   list                                           recent sessions
 *   status [--wait] [--poll-ms N] [--timeout-s N]  session state; --wait polls until ready/failed
 *   prompt                                         full agent instructions (Markdown)
 *   brief                                          brief.md (story-bible starter, Markdown)
 *   sheets                                         contact-sheet index (JSON)
 *   draft [--sheet N]                              compact cell/OCR rows (default: all sheets)
 *   scenes [--sheet N]                             full scene metadata (filtered by sheet)
 *   save-decisions <file>                          validate + save decisions.json
 *   submit <file> [--merge]                        submit script JSONL (or batch merge)
 *   validate                                       grouped validation report
 *   finalize                                       repair + cap + build project.json
 *   reopen                                         unlock a finalized session (keeps panels/sheets) to fix the script
 *   project [--out <file>]                         fetch finalized project (print or save)
 *   delete                                         delete the session directory
 *   help
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE_URL = (process.env.RECAP_STUDIO_URL || 'http://localhost:5174').replace(/\/$/, '');

function parseArgv(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const compact = (value) => JSON.stringify(value);

class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function failFromResponse(json, fallback) {
  const parts = [];
  if (json && typeof json === 'object') {
    if (json.error) parts.push(String(json.error));
    if (json.message) parts.push(String(json.message));
    if (Array.isArray(json.details) && json.details.length) parts.push(`details: ${json.details.join(' | ')}`);
    if (json.detailCount && json.detailCount > (json.details?.length || 0)) {
      parts.push(`(+${json.detailCount - json.details.length} more)`);
    }
  }
  throw new CliError(parts.length ? parts.join(' — ') : fallback || 'Request failed');
}

async function api(pathname, options = {}) {
  const { method = 'GET', body, raw = false } = options;
  const headers = {};
  let payload;
  if (body !== undefined) {
    if (typeof body === 'string') {
      payload = body;
      headers['Content-Type'] = options.contentType || 'text/plain; charset=utf-8';
    } else {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
    }
  }
  let res;
  try {
    res = await fetch(`${BASE_URL}${pathname}`, { method, headers, body: payload });
  } catch (err) {
    throw new CliError(
      `Cannot reach Recap Studio at ${BASE_URL} (${err?.message || err}). Is the dev server running?`,
      2
    );
  }
  const text = await res.text();
  if (raw) {
    if (!res.ok) {
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {}
      failFromResponse(parsed, `HTTP ${res.status}`);
    }
    return { res, text };
  }
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) failFromResponse(json, `HTTP ${res.status}`);
  return { res, json };
}

function resolveSession(flags) {
  const id = flags.session || process.env.RECAP_AGENT_SESSION;
  if (!id || id === true) {
    throw new CliError(
      'No session specified. Pass --session <id> or set RECAP_AGENT_SESSION (see: recap-agent list).',
      2
    );
  }
  return String(id);
}

function normalizeSheetId(value) {
  if (value === undefined || value === null || value === true || value === '') return null;
  const text = String(value).trim().toLowerCase();
  const match = text.match(/^(\d+)$/);
  if (match) return `sheet-${match[1].padStart(2, '0')}`;
  if (/^sheet-\d+$/.test(text)) return `sheet-${text.split('-')[1].padStart(2, '0')}`;
  return text;
}

function sessionSummary(session) {
  if (!session) return session;
  const summary = {
    id: session.id,
    status: session.status,
    source: session.source,
    counts: session.counts,
    validation: session.validation || null
  };
  if (session.status === 'preparing') {
    const p = session.progress || {};
    summary.progress = `${p.phase || '?'} ${p.current ?? 0}/${p.total ?? 0}: ${p.message || ''}`.trim();
  }
  if (session.error) summary.error = session.error;
  if (session.finalizedAt) summary.finalizedAt = session.finalizedAt;
  return summary;
}

async function waitForSession(id, flags) {
  const pollMs = Math.max(200, Number(flags['poll-ms']) || 1500);
  const timeoutMs = (Number(flags['timeout-s']) || 45 * 60) * 1000;
  const started = Date.now();
  let lastLine = '';
  for (;;) {
    const { json } = await api(`/api/agent/sessions/${encodeURIComponent(id)}`);
    const session = json.session;
    if (!session) throw new CliError(`Session ${id} not found.`);
    if (session.status !== 'preparing') {
      if (lastLine && process.stderr.isTTY) process.stderr.write('\n');
      return session;
    }
    const p = session.progress || {};
    const line = `[${p.phase || 'preparing'}] ${p.current ?? 0}/${p.total ?? 0} ${p.message || ''}`;
    if (process.stderr.isTTY) {
      process.stderr.write(`\r${line.slice(0, 140).padEnd(140)}`);
    } else if (line !== lastLine) {
      process.stderr.write(`${line}\n`);
    }
    lastLine = line;
    if (Date.now() - started > timeoutMs) {
      throw new CliError(`Timed out waiting for session ${id}; check "status --session ${id}".`);
    }
    await sleep(pollMs);
  }
}

function mimeForFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.avif') return 'image/avif';
  if (ext === '.zip' || ext === '.cbz') return 'application/zip';
  return 'image/jpeg';
}

function printHelp() {
  const file = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'recap-agent.mjs');
  const text = fs.readFileSync(file, 'utf-8');
  const match = text.match(/\/\*\*([\s\S]*?)\*\//);
  if (match) {
    console.log(match[1].replace(/^\s*\* ?/gm, '').trim());
  } else {
    console.log('Usage: node scripts/recap-agent.mjs <command> [--session <id>]');
  }
}

async function main() {
  const { positional, flags } = parseArgv(process.argv.slice(2));
  const command = positional[0];
  if (!command || command === 'help' || flags.help) {
    printHelp();
    return 0;
  }

  switch (command) {
    case 'ingest': {
      const url = positional[1];
      if (!url) throw new CliError('Usage: recap-agent ingest <url> [--wait]', 2);
      const body = { sourceType: 'url', url };
      if (typeof flags.title === 'string') body.seriesTitle = flags.title;
      if (typeof flags.chapter === 'string') body.chapterTitle = flags.chapter;
      const { json } = await api('/api/agent/sessions', { method: 'POST', body });
      let session = json.session;
      if (flags.wait) session = await waitForSession(session.id, flags);
      console.log(compact(sessionSummary(session)));
      console.log('');
      if (flags.wait) {
        console.log(`Next: node scripts/recap-agent.mjs prompt --session ${session.id}`);
      } else {
        console.log(`Next: node scripts/recap-agent.mjs status --wait --session ${session.id}  (then: prompt)`);
      }
      return session.status === 'failed' ? 1 : 0;
    }

    case 'ingest-files': {
      const paths = positional.slice(1);
      if (paths.length === 0) throw new CliError('Usage: recap-agent ingest-files <image|zip|cbz>... [--wait]', 2);
      const files = [];
      for (const filePath of paths) {
        const abs = path.resolve(filePath);
        if (!fs.existsSync(abs)) throw new CliError(`File not found: ${filePath}`, 2);
        const stat = fs.statSync(abs);
        if (stat.isDirectory()) throw new CliError(`Not a file: ${filePath}`, 2);
        const base64 = fs.readFileSync(abs).toString('base64');
        files.push({ name: path.basename(abs), dataUrl: `data:${mimeForFile(abs)};base64,${base64}` });
      }
      const body = { sourceType: 'files', files };
      if (typeof flags.title === 'string') body.seriesTitle = flags.title;
      if (typeof flags.chapter === 'string') body.chapterTitle = flags.chapter;
      const { json } = await api('/api/agent/sessions', { method: 'POST', body });
      let session = json.session;
      if (flags.wait) session = await waitForSession(session.id, flags);
      console.log(compact(sessionSummary(session)));
      console.log('');
      if (flags.wait) {
        console.log(`Next: node scripts/recap-agent.mjs prompt --session ${session.id}`);
      } else {
        console.log(`Next: node scripts/recap-agent.mjs status --wait --session ${session.id}  (then: prompt)`);
      }
      return session.status === 'failed' ? 1 : 0;
    }

    case 'list': {
      const { json } = await api('/api/agent/sessions');
      const rows = (json.sessions || []).map((s) => ({
        id: s.id,
        status: s.status,
        source: `${s.source?.seriesTitle || '?'} ${s.source?.kind === 'url' ? '(url)' : '(files)'}`,
        counts: s.counts ? `${s.counts.kept}/${s.counts.scenes} scenes, ${s.counts.sheets} sheets` : '',
        validation: s.validation ? (s.validation.ok ? 'ok' : `${s.validation.errorCount} errors`) : '',
        createdAt: s.createdAt
      }));
      console.log(compact({ sessions: rows }));
      return 0;
    }

    case 'status': {
      const id = resolveSession(flags);
      let session;
      if (flags.wait) {
        session = await waitForSession(id, flags);
      } else {
        const { json } = await api(`/api/agent/sessions/${encodeURIComponent(id)}`);
        session = json.session;
      }
      console.log(compact(sessionSummary(session)));
      if (!flags.wait && session?.status === 'preparing') {
        console.error(`Preparing… run "status --wait --session ${id}" to wait for completion.`);
      }
      return session?.status === 'failed' ? 1 : 0;
    }

    case 'prompt': {
      const id = resolveSession(flags);
      const { text } = await api(`/api/agent/sessions/${encodeURIComponent(id)}/prompt`, { raw: true });
      process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
      return 0;
    }

    case 'brief': {
      const id = resolveSession(flags);
      const { text } = await api(`/api/agent/sessions/${encodeURIComponent(id)}/files/brief.md`, { raw: true });
      process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
      return 0;
    }

    case 'sheets': {
      const id = resolveSession(flags);
      const { json } = await api(`/api/agent/sessions/${encodeURIComponent(id)}/sheets`);
      const out = {
        layout: json.layout,
        sheets: (json.sheets || []).map((s) => ({
          sheetId: s.sheetId,
          file: s.file,
          cellCount: s.cellCount,
          scenes: s.cells.map((c) => c.sceneId),
          ...(typeof s.minScale === 'number' ? { minScale: s.minScale } : {})
        }))
      };
      console.log(compact(out));
      return 0;
    }

    case 'draft': {
      const id = resolveSession(flags);
      const wantSheet = normalizeSheetId(flags.sheet);
      const { text } = await api(`/api/agent/sessions/${encodeURIComponent(id)}/files/draft.jsonl`, { raw: true });
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      if (wantSheet) {
        const found = lines.find((line) => {
          try {
            return JSON.parse(line).sheetId === wantSheet;
          } catch {
            return false;
          }
        });
        if (!found) throw new CliError(`Sheet ${wantSheet} not found (available: ${lines.length} sheets).`);
        console.log(found);
      } else {
        console.log(lines.join('\n'));
      }
      return 0;
    }

    case 'scenes': {
      const id = resolveSession(flags);
      const wantSheet = normalizeSheetId(flags.sheet);
      const { text } = await api(`/api/agent/sessions/${encodeURIComponent(id)}/files/scenes.jsonl`, { raw: true });
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      if (!wantSheet) {
        console.log(lines.join('\n'));
        return 0;
      }
      const selected = lines.filter((line) => {
        try {
          return JSON.parse(line).sheetId === wantSheet;
        } catch {
          return false;
        }
      });
      if (selected.length === 0) throw new CliError(`No scenes found for ${wantSheet}.`);
      console.log(selected.join('\n'));
      return 0;
    }

    case 'save-decisions': {
      const id = resolveSession(flags);
      const filePath = positional[1];
      if (!filePath) throw new CliError('Usage: recap-agent save-decisions <decisions.json> [--session <id>]', 2);
      let raw;
      try {
        raw = fs.readFileSync(path.resolve(filePath), 'utf-8').replace(/^\uFEFF/, '');
      } catch (err) {
        throw new CliError(`Could not read ${filePath}: ${err?.message || err}`, 2);
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new CliError(`Invalid JSON in ${filePath}: ${err?.message || err}`, 2);
      }
      const { json } = await api(`/api/agent/sessions/${encodeURIComponent(id)}/decisions`, {
        method: 'PUT',
        body: parsed
      });
      if (flags.full) console.log(JSON.stringify(json, null, 2));
      else console.log(compact(json));
      return 0;
    }

    case 'submit': {
      const id = resolveSession(flags);
      const filePath = positional[1];
      if (!filePath) throw new CliError('Usage: recap-agent submit <script.jsonl> [--merge] [--session <id>]', 2);
      let text;
      try {
        text = fs.readFileSync(path.resolve(filePath), 'utf-8').replace(/^\uFEFF/, '');
      } catch (err) {
        throw new CliError(`Could not read ${filePath}: ${err?.message || err}`, 2);
      }
      const query = flags.merge ? '?merge=1' : '';
      const { json } = await api(`/api/agent/sessions/${encodeURIComponent(id)}/script${query}`, {
        method: 'PUT',
        body: text,
        contentType: 'application/x-ndjson; charset=utf-8'
      });
      if (flags.full) console.log(JSON.stringify(json, null, 2));
      else console.log(compact(json));
      return json.validation && json.validation.ok === false ? 1 : 0;
    }

    case 'validate': {
      const id = resolveSession(flags);
      const { json } = await api(`/api/agent/sessions/${encodeURIComponent(id)}/validate`, { method: 'POST', body: {} });
      const out = {
        ok: json.ok,
        errorCount: json.errorCount,
        warningCount: json.warningCount,
        stats: json.stats
      };
      if (json.errors && json.errors.length) out.errors = json.errors;
      if (json.warnings && json.warnings.length) out.warnings = json.warnings;
      if (flags.full) console.log(JSON.stringify(json, null, 2));
      else console.log(compact(out));
      return json.ok ? 0 : 1;
    }

    case 'finalize': {
      const id = resolveSession(flags);
      const { json } = await api(`/api/agent/sessions/${encodeURIComponent(id)}/finalize`, {
        method: 'POST',
        body: {}
      });
      console.log(compact(json));
      if (json.ok) {
        console.error(
          `Finalized. Load it in the Studio (Load in Studio button in Step 1) or: recap-agent project --session ${id} --out project.json`
        );
      }
      return json.ok ? 0 : 1;
    }

    case 'reopen': {
      const id = resolveSession(flags);
      const { json } = await api(`/api/agent/sessions/${encodeURIComponent(id)}/reopen`, {
        method: 'POST',
        body: {}
      });
      console.log(compact(json));
      return json.ok ? 0 : 1;
    }

    case 'project': {
      const id = resolveSession(flags);
      const { json } = await api(`/api/agent/sessions/${encodeURIComponent(id)}/project`);
      if (typeof flags.out === 'string') {
        const outPath = path.resolve(flags.out);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, JSON.stringify(json), 'utf-8');
        console.log(
          compact({
            saved: outPath,
            scenes: json.scenes?.length || 0,
            seriesTitle: json.seriesTitle,
            chapterTitle: json.chapterTitle
          })
        );
      } else {
        console.log(JSON.stringify(json));
      }
      return 0;
    }

    case 'delete': {
      const id = resolveSession(flags);
      const { json } = await api(`/api/agent/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
      console.log(compact(json));
      return 0;
    }

    default:
      throw new CliError(`Unknown command "${command}". Run: recap-agent help`, 2);
  }
}

main()
  .then((code) => {
    process.exitCode = code || 0;
  })
  .catch((err) => {
    const message = err instanceof CliError ? err.message : String(err?.stack || err);
    console.error(message);
    process.exitCode = err instanceof CliError ? err.exitCode : 1;
  });
