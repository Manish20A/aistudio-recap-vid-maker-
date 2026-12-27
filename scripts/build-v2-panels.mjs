import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = process.cwd();
const V2 = path.join(ROOT, 'series', 'a-princess-is-raised-after-death-v2');
const CHAPTERS = path.join(V2, 'chapters');
const STRIPS = path.join(ROOT, 'scratch', 'v2_strips');
const SESSIONS = path.join(ROOT, 'scratch', 'agent_sessions');
fs.mkdirSync(STRIPS, { recursive: true });
fs.mkdirSync(SESSIONS, { recursive: true });

const dirs = fs.readdirSync(CHAPTERS).filter((d) => /^ch\d+$/.test(d)).sort();
const chapters = [];
const urlToLocal = new Map();
const tasks = [];

for (const d of dirs) {
  const proj = JSON.parse(fs.readFileSync(path.join(CHAPTERS, d, 'project.json'), 'utf-8'));
  const sessions = new Set();
  for (const s of proj.scenes || []) {
    const m = /\/sessions\/([^/]+)\//.exec(s.imageUrl || '');
    if (m) sessions.add(m[1]);
    const pages = (s.sourcePageUrls && s.sourcePageUrls.length ? s.sourcePageUrls : [s.fullStripSourceUrl]).map((u) => {
      if (!urlToLocal.has(u)) {
        const ext = /\.png(\?|$)/i.test(u) ? '.png' : /\.webp(\?|$)/i.test(u) ? '.webp' : '.jpg';
        const hash = crypto.createHash('sha1').update(u).digest('hex').slice(0, 16);
        urlToLocal.set(u, path.join(STRIPS, hash + ext));
      }
      return urlToLocal.get(u);
    });
    const outRel = `scratch/agent_sessions/${m[1]}/panels/${s.panelId}.jpg`;
    tasks.push({
      chapter: d,
      sceneId: s.id,
      pages,
      urls: s.sourcePageUrls && s.sourcePageUrls.length ? s.sourcePageUrls : [s.fullStripSourceUrl],
      offsets: s.sourcePageOffsets || [0],
      sliceTop: s.sliceTop,
      sliceBottom: s.sliceBottom,
      width: s.width,
      height: s.height,
      out: outRel
    });
  }
  const sid = [...sessions][0];
  if (!sid) throw new Error(`No session id in ${d}`);
  // minimal session so /api/agent/sessions/:id/panels/:file serves the cache
  const seenFile = path.join(SESSIONS, sid, 'session.json');
  if (!fs.existsSync(seenFile)) {
    fs.mkdirSync(path.join(SESSIONS, sid, 'panels'), { recursive: true });
    fs.writeFileSync(
      seenFile,
      JSON.stringify(
        {
          id: sid,
          status: 'finalized',
          source: { url: '', title: 'A Princess Is Raised After Death', chapter: d },
          counts: { scenes: (proj.scenes || []).length, kept: (proj.scenes || []).length, narrated: (proj.scenes || []).length },
          importedFromV2: true,
          updatedAt: Date.now()
        },
        null,
        2
      ),
      'utf-8'
    );
  }
  chapters.push({ dir: d, sessionId: sid, scenes: (proj.scenes || []).length });
}

fs.writeFileSync(path.join(ROOT, 'scratch', 'v2_panel_tasks.json'), JSON.stringify(tasks, null, 1), 'utf-8');
fs.writeFileSync(path.join(ROOT, 'scratch', 'v2_url_map.json'), JSON.stringify([...urlToLocal.entries()], null, 1), 'utf-8');
console.log('chapters', chapters.length, 'tasks', tasks.length, 'unique urls', urlToLocal.size);

// ---- download strips ----
const todo = [...urlToLocal.entries()].filter(([, local]) => !fs.existsSync(local) || fs.statSync(local).size < 5000);
console.log('to download', todo.length, 'cached', urlToLocal.size - todo.length);
let next = 0;
let done = 0;
let failed = [];
const CONC = Number(process.env.CONC || 8);
async function worker() {
  while (true) {
    const i = next++;
    if (i >= todo.length) return;
    const [url, local] = todo[i];
    let ok = false;
    let lastErr = '';
    for (let attempt = 1; attempt <= 4 && !ok; attempt++) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 45000);
        const res = await fetch(url, {
          signal: ctrl.signal,
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) RecapStudio/2.0', Referer: 'https://roliascan.com/' }
        });
        clearTimeout(timer);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 1000) throw new Error('too small ' + buf.length);
        fs.writeFileSync(local + '.tmp', buf);
        fs.renameSync(local + '.tmp', local);
        ok = true;
      } catch (err) {
        lastErr = err?.message || String(err);
        await new Promise((r) => setTimeout(r, 600 * attempt));
      }
    }
    done++;
    if (!ok) failed.push({ url, err: lastErr });
    if (done % 25 === 0 || done === todo.length) console.log(`downloaded ${done}/${todo.length} failed=${failed.length}`);
  }
}
await Promise.all(Array.from({ length: CONC }, () => worker()));
if (failed.length) {
  fs.writeFileSync(path.join(ROOT, 'scratch', 'v2_download_failed.json'), JSON.stringify(failed, null, 1), 'utf-8');
  console.log('FAILED', failed.length, failed.slice(0, 5));
  process.exitCode = 1;
} else {
  console.log('all strips downloaded');
}
