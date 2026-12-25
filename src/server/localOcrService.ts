import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';

export interface LocalOCRRow {
  y: number;
  x: number;
  h?: number;
  text: string;
  conf: number;
}

export interface LocalOCRResult {
  index: number;
  text: string;
  lines: string[];
  avgConfidence?: number;
  /** Box positions, present when the engine returned them (page mapping). */
  rows?: LocalOCRRow[];
  width?: number;
  height?: number;
}

export interface LocalOCRPageResult {
  rows: LocalOCRRow[];
  width?: number;
  height?: number;
  text?: string;
  avgConfidence?: number;
  error?: string;
}

const OCR_PORT = 5055;
const OCR_SERVER_URL = `http://127.0.0.1:${OCR_PORT}`;
let ocrServerProcess: any = null;

/**
 * Ensures the persistent EasyOCR HTTP server is running on port 5055.
 */
async function ensureOcrServerRunning(scriptPath: string): Promise<boolean> {
  try {
    const res = await fetch(`${OCR_SERVER_URL}/health`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) return true;
  } catch {}

  if (ocrServerProcess) {
    try { ocrServerProcess.kill(); } catch {}
  }

  console.log(`[Local OCR] Launching persistent EasyOCR microservice on port ${OCR_PORT}...`);
  ocrServerProcess = spawn('python', [scriptPath, '--serve', String(OCR_PORT)], {
    stdio: 'ignore',
    detached: true
  });
  ocrServerProcess.unref();

  // Wait up to 45 seconds for PyTorch and EasyOCR models to finish loading on CPU
  for (let i = 0; i < 90; i++) {
    await new Promise(r => setTimeout(r, 500));
    try {
      const res = await fetch(`${OCR_SERVER_URL}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        console.log(`[Local OCR] EasyOCR microservice is alive and ready on port ${OCR_PORT}!`);
        return true;
      }
    } catch {}
  }

  console.warn(`[Local OCR] EasyOCR server did not start within 45s, will use temp-file CLI fallback`);
  return false;
}

/**
 * Executes local EasyOCR on an array of panels (base64 data URIs or file paths).
 * Uses chunked micro-batches of 8 panels to prevent HTTP request timeouts.
 */
export async function runBatchLocalOCR(
  panels: Array<{ index: number; imageUrl: string; originalImageUrl?: string }>
): Promise<Map<number, string>> {
  const textMap = new Map<number, string>();
  if (!panels || panels.length === 0) return textMap;

  const scriptPath = path.resolve(process.cwd(), 'scripts', 'ocr_service.py');
  if (!fs.existsSync(scriptPath)) {
    console.warn('[Local OCR] ocr_service.py not found at:', scriptPath);
    return textMap;
  }

  const validPanels = panels.filter(p => p.imageUrl || p.originalImageUrl);
  if (validPanels.length === 0) return textMap;

  console.log(`[Local OCR] Running EasyOCR for ${validPanels.length} panels in micro-batches...`);

  // Ensure microservice is alive
  const isServerReady = await ensureOcrServerRunning(scriptPath);

  // One panel per request. A full-height webtoon page (800x12000) is read in
  // ~8 horizontal bands and needs ~45-60s on CPU; batching four of those blew
  // past the old 90s request timeout, the chunk was aborted, and the caller
  // silently got an empty transcript for most of the chapter.
  const OCR_CHUNK_SIZE = 1;
  for (let c = 0; c < validPanels.length; c += OCR_CHUNK_SIZE) {
    const chunk = validPanels.slice(c, c + OCR_CHUNK_SIZE);
    let chunkExtracted = false;

    // 1. Try warm HTTP microservice first
    if (isServerReady) {
      try {
        const payload = {
          panels: chunk.map(p => ({
            index: p.index,
            imageUrl: p.imageUrl || p.originalImageUrl
          }))
        };

        const res = await fetch(OCR_SERVER_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          // One tall page can take ~60-90s to band-read on a laptop CPU.
          // The timeout must be per-panel, not per-batch.
          signal: AbortSignal.timeout(240000)
        });

        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.results)) {
            for (const item of data.results) {
              if (item.text && item.text.trim()) {
                textMap.set(item.index, item.text.trim());
              }
            }
            chunkExtracted = true;
          }
        }
      } catch (httpErr) {
        console.warn(`[Local OCR] Microservice error on chunk ${c}-${c + chunk.length}, falling back:`, httpErr);
      }
    }

    // 2. Fallback to temp-file CLI if HTTP failed for this chunk
    if (!chunkExtracted) {
      try {
        const chunkResults = await executePythonOcrViaTempFile(scriptPath, chunk);
        for (const res of chunkResults) {
          if (res.text && res.text.trim()) {
            textMap.set(res.index, res.text.trim());
          }
        }
      } catch (cliErr) {
        console.warn(`[Local OCR] Temp-file CLI error on chunk:`, cliErr);
      }
    }
  }

  console.log(`[Local OCR] Successfully extracted text from ${textMap.size}/${validPanels.length} panels.`);
  return textMap;
}

/**
 * OCRs one full source page and returns every detected box with its position.
 * Used by the page-text-map endpoint; the existing crop OCR path is unchanged.
 */
export async function runPageLocalOCR(pageUrl: string): Promise<LocalOCRPageResult> {
  if (!pageUrl) return { rows: [], error: 'pageUrl is required' };

  const scriptPath = path.resolve(process.cwd(), 'scripts', 'ocr_service.py');
  if (!fs.existsSync(scriptPath)) {
    return { rows: [], error: 'ocr_service.py not found' };
  }

  const isServerReady = await ensureOcrServerRunning(scriptPath);

  if (isServerReady) {
    try {
      const res = await fetch(OCR_SERVER_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ panels: [{ index: 0, imageUrl: pageUrl }] }),
        // A 800x15000 webtoon page is read in ~9 bands; leave headroom for a
        // cold EasyOCR model and a slow laptop CPU.
        signal: AbortSignal.timeout(300000)
      });
      if (res.ok) {
        const data = await res.json();
        const item = Array.isArray(data?.results) ? data.results[0] : null;
        // A warm server started before this change has no `rows`; fall through
        // to the CLI so page mapping never silently loses box positions.
        if (item && Array.isArray(item.rows)) {
          return {
            rows: item.rows,
            width: item.width,
            height: item.height,
            text: item.text,
            avgConfidence: item.avgConfidence,
            error: item.error
          };
        }
      }
    } catch (httpErr) {
      console.warn('[Local OCR] Page OCR microservice error, falling back:', httpErr);
    }
  }

  try {
    const results = await executePythonOcrViaTempFile(scriptPath, [{ index: 0, imageUrl: pageUrl }]);
    const item = results[0];
    if (item) {
      return {
        rows: Array.isArray(item.rows) ? item.rows : [],
        width: item.width,
        height: item.height,
        text: item.text,
        avgConfidence: item.avgConfidence,
        error: (item as any).error
      };
    }
  } catch (cliErr) {
    console.warn('[Local OCR] Page OCR temp-file CLI error:', cliErr);
    return { rows: [], error: String(cliErr) };
  }

  return { rows: [], error: 'OCR returned no result' };
}

/**
 * File-based CLI execution (avoids Windows 64KB stdin buffer deadlock when piping large base64 JSON).
 */
function executePythonOcrViaTempFile(scriptPath: string, chunk: any[]): Promise<LocalOCRResult[]> {
  return new Promise((resolve) => {
    const scratchDir = path.resolve(process.cwd(), '.temp_ocr');
    if (!fs.existsSync(scratchDir)) {
      try { fs.mkdirSync(scratchDir, { recursive: true }); } catch {}
    }

    const tempFile = path.resolve(scratchDir, `ocr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.json`);
    
    try {
      fs.writeFileSync(tempFile, JSON.stringify({
        panels: chunk.map(p => ({
          index: p.index,
          imageUrl: p.imageUrl || p.originalImageUrl
        }))
      }), 'utf-8');
    } catch (writeErr) {
      console.warn('[Local OCR] Failed to write temp OCR file:', writeErr);
      resolve([]);
      return;
    }

    const python = spawn('python', [scriptPath, tempFile], {
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';

    python.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    python.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    python.on('close', (code) => {
      try { fs.unlinkSync(tempFile); } catch {}

      if (code !== 0) {
        console.warn(`[Local OCR] Python CLI exited with code ${code}. Stderr: ${stderr.slice(0, 200)}`);
      }

      try {
        const jsonMatch = stdout.match(/\{[\s\S]*"results"[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          resolve(parsed.results || []);
          return;
        }
      } catch (parseErr) {
        console.warn('[Local OCR] JSON parse error in temp-file CLI:', parseErr);
      }

      resolve([]);
    });

    // Timeout per panel: a tall banded page can legitimately need 90s+.
    setTimeout(() => {
      try { python.kill(); } catch {}
      try { fs.unlinkSync(tempFile); } catch {}
      resolve([]);
    }, 240000);
  });
}
