import React, { useEffect, useState } from 'react';
import { Download, PowerOff, RefreshCw } from 'lucide-react';
import type { AppStateSnapshot, BotActivityPhase } from '../shared/types.ts';

const STUCK_THRESHOLD_SEC = 25;

function formatTime(iso: string): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function phaseLabel(phase: BotActivityPhase, isStuck: boolean): string {
  if (isStuck) return 'Stuck thinking';
  switch (phase) {
    case 'reading':
      return 'Reading';
    case 'thinking':
      return 'Thinking';
    case 'tool':
      return 'Checking';
    case 'replying':
      return 'Replying';
    case 'error':
      return 'Error';
    default:
      return 'Idle';
  }
}

export default function App() {
  const [snapshot, setSnapshot] = useState<AppStateSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    let active = true;

    const applySnapshot = (data: AppStateSnapshot) => {
      if (!active) return;
      setSnapshot(data);
      setLoadError(null);
    };

    const fetchInitial = async () => {
      try {
        const res = await fetch('/api/state');
        if (!res.ok) throw new Error(`Server returned ${res.status}`);
        const data = (await res.json()) as AppStateSnapshot;
        applySnapshot(data);
      } catch (err) {
        if (active) {
          setLoadError(err instanceof Error ? err.message : 'Unable to reach bot server.');
        }
      }
    };

    void fetchInitial();

    const evtSource = new EventSource('/api/events');
    evtSource.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data) as AppStateSnapshot;
        applySnapshot(parsed);
      } catch {
        // Ignore malformed SSE payload
      }
    };

    return () => {
      active = false;
      evtSource.close();
    };
  }, []);

  const activityStartedAt = snapshot?.activity.startedAt ?? null;
  const activityPhase = snapshot?.activity.phase ?? 'idle';

  useEffect(() => {
    if (!activityStartedAt || activityPhase === 'idle' || activityPhase === 'error') {
      return;
    }
    setNowMs(Date.now());
    const id = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(id);
  }, [activityStartedAt, activityPhase]);

  const handleReconnect = async () => {
    setReconnecting(true);
    try {
      await fetch('/api/discord/reconnect', { method: 'POST' });
      const res = await fetch('/api/state');
      if (res.ok) {
        setSnapshot((await res.json()) as AppStateSnapshot);
      }
    } finally {
      setReconnecting(false);
    }
  };

  const handleDisconnect = async () => {
    setDisconnecting(true);
    try {
      await fetch('/api/discord/disconnect', { method: 'POST' });
      const res = await fetch('/api/state');
      if (res.ok) {
        setSnapshot((await res.json()) as AppStateSnapshot);
      }
    } finally {
      setDisconnecting(false);
    }
  };

  if (loadError) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0F172A] px-6 text-slate-100">
        <div className="w-full max-w-md rounded-lg border border-rose-500/40 bg-[#161F32] p-6 text-center">
          <p className="font-display text-base font-semibold text-rose-300">Connection Issue</p>
          <p className="mt-2 text-sm text-slate-300">{loadError}</p>
        </div>
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0F172A] px-6 text-sm text-slate-400">
        Loading…
      </div>
    );
  }

  const { discord, activity, personaUpdates } = snapshot;
  const elapsedSec =
    activity.startedAt && activity.phase !== 'idle' && activity.phase !== 'error'
      ? Math.max(0, Math.floor((nowMs - Date.parse(activity.startedAt)) / 1000))
      : 0;
  const isStuck = activity.phase === 'thinking' && elapsedSec >= STUCK_THRESHOLD_SEC;

  const statusTone =
    activity.phase === 'error'
      ? 'text-rose-400'
      : isStuck
        ? 'text-amber-300'
        : activity.phase === 'idle'
          ? 'text-emerald-400'
          : 'text-indigo-300';

  return (
    <div className="min-h-screen bg-[#0F172A] px-6 py-10 text-slate-100">
      <main className="mx-auto w-full max-w-3xl space-y-6">
        <section className="rounded-lg border border-slate-800 bg-[#161F32] p-6">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
            <h1 className="font-display text-lg font-semibold text-slate-100">
              Discord Gateway
            </h1>
            <div className="flex flex-wrap items-center gap-2">
              <a
                href="/api/state/download"
                download="bot-state.json"
                className="inline-flex items-center gap-2 rounded-md border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700 hover:text-white whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-400"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                Download State
              </a>
              <button
                type="button"
                onClick={() => void handleDisconnect()}
                disabled={disconnecting || reconnecting || discord.state === 'disconnected'}
                className="inline-flex items-center gap-2 rounded-md border border-rose-500/40 bg-rose-950/20 px-3.5 py-2 text-xs font-medium text-rose-300 transition-colors hover:bg-rose-950/40 hover:text-rose-200 disabled:opacity-40 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-400"
              >
                <PowerOff
                  className={`h-3.5 w-3.5 ${disconnecting ? 'animate-pulse' : ''}`}
                  aria-hidden="true"
                />
                {disconnecting ? 'Disconnecting…' : 'Disconnect'}
              </button>
              <button
                type="button"
                onClick={() => void handleReconnect()}
                disabled={reconnecting || disconnecting}
                className="inline-flex items-center gap-2 rounded-md bg-[#5865F2] px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-[#4752C4] disabled:opacity-50 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${reconnecting ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                {reconnecting ? 'Reconnecting…' : 'Reconnect'}
              </button>
            </div>
          </div>

          <div className="mt-5 grid gap-6 sm:grid-cols-2">
            <div>
              <p className="text-xs text-slate-400">Gateway State</p>
              <p
                className={`mt-1 text-sm font-semibold ${
                  discord.state === 'connected'
                    ? 'text-emerald-400'
                    : discord.state === 'error'
                      ? 'text-rose-400'
                      : discord.state === 'connecting'
                        ? 'text-amber-300'
                        : 'text-slate-200'
                }`}
              >
                {discord.state === 'connected'
                  ? 'Connected'
                  : discord.state === 'connecting'
                    ? 'Connecting…'
                    : discord.state === 'error'
                      ? 'Connection Error'
                      : discord.tokenConfigured
                        ? 'Disconnected'
                        : 'Token Not Configured'}
              </p>
            </div>

            <div>
              <p className="text-xs text-slate-400">Bot Account</p>
              <p className="mt-1 font-mono text-sm text-slate-200">
                {discord.botTag ?? 'Waiting for token'}
              </p>
            </div>
          </div>

          {discord.lastError && (
            <div
              role="alert"
              className="mt-4 rounded-md border border-rose-500/40 bg-rose-950/30 px-3.5 py-2.5 text-xs text-rose-200"
            >
              {discord.lastError}
            </div>
          )}
        </section>

        <section className="rounded-lg border border-slate-800 bg-[#161F32] p-6">
          <div className="flex flex-wrap items-baseline justify-between gap-4 border-b border-slate-800 pb-4">
            <h2 className="font-display text-lg font-semibold text-slate-100">
              Bot Thoughts &amp; Status
            </h2>
            <div className="flex items-center gap-2 text-xs">
              <span className={`font-semibold ${statusTone}`}>
                {phaseLabel(activity.phase, isStuck)}
              </span>
              {elapsedSec > 0 && (
                <>
                  <span className="text-slate-600" aria-hidden="true">·</span>
                  <span className="font-mono text-slate-300">{elapsedSec}s</span>
                </>
              )}
            </div>
          </div>

          <p className="mt-4 text-sm text-slate-200">{activity.summary}</p>

          {isStuck && (
            <div
              role="alert"
              className="mt-4 rounded-md border border-amber-500/40 bg-amber-950/30 px-3.5 py-2.5 text-xs text-amber-200"
            >
              Stuck thinking: waiting {elapsedSec}s for a model response.
            </div>
          )}

          {activity.phase === 'error' && (
            <div
              role="alert"
              className="mt-4 rounded-md border border-rose-500/40 bg-rose-950/30 px-3.5 py-2.5 text-xs text-rose-200"
            >
              {activity.events[0]?.level === 'error'
                ? activity.events[0].message
                : activity.summary}
            </div>
          )}

          <div className="mt-5 border-t border-slate-800 pt-4">
            {activity.events.length === 0 ? (
              <p className="text-xs text-slate-400">
                No recent activity yet — waiting for an incoming DM.
              </p>
            ) : (
              <ul className="divide-y divide-slate-800/70">
                {activity.events.map((evt) => (
                  <li
                    key={evt.id}
                    className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2 text-xs"
                  >
                    <div className="flex min-w-0 items-baseline gap-2.5">
                      <span
                        className={`shrink-0 font-medium ${
                          evt.level === 'error'
                            ? 'text-rose-400'
                            : evt.level === 'warn'
                              ? 'text-amber-300'
                              : 'text-slate-400'
                        }`}
                      >
                        {evt.level === 'error'
                          ? 'Error'
                          : evt.level === 'warn'
                            ? 'Warn'
                            : 'Note'}
                      </span>
                      <span className="text-slate-600" aria-hidden="true">·</span>
                      <span
                        className={
                          evt.level === 'error'
                            ? 'text-rose-200'
                            : evt.level === 'warn'
                              ? 'text-amber-100'
                              : 'text-slate-200'
                        }
                      >
                        {evt.message}
                      </span>
                    </div>
                    <time
                      dateTime={evt.timestamp}
                      className="shrink-0 font-mono text-slate-500"
                    >
                      {formatTime(evt.timestamp)}
                    </time>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>

        <section className="rounded-lg border border-slate-800 bg-[#161F32] p-6">
          <div className="flex flex-wrap items-baseline justify-between gap-4 border-b border-slate-800 pb-4">
            <h3 className="font-display text-lg font-semibold text-slate-100">
              Persona &amp; Behavior Edits
            </h3>
            <span className="text-xs text-slate-400">
              {personaUpdates.length} update(s) recorded
            </span>
          </div>

          <div className="mt-4">
            {personaUpdates.length === 0 ? (
              <p className="text-xs text-slate-400">
                No persona modifications made by Prawn yet. She can rewrite persona.md when prompted.
              </p>
            ) : (
              <ul className="divide-y divide-slate-800/70">
                {personaUpdates.map((update) => (
                  <li key={update.id} className="py-3 text-xs space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-indigo-300">persona.md rewritten</span>
                      <time dateTime={update.timestamp} className="font-mono text-slate-500">
                        {formatTime(update.timestamp)}
                      </time>
                    </div>
                    <p className="font-mono text-slate-300 bg-slate-900/60 p-2 rounded text-[11px] truncate">
                      {update.preview}
                    </p>
                    <p className="text-[11px] text-slate-500">Total length: {update.fullLength} characters</p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
