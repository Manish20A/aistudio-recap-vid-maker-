import fs from 'node:fs';
import path from 'node:path';

const BASE = 'D:\\manga-video-recap-studio';
const STRIP_DIR = path.join(BASE, 'strips');
fs.mkdirSync(STRIP_DIR, { recursive: true });

async function main() {
  const s = await fetch('http://localhost:5174/api/scrape', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://roliascan.com/read/my-brother-is-a-mad-dog/ch1-277966/' })
  });
  const j = await s.json();
  const urls: string[] = j.imageUrls || [];
  console.log(`strips: ${urls.length}`);

  const files: string[] = [];
  for (let i = 0; i < urls.length; i++) {
    const u = urls[i];
    const fullUrl = u.startsWith('http') ? u : `http://localhost:5174${u}`;
    const r = await fetch(fullUrl);
    if (!r.ok) { console.log(`strip ${i} FAIL ${r.status}`); continue; }
    const buf = Buffer.from(await r.arrayBuffer());
    const ext = u.includes('.webp') ? 'webp' : u.includes('.png') ? 'png' : 'jpg';
    const name = `strip-${String(i + 1).padStart(3, '0')}.${ext}`;
    fs.writeFileSync(path.join(STRIP_DIR, name), buf);
    files.push(name);
    console.log(`  ${name} ${buf.length} bytes`);
  }
  console.log(`saved ${files.length} strips`);
}
main().catch((e) => { console.error(e); process.exit(1); });