/**
 * Persistent batch assets (cleaned speech-bubble panels + generated narration
 * clips) and the scene-level completion marker shared by the resumable batch
 * actions in Step 4.
 *
 * Big payloads (base64 images / audio) are uploaded to the local server under
 * `scratch/batch_assets/<projectId>/<panel|audio>/` and referenced from the
 * project by URL. Keeping the bytes out of the project means:
 *   - IndexedDB / localStorage / the disk snapshot stay small and fast;
 *   - a refresh (or even a wiped browser origin) reloads the same URLs, so a
 *     batch resumes from the last completed panel instead of restarting;
 *   - video playback + export can fetch the audio like any other URL.
 */

import type { RecapScene } from '../types/recap';

/**
 * Version of the batch bubble-clean pass. Scenes carrying this value have
 * already been processed (even if no bubble needed a visible change) and are
 * skipped when the batch is run again. Bump it to force a full re-clean.
 */
export const BUBBLE_BATCH_VERSION = 'bubble-batch-v1';

export type BatchAssetKind = 'panel' | 'audio';

export function isBubbleBatchDone(scene: Pick<RecapScene, 'bubbleBatchVersion'> | null | undefined): boolean {
  return scene?.bubbleBatchVersion === BUBBLE_BATCH_VERSION;
}

function isBase64DataUri(value: unknown): value is string {
  return typeof value === 'string' && /^data:[^,]+;base64,/i.test(value);
}

/**
 * Upload a base64 data URI produced in the browser (cleaned panel canvas or
 * TTS clip) to the server and return a cache-busted URL to store in the scene.
 * Anything that is already a URL is returned unchanged, so the helper is safe
 * to call on every path (e.g. a scene that needed no visible cleaning).
 */
export async function persistBatchAsset(
  projectId: string,
  kind: BatchAssetKind,
  sceneId: string,
  dataUri: string | undefined | null
): Promise<string> {
  if (typeof dataUri !== 'string' || !dataUri) {
    throw new Error(`No ${kind} data to persist for scene "${sceneId}".`);
  }
  if (!isBase64DataUri(dataUri)) return dataUri;

  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch('/api/batch-assets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, kind, sceneId, dataUri })
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({} as { error?: string }));
        throw new Error(detail?.error || `HTTP ${res.status}`);
      }
      const data = (await res.json()) as { url?: string };
      if (!data?.url) throw new Error('Server returned no asset URL');
      return data.url;
    } catch (err) {
      lastError = err;
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 350));
    }
  }
  throw new Error(
    `Could not save ${kind} for scene "${sceneId}": ${lastError instanceof Error ? lastError.message : String(lastError)}`
  );
}
