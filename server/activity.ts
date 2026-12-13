import crypto from 'crypto';
import type { BotActivityEvent, BotActivityPhase, BotActivitySnapshot } from '../shared/types.ts';
import { notifyStateChange } from './store.ts';

const MAX_EVENTS = 20;

let activity: BotActivitySnapshot = {
  phase: 'idle',
  summary: 'Idle — waiting for a DM',
  startedAt: null,
  updatedAt: new Date().toISOString(),
  events: [],
};

function appendEvent(level: BotActivityEvent['level'], message: string): void {
  const evt: BotActivityEvent = {
    id: crypto.randomUUID().slice(0, 8),
    level,
    message,
    timestamp: new Date().toISOString(),
  };
  activity = {
    ...activity,
    events: [evt, ...activity.events].slice(0, MAX_EVENTS),
  };
}

export function getActivitySnapshot(): BotActivitySnapshot {
  return {
    ...activity,
    events: [...activity.events],
  };
}

export function setBotActivity(
  phase: BotActivityPhase,
  summary: string,
  eventMessage?: string,
  level: BotActivityEvent['level'] = phase === 'error' ? 'error' : 'info',
): void {
  const now = new Date().toISOString();
  const keepStartedAt =
    phase === 'idle'
      ? null
      : phase === activity.phase && activity.startedAt
        ? activity.startedAt
        : now;

  activity = {
    ...activity,
    phase,
    summary,
    startedAt: keepStartedAt,
    updatedAt: now,
  };
  if (eventMessage) {
    appendEvent(level, eventMessage);
  }
  notifyStateChange();
}

export function finishBotActivity(eventMessage?: string): void {
  const now = new Date().toISOString();
  activity = {
    ...activity,
    phase: 'idle',
    summary: 'Idle — waiting for a DM',
    startedAt: null,
    updatedAt: now,
  };
  if (eventMessage) {
    appendEvent('info', eventMessage);
  }
  notifyStateChange();
}

export function failBotActivity(summary: string, eventMessage: string): void {
  const now = new Date().toISOString();
  activity = {
    ...activity,
    phase: 'error',
    summary,
    startedAt: null,
    updatedAt: now,
  };
  appendEvent('error', eventMessage);
  notifyStateChange();
}

export function recordActivityEvent(
  level: BotActivityEvent['level'],
  message: string,
): void {
  activity = {
    ...activity,
    updatedAt: new Date().toISOString(),
  };
  appendEvent(level, message);
  notifyStateChange();
}
