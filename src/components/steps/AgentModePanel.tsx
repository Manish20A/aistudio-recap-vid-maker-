import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  FileArchive,
  FolderOpen,
  Link as LinkIcon,
  Loader2,
  RefreshCw,
  Terminal,
  Trash2,
  Upload,
  X
} from 'lucide-react';

type AgentStatus = 'preparing' | 'ready' | 'finalized' | 'failed';
type AgentSourceKind = 'url' | 'files';

interface AgentValidationSummary {
  ok: boolean;
  errorCount: number;
  warningCount: number;
  errorCodes?: Record<string, number>;
  warningCodes?: Record<string, number>;
  kept?: number;
  narrated?: number;
  silent?: number;
  estSeconds?: number;
}

interface AgentSessionSummary {
  id: string;
  status: AgentStatus;
  createdAt: number;
  updatedAt: number;
  source: {
    kind: AgentSourceKind;
    url?: string;
    seriesTitle?: string;
    chapterTitle?: string;
    pageCount?: number;
    sheetCount?: number;
  };
  counts: {
    sourcePages?: number;
    panels?: number;
    scenes?: number;
    sheets?: number;
    kept?: number;
    dropped?: number;
    narrated?: number;
    silent?: number;
  };
  progress?: {
    phase?: string;
    current?: number;
    total?: number;
    message?: string;
    updatedAt?: number;
  } | null;
  validation?: AgentValidationSummary | null;
  finalizedAt?: number | null;
  error?: string | null;
}

interface AgentModePanelProps {
  onLoadAgentProject?: (sessionId: string) => Promise<boolean>;
  onClearError?: () => void;
}

const MAX_AGENT_FILES = 150;
const POLL_MS = 2000;

const STATUS_META: Record<AgentStatus, { label: string; badge: string; dot: string }> = {
  preparing: {
    label: 'Preparing',
    badge: 'bg-amber-500/10 text-amber-300 border-amber-500/30',
    dot: 'bg-amber-400'
  },
  ready: {
    label: 'Ready',
    badge: 'bg-sky-500/10 text-sky-300 border-sky-500/30',
    dot: 'bg-sky-400'
  },
  finalized: {
    label: 'Finalized',
    badge: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30',
    dot: 'bg-emerald-400'
  },
  failed: {
    label: 'Failed',
    badge: 'bg-red-500/10 text-red-300 border-red-500/30',
    dot: 'bg-red-400'
  }
};

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied or insecure context — fall back to the legacy copy path.
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'readonly');
    textarea.style.position = 'fixed';
    textarea.style.top = '-1000px';
    textarea.style.left = '-1000px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function formatRelativeTime(timestamp: number): string {
  if (!timestamp) return '';
  const diff = Math.max(0, Date.now() - timestamp);
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatCodes(codes?: Record<string, number>, limit = 4): string {
  const entries = Object.entries(codes || {}).filter(([, count]) => Number(count) > 0);
  if (entries.length === 0) return '';
  const shown = entries
    .slice(0, limit)
    .map(([code, count]) => `${code.replace(/_/g, ' ')} ×${count}`)
    .join(' · ');
  return entries.length > limit ? `${shown} · +${entries.length - limit} more` : shown;
}

function sourceHost(session: AgentSessionSummary): string {
  if (session.source.kind !== 'url') return 'Local files';
  try {
    return new URL(session.source.url || '').hostname.replace(/^www\./i, '') || 'Link';
  } catch {
    return 'Link';
  }
}

function cliCommand(sessionId: string): string {
  return `node scripts/recap-agent.mjs prompt --session ${sessionId}`;
}

function finalizeCommand(sessionId: string): string {
  return `node scripts/recap-agent.mjs finalize --session ${sessionId}`;
}

