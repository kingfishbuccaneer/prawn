import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import type {
  BotSettings,
  ChatMessageItem,
  MessageSource,
  ReminderItem,
  ReminderStatus,
  TaskItem,
  TaskPriority,
  ToolActionSummary,
} from '../shared/types.ts';
import { loadPersona } from './persona.ts';

interface PersistedData {
  tasks: TaskItem[];
  reminders: ReminderItem[];
  messages: ChatMessageItem[];
  settings: BotSettings;
  memory: string;
  summaries: Record<string, string>;
}

interface UpstashConfig {
  url: string;
  token: string;
}

type DirtyDoc = 'settings' | 'memory' | 'tasks' | 'reminders' | 'summaries';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DATA_FILE = path.join(DATA_DIR, 'bot-state.json');
const KEY_PREFIX = 'companion:';
const REDIS_DEBOUNCE_MS = 1000;
const REDIS_RETRY_MS = 15_000;
const REDIS_TIMEOUT_MS = 10_000;
const MAX_MESSAGES_PER_CHANNEL = 150;
const MAX_MESSAGES_TOTAL = 1000;
const MAX_MEMORY_CHARS = 6000;
const MAX_PROMPT_CHARS = 20000;

const ALL_BASE_DOCS: DirtyDoc[] = ['settings', 'memory', 'tasks', 'reminders', 'summaries'];

const DEFAULT_SETTINGS: BotSettings = {
  botName: 'RelayFlash',
  systemPrompt:
    'You are a concise, friendly assistant running inside Discord. Chat naturally with the operator and use your reminder and task tools when asked. (persona.md in the project root overrides this prompt.)',
  triggerMode: 'mention_or_dm',
  allowedChannelIds: [],
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Los_Angeles',
};

let state: PersistedData = {
  tasks: [],
  reminders: [],
  messages: [],
  settings: { ...DEFAULT_SETTINGS },
  memory: '',
  summaries: {},
};

let writeQueue: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();

let redisConfig: UpstashConfig | null = null;
const dirtyDocs = new Set<DirtyDoc>();
const dirtyMessageChannels = new Set<string>();
let redisTimer: ReturnType<typeof setTimeout> | null = null;
let redisFlushInFlight: Promise<void> | null = null;

export function subscribeStateChanges(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyStateChange(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Ignore individual SSE subscriber errors
    }
  }
}

function cleanJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function messageKey(channelId: string): string {
  return `${KEY_PREFIX}messages-${channelId}`;
}

function normalizeSummaries(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key === 'string' && key && typeof val === 'string' && val.trim()) {
      out[key] = val.trim();
    }
  }
  return out;
}

function normalizePersistedData(parsed: Partial<PersistedData>): PersistedData {
  return {
    tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
    reminders: Array.isArray(parsed.reminders) ? parsed.reminders : [],
    messages: Array.isArray(parsed.messages) ? parsed.messages : [],
    memory: typeof parsed.memory === 'string' ? parsed.memory.slice(0, MAX_MEMORY_CHARS) : '',
    summaries: normalizeSummaries(parsed.summaries),
    settings: {
      ...DEFAULT_SETTINGS,
      ...(parsed.settings ?? {}),
      allowedChannelIds: Array.isArray(parsed.settings?.allowedChannelIds)
        ? parsed.settings.allowedChannelIds
        : [],
    },
  };
}

async function writeLocalFile(): Promise<void> {
  const snapshot = cleanJson(state);
  const run = writeQueue.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const tmpFile = path.join(DATA_DIR, `bot-state.${crypto.randomUUID()}.tmp`);
    await fs.writeFile(tmpFile, JSON.stringify(snapshot, null, 2), 'utf8');
    await fs.rename(tmpFile, DATA_FILE);
  });
  writeQueue = run.catch((err) => {
    console.error('Failed to persist local bot state file:', err);
  });
  await run;
}

async function redisCommand<T = unknown>(cfg: UpstashConfig, command: unknown[]): Promise<T> {
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(REDIS_TIMEOUT_MS),
  });
  const bodyText = await res.text();
  if (!res.ok) {
    throw new Error(`Upstash Redis HTTP ${res.status}: ${bodyText.slice(0, 200)}`);
  }
  const parsed = JSON.parse(bodyText) as { result?: T; error?: string };
  if (parsed.error) {
    throw new Error(`Upstash Redis error: ${parsed.error}`);
  }
  return parsed.result as T;
}

