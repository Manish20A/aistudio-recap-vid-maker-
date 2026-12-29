export const DEFAULT_LOCAL_TTS_URL = process.env.LOCAL_TTS_URL || 'http://localhost:8880/v1/audio/speech';

import { toSpokenText } from '../utils/pronunciation.js';

export interface TTSWordTiming {
  word: string;
  start: number; // seconds
  end: number;   // seconds
}

export interface TTSResult {
  audioDataUri: string;
  duration: number; // in seconds
  wordTimings: TTSWordTiming[];
  voiceUsed: string;
}

// Enhanced scene type detection with priority keywords
function detectSceneTypeAdvanced(narration: string): 'dramatic' | 'emotional' | 'suspense' | 'comedy' | 'action' | 'intense' | 'reveal' | 'quiet' | 'normal' {
  const text = narration.toLowerCase();

  // Action scenes - most specific first
  if (/\b(fight|attack|strike|slash|punch|blast|explosion|chase|duel|clash|weapon|blade|combat)\b/.test(text)) {
    return 'action';
  }

  // Emotional scenes
  if (/\b(sad|tears|cry|heartbreaking|grief|love|goodbye|farewell|emotional|feeling|regret)\b/.test(text)) {
    return 'emotional';
  }

  // Suspense/Reveal scenes
  if (/\b(shock|surprised|realize|truth|secret|hidden|reveal|mystery|wait|unexpected)\b/.test(text)) {
    return 'suspense';
  }

  // Intense/Climax scenes
  if (/\b(intense|final|climax|peak|ultimate|desperate|critical|turning point|breaking point)\b/.test(text)) {
    return 'intense';
  }

  // Drama/Conflict
  if (/\b(conflict|struggle|battle|betrayal|confrontation|fight|resistance|rebellion)\b/.test(text)) {
    return 'dramatic';
  }

  // Comedy/Humor
  if (/\b(laugh|smile|joke|funny|ironically|unexpectedly|unexpected twist|comedic|humor)\b/.test(text)) {
    return 'comedy';
  }

  // Quiet/contemplative
  if (/\b(quiet|calm|peace|rest|sleep|dream|reflection|still|pause|moment of silence)\b/.test(text)) {
    return 'quiet';
  }

  return 'normal';
}

/**
 * Checks if local Kokoro-82M or Piper TTS server is running on http://localhost:8880
 */
export async function checkLocalTTSStatus(url = DEFAULT_LOCAL_TTS_URL): Promise<{
  online: boolean;
  url: string;
  engine?: string;
  error?: string;
}> {
  try {
    const baseUrl = url.replace(/\/v1\/audio\/speech\/?$/, '');
    const controller = new AbortController();
    // Generous enough that a busy host does not make a live server look offline
    // (a false "offline" used to hard-stop an in-progress voice run).
    const timeoutId = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(baseUrl || url, { method: 'GET', signal: controller.signal });
    clearTimeout(timeoutId);
    return {
      online: res.ok || res.status < 500,
      url,
      engine: 'Cloned voice (Kokoro-82M + presets)'
    };
  } catch (err: any) {
    return {
      online: false,
      url,
      engine: 'Cloned voice (Kokoro-82M + presets)',
      error: err?.message || 'Server not reachable on ' + url
    };
  }
}

/**
 * Distribute word timings across the real audio duration.
 *
 * Kokoro does not emit word boundaries, so instead of spacing words evenly we
 * weight each word by its letter count plus a pause allowance after punctuation.
 * That tracks the actual speech much more closely than a flat division, and it
 * uses the duration the server measured from the rendered file.
 */
function estimateWordTimings(text: string, durationSec: number): TTSWordTiming[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (!words.length || !(durationSec > 0)) return [];

  const weights = words.map((w) => {
    const letters = w.replace(/[^\p{L}\p{N}]/gu, '').length || 1;
    const pause = /[.!?]$/.test(w) ? 3 : /[,;:—-]$/.test(w) ? 1.5 : 0;
    return letters + pause;
  });
  const total = weights.reduce((a, b) => a + b, 0);

  let cursor = 0;
  return words.map((word, i) => {
    const span = (weights[i] / total) * durationSec;
    const start = cursor;
    cursor += span;
    return {
      word,
      start: Number(start.toFixed(3)),
      end: Number(cursor.toFixed(3))
    };
  });
}

/**
 * Generates audio from the local cloned-voice server (OpenAI-compatible
 * /v1/audio/speech). The server runs Kokoro-82M with the enrolled clone voice and
 * applies the approved preset chain (noise remover -> voice enhancer -> movie
 * trailer voice), so `voice` is ignored: every request uses the cloned voice.
 */