export const AgentModePanel: React.FC<AgentModePanelProps> = ({ onLoadAgentProject, onClearError }) => {
  const [sourceKind, setSourceKind] = useState<AgentSourceKind>('url');
  const [urlInput, setUrlInput] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [seriesTitle, setSeriesTitle] = useState('');
  const [chapterTitle, setChapterTitle] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [sessions, setSessions] = useState<AgentSessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [loadingProjectId, setLoadingProjectId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const copiedTimerRef = useRef<number | null>(null);

  const refreshSessions = useCallback(async (silent = false) => {
    if (!silent) {
      setSessionsLoading(true);
      setListError(null);
    }
    try {
      const res = await fetch('/api/agent/sessions?limit=12', { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.message || data?.error || `HTTP ${res.status}`);
      if (Array.isArray(data?.sessions)) {
        setSessions(data.sessions as AgentSessionSummary[]);
        if (!silent) setListError(null);
      }
    } catch (err: any) {
      if (!silent) {
        setListError(`Could not load agent sessions: ${err?.message || 'server unreachable'}`);
      }
    } finally {
      if (!silent) setSessionsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshSessions(false);
  }, [refreshSessions]);

  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    },
    []
  );

  const anyPreparing = useMemo(() => sessions.some((s) => s.status === 'preparing'), [sessions]);

  useEffect(() => {
    if (!anyPreparing) return;
    const timer = window.setInterval(() => {
      void refreshSessions(true);
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [anyPreparing, refreshSessions]);

  const selectedFileBytes = useMemo(() => files.reduce((sum, f) => sum + f.size, 0), [files]);

  const clearFiles = () => {
    setFiles([]);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleFilesChosen = (incoming: File[]) => {
    if (incoming.length === 0) return;
    setError(null);
    const valid = incoming.filter((f) => f.type.startsWith('image/') || /\.(zip|cbz)$/i.test(f.name));
    const rejected = incoming.length - valid.length;
    valid.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    setFiles(valid);
    if (valid.length === 0) {
      setError('Unsupported files. Agent Mode accepts chapter images (JPG, PNG, WEBP, AVIF) or .zip / .cbz archives.');
      return;
    }
    if (rejected > 0) {
      setError(
        `${rejected} unsupported file${rejected === 1 ? '' : 's'} skipped — use JPG, PNG, WEBP, AVIF, ZIP or CBZ.`
      );
    }
    if (valid.length > MAX_AGENT_FILES) {
      setError(
        `Agent Mode accepts at most ${MAX_AGENT_FILES} source files per session (selected ${valid.length}).`
      );
    }
  };

  const handlePrepare = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setError(null);
    if (onClearError) onClearError();

    if (sourceKind === 'url' && !urlInput.trim()) {
      setError('Paste a manga chapter link first.');
      return;
    }
    if (sourceKind === 'files') {
      if (files.length === 0) {
        setError('Choose chapter images or a .zip / .cbz archive first.');
        return;
      }
      if (files.length > MAX_AGENT_FILES) {
        setError(
          `Agent Mode accepts at most ${MAX_AGENT_FILES} source files per session (selected ${files.length}).`
        );
        return;
      }
    }

    setSubmitting(true);
    try {
      let payload: Record<string, unknown>;
      if (sourceKind === 'url') {
        payload = { url: urlInput.trim() };
      } else {
        const encoded: Array<{ name: string; dataUrl: string }> = [];
        for (const file of files) {
          encoded.push({ name: file.name, dataUrl: await readFileAsDataUrl(file) });
        }
        payload = { sourceType: 'files', files: encoded };
      }
      if (seriesTitle.trim()) payload.seriesTitle = seriesTitle.trim();
      if (chapterTitle.trim()) payload.chapterTitle = chapterTitle.trim();

      const res = await fetch('/api/agent/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const raw = await res.text();
      let data: any = null;
      try {
        data = raw ? JSON.parse(raw) : null;
      } catch {
        data = null;
      }
      if (!res.ok) {
        throw new Error(data?.message || data?.error || `Could not start agent session (HTTP ${res.status}).`);
      }
      const created = data?.session as AgentSessionSummary | undefined;
      if (!created?.id) throw new Error('The response did not include an agent session.');

      setSessions((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
      if (sourceKind === 'files') {
        clearFiles();
      }
    } catch (err: any) {
      setError(err?.message || 'Could not start the agent session.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (session: AgentSessionSummary) => {
    if (deletingId || session.status === 'preparing') return;
    const confirmed = window.confirm(
      `Delete agent session ${session.id}? This removes its panels, sheets, script and project files from disk.`
    );
    if (!confirmed) return;
    setError(null);
    setDeletingId(session.id);
    try {
      const res = await fetch(`/api/agent/sessions/${encodeURIComponent(session.id)}`, { method: 'DELETE' });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.message || data?.error || `Could not delete session (HTTP ${res.status}).`);
      }
      setSessions((prev) => prev.filter((s) => s.id !== session.id));
    } catch (err: any) {
      setError(err?.message || 'Could not delete the agent session.');
    } finally {
      setDeletingId(null);
    }
  };

  const handleLoad = async (session: AgentSessionSummary) => {
    if (!onLoadAgentProject || loadingProjectId || session.status !== 'finalized') return;
    setError(null);
    if (onClearError) onClearError();
    setLoadingProjectId(session.id);
    try {
      const ok = await onLoadAgentProject(session.id);
      if (ok === false) {
        setError('Could not load that agent project into the Studio. See the error notice above.');
      }
    } catch (err: any) {
      setError(err?.message || 'Could not load that agent project into the Studio.');
    } finally {
      setLoadingProjectId(null);
    }
  };

  const handleCopy = async (text: string, key: string) => {
    const ok = await copyTextToClipboard(text);
    if (!ok) {
      setError('Clipboard is blocked in this browser — copy the CLI command from the session hint instead.');
      return;
    }
    setError(null);
    setCopiedKey(key);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => setCopiedKey(null), 1800);
  };

  return (
    <section
      aria-label="AI Coding Agent Mode"
      className="bg-[#0f1117] border border-violet-500/25 rounded-2xl p-5 sm:p-7 shadow-2xl flex flex-col gap-4"
    >
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-violet-500/15 border border-violet-500/30 flex items-center justify-center text-violet-300 shrink-0">
            <Bot className="w-5 h-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base sm:text-lg font-black text-white tracking-tight">AI Coding Agent Mode</h2>
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-violet-500/10 border border-violet-500/30 text-violet-300 uppercase tracking-wider">
                Local · optional
              </span>
            </div>
            <p className="text-xs text-gray-400 leading-relaxed mt-1 max-w-2xl">
              Hand a chapter to OpenCode, Codex, Antigravity or any coding agent. The Studio scrapes, slices,
              hints OCR and packs numbered <span className="text-gray-200 font-semibold">3×3 contact sheets</span>{' '}
              + a compact prompt — the agent writes a validated script mapped to scene IDs, and you load the
              finished project straight into Step 4.
            </p>
          </div>
        </div>

        <span className="self-start shrink-0 text-[10px] font-bold px-2.5 py-1 rounded-full bg-gray-900 border border-gray-700 text-gray-300 flex items-center gap-1.5">
          <Terminal className="w-3.5 h-3.5 text-violet-300" />
          <span>No LLM keys used here</span>
        </span>
      </div>

      {/* Compact flow */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px] text-gray-400">
        <div className="rounded-lg bg-gray-900/50 border border-gray-800 px-3 py-2">
          <span className="text-violet-300 font-bold">1. Prepare</span> — pages, panels, 3×3 sheets, OCR hints,
          brief + prompt.
        </div>
        <div className="rounded-lg bg-gray-900/50 border border-gray-800 px-3 py-2">
          <span className="text-violet-300 font-bold">2. Agent</span> — read sheets, drop/triage, write script,
          validate, finalize.
        </div>
        <div className="rounded-lg bg-gray-900/50 border border-gray-800 px-3 py-2">
          <span className="text-violet-300 font-bold">3. Load</span> — press Load in Studio to voice &amp; render
          in Step 4.
        </div>
      </div>

      {/* Error Box */}
      {error && (
        <div className="p-3.5 rounded-xl bg-red-950/40 border border-red-500/40 text-red-200 text-xs flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
            <span className="leading-relaxed">{error}</span>
          </div>
          <button
            type="button"
            onClick={() => setError(null)}
            className="text-gray-400 hover:text-white p-0.5 rounded hover:bg-gray-800 cursor-pointer shrink-0"
            aria-label="Dismiss error"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Prepare form */}
      <form onSubmit={handlePrepare} className="flex flex-col gap-3">
        {/* Source kind toggle */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex p-0.5 rounded-xl bg-gray-900 border border-gray-800">
            <button
              type="button"
              onClick={() => {
                setSourceKind('url');
                setError(null);
              }}
              className={`px-3 py-1.5 rounded-[10px] text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer ${
                sourceKind === 'url'
                  ? 'bg-violet-500 text-white shadow'
                  : 'text-gray-400 hover:text-gray-200'
              }`}
            >
              <LinkIcon className="w-3.5 h-3.5" />
              <span>Chapter link</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setSourceKind('files');
                setError(null);
              }}
              className={`px-3 py-1.5 rounded-[10px] text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer ${
                sourceKind === 'files'
                  ? 'bg-violet-500 text-white shadow'
                  : 'text-gray-400 hover:text-gray-200'
              }`}
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Images / ZIP</span>
            </button>
          </div>
          <span className="text-[10px] text-gray-500">
            Local session files under <code className="text-gray-400">scratch/agent_sessions/&lt;id&gt;</code>
          </span>
        </div>

        {/* Source input */}
        {sourceKind === 'url' ? (
          <div className="relative">
            <LinkIcon className="w-4 h-4 text-violet-300 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              disabled={submitting}
              placeholder="https://manga-site.com/series/... — chapter URL for the agent"
              aria-label="Chapter URL for the AI agent"
              className="w-full bg-gray-900 border border-gray-700 focus:border-violet-400 rounded-xl pl-10 pr-4 py-3 text-sm text-white placeholder-gray-500 focus:outline-none transition-colors disabled:opacity-60"
            />
          </div>
        ) : (
          <div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/*,.zip,.cbz"
              className="hidden"
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) {
                  handleFilesChosen(Array.from(e.target.files));
                }
              }}
            />
            <div
              role="button"
              tabIndex={0}
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                  handleFilesChosen(Array.from(e.dataTransfer.files));
                }
              }}
              className={`border-2 border-dashed rounded-xl p-4 text-center flex flex-col items-center justify-center gap-1.5 transition-all cursor-pointer ${
                isDragging
                  ? 'border-violet-400 bg-violet-500/10'
                  : 'border-gray-800 hover:border-violet-500/40 bg-gray-900/40 hover:bg-gray-900/60'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-bold text-gray-200">
                <FileArchive className="w-4 h-4 text-violet-300" />
                <span>Drop chapter images or a .zip / .cbz here, or click to choose</span>
              </div>
              <p className="text-[11px] text-gray-500">
                JPG, PNG, WEBP, AVIF · archives unpack on the server · up to {MAX_AGENT_FILES} source pages per
                session
              </p>
            </div>

            {files.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-gray-300 bg-gray-900 border border-gray-800 rounded-lg px-3 py-2">
                <FileArchive className="w-3.5 h-3.5 text-violet-300 shrink-0" />
                <span className="font-semibold text-gray-200">
                  {files.length === 1 ? files[0].name : `${files.length} files selected`}
                </span>
                <span className="text-gray-500">{(selectedFileBytes / (1024 * 1024)).toFixed(1)} MB</span>
                {files.length > 1 && (
                  <span className="text-gray-500 truncate max-w-full sm:max-w-[360px]">
                    {files
                      .slice(0, 3)
                      .map((f) => f.name)
                      .join(', ')}
                    {files.length > 3 ? ` +${files.length - 3} more` : ''}
                  </span>
                )}
                <button
                  type="button"
                  onClick={clearFiles}
                  disabled={submitting}
                  className="ml-auto text-gray-400 hover:text-white text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                >
                  Clear
                </button>
              </div>
            )}
          </div>
        )}

        {/* Optional titles */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <label className="flex flex-col gap-1">
            <span className="text-[10px] font-bold text-gray-500 uppercase tracking-wider">
              Series title <span className="normal-case font-medium text-gray-600">(optional)</span>
            </span>
            <input
              type="text"
              value={seriesTitle}
              onChange={(e) => setSeriesTitle(e.target.value)}
              disabled={submitting}
              placeholder="Auto-detected from source when left blank"
              className="w-full bg-gray-900 border border-gray-800 focus:border-violet-400 rounded-lg px-3 py-2 text-xs text-white placeholder-gray-600 focus:outline-none transition-colors disabled:opacity-60"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[10px] font-bold text-gray-500 uppercase tracking-wider">
              Chapter title <span className="normal-case font-medium text-gray-600">(optional)</span>
            </span>
            <input
              type="text"
              value={chapterTitle}
              onChange={(e) => setChapterTitle(e.target.value)}
              disabled={submitting}
              placeholder="e.g. Chapter 12 — defaults to Uploaded Chapter / scraped"
              className="w-full bg-gray-900 border border-gray-800 focus:border-violet-400 rounded-lg px-3 py-2 text-xs text-white placeholder-gray-600 focus:outline-none transition-colors disabled:opacity-60"
            />
          </label>
        </div>

        {/* Submit row */}
        <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
          <button
            type="submit"
            disabled={submitting || (sourceKind === 'url' ? !urlInput.trim() : files.length === 0)}
            className="w-full sm:w-auto px-5 py-3 rounded-xl bg-gradient-to-r from-violet-500 to-indigo-500 hover:from-violet-400 hover:to-indigo-400 text-white font-black text-sm flex items-center justify-center gap-2 shadow-lg shadow-violet-500/20 shrink-0 transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {submitting ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>{sourceKind === 'files' ? 'Encoding & preparing...' : 'Starting...'}</span>
              </>
            ) : (
              <>
                <Bot className="w-4 h-4" />
                <span>Prepare Agent Session</span>
              </>
            )}
          </button>
          <p className="text-[11px] text-gray-500 leading-relaxed">
            Prepares numbered <span className="text-gray-300 font-semibold">3×3 contact sheets</span> (9 panels
            per sheet), OCR hints and <code className="text-gray-400">prompt.md</code>. OCR is treated as
            untrusted; garbled/promo text is blanked.
          </p>
        </div>
      </form>

      {/* Divider */}
      <div className="flex items-center gap-3 pt-1">
        <div className="flex-1 h-px bg-gray-800" />
        <span className="text-[10px] font-bold text-gray-500 uppercase tracking-wider flex items-center gap-1.5">
          <Clock className="w-3 h-3" />
          Agent sessions
        </span>
        <div className="flex-1 h-px bg-gray-800" />
      </div>

      {/* Sessions header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs text-gray-300 font-bold">
          <span>Recent sessions</span>
          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-gray-900 border border-gray-800 text-gray-400">
            {sessions.length}
          </span>
          {anyPreparing && (
            <span className="text-[10px] font-semibold text-amber-300 flex items-center gap-1">
              <Loader2 className="w-3 h-3 animate-spin" />
              preparing — auto-refreshing
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void refreshSessions(false)}
          disabled={sessionsLoading}
          className="text-[11px] font-bold text-gray-300 hover:text-white px-2.5 py-1 rounded-lg bg-gray-900 border border-gray-800 hover:border-gray-700 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          title="Refresh agent sessions"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${sessionsLoading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {listError && (
        <div className="text-[11px] text-red-300 bg-red-950/30 border border-red-500/30 rounded-lg px-3 py-2 flex items-center gap-2">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span>{listError}</span>
        </div>
      )}

      {/* Sessions list */}
      {sessions.length === 0 && !sessionsLoading ? (
        <div className="rounded-xl border border-dashed border-gray-800 bg-gray-900/30 p-4 text-center text-xs text-gray-500">
          No agent sessions yet. Prepare one above, then give its session ID (or{' '}
          <code className="text-gray-400">prompt.md</code>) to your coding agent.
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          {sessions.map((session) => {
            const meta = STATUS_META[session.status] || STATUS_META.failed;
            const counts = session.counts || {};
            const pages = counts.sourcePages ?? session.source.pageCount ?? 0;
            const scenes = counts.scenes ?? 0;
            const sheets = counts.sheets ?? session.source.sheetCount ?? 0;
            const kept = counts.kept ?? 0;
            const dropped = counts.dropped ?? 0;
            const narrated = counts.narrated ?? 0;
            const silent = counts.silent ?? 0;
            const showStoryCounts = narrated > 0 || dropped > 0;
            const progress = session.progress || {};
            const pct =
              progress.total && progress.total > 0
                ? Math.max(0, Math.min(100, Math.round(((progress.current || 0) / progress.total) * 100)))
                : null;
            const validation = session.validation || null;
            const readyToFinalize = session.status === 'ready' && !!validation?.ok;
            const isFinalized = session.status === 'finalized';
            const isLoadingThis = loadingProjectId === session.id;
            const isDeletingThis = deletingId === session.id;
            const isPreparing = session.status === 'preparing';
            const title =
              session.source.seriesTitle && session.source.seriesTitle !== 'Pending scrape...'
                ? session.source.seriesTitle
                : session.source.kind === 'url'
                  ? 'Scraping source...'
                  : 'Untitled chapter';
            const chapter = session.source.chapterTitle || '';
            const errorCodesText = formatCodes(validation?.errorCodes, 3);
            const warningCodesText = formatCodes(validation?.warningCodes, 3);
            const loadTitle = isFinalized
              ? 'Open this finalized session in Step 4'
              : isPreparing
                ? 'Wait until preparation finishes'
                : session.status === 'failed'
                  ? 'This session failed — start a new one'
                  : `Finalize first: ${finalizeCommand(session.id)}`;
            const loadDisabled = !isFinalized || !onLoadAgentProject || !!loadingProjectId;

            return (
              <div
                key={session.id}
                className={`rounded-xl border p-3.5 flex flex-col gap-2.5 transition-colors ${
                  isFinalized
                    ? 'border-emerald-500/25 bg-emerald-500/[0.03]'
                    : isPreparing
                      ? 'border-amber-500/30 bg-amber-500/[0.04]'
                      : session.status === 'failed'
                        ? 'border-red-500/30 bg-red-950/20'
                        : 'border-gray-800 bg-gray-900/50'
                }`}
              >
                {/* Row 1: identity + actions */}
                <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-2.5">
                  <div className="min-w-0 flex flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border ${meta.badge}`}
                      >
                        {isPreparing ? (
                          <Loader2 className="w-2.5 h-2.5 animate-spin" />
                        ) : (
                          <span className={`w-1.5 h-1.5 rounded-full ${meta.dot}`} />
                        )}
                        {readyToFinalize ? 'Ready to finalize' : meta.label}
                      </span>
                      <span className="text-xs font-bold text-gray-100 truncate max-w-[300px]">{title}</span>
                      {chapter && <span className="text-[11px] text-gray-400 truncate max-w-[180px]">{chapter}</span>}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[10px] text-gray-500 font-mono">
                      <span className="text-gray-400">{session.id}</span>
                      <span>·</span>
                      <span className="inline-flex items-center gap-1">
                        {session.source.kind === 'url' ? (
                          <LinkIcon className="w-3 h-3" />
                        ) : (
                          <FileArchive className="w-3 h-3" />
                        )}
                        {sourceHost(session)}
                      </span>
                      <span>·</span>
                      <span>{formatRelativeTime(session.createdAt)}</span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleCopy(cliCommand(session.id), `cli:${session.id}`)}
                      className="px-2.5 py-1.5 rounded-lg bg-gray-900 border border-gray-800 hover:border-gray-700 text-gray-300 hover:text-white text-[11px] font-bold flex items-center gap-1.5 cursor-pointer transition-colors"
                      title={`Copy CLI command: ${cliCommand(session.id)}`}
                    >
                      {copiedKey === `cli:${session.id}` ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                          <span className="text-emerald-300">Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          <span>Copy CLI</span>
                        </>
                      )}
                    </button>

                    <a
                      href={`/api/agent/sessions/${encodeURIComponent(session.id)}/prompt`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-2.5 py-1.5 rounded-lg bg-gray-900 border border-gray-800 hover:border-gray-700 text-gray-300 hover:text-white text-[11px] font-bold flex items-center gap-1.5 cursor-pointer transition-colors"
                      title="Open prompt.md (agent instructions) in a new tab"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>prompt.md</span>
                    </a>

                    <button
                      type="button"
                      onClick={() => void handleLoad(session)}
                      disabled={loadDisabled}
                      title={loadTitle}
                      className={`px-3 py-1.5 rounded-lg text-[11px] font-black flex items-center gap-1.5 transition-all ${
                        isFinalized && onLoadAgentProject
                          ? 'bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-400 hover:to-teal-400 text-black shadow-lg shadow-emerald-500/20 cursor-pointer disabled:opacity-50'
                          : 'bg-gray-800/70 text-gray-500 cursor-not-allowed border border-gray-800'
                      }`}
                    >
                      {isLoadingThis ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <FolderOpen className="w-3.5 h-3.5" />
                      )}
                      <span>{isLoadingThis ? 'Loading...' : 'Load in Studio'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleDelete(session)}
                      disabled={isPreparing || isDeletingThis || !!deletingId}
                      title={isPreparing ? 'Cannot delete while preparing' : 'Delete session from disk'}
                      aria-label={`Delete agent session ${session.id}`}
                      className="p-1.5 rounded-lg bg-gray-900 border border-gray-800 hover:border-red-500/40 text-gray-400 hover:text-red-300 cursor-pointer transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                    >
                      {isDeletingThis ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>
                </div>

                {/* Row 2: state-specific body */}
                {isPreparing && (
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="text-amber-200 font-medium truncate">
                        {progress.message || 'Preparing contact sheets and OCR...'}
                      </span>
                      <span className="text-amber-300/80 font-mono shrink-0">
                        {progress.phase || 'prepare'}
                        {pct !== null ? ` · ${pct}%` : ''}
                      </span>
                    </div>
                    <div className="h-1.5 rounded-full bg-gray-800 overflow-hidden">
                      <div
                        className={`h-full rounded-full bg-gradient-to-r from-amber-400 to-violet-400 transition-all duration-500 ${
                          pct === null ? 'w-1/3 animate-pulse' : ''
                        }`}
                        style={pct !== null ? { width: `${Math.max(3, pct)}%` } : undefined}
                      />
                    </div>
                  </div>
                )}

                {session.status === 'failed' && (
                  <div className="text-[11px] text-red-300 bg-red-950/30 border border-red-500/30 rounded-lg px-3 py-2 flex items-start gap-2">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span className="break-words">{session.error || 'Preparation failed. Delete and start a new session.'}</span>
                  </div>
                )}

                {!isPreparing && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-gray-400">
                    <span className="px-2 py-0.5 rounded-full bg-gray-900 border border-gray-800">
                      {pages} page{pages === 1 ? '' : 's'}
                    </span>
                    <span className="px-2 py-0.5 rounded-full bg-gray-900 border border-gray-800">
                      {scenes} scene{scenes === 1 ? '' : 's'}
                    </span>
                    <span className="px-2 py-0.5 rounded-full bg-gray-900 border border-gray-800">
                      {sheets} sheet{sheets === 1 ? '' : 's'}
                    </span>
                    {showStoryCounts && (
                      <>
                        <span className="px-2 py-0.5 rounded-full bg-gray-900 border border-gray-800">
                          {kept} kept
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-gray-900 border border-gray-800">
                          {narrated} narrated
                        </span>
                        {silent > 0 && (
                          <span className="px-2 py-0.5 rounded-full bg-gray-900 border border-gray-800">
                            {silent} silent hold{silent === 1 ? '' : 's'}
                          </span>
                        )}
                        {dropped > 0 && (
                          <span className="px-2 py-0.5 rounded-full bg-gray-900 border border-gray-800">
                            {dropped} drop{dropped === 1 ? '' : 's'}
                          </span>
                        )}
                      </>
                    )}
                  </div>
                )}

                {/* Validation summary */}
                {!isPreparing && validation && (
                  <div
                    className={`text-[11px] flex flex-wrap items-start gap-x-1.5 gap-y-0.5 ${
                      validation.ok ? 'text-emerald-300' : 'text-red-300'
                    }`}
                    title={
                      validation.ok
                        ? 'Validation passed for the current script'
                        : 'Draft validation of the current script — the agent resolves these errors before finalize'
                    }
                  >
                    {validation.ok ? (
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-px" />
                    ) : (
                      <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-px" />
                    )}
                    <span className="font-semibold">
                      {validation.ok
                        ? 'Validation OK'
                        : `${isFinalized ? 'Validation' : 'Draft validation'}: ${validation.errorCount} error${
                            validation.errorCount === 1 ? '' : 's'
                          }`}
                    </span>
                    {!validation.ok && errorCodesText && (
                      <span className="text-red-200/80 font-mono">— {errorCodesText}</span>
                    )}
                    {validation.warningCount > 0 && (
                      <span className="text-amber-300/90">
                        · {validation.warningCount} warning{validation.warningCount === 1 ? '' : 's'}
                        {warningCodesText ? ` (${warningCodesText})` : ''}
                      </span>
                    )}
                    {validation.ok && !!validation.estSeconds && validation.estSeconds > 0 && (
                      <span className="text-gray-500">
                        · est ~{Math.max(1, Math.round(validation.estSeconds / 60))} min
                      </span>
                    )}
                  </div>
                )}

                {/* Next step hint for non-finalized sessions */}
                {!isFinalized && !isPreparing && session.status !== 'failed' && (
                  <div className="text-[10px] text-gray-500 flex flex-wrap items-center gap-1.5">
                    <Terminal className="w-3 h-3 text-gray-500 shrink-0" />
                    {readyToFinalize ? (
                      <span>
                        Agent ready to lock it — run{' '}
                        <code className="text-gray-300 bg-gray-900 border border-gray-800 rounded px-1.5 py-0.5 font-mono">
                          {finalizeCommand(session.id)}
                        </code>{' '}
                        then press Load in Studio.
                      </span>
                    ) : (
                      <span>
                        Give this session to your agent, e.g.{' '}
                        <code className="text-gray-300 bg-gray-900 border border-gray-800 rounded px-1.5 py-0.5 font-mono">
                          {cliCommand(session.id)}
                        </code>
                      </span>
                    )}
                  </div>
                )}

                {isFinalized && (
                  <div className="text-[10px] text-emerald-300/80 flex flex-wrap items-center gap-1.5">
                    <CheckCircle2 className="w-3 h-3 shrink-0" />
                    <span>
                      Finalized {formatRelativeTime(session.finalizedAt || session.updatedAt)} — project ready to
                      voice and render in Step 4.
                    </span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
