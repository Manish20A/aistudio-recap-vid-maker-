// Dev launcher for `npm run dev`.
//
// Starts two processes and shuts both down together:
//   1. the app (tsx watch server.ts, which also boots Vite)
//   2. the cloned-voice TTS server on :8880
//
// The voice server is part of `dev` because the studio only renders the cloned
// voice: if it is not up, every narration render fails. Previously it had to be
// started by hand in a second terminal, which is exactly how a 45 minute run
// happened with no audio.
//
// Two things on this machine make the plain `tsx watch server.ts` startup fragile:
//   a. Vite pre-bundles dependencies on first run (lucide-react alone is ~1600
//      modules). esbuild is a Go binary, and with the system drive full and a
//      fixed-size pagefile the Go heap can hit "VirtualAlloc failed errno=1455".
//      A lower GOGC target makes it collect far more aggressively, which keeps
//      the pre-bundle inside the available commit budget.
//   b. C: has no free space, so anything Node writes to %TEMP% can fail. Point
//      TEMP/TMP at a folder on the project drive instead.
//
// Both are just environment defaults: values already present in the environment
// (or passed on the command line) win.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = path.join(root, 'tools', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });

const tsxCli = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
if (!fs.existsSync(tsxCli)) {
  console.error(`[dev] tsx not found at ${tsxCli}. Run "npm install" first.`);
  process.exit(1);
}

const VOICE_PORT = Number(process.env.VOICE_PORT ?? 8880);
const voiceDir = path.join(root, 'tools', 'KokoroVoiceCloner');
const pythonExe = path.join(voiceDir, '.venv', 'Scripts', 'python.exe');
const voiceScript = path.join(voiceDir, 'voice_server.py');

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(600);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

const children = [];

function stopAll(signal) {
  for (const child of children) {
    if (child && !child.killed) {
      try {
        child.kill(signal);
      } catch {
        /* already gone */
      }
    }
  }
}

async function startVoiceServer() {
  if (await portOpen(VOICE_PORT)) {
    console.log(`[dev] cloned-voice server already listening on :${VOICE_PORT} — reusing it`);
    return null;
  }
  if (!fs.existsSync(pythonExe)) {
    console.warn(
      `[dev] no voice-server venv at ${pythonExe}\n` +
        `[dev] narration will fail until it exists. Create it with:\n` +
        `[dev]   python -m venv tools/KokoroVoiceCloner/.venv && ` +
        `tools/KokoroVoiceCloner/.venv/Scripts/pip install -r tools/KokoroVoiceCloner/requirements.txt`
    );
    return null;
  }

  console.log(`[dev] starting cloned-voice server on :${VOICE_PORT} (first load takes a little while)`);
  const voice = spawn(
    pythonExe,
    [voiceScript, '--port', String(VOICE_PORT)],
    {
      cwd: voiceDir,
      stdio: 'inherit',
      env: { ...process.env, PYTHONUNBUFFERED: '1', TEMP: tmpDir, TMP: tmpDir },
    }
  );
  children.push(voice);

  voice.on('exit', (code, signal) => {
    console.error(`[dev] voice server exited (code=${code ?? 'null'} signal=${signal ?? 'none'})`);
  });
  voice.on('error', (err) => {
    console.error('[dev] could not start voice server:', err.message);
  });

  return voice;
}

// server.ts hardcodes 5174, so this is a fixed check, not a configurable knob.
const APP_PORT = 5174;
if (await portOpen(APP_PORT)) {
  // Exit non-zero on purpose: a second `npm run dev` did not start the studio,
  // so reporting success would send you looking for a broken app that is
  // actually just the previous instance still serving.
  console.error(
    `[dev] something is already listening on :${APP_PORT} (probably an older "npm run dev").\n` +
      `[dev] Stop it first, otherwise this run cannot serve the app.`
  );
  process.exit(1);
}

await startVoiceServer();

const child = spawn(process.execPath, [tsxCli, 'watch', 'server.ts'], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    GOGC: process.env.GOGC ?? '20',
    TEMP: tmpDir,
    TMP: tmpDir,
  },
});
children.push(child);

const stop = (signal) => () => {
  stopAll(signal);
};
process.on('SIGINT', stop('SIGINT'));
process.on('SIGTERM', stop('SIGTERM'));
process.on('SIGHUP', stop('SIGTERM'));
process.on('exit', () => stopAll('SIGTERM'));

child.on('exit', (code, signal) => {
  stopAll('SIGTERM');
  process.exit(signal ? 1 : (code ?? 0));
});