async function redisPipeline(cfg: UpstashConfig, commands: unknown[][]): Promise<void> {
  if (commands.length === 0) return;
  for (let i = 0; i < commands.length; i += 200) {
    const chunk = commands.slice(i, i + 200);
    const res = await fetch(`${cfg.url}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(chunk),
      signal: AbortSignal.timeout(REDIS_TIMEOUT_MS),
    });
    const bodyText = await res.text();
    if (!res.ok) {
      throw new Error(`Upstash Redis pipeline HTTP ${res.status}: ${bodyText.slice(0, 200)}`);
    }
    const results = JSON.parse(bodyText) as Array<{ result?: unknown; error?: string }>;
    for (const item of results) {
      if (item?.error) {
        throw new Error(`Upstash Redis pipeline command error: ${item.error}`);
      }
    }
  }
}

async function scanCompanionKeys(cfg: UpstashConfig): Promise<string[]> {
  const found = new Set<string>();
  let cursor = '0';
  do {
    const [nextCursor, keys] = await redisCommand<[string, string[]]>(cfg, [
      'SCAN',
      cursor,
      'MATCH',
      `${KEY_PREFIX}*`,
      'COUNT',
      '200',
    ]);
    cursor = String(nextCursor);
    if (Array.isArray(keys)) {
      for (const k of keys) found.add(k);
    }
  } while (cursor !== '0');
  return [...found];
}

async function commitRedisTargets(
  cfg: UpstashConfig,
  docs: Set<DirtyDoc>,
  messageChannels: Set<string>,
): Promise<void> {
  const commands: unknown[][] = [];

  for (const docKey of docs) {
    switch (docKey) {
      case 'settings':
        commands.push(['SET', `${KEY_PREFIX}settings`, JSON.stringify(state.settings)]);
        break;
      case 'memory':
        commands.push(['SET', `${KEY_PREFIX}memory`, JSON.stringify({ value: state.memory })]);
        break;
      case 'tasks':
        commands.push(['SET', `${KEY_PREFIX}tasks`, JSON.stringify({ items: state.tasks })]);
        break;
      case 'reminders':
        commands.push(['SET', `${KEY_PREFIX}reminders`, JSON.stringify({ items: state.reminders })]);
        break;
      case 'summaries':
        commands.push(['SET', `${KEY_PREFIX}summaries`, JSON.stringify({ items: state.summaries })]);
        break;
    }
  }

  for (const channelId of messageChannels) {
    const key = messageKey(channelId);
    const items = state.messages.filter((m) => m.channelId === channelId);
    if (items.length > 0) {
      commands.push(['SET', key, JSON.stringify({ channelId, items })]);
    } else {
      commands.push(['DEL', key]);
    }
  }

  await redisPipeline(cfg, commands);
}

async function flushRedis(): Promise<void> {
  if (!redisConfig) return;
  if (redisFlushInFlight) {
    await redisFlushInFlight;
    return;
  }

  const run = (async () => {
    while (redisConfig && (dirtyDocs.size > 0 || dirtyMessageChannels.size > 0)) {
      const docsToWrite = new Set(dirtyDocs);
      const channelsToWrite = new Set(dirtyMessageChannels);
      dirtyDocs.clear();
      dirtyMessageChannels.clear();

      try {
        await commitRedisTargets(redisConfig, docsToWrite, channelsToWrite);
      } catch (err) {
        console.error('Failed to persist bot state to Upstash Redis (will retry on next save):', err);
        for (const d of docsToWrite) dirtyDocs.add(d);
        for (const ch of channelsToWrite) dirtyMessageChannels.add(ch);
        scheduleRedisFlush(REDIS_RETRY_MS); // don't wait for the next message to try again
        break;
      }
    }
  })();

  redisFlushInFlight = run;
  try {
    await run;
  } finally {
    redisFlushInFlight = null;
  }
}

function scheduleRedisFlush(delayMs = REDIS_DEBOUNCE_MS): void {
  if (!redisConfig) return;
  if (redisTimer) clearTimeout(redisTimer);
  redisTimer = setTimeout(() => {
    redisTimer = null;
    void flushRedis();
  }, delayMs);
}

/** Write any pending changes to Redis now. Call this on shutdown. */
export async function flushStoreNow(): Promise<void> {
  if (redisTimer) {
    clearTimeout(redisTimer);
    redisTimer = null;
  }
  await flushRedis();
  if (dirtyDocs.size > 0 || dirtyMessageChannels.size > 0) await flushRedis();
}

function markDirty(target?: { docs?: DirtyDoc[]; messageChannels?: string[] }): void {
  if (!target) {
    for (const docKey of ALL_BASE_DOCS) dirtyDocs.add(docKey);
    for (const msg of state.messages) dirtyMessageChannels.add(msg.channelId);
    return;
  }
  if (target.docs) {
    for (const docKey of target.docs) dirtyDocs.add(docKey);
  }
  if (target.messageChannels) {
    for (const ch of target.messageChannels) dirtyMessageChannels.add(ch);
  }
}

async function persist(target?: { docs?: DirtyDoc[]; messageChannels?: string[] }): Promise<void> {
  if (redisConfig) {
    markDirty(target);
    scheduleRedisFlush();
  }
  try {
    await writeLocalFile();
  } catch (err) {
    console.error('Local fallback file write failed:', err);
  }
}

async function readLocalStateFile(): Promise<{ exists: boolean; data: PersistedData | null }> {
  try {
    const raw = await fs.readFile(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedData>;
    return { exists: true, data: normalizePersistedData(parsed) };
  } catch (err) {
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr.code !== 'ENOENT') {
      console.error('Failed to read store file, starting fresh:', err);
      try {
        await fs.rename(DATA_FILE, path.join(DATA_DIR, `bot-state.corrupt-${Date.now()}.json`));
      } catch {
        // nothing to back up
      }
    }
    return { exists: false, data: null };
  }
}

function cleanEnvVal(val: string | undefined, varName?: string): string {
  let s = (val ?? '').trim();
  if (varName && s.startsWith(`${varName}=`)) {
    s = s.slice(varName.length + 1).trim();
  }
  s = s.replace(/^=+/, '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function getUpstashConfigFromEnv(): UpstashConfig | null {
  const url = cleanEnvVal(
    process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || process.env.UPSTASH_URL,
    'UPSTASH_REDIS_REST_URL',
  ).replace(/\/+$/, '');
  const token = cleanEnvVal(
    process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || process.env.UPSTASH_TOKEN,
    'UPSTASH_REDIS_REST_TOKEN',
  );
  if (!url || !token) return null;
  return { url, token };
}

export async function initStore(): Promise<void> {
  const local = await readLocalStateFile();
  if (local.data) {
    state = local.data;
  }

  let usingRedis = false;
  const cfg = getUpstashConfigFromEnv();
  if (cfg) {
    try {
      const keys = await scanCompanionKeys(cfg);
      if (keys.length > 0) {
        const values = await redisCommand<Array<string | null>>(cfg, ['MGET', ...keys]);
        let settings = { ...DEFAULT_SETTINGS };
        let memory = '';
        let tasks: TaskItem[] = [];
        let reminders: ReminderItem[] = [];
        let summaries: Record<string, string> = {};
        const messages: ChatMessageItem[] = [];

        for (let i = 0; i < keys.length; i++) {
          const key = keys[i];
          const raw = values[i];
          if (typeof raw !== 'string') continue;
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            continue;
          }

          if (key === `${KEY_PREFIX}settings`) {
            settings = {
              ...DEFAULT_SETTINGS,
              ...(parsed as Partial<BotSettings>),
              allowedChannelIds: Array.isArray(parsed.allowedChannelIds)
                ? parsed.allowedChannelIds.filter((id): id is string => typeof id === 'string')
                : [],
            };
          } else if (key === `${KEY_PREFIX}memory`) {
            memory = typeof parsed.value === 'string' ? parsed.value.slice(0, MAX_MEMORY_CHARS) : '';
          } else if (key === `${KEY_PREFIX}tasks`) {
            tasks = Array.isArray(parsed.items) ? (parsed.items as TaskItem[]) : [];
          } else if (key === `${KEY_PREFIX}reminders`) {
            reminders = Array.isArray(parsed.items) ? (parsed.items as ReminderItem[]) : [];
          } else if (key === `${KEY_PREFIX}summaries`) {
            summaries = normalizeSummaries(parsed.items);
          } else if (key.startsWith(`${KEY_PREFIX}messages-`) && Array.isArray(parsed.items)) {
            messages.push(...(parsed.items as ChatMessageItem[]));
          }
        }

        messages.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
        state = {
          tasks,
          reminders,
          messages: messages.slice(-MAX_MESSAGES_TOTAL),
          settings,
          memory,
          summaries,
        };
        redisConfig = cfg;
        usingRedis = true;
        await writeLocalFile().catch((err) => {
          console.error('Failed to sync local cache from Upstash Redis:', err);
        });
      } else {
        // Redis is empty: migrate existing data/bot-state.json once if present, or seed initial keys.
        const docsToMigrate = new Set<DirtyDoc>(ALL_BASE_DOCS);
        const channelsToMigrate = new Set<string>(state.messages.map((m) => m.channelId));
        await commitRedisTargets(cfg, docsToMigrate, channelsToMigrate);
        redisConfig = cfg;
        usingRedis = true;
        if (!local.exists) {
          await writeLocalFile().catch(() => undefined);
        }
      }
    } catch (err) {
      console.error('Upstash Redis initialization failed, falling back to local file:', err);
      redisConfig = null;
      usingRedis = false;
    }
  }

  if (!usingRedis && !local.exists) {
    await writeLocalFile().catch((err) => {
      console.error('Failed to initialize local bot state file:', err);
    });
  }

  console.log(
    usingRedis
      ? 'Storage: Upstash Redis'
      : 'Storage: local file only (data will be lost on restart)',
  );

  // Check persona.md once at startup so missing-file warning prints once per run/restart.
  await loadPersona({ name: state.settings.botName, operator: 'Operator' }, state.settings.systemPrompt);
}

export function getTodayDateString(timeZone = state.settings.timezone): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (year && month && day) {
      return `${year}-${month}-${day}`;
    }
  } catch {
    // Fallback to UTC ISO date
  }
  return new Date().toISOString().slice(0, 10);
}

export function getPersistedSnapshot(): PersistedData {
  return {
    tasks: [...state.tasks],
    reminders: [...state.reminders],
    messages: [...state.messages],
    settings: {
      ...state.settings,
      allowedChannelIds: [...state.settings.allowedChannelIds],
    },
    memory: state.memory,
    summaries: { ...state.summaries },
  };
}

export function getMemory(): string {
  return state.memory;
}

export async function setMemory(text: string): Promise<string> {
  state.memory = text.trim().slice(0, MAX_MEMORY_CHARS);
  await persist({ docs: ['memory'] });
  notifyStateChange();
  return state.memory;
}

export function getSummary(channelId: string): string {
  return state.summaries[channelId] ?? '';
}

export async function setSummary(channelId: string, text: string): Promise<string> {
  const trimmed = text.trim();
  if (trimmed) {
    state.summaries = { ...state.summaries, [channelId]: trimmed };
  } else {
    const { [channelId]: _removed, ...rest } = state.summaries;
    state.summaries = rest;
  }
  await persist({ docs: ['summaries'] });
  notifyStateChange();
  return trimmed;
}

export function getSettings(): BotSettings {
  return {
    ...state.settings,
    allowedChannelIds: [...state.settings.allowedChannelIds],
  };
}

export async function updateSettings(patch: Partial<BotSettings>): Promise<BotSettings> {
  const next: BotSettings = {
    ...state.settings,
    botName:
      typeof patch.botName === 'string' && patch.botName.trim().length > 0
        ? patch.botName.trim().slice(0, 48)
        : state.settings.botName,
    systemPrompt:
      typeof patch.systemPrompt === 'string' && patch.systemPrompt.trim().length > 0
        ? patch.systemPrompt.trim().slice(0, MAX_PROMPT_CHARS)
        : state.settings.systemPrompt,
    triggerMode:
      patch.triggerMode === 'mention_or_dm' || patch.triggerMode === 'all_in_allowed'
        ? patch.triggerMode
        : state.settings.triggerMode,
    allowedChannelIds: Array.isArray(patch.allowedChannelIds)
      ? patch.allowedChannelIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : state.settings.allowedChannelIds,
    timezone:
      typeof patch.timezone === 'string' && patch.timezone.trim().length > 0
        ? patch.timezone.trim().slice(0, 64)
        : state.settings.timezone,
  };
  state.settings = next;
  await persist({ docs: ['settings'] });
  notifyStateChange();
  return getSettings();
}

export async function addMessage(input: {
  channelId: string;
  channelName: string;
  source: MessageSource;
  role: 'user' | 'assistant' | 'reminder';
  authorName: string;
  content: string;
  toolsUsed?: ToolActionSummary[];
}): Promise<ChatMessageItem> {
  const msg: ChatMessageItem = {
    id: crypto.randomUUID(),
    channelId: input.channelId,
    channelName: input.channelName,
    source: input.source,
    role: input.role,
    authorName: input.authorName,
    content: input.content,
    timestamp: new Date().toISOString(),
    toolsUsed: input.toolsUsed,
  };
  const affectedChannels = new Set<string>([input.channelId]);
  state.messages = [...state.messages, msg];
  const inChannel = state.messages.filter((m) => m.channelId === input.channelId);
  if (inChannel.length > MAX_MESSAGES_PER_CHANNEL) {
    const drop = new Set(
      inChannel.slice(0, inChannel.length - MAX_MESSAGES_PER_CHANNEL).map((m) => m.id),
    );
    state.messages = state.messages.filter((m) => !drop.has(m.id));
  }
  if (state.messages.length > MAX_MESSAGES_TOTAL) {
    const overflow = state.messages.length - MAX_MESSAGES_TOTAL;
    for (const dropped of state.messages.slice(0, overflow)) {
      affectedChannels.add(dropped.channelId);
    }
    state.messages = state.messages.slice(-MAX_MESSAGES_TOTAL);
  }
  await persist({ messageChannels: [...affectedChannels] });
  notifyStateChange();
  return msg;
}

export function getRecentChannelMessages(channelId: string, limit = 16): ChatMessageItem[] {
  return state.messages.filter((m) => m.channelId === channelId).slice(-limit);
}

export async function removeChannelMessagesByIds(channelId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const idSet = new Set(ids);
  const before = state.messages.length;
  state.messages = state.messages.filter((m) => !(m.channelId === channelId && idSet.has(m.id)));
  if (state.messages.length === before) return;
  await persist({ messageChannels: [channelId] });
  notifyStateChange();
}

export async function clearChannelMessages(channelId: string): Promise<void> {
  state.messages = state.messages.filter((m) => m.channelId !== channelId);
  await persist({ messageChannels: [channelId] });
  notifyStateChange();
}

export function listTasks(filter?: {
  status?: 'open' | 'completed' | 'all';
  dueDate?: string;
}): TaskItem[] {
  let items = [...state.tasks];
  if (filter?.status === 'open') {
    items = items.filter((t) => !t.completed);
  } else if (filter?.status === 'completed') {
    items = items.filter((t) => t.completed);
  }
  if (filter?.dueDate) {
    items = items.filter((t) => t.dueDate === filter.dueDate);
  }
  return items.sort((a, b) => {
    if (a.completed !== b.completed) return a.completed ? 1 : -1;
    const priorityRank: Record<TaskPriority, number> = { high: 0, medium: 1, low: 2 };
    if (priorityRank[a.priority] !== priorityRank[b.priority]) {
      return priorityRank[a.priority] - priorityRank[b.priority];
    }
    return b.createdAt.localeCompare(a.createdAt);
  });
}

export async function createTask(input: {
  title: string;
  notes?: string;
  priority?: TaskPriority;
  dueDate?: string;
  source: MessageSource;
  channelId: string;
  channelName: string;
  createdBy: string;
}): Promise<TaskItem> {
  const validPriority: TaskPriority =
    input.priority === 'low' || input.priority === 'medium' || input.priority === 'high'
      ? input.priority
      : 'medium';
  const task: TaskItem = {
    id: crypto.randomUUID().slice(0, 8),
    title: input.title.trim().slice(0, 200),
    notes: input.notes?.trim().slice(0, 500) || undefined,
    priority: validPriority,
    dueDate:
      input.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(input.dueDate)
        ? input.dueDate
        : getTodayDateString(),
    completed: false,
    source: input.source,
    channelId: input.channelId,
    channelName: input.channelName,
    createdBy: input.createdBy,
    createdAt: new Date().toISOString(),
  };
  state.tasks = [task, ...state.tasks];
  await persist({ docs: ['tasks'] });
  notifyStateChange();
  return task;
}

export function findTaskByQuery(query: string): TaskItem | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return undefined;
  return (
    state.tasks.find((t) => t.id.toLowerCase() === q) ??
    state.tasks.find((t) => t.title.toLowerCase() === q) ??
    state.tasks.find((t) => t.title.toLowerCase().includes(q))
  );
}

/** Exact id, then exact title, then substring. Returns every match so callers can detect ambiguity. */
export function findTasksByQuery(query: string): TaskItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const byId = state.tasks.filter((t) => t.id.toLowerCase() === q);
  if (byId.length > 0) return byId;
  const byTitle = state.tasks.filter((t) => t.title.toLowerCase() === q);
  if (byTitle.length > 0) return byTitle;
  return state.tasks.filter((t) => t.title.toLowerCase().includes(q));
}

export async function updateTask(
  id: string,
  patch: { title?: string; notes?: string; priority?: TaskPriority; dueDate?: string; completed?: boolean },
): Promise<TaskItem | null> {
  const idx = state.tasks.findIndex((t) => t.id === id);
  if (idx === -1) return null;
  const current = state.tasks[idx];
  const nextCompleted = typeof patch.completed === 'boolean' ? patch.completed : current.completed;
  const updated: TaskItem = {
    ...current,
    title:
      typeof patch.title === 'string' && patch.title.trim().length > 0
        ? patch.title.trim().slice(0, 200)
        : current.title,
    notes: typeof patch.notes === 'string' ? patch.notes.trim().slice(0, 500) || undefined : current.notes,
    priority:
      patch.priority === 'low' || patch.priority === 'medium' || patch.priority === 'high'
        ? patch.priority
        : current.priority,
    dueDate:
      patch.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(patch.dueDate) ? patch.dueDate : current.dueDate,
    completed: nextCompleted,
    completedAt: nextCompleted ? current.completedAt ?? new Date().toISOString() : undefined,
  };
  state.tasks = state.tasks.map((t) => (t.id === id ? updated : t));
  await persist({ docs: ['tasks'] });
  notifyStateChange();
  return updated;
}

export async function deleteTask(id: string): Promise<boolean> {
  const before = state.tasks.length;
  state.tasks = state.tasks.filter((t) => t.id !== id);
  if (state.tasks.length === before) return false;
  await persist({ docs: ['tasks'] });
  notifyStateChange();
  return true;
}

export function listReminders(status?: ReminderStatus | 'all'): ReminderItem[] {
  let items = [...state.reminders];
  if (status && status !== 'all') {
    items = items.filter((r) => r.status === status);
  }
  return items.sort((a, b) => a.dueAt.localeCompare(b.dueAt));
}

export async function createReminder(input: {
  title: string;
  dueAt: string;
  source: MessageSource;
  channelId: string;
  channelName: string;
  userId: string;
  userName: string;
}): Promise<ReminderItem> {
  const reminder: ReminderItem = {
    id: crypto.randomUUID().slice(0, 8),
    title: input.title.trim().slice(0, 240),
    dueAt: new Date(input.dueAt).toISOString(),
    status: 'scheduled',
    source: input.source,
    channelId: input.channelId,
    channelName: input.channelName,
    userId: input.userId,
    userName: input.userName,
    createdAt: new Date().toISOString(),
  };
  state.reminders = [reminder, ...state.reminders];
  await persist({ docs: ['reminders'] });
  notifyStateChange();
  return reminder;
}

export function findReminderByQuery(query: string): ReminderItem | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return undefined;
  return (
    state.reminders.find((r) => r.id.toLowerCase() === q) ??
    state.reminders.find((r) => r.title.toLowerCase() === q) ??
    state.reminders.find((r) => r.title.toLowerCase().includes(q))
  );
}

export function findRemindersByQuery(query: string): ReminderItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const byId = state.reminders.filter((r) => r.id.toLowerCase() === q);
  if (byId.length > 0) return byId;
  const byTitle = state.reminders.filter((r) => r.title.toLowerCase() === q);
  if (byTitle.length > 0) return byTitle;
  return state.reminders.filter((r) => r.title.toLowerCase().includes(q));
}

export async function updateReminderStatus(
  id: string,
  status: ReminderStatus,
  sentAt?: string,
): Promise<ReminderItem | null> {
  const idx = state.reminders.findIndex((r) => r.id === id);
  if (idx === -1) return null;
  const current = state.reminders[idx];
  const updated: ReminderItem = {
    ...current,
    status,
    sentAt: sentAt ?? current.sentAt,
  };
  state.reminders = state.reminders.map((r) => (r.id === id ? updated : r));
  await persist({ docs: ['reminders'] });
  notifyStateChange();
  return updated;
}

export async function deleteReminder(id: string): Promise<boolean> {
  const before = state.reminders.length;
  state.reminders = state.reminders.filter((r) => r.id !== id);
  if (state.reminders.length === before) return false;
  await persist({ docs: ['reminders'] });
  notifyStateChange();
  return true;
}

export function getDueScheduledReminders(nowMs = Date.now()): ReminderItem[] {
  return state.reminders.filter(
    (r) => r.status === 'scheduled' && new Date(r.dueAt).getTime() <= nowMs,
  );
}