async function generateLocalKokoroTTS(
  text: string,
  voice: string,
  speed = 1.0,
  endpoint = DEFAULT_LOCAL_TTS_URL
): Promise<TTSResult> {
  try {
    const controller = new AbortController();
    // Kokoro runs at roughly 2x realtime on CPU, and long narration lines can
    // take 20s+. The old 12s timeout aborted those mid-synthesis. The client
    // keeps up to 6 lines in flight, so a request may also sit in the server's
    // inference-lock queue behind a few others: budget 130s for queue + render.
    const timeoutId = setTimeout(() => controller.abort(), 130000);

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: 'kokoro-clone',
        input: text,
        voice: voice || 'cloned',
        speed: Math.max(0.7, Math.min(1.9, speed || 1.0)),
        response_format: 'mp3'
      })
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(
        `Cloned-voice server returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 180)}` : ''}`
      );
    }

    const arrayBuf = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    if (buffer.length < 500) {
      throw new Error('Cloned-voice server returned an empty audio payload.');
    }

    const mime = (response.headers.get('content-type') || 'audio/mpeg').split(';')[0].trim();
    const reportedDuration = Number(response.headers.get('x-audio-duration') || 0);
    const words = text.split(/\s+/).filter(Boolean);
    const duration = reportedDuration > 0
      ? reportedDuration
      : Math.max(2.0, Number((words.length / (2.6 * (speed || 1))).toFixed(2)));

    return {
      audioDataUri: `data:${mime};base64,${buffer.toString('base64')}`,
      duration: Number(duration.toFixed(2)),
      wordTimings: estimateWordTimings(text, duration),
      voiceUsed: 'Cloned voice (Kokoro-82M + trailer presets)'
    };
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error('Cloned-voice synthesis timed out after 130s.');
    }
    if (err?.message?.includes('fetch failed') || err?.code === 'ECONNREFUSED') {
      throw new Error('Cloned-voice server is not running on port 8880. Start it with "npm run tts:voice".');
    }
    throw err;
  }
}

/**
 * Per-scene prosody for the cloned voice.
 *
 * Only the rate survives: the narrator is a fixed clone, so picking a different
 * "voice" per mood is impossible. Keeping those voice names around is what let
 * Edge TTS stay silently wired into the render path.
 */
const SCENE_VOICE_CONFIG: Record<string, { rate: number }> = {
  // Intense/Combat scenes - faster, tighter pacing
  intense: { rate: 1.20 },
  action: { rate: 1.15 },

  // Emotional/Poignant scenes - a breath slower, never sluggish. The old 0.90
  // read as dead air between lines and padded every recap by a minute.
  emotional: { rate: 0.96 },

  // Suspense/Reveal scenes - building tension
  suspense: { rate: 0.95 },
  reveal: { rate: 0.95 },

  // Comedy/Humor scenes - light and quick
  comedy: { rate: 1.12 },

  // Dramatic/Climax scenes - weighty
  dramatic: { rate: 0.98 },

  // Quiet/Contemplative scenes - gentle, natural pacing
  quiet: { rate: 0.97 },

  // Normal default - balanced, conversational
  normal: { rate: 1.0 }
};

/**
 * Detects scene type from content for appropriate emotional delivery
 */
function detectSceneType(narration: string, ocr?: string): string {
  const fullText = `${narration} ${ocr || ''}`.toLowerCase();

  if (fullText.includes('reveals') || fullText.includes('suddenly') || fullText.includes('shocked')) {
    return 'reveal';
  }
  if (fullText.includes('sad') || fullText.includes('tear') || fullText.includes('goodbye')) {
    return 'emotional';
  }
  if (fullText.includes('fight') || fullText.includes('attack') || fullText.includes('charge')) {
    return 'action';
  }
  if (fullText.includes('laugh') || fullText.includes('smiles') || fullText.includes('joke')) {
    return 'comedy';
  }
  if (fullText.includes('wait') || fullText.includes('suddenly') || fullText.includes('realize')) {
    return 'suspense';
  }
  if (fullText.includes('intense') || fullText.includes('final') || fullText.includes('confrontation')) {
    return 'intense';
  }
  if (fullText.includes('struggles') || fullText.includes('conflict') || fullText.includes('battle')) {
    return 'dramatic';
  }

  return 'normal';
}


/**
 * Generates the recap narration with the enrolled cloned voice (Kokoro-82M plus
 * the approved trailer preset chain on the local voice server).
 *
 * There is exactly one narrator. No Edge TTS, no browser speech, no silent
 * placeholder track: a substitute voice is worse than a clear failure because it
 * is invisible in the export until someone watches it.
 */
export async function generateNeuralTTS(
  text: string,
  voice?: string,
  speed?: number,
  pitch?: number,
  options?: {
    sceneType?: string;
    emphasis?: 'strong' | 'moderate' | 'reduced';
    /** Display name -> spoken respelling (see utils/pronunciation.ts). */
    pronunciations?: Record<string, string>;
  }
): Promise<TTSResult> {
  const cleanText = toSpokenText(text, options?.pronunciations);

  if (!cleanText) {
    throw new Error('Cannot synthesize an empty narration line.');
  }

  // Detect scene type early for pacing
  const sceneType = options?.sceneType || detectSceneTypeAdvanced(cleanText) || 'normal';
  const sceneConfig = SCENE_VOICE_CONFIG[sceneType] || SCENE_VOICE_CONFIG.normal;

  // Speed is the only expressive knob the clone exposes; scene rate shapes
  // pacing without changing who is speaking.
  const actualSpeed = (speed || 1.0) * sceneConfig.rate;

  return generateLocalKokoroTTS(cleanText, 'cloned', actualSpeed);
}
