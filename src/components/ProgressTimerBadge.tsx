import React, { useEffect, useState } from 'react';
import { Clock } from 'lucide-react';

export interface ProcessingTimerState {
  startTime: number;
  current: number;
  total: number;
  taskName: string;
}

/**
 * Isolated elapsed/ETA badge. It used to live inline in App with a 500 ms
 * state tick on the App itself, which re-rendered the whole Studio (including
 * the 4881-row scene timeline) twice a second and starved the background
 * chunk renderer's encoder callbacks. Now only this tiny component ticks.
 */
export const ProgressTimerBadge: React.FC<{ timer: ProcessingTimerState | null }> = ({ timer }) => {
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!timer) return;
    const id = setInterval(() => setTick((n) => (n + 1) % 1_000_000), 500);
    return () => clearInterval(id);
  }, [timer]);

  if (!timer) return null;
  const elapsedSec = Math.max(1, Math.round((Date.now() - timer.startTime) / 1000));
  const { current, total } = timer;

  let estRemaining = '';
  if (total > 0 && current > 0) {
    const rate = current / elapsedSec;
    const remainingItems = Math.max(0, total - current);
    const estSec = Math.round(remainingItems / rate);
    estRemaining = estSec > 0 ? ` • Est. remaining: ~${estSec}s` : ' • Finalizing...';
  }

  const mm = String(Math.floor(elapsedSec / 60)).padStart(2, '0');
  const ss = String(elapsedSec % 60).padStart(2, '0');
  const counter = total > 0 ? `(${current}/${total})` : '';

  return (
    <div className="flex items-center gap-2 text-[11px] font-mono bg-black/60 px-2.5 py-1 rounded-lg border border-amber-500/20 text-amber-300">
      <Clock className="w-3.5 h-3.5 text-amber-400" />
      {counter && <span>{counter}</span>}
      <span className="text-gray-400">⏱️ {mm}:{ss} elapsed</span>
      <span className="font-bold text-emerald-400">{estRemaining}</span>
    </div>
  );
};
