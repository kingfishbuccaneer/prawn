import {
  FunctionDeclaration,
  GoogleGenAI,
  HarmBlockThreshold,
  HarmCategory,
  Type,
  type Content,
  type GenerateContentConfig,
  type GenerateContentResponse,
  type Part,
  type ThinkingLevel,
} from '@google/genai';
import type { MessageSource, TaskPriority, ToolActionSummary } from '../shared/types.ts';
import {
  addMessage,
  createReminder,
  createTask,
  deleteReminder,
  deleteTask,
  findRemindersByQuery,
  findTasksByQuery,
  getMemory,
  getPersistedSnapshot,
  getRecentChannelMessages,
  getSettings,
  getSummary,
  getTodayDateString,
  listReminders,
  listTasks,
  removeChannelMessagesByIds,
  setMemory,
  setSummary,
  updateReminderStatus,
  updateTask,
} from './store.ts';
import { fetchDiscordChannelHistory, getDiscordStatus, updatePresence } from './discordBot.ts';
import { formatLocal, parseIsoInZone, zonedLocalToDate } from './time.ts';
import { loadPersona, getRawPersonaText } from './persona.ts';
import { VOICE } from './voice.ts';
import {
  failBotActivity,
  finishBotActivity,
  recordActivityEvent,
  setBotActivity,
} from './activity.ts';
import { searchWikipedia } from './wikipedia.ts';
import { searchWeb } from './webSearch.ts';

// Override with GEMINI_MODEL in your secrets if the model id changes.
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_LITE_MODEL = 'gemini-4-hydrogen';
const MODEL = process.env.GEMINI_MODEL?.trim() || DEFAULT_MODEL;
const MAX_OUTPUT_TOKENS = 1200; // thinking tokens count against this, so keep headroom
const MAX_TOOL_ROUNDS = 5;
const HISTORY_LIMIT = 16;
const SUMMARIZE_THRESHOLD = 40;
const STUCK_THINKING_MS = 25_000;
const SUMMARY_INSTRUCTION =
  'Update the running summary of this chat. Merge the existing summary with the older messages below. Keep facts about the operator, decisions, open threads, promises, and how the two of them relate. Plain terse English, under 200 words, no new facts, no commentary.';
const summarizingChannels = new Set<string>();
const modelCooldownUntil = new Map<string, number>();
const channelFallbackMap = new Map<string, { lastSwitchNotice: number; lastTiredNotice: number }>();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function getAiClient(): GoogleGenAI {
  const apiKey = (process.env.GEMINI_API_KEY || process.env.API_KEY || '').trim();
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Open Settings > Secrets in AI Studio to attach your Gemini API key.',
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

const CUSTOM_SAFETY_SETTINGS = [
  {
    category: HarmCategory.HARM_CATEGORY_HARASSMENT,
    threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH,
  },
  {
    category: HarmCategory.HARM_CATEGORY_HATE_SPEECH,
    threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH,
  },
  {
    category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
    threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH,
  },
  {
    category: HarmCategory.HARM_CATEGORY_CIVIC_INTEGRITY,
    threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH,
  },
  {
    category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
    threshold: HarmBlockThreshold.BLOCK_NONE,
  },
];

/** Chat doesn't need deep reasoning. Set THINKING_LEVEL=off in secrets to omit it entirely. */
function baseConfig(model: string): GenerateContentConfig {
  const config: GenerateContentConfig = {
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    safetySettings: CUSTOM_SAFETY_SETTINGS,
  };
  const rawEnv = process.env.THINKING_LEVEL;
  if (model === FALLBACK_LITE_MODEL && (rawEnv === undefined || rawEnv.trim() === '')) {
    return config;
  }
  const level = (rawEnv ?? 'LOW').trim().toUpperCase();
  if (level !== 'OFF' && level !== '') {
    config.thinkingConfig = { thinkingLevel: level as ThinkingLevel };
  }
  return config;
}

const toolDeclarations: FunctionDeclaration[] = [
  {
    name: 'create_reminder',
    description:
      'Schedule a reminder for the operator in the current chat. Give exactly one time: dueInMinutes for relative times ("in 10 minutes"), or dueLocal for clock times. If the operator gave no time, ask them instead of guessing.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING, description: 'What the reminder is about, concise and clear.' },
        dueInMinutes: {
          type: Type.NUMBER,
          description: 'Minutes from now when the reminder should fire (minimum 0.1).',
        },
        dueLocal: {
          type: Type.STRING,
          description:
            "Local date and time in the operator's timezone as YYYY-MM-DD HH:mm (24-hour). Preferred for clock times.",
        },
        dueAtIso: {
          type: Type.STRING,
          description:
            'ISO-8601 timestamp. Use only if dueLocal does not fit. Include a timezone offset or Z.',
        },
      },
      required: ['title'],
    },
  },
  {
    name: 'list_reminders',
    description: 'List reminders filtered by status.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        status: {
          type: Type.STRING,
          description: 'Filter: "scheduled", "sent", "completed", "cancelled", or "all". Defaults to "scheduled".',
        },
      },
    },
  },
  {
    name: 'complete_reminder',
    description: 'Mark a reminder completed or cancelled, by ID or title.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: 'Reminder ID or title.' },
        status: { type: Type.STRING, description: '"completed" or "cancelled". Defaults to "completed".' },
      },
      required: ['query'],
    },
  },
  {
    name: 'delete_reminder',
    description:
      'Delete a reminder permanently. Use the exact ID or exact title. If several reminders match, this fails and lists them so you can ask which one.',
    parameters: {
      type: Type.OBJECT,
      properties: { query: { type: Type.STRING, description: 'Reminder ID or exact title.' } },
      required: ['query'],
    },
  },
  {
    name: 'create_task',
    description: 'Create a daily task for the operator.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING, description: 'The task title.' },
        priority: { type: Type.STRING, description: '"low", "medium", or "high". Defaults to "medium".' },
        dueDate: { type: Type.STRING, description: 'YYYY-MM-DD. Defaults to today.' },
        notes: { type: Type.STRING, description: 'Optional short notes.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'list_tasks',
    description: 'List tasks, optionally filtered by status or due date.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        status: { type: Type.STRING, description: '"open", "completed", or "all". Defaults to "open".' },
        dueDate: { type: Type.STRING, description: 'Optional YYYY-MM-DD filter.' },
      },
    },
  },
  {
    name: 'update_task',
    description:
      'Mark a task done or not done, or change its title, notes, priority, or due date. If several tasks match the query, this fails and lists them.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: 'Task ID or title.' },
        completed: { type: Type.BOOLEAN, description: 'true to mark done, false to reopen.' },
        priority: { type: Type.STRING, description: '"low", "medium", or "high".' },
        title: { type: Type.STRING, description: 'New title.' },
        notes: { type: Type.STRING, description: 'New notes.' },
        dueDate: { type: Type.STRING, description: 'New YYYY-MM-DD date.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'delete_task',
    description:
      'Delete a task permanently. Use the exact ID or exact title. If several tasks match, this fails and lists them so you can ask which one.',
    parameters: {
      type: Type.OBJECT,
      properties: { query: { type: Type.STRING, description: 'Task ID or exact title.' } },
      required: ['query'],
    },
  },
  {
    name: 'update_memory',
    description:
      'Replace your private memory notes with a new complete version. Use it when you learn something durable about the operator or when things between you change. Send the full updated notes, not a diff. Keep them under 500 words, terse English: fragments and key: value lines, no filler, drop anything stale. Never store passwords, tokens, ID numbers.',
    parameters: {
      type: Type.OBJECT,
      properties: { text: { type: Type.STRING, description: 'The complete new memory notes.' } },
      required: ['text'],
    },
  },
  {
    name: 'read_chat_logs',
    description:
      'Read stored conversation logs, rolling summaries, and live Discord message history for the current channel, another channel, or across all channels. Returns the latest 30 messages by default (max 100). Use the query parameter to find specific things instead of reading everything.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        channel: {
          type: Type.STRING,
          description: '"current" (default), "all", or a Discord channel name or ID.',
        },
        query: {
          type: Type.STRING,
          description: 'Optional keyword or phrase to filter matching messages.',
        },
        limit: {
          type: Type.NUMBER,
          description: 'Max messages to return (1-100, defaults to 30).',
        },
      },
    },
  },
  {
    name: 'search_web',
    description:
      'Perform a live web search for current events, facts, news, scores, or general queries. Use ONLY when the operator explicitly asks you to search the web, look up, check, or google something.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'The search query.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'search_wikipedia',
    description:
      'Search Wikipedia and fetch an article summary for encyclopedic facts, concepts, historical events, people, places, or definitions. Use ONLY when the operator explicitly asks to search or check Wikipedia or look up a topic.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'The topic, person, place, or concept to search on Wikipedia.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'read_persona',
    description:
      'Read the raw contents of persona.md to inspect Prawn\'s current rules, behavioral guidelines, and personality configuration when asked by the operator.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
];

export interface ChatTurnContext {
  channelId: string;
  channelName: string;
  source: MessageSource;
  userId: string;
  authorName: string;
  userMessage: string;
  isDm?: boolean;
}

type ToolResult = { result: Record<string, unknown>; summary: ToolActionSummary };

function failure(tool: string, error: string, summary: string, extra: Record<string, unknown> = {}): ToolResult {
  return { result: { error, ...extra }, summary: { tool, summary, ok: false } };
}

/** Resolve a query to exactly one item, or explain why not. */
function pickOne<T extends { id: string; title: string }>(
  tool: string,
  kind: string,
  query: string,
  matches: T[],
): { item: T } | { fail: ToolResult } {
  if (matches.length === 1) return { item: matches[0] };
  if (matches.length === 0) {
    return { fail: failure(tool, `No ${kind} matching "${query}" was found.`, `${kind} "${query}" not found`) };
  }
  return {
    fail: failure(
      tool,
      `"${query}" matches ${matches.length} ${kind}s. Ask the operator which one, then retry with the exact ID.`,
      `"${query}" matched ${matches.length} ${kind}s`,
      { candidates: matches.slice(0, 8).map((m) => ({ id: m.id, title: m.title })) },
    ),
  };
}

async function executeToolCall(
  name: string,
  args: Record<string, unknown>,
  ctx: ChatTurnContext,
): Promise<ToolResult> {
  try {
    const tz = getSettings().timezone;
    switch (name) {
      case 'create_reminder': {
        const title = String(args.title ?? '').trim();
        if (!title) return failure(name, 'Reminder title is required.', 'Missing reminder title');

        let target: Date | null = null;
        if (typeof args.dueInMinutes === 'number' && Number.isFinite(args.dueInMinutes)) {
          target = new Date(Date.now() + Math.max(0.1, args.dueInMinutes) * 60_000);
        } else if (typeof args.dueLocal === 'string' && args.dueLocal.trim()) {
          target = zonedLocalToDate(args.dueLocal, tz);
          if (!target) return failure(name, 'dueLocal must look like YYYY-MM-DD HH:mm.', 'Invalid reminder time');
        } else if (typeof args.dueAtIso === 'string' && args.dueAtIso.trim()) {
          target = parseIsoInZone(args.dueAtIso, tz);
          if (!target) return failure(name, 'Invalid dueAtIso timestamp.', 'Invalid reminder time');
        } else {
          return failure(name, 'No time was given. Ask the operator when they want it.', 'No reminder time given');
        }
        if (target.getTime() < Date.now() - 30_000) {
          return failure(name, 'That time is in the past. Ask the operator for a future time.', 'Reminder time was in the past');
        }

        const created = await createReminder({
          title,
          dueAt: target.toISOString(),
          source: ctx.source,
          channelId: ctx.channelId,
          channelName: ctx.channelName,
          userId: ctx.userId,
          userName: ctx.authorName,
        });
        const when = formatLocal(target, tz);
        return {
          result: { reminder: created, dueLocalDisplay: when, timezone: tz },
          summary: { tool: name, summary: `Scheduled reminder "${created.title}" for ${when} (${created.id})`, ok: true },
        };
      }

      case 'list_reminders': {
        const raw = String(args.status ?? 'scheduled');
        const status =
          raw === 'scheduled' || raw === 'sent' || raw === 'completed' || raw === 'cancelled' || raw === 'all'
            ? raw
            : 'scheduled';
        const items = listReminders(status).map((r) => ({ ...r, dueLocalDisplay: formatLocal(new Date(r.dueAt), tz) }));
        return {
          result: { reminders: items, count: items.length, timezone: tz },
          summary: { tool: name, summary: `Checked ${items.length} ${status} reminder(s)`, ok: true },
        };
      }

      case 'complete_reminder': {
        const query = String(args.query ?? '').trim();
        const picked = pickOne(name, 'reminder', query, findRemindersByQuery(query));
        if ('fail' in picked) return picked.fail;
        const status = args.status === 'cancelled' ? 'cancelled' : 'completed';
        const updated = await updateReminderStatus(picked.item.id, status);
        return {
          result: { reminder: updated },
          summary: { tool: name, summary: `Marked reminder "${picked.item.title}" ${status}`, ok: true },
        };
      }

      case 'delete_reminder': {
        const query = String(args.query ?? '').trim();
        const picked = pickOne(name, 'reminder', query, findRemindersByQuery(query));
        if ('fail' in picked) return picked.fail;
        await deleteReminder(picked.item.id);
        return {
          result: { deletedId: picked.item.id, title: picked.item.title },
          summary: { tool: name, summary: `Deleted reminder "${picked.item.title}"`, ok: true },
        };
      }

      case 'create_task': {
        const title = String(args.title ?? '').trim();
        if (!title) return failure(name, 'Task title is required.', 'Missing task title');
        const rawPriority = String(args.priority ?? 'medium').toLowerCase();
        const priority: TaskPriority =
          rawPriority === 'high' || rawPriority === 'low' || rawPriority === 'medium' ? rawPriority : 'medium';
        const task = await createTask({
          title,
          notes: typeof args.notes === 'string' ? args.notes : undefined,
          priority,
          dueDate: typeof args.dueDate === 'string' ? args.dueDate : undefined,
          source: ctx.source,
          channelId: ctx.channelId,
          channelName: ctx.channelName,
          createdBy: ctx.authorName,
        });
        return {
          result: { task },
          summary: { tool: name, summary: `Added task "${task.title}" [${task.priority}]`, ok: true },
        };
      }

      case 'list_tasks': {
        const raw = String(args.status ?? 'open');
        const status = raw === 'open' || raw === 'completed' || raw === 'all' ? raw : 'open';
        const dueDate = typeof args.dueDate === 'string' ? args.dueDate : undefined;
        const tasks = listTasks({ status, dueDate });
        return {
          result: { tasks, count: tasks.length, today: getTodayDateString() },
          summary: { tool: name, summary: `Listed ${tasks.length} ${status} task(s)`, ok: true },
        };
      }

      case 'update_task': {
        const query = String(args.query ?? '').trim();
        const picked = pickOne(name, 'task', query, findTasksByQuery(query));
        if ('fail' in picked) return picked.fail;
        const rawPriority = typeof args.priority === 'string' ? args.priority.toLowerCase() : undefined;
        const priority: TaskPriority | undefined =
          rawPriority === 'high' || rawPriority === 'low' || rawPriority === 'medium' ? rawPriority : undefined;
        const updated = await updateTask(picked.item.id, {
          completed: typeof args.completed === 'boolean' ? args.completed : undefined,
          priority,
          title: typeof args.title === 'string' ? args.title : undefined,
          notes: typeof args.notes === 'string' ? args.notes : undefined,
          dueDate: typeof args.dueDate === 'string' ? args.dueDate : undefined,
        });
        return {
          result: { task: updated },
          summary: { tool: name, summary: `Updated task "${updated?.title ?? picked.item.title}"`, ok: true },
        };
      }

      case 'delete_task': {
        const query = String(args.query ?? '').trim();
        const picked = pickOne(name, 'task', query, findTasksByQuery(query));
        if ('fail' in picked) return picked.fail;
        await deleteTask(picked.item.id);
        return {
          result: { deletedId: picked.item.id, title: picked.item.title },
          summary: { tool: name, summary: `Deleted task "${picked.item.title}"`, ok: true },
        };
      }

      case 'update_memory': {
        const text = String(args.text ?? '').trim();
        if (!text) return failure(name, 'text is required.', 'Empty memory update');
        const saved = await setMemory(text);
        return {
          result: { saved: true, chars: saved.length },
          summary: { tool: name, summary: 'Updated memory notes', ok: true },
        };
      }

      case 'read_chat_logs': {
        const rawChannel = typeof args.channel === 'string' ? args.channel.trim() : 'current';
        const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
        const limit =
          typeof args.limit === 'number' && Number.isFinite(args.limit)
            ? Math.max(1, Math.min(100, Math.floor(args.limit)))
            : 30;
        const snapshot = getPersistedSnapshot();
        const clip = (text: string): string => (text.length > 500 ? `${text.slice(0, 500)}…` : text);

        type LogEntry = {
          channelId: string;
          channelName: string;
          role: string;
          authorName: string;
          content: string;
          timestamp: string;
          localTime: string;
        };

        const toEntry = (m: {
          channelId: string;
          channelName: string;
          role: string;
          authorName: string;
          content: string;
          timestamp: string;
        }): LogEntry => ({
          channelId: m.channelId,
          channelName: m.channelName,
          role: m.role,
          authorName: m.authorName,
          content: clip(m.content),
          timestamp: m.timestamp,
          localTime: formatLocal(new Date(m.timestamp), tz),
        });

        const mergeDiscordChannel = async (
          chId: string,
          chName: string,
          storedForChannel: LogEntry[],
          perChannelLimit: number,
        ): Promise<LogEntry[]> => {
          const merged = [...storedForChannel];
          if (!/^\d{15,22}$/.test(chId)) return merged;

          const discordHistory = await fetchDiscordChannelHistory(chId, perChannelLimit);
          for (const dm of discordHistory) {
            const dmMs = new Date(dm.timestamp).getTime();
            const dmText = dm.content.trim();
            const alreadyStored = storedForChannel.some((s) => {
              if (Math.abs(new Date(s.timestamp).getTime() - dmMs) >= 30_000) return false;
              const sText = s.content.trim();
              if (sText === dmText) return true;
              return sText.split('\n').some((line) => line.trim() === dmText);
            });
            if (!alreadyStored) {
              merged.push({
                channelId: chId,
                channelName: chName || chId,
                role: dm.role,
                authorName: dm.authorName,
                content: clip(dm.content),
                timestamp: dm.timestamp,
                localTime: formatLocal(new Date(dm.timestamp), tz),
              });
            }
          }
          return merged;
        };

        let targetChannelId: string | null = null;
        let targetChannelName = '';
        if (!rawChannel || rawChannel.toLowerCase() === 'current') {
          targetChannelId = ctx.channelId;
          targetChannelName = ctx.channelName;
        } else if (rawChannel.toLowerCase() !== 'all') {
          const clean = rawChannel.replace(/^#/, '').toLowerCase();
          const discordCh = getDiscordStatus().channels.find(
            (c) => c.id === rawChannel || c.name.toLowerCase() === clean,
          );
          const storedMsg = snapshot.messages.find(
            (m) => m.channelId === rawChannel || m.channelName.toLowerCase() === clean,
          );
          targetChannelId = discordCh?.id ?? storedMsg?.channelId ?? rawChannel;
          targetChannelName = discordCh?.name ?? storedMsg?.channelName ?? rawChannel;
        }

        let entries: LogEntry[] = [];
        if (targetChannelId) {
          const stored = snapshot.messages
            .filter((m) => m.channelId === targetChannelId)
            .map(toEntry);
          entries = await mergeDiscordChannel(
            targetChannelId,
            targetChannelName || targetChannelId,
            stored,
            limit,
          );
          entries.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
        } else {
          // "all": merge stored logs with live Discord history from current channel + reachable Discord channels
          const channelsToFetch = new Map<string, string>();
          if (/^\d{15,22}$/.test(ctx.channelId)) {
            channelsToFetch.set(ctx.channelId, ctx.channelName);
          }
          for (const msg of snapshot.messages) {
            if (/^\d{15,22}$/.test(msg.channelId) && !channelsToFetch.has(msg.channelId)) {
              channelsToFetch.set(msg.channelId, msg.channelName);
            }
          }
          for (const ch of getDiscordStatus().channels) {
            if (!channelsToFetch.has(ch.id)) {
              channelsToFetch.set(ch.id, ch.name);
            }
          }

          const storedNonDiscord = snapshot.messages
            .filter((m) => !channelsToFetch.has(m.channelId))
            .map(toEntry);
          const perChannelLimit = Math.min(25, limit);
          const mergedGroups = await Promise.all(
            [...channelsToFetch.entries()].map(([chId, chName]) =>
              mergeDiscordChannel(
                chId,
                chName,
                snapshot.messages.filter((m) => m.channelId === chId).map(toEntry),
                perChannelLimit,
              ),
            ),
          );
          entries = [...storedNonDiscord, ...mergedGroups.flat()].sort((a, b) =>
            a.timestamp.localeCompare(b.timestamp),
          );
        }

        if (query) {
          entries = entries.filter(
            (e) =>
              e.content.toLowerCase().includes(query) ||
              e.authorName.toLowerCase().includes(query) ||
              e.channelName.toLowerCase().includes(query),
          );
        }

        const sliced = entries.slice(-limit);
        const summaries = targetChannelId
          ? getSummary(targetChannelId)
            ? { [targetChannelId]: getSummary(targetChannelId) }
            : {}
          : snapshot.summaries;

        return {
          result: {
            channel: targetChannelId ?? 'all',
            count: sliced.length,
            totalAvailable: entries.length,
            summaries,
            messages: sliced,
          },
          summary: {
            tool: name,
            summary: `Read ${sliced.length} chat log message(s) (${targetChannelId ? targetChannelName || targetChannelId : 'all'})`,
            ok: true,
          },
        };
      }

      case 'search_wikipedia': {
        const query = String(args.query ?? '').trim();
        if (!query) {
          return failure(name, 'No search topic was provided.', 'Missing search topic');
        }
        const data = await searchWikipedia(query);
        if (!data.found) {
          return {
            result: { found: false, message: data.message ?? `No Wikipedia article found for "${query}".` },
            summary: { tool: name, summary: `Wikipedia: no article for "${query}"`, ok: true },
          };
        }
        return {
          result: {
            found: true,
            title: data.title,
            description: data.description,
            extract: data.extract,
            relatedTitles: data.relatedTitles,
          },
          summary: {
            tool: name,
            summary: `Wikipedia: found "${data.title}"`,
            ok: true,
          },
        };
      }

      case 'search_web': {
        const query = String(args.query ?? '').trim();
        if (!query) {
          return failure(name, 'No search query was provided.', 'Missing search query');
        }
        const data = await searchWeb(query);
        if (!data.found) {
          return {
            result: { found: false, message: data.message ?? `No web results found for "${query}".` },
            summary: { tool: name, summary: `Web search: no results for "${query}"`, ok: true },
          };
        }
        return {
          result: { found: true, results: data.results },
          summary: {
            tool: name,
            summary: `Web search: ${data.results?.length ?? 0} result(s) for "${query}"`,
            ok: true,
          },
        };
      }

      case 'read_persona': {
        const text = await getRawPersonaText();
        return {
          result: { personaText: text },
          summary: { tool: name, summary: 'Read persona.md contents', ok: true },
        };
      }

      default:
        return failure(name, `Unknown tool: ${name}`, `Unknown tool ${name}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Tool execution error';
    return failure(name, message, `${name} failed: ${message}`);
  }
}

interface ParsedGeminiError {
  status?: number;
  isQuota: boolean;
  isDailyQuota: boolean;
  retryDelayMs?: number;
  friendlyMessage: string;
}

function parseGeminiError(err: unknown, model: string): ParsedGeminiError {
  const status = (err as { status?: number })?.status;
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown Gemini error');

  interface GeminiErrorBody {
    error?: {
      code?: number;
      message?: string;
      status?: string;
      details?: Array<{
        retryDelay?: string;
        violations?: Array<{ quotaId?: string; quotaMetric?: string }>;
      }>;
    };
  }

  let parsedBody: GeminiErrorBody | undefined;
  const jsonStart = raw.indexOf('{');
  if (jsonStart !== -1) {
    try {
      parsedBody = JSON.parse(raw.slice(jsonStart)) as GeminiErrorBody;
    } catch {
      parsedBody = undefined;
    }
  }

  const errObj = parsedBody?.error;
  const apiCode = errObj?.code ?? status;
  const apiStatus = errObj?.status ?? '';
  const apiMessage = errObj?.message ?? raw;
  const isQuota = apiCode === 429 || apiStatus === 'RESOURCE_EXHAUSTED';

  let retryDelayMs: number | undefined;
  let quotaId = '';
  for (const detail of errObj?.details ?? []) {
    if (typeof detail.retryDelay === 'string') {
      const m = /^(\d+(?:\.\d+)?)s$/.exec(detail.retryDelay.trim());
      if (m) retryDelayMs = Math.ceil(Number(m[1]) * 1000);
    }
    for (const v of detail.violations ?? []) {
      if (v.quotaId) quotaId += ` ${v.quotaId}`;
    }
  }

  let retryDurationStr = '';
  const matchRetry = /retry in\s+([^\.]+)/i.exec(apiMessage);
  if (matchRetry) {
    retryDurationStr = matchRetry[1].trim();
  }

  const isDailyQuota =
    isQuota &&
    (/PerDay|FreeTier|per day/i.test(`${quotaId} ${apiMessage}`) ||
      (retryDelayMs !== undefined && retryDelayMs > 120_000) ||
      Boolean(retryDurationStr));

  let friendlyMessage: string;
  if (isDailyQuota) {
    const timeDisplay = retryDurationStr || (retryDelayMs
      ? retryDelayMs >= 3600_000
        ? `${Math.round(retryDelayMs / 3600_000)}h`
        : `${Math.ceil(retryDelayMs / 60_000)}m`
      : 'shortly');
    friendlyMessage = `Gemini quota reached for ${model} (resets in ${timeDisplay}).`;
  } else if (isQuota) {
    friendlyMessage = `Gemini rate limit hit on ${model}; try again shortly.`;
  } else if (apiCode === 400 || apiCode === 403 || apiStatus === 'PERMISSION_DENIED') {
    friendlyMessage = `Gemini API access error (${apiCode ?? 'auth'}): check GEMINI_API_KEY in Settings > Secrets.`;
  } else {
    friendlyMessage = apiMessage.split('\n')[0].slice(0, 220);
  }

  return { status: apiCode, isQuota, isDailyQuota, retryDelayMs, friendlyMessage };
}

function getCandidateModels(): string[] {
  const baseCandidates = [
    MODEL,
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
  ];
  // Deduplicate while preserving order
  const candidates = Array.from(new Set(baseCandidates));
  const now = Date.now();
  const available = candidates.filter((m) => (modelCooldownUntil.get(m) ?? 0) <= now);
  return available.length > 0 ? available : [candidates[candidates.length - 1]];
}

async function generate(
  ai: GoogleGenAI,
  contents: Content[],
  buildConfig: (model: string) => GenerateContentConfig,
): Promise<GenerateContentResponse> {
  const candidates = getCandidateModels();
  if (candidates.length > 0 && candidates[0] === MODEL && (modelCooldownUntil.get(MODEL) ?? 0) <= Date.now()) {
    updatePresence('online');
  } else if (candidates.includes(FALLBACK_LITE_MODEL)) {
    updatePresence('idle');
  }

  let lastError: Error | null = null;

  for (let idx = 0; idx < candidates.length; idx++) {
    const model = candidates[idx];
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await ai.models.generateContent({
          model,
          contents,
          config: buildConfig(model),
        });
        if (model === MODEL) {
          updatePresence('online');
        } else {
          updatePresence('idle');
        }
        return res;
      } catch (err) {
        const parsed = parseGeminiError(err, model);
        lastError = new Error(parsed.friendlyMessage);

        if (parsed.isQuota) {
          // Transient per-minute rate limit: try waiting up to 3s and retry before falling back
          if (!parsed.isDailyQuota && attempt < 2) {
            const waitMs = Math.min(Math.max(parsed.retryDelayMs ?? (attempt === 0 ? 1500 : 3000), 1000), 3500);
            await sleep(waitMs);
            continue;
          }

          // Daily quota: wait at least 30 min (max 6 h). Per-minute limit: wait what Google says (15 s to 5 min).
          const cooldownMs = parsed.isDailyQuota
            ? Math.min(Math.max(parsed.retryDelayMs ?? 0, 30 * 60_000), 6 * 3_600_000)
            : Math.min(Math.max(parsed.retryDelayMs ?? 0, 15_000), 5 * 60_000);
          const wasCooled = (modelCooldownUntil.get(model) ?? 0) > Date.now();
          modelCooldownUntil.set(model, Date.now() + cooldownMs);
          if (idx < candidates.length - 1) {
            if (!wasCooled) {
              recordActivityEvent(
                'warn',
                `${model} rate limited / quota reached — falling back to ${candidates[idx + 1]}`,
              );
            }
            updatePresence('idle');
            break;
          }
          updatePresence('dnd');
          throw lastError;
        }

        const retryable =
          parsed.isQuota || (typeof parsed.status === 'number' && parsed.status >= 500);
        if (!retryable || attempt >= 2) {
          if (parsed.isQuota && idx < candidates.length - 1) {
            recordActivityEvent(
              'warn',
              `${model} rate limited — falling back to ${candidates[idx + 1]}`,
            );
            updatePresence('idle');
            break;
          }
          if (parsed.isQuota) {
            updatePresence('dnd');
          }
          throw lastError;
        }
        await sleep(800 * 2 ** attempt);
      }
    }
  }

  updatePresence('dnd');
  throw lastError ?? new Error('Gemini request failed');
}

async function buildSystemInstruction(opts: {
  channelId: string;
  operatorName: string;
  where: string;
  withTools: boolean;
}): Promise<string> {
  const settings = getSettings();
  const botName = process.env.BOT_NAME?.trim() || settings.botName;
  const now = new Date();
  const local = new Intl.DateTimeFormat('en-US', {
    timeZone: settings.timezone,
    dateStyle: 'full',
    timeStyle: 'long',
  }).format(now);

  const operational = [
    `You are "${botName}". Operator: ${opts.operatorName}. Where: ${opts.where}.`,
    `Current local time (${settings.timezone}): ${local}. ISO UTC: ${now.toISOString()}. Today: ${getTodayDateString(settings.timezone)}.`,
    opts.withTools
      ? [
          'Your tools: search_web (live web search), search_wikipedia (Wikipedia article lookup), read_persona (read persona.md), reminders, tasks, update_memory, and read_chat_logs.',
          'SEARCH POLICY: You must ONLY use search_web or search_wikipedia when the operator explicitly asks you to search, look up, check, or verify something. Never search unsolicited or on normal conversational messages.',
          'PRESENTATION POLICY: When answering using search results or Wikipedia, assimilate the information completely into your own concise, shy, natural voice and persona. Do NOT post URLs, hyperlinks, website addresses, or bracketed citation markers (like [1], [2], or [source]) in your message.',
          'Reminders: use dueInMinutes for relative times and dueLocal (YYYY-MM-DD HH:mm in the local timezone above) for clock times. If no time was given, ask. Never guess one.',
          'After a tool succeeds, confirm the exact title and time or date in your own voice. If a tool fails, say what failed in your own voice. If it lists candidates, ask which one.',
        ].join('\n')
      : 'You have no tools for this message. Just write the message.',
  ].join('\n\n');

  const memory = getMemory().trim();
  const memoryBlock = memory
    ? `Your private memory notes:\n${memory}`
    : 'Your private memory notes are empty so far.';

  const summary = getSummary(opts.channelId).trim();
  const summaryBlock = summary ? `Summary of earlier conversation:\n${summary}` : null;

  const persona = await loadPersona({ name: botName, operator: opts.operatorName }, settings.systemPrompt);

  // Persona goes last so it has the final word on tone.
  return [operational, memoryBlock, summaryBlock, persona].filter(Boolean).join('\n\n');
}

function maybeSummarizeChannel(channelId: string): void {
  if (summarizingChannels.has(channelId)) return;
  const allMessages = getRecentChannelMessages(channelId, Number.MAX_SAFE_INTEGER);
  if (allMessages.length <= SUMMARIZE_THRESHOLD) return;

  summarizingChannels.add(channelId);
  void (async () => {
    try {
      const toSummarize = allMessages.slice(0, allMessages.length - HISTORY_LIMIT);
      if (toSummarize.length === 0) return;

      const existingSummary = getSummary(channelId).trim();
      const transcript = toSummarize
        .map((m) => `[${m.timestamp}] ${m.role === 'user' ? m.authorName : m.role}: ${m.content}`)
        .join('\n');
      const promptText = [
        existingSummary ? `Existing summary:\n${existingSummary}` : 'Existing summary:\n(none)',
        `Older messages:\n${transcript}`,
      ].join('\n\n');

      const response = await generate(
        getAiClient(),
        [{ role: 'user', parts: [{ text: promptText }] }],
        (model) => ({ ...baseConfig(model), systemInstruction: SUMMARY_INSTRUCTION }),
      );
      const nextSummary = (response.text ?? '').trim();
      if (!nextSummary) {
        throw new Error('Summarization returned empty text');
      }

      await setSummary(channelId, nextSummary);
      await removeChannelMessagesByIds(
        channelId,
        toSummarize.map((m) => m.id),
      );
      recordActivityEvent('info', 'Updated rolling chat summary');
    } catch (err) {
      console.error(`Failed to summarize channel ${channelId}:`, err);
      recordActivityEvent('warn', 'Background chat summary failed (will retry)');
    } finally {
      summarizingChannels.delete(channelId);
    }
  })();
}

function historyToContents(channelId: string, isDm: boolean, limit: number): Content[] {
  const contents: Content[] = getRecentChannelMessages(channelId, limit).map((m) =>
    m.role === 'user'
      ? { role: 'user', parts: [{ text: isDm ? m.content : `${m.authorName}: ${m.content}` }] }
      : { role: 'model', parts: [{ text: m.content }] }, // assistant and reminder messages
  );
  while (contents.length > 0 && contents[0].role === 'model') contents.shift();
  return contents;
}

export async function runChatTurn(ctx: ChatTurnContext): Promise<{
  replyText: string;
  toolsUsed: ToolActionSummary[];
}> {
  const settings = getSettings();
  const isDm = Boolean(ctx.isDm);

  // Read history before saving this message so it isn't included twice.
  const contents = historyToContents(ctx.channelId, isDm, HISTORY_LIMIT);

  await addMessage({
    channelId: ctx.channelId,
    channelName: ctx.channelName,
    source: ctx.source,
    role: 'user',
    authorName: ctx.authorName,
    content: ctx.userMessage,
  });

  contents.push({
    role: 'user',
    parts: [{ text: isDm ? ctx.userMessage : `${ctx.authorName}: ${ctx.userMessage}` }],
  });

  const systemInstruction = await buildSystemInstruction({
    channelId: ctx.channelId,
    operatorName: ctx.authorName,
    where: isDm ? 'direct message' : `#${ctx.channelName} (${ctx.source})`,
    withTools: true,
  });

  const ai = getAiClient();
  const toolsUsed: ToolActionSummary[] = [];
  let finalText = '';
  let blockedReason: string | null = null;
  let retriedEmpty = false;

  const activeModel = getCandidateModels()[0];
  if (MODEL !== FALLBACK_LITE_MODEL && activeModel === FALLBACK_LITE_MODEL) {
    const now = Date.now();
    let state = channelFallbackMap.get(ctx.channelId);
    if (!state) {
      state = { lastSwitchNotice: 0, lastTiredNotice: 0 };
      channelFallbackMap.set(ctx.channelId, state);
    }
    
    // 1-hour limit for acknowledging the switch to the lower model
    const isSwitchNoticeDue = now - state.lastSwitchNotice > 60 * 60_000;
    // 15-minute limit for mentioning tiredness generally
    const isTiredNoticeDue = now - state.lastTiredNotice > 15 * 60_000;

    if (isSwitchNoticeDue) {
      state.lastSwitchNotice = now;
      state.lastTiredNotice = now;
      contents.push({
        role: 'user',
        parts: [
          {
            text: `[system notification: you just had to fall back to the lighter model because the primary model hit its quota. Briefly mention this in your own voice, e.g. "i'm a bit doozy" or "so sleepy...", then answer the operator's message.]`,
          },
        ],
      });
    } else if (isTiredNoticeDue) {
      state.lastTiredNotice = now;
      contents.push({
        role: 'user',
        parts: [
          {
            text: `[system notification: you are still running on the lower model and feeling a bit tired. Briefly mention your tiredness in your own voice, e.g. "i'm a bit tired..." or "i might go sleep soon...", then answer the operator's message.]`,
          },
        ],
      });
    }
  }

  const toolLabel = (name: string): string => {
    if (name === 'read_chat_logs') return 'Reading chat logs…';
    if (name === 'update_memory') return 'Updating memory…';
    if (name === 'search_web') return 'Searching the web…';
    if (name === 'search_wikipedia') return 'Searching Wikipedia…';
    if (name === 'read_persona') return 'Reading persona notes…';
    if (name.includes('reminder')) return 'Checking reminders…';
    if (name.includes('task')) return 'Checking tasks…';
    return 'Checking tools…';
  };

  try {
    for (let round = 0; round < MAX_TOOL_ROUNDS + 1; round++) {
      setBotActivity(
        'thinking',
        round === 0 ? 'Thinking…' : 'Thinking after tool check…',
        round === 0 ? 'Thinking on reply…' : undefined,
      );
      let stuckWarned = false;
      const stuckTimer = setTimeout(() => {
        stuckWarned = true;
        setBotActivity(
          'thinking',
          'Still thinking (taking longer than usual)…',
          'Stuck thinking — waiting over 25s for reply',
          'warn',
        );
      }, STUCK_THINKING_MS);

      let response: GenerateContentResponse;
      try {
        response = await generate(ai, contents, (model) => ({
          ...baseConfig(model),
          systemInstruction,
          tools: [{ functionDeclarations: toolDeclarations }],
        }));
      } finally {
        clearTimeout(stuckTimer);
      }

      if (stuckWarned) {
        recordActivityEvent('info', 'Model responded after delay');
      }

      const candidateContent = response.candidates?.[0]?.content;
      const functionCalls = response.functionCalls;

      if (!functionCalls || functionCalls.length === 0) {
        let text = (response.text ?? '').trim();
        // Strip any accidental bracketed lines like [search_wikipedia succeeds] or [update_memory succeeded]
        text = text
          .split('\n')
          .filter((line) => !/^\s*\[\s*[a-z0-9_]+\s*(succeeds|failed|success|error|done|...)?\s*\]\s*$/i.test(line))
          .join('\n')
          .trim();

        if (text) {
          finalText = text;
          break;
        }
        const reason = response.promptFeedback?.blockReason ?? response.candidates?.[0]?.finishReason;
        console.warn('Gemini returned no text:', reason, response.promptFeedback);
        if (!retriedEmpty) {
          retriedEmpty = true;
          continue;
        }
        blockedReason = String(reason ?? 'empty');
        recordActivityEvent('warn', `Empty/blocked model response (${blockedReason})`);
        break;
      }

      if (round >= MAX_TOOL_ROUNDS) break;

      if (candidateContent) contents.push(candidateContent);

      const responseParts: Part[] = [];
      for (const fc of functionCalls) {
        const toolName = fc.name ?? '';
        const toolArgs = (fc.args ?? {}) as Record<string, unknown>;
        setBotActivity('tool', toolLabel(toolName));
        const { result, summary } = await executeToolCall(toolName, toolArgs, ctx);
        toolsUsed.push(summary);
        if (!summary.ok) {
          recordActivityEvent(
            'error',
            toolName === 'read_chat_logs'
              ? `Failed to read logs: ${summary.summary}`
              : `Tool failed: ${summary.summary}`,
          );
        } else if (toolName === 'search_web' || toolName === 'search_wikipedia') {
          recordActivityEvent('info', summary.summary);
        } else if (toolName === 'read_persona') {
          recordActivityEvent('info', summary.summary);
        } else if (toolName === 'read_chat_logs') {
          recordActivityEvent('info', summary.summary);
        } else if (toolName === 'update_memory') {
          recordActivityEvent('info', 'Updated memory notes');
        }
        responseParts.push({ functionResponse: { id: fc.id, name: toolName, response: result } });
      }
      contents.push({ role: 'user', parts: responseParts });
    }

    if (!finalText) {
      finalText =
        toolsUsed.length > 0 ? VOICE.doneFallback : blockedReason ? VOICE.blocked : VOICE.emptyFallback;
    }

    await addMessage({
      channelId: ctx.channelId,
      channelName: ctx.channelName,
      source: ctx.source,
      role: 'assistant',
      authorName: process.env.BOT_NAME?.trim() || settings.botName,
      content: finalText,
      toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
    });

    maybeSummarizeChannel(ctx.channelId);

    if (ctx.source !== 'discord') {
      finishBotActivity('Reply generated');
    }

    return { replyText: finalText, toolsUsed };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (/rate limit|quota|RESOURCE_EXHAUSTED|429/i.test(errMsg)) {
      finalText = `...i'm a bit overwhelmed right now (${errMsg}). give me a couple minutes to recharge...`;
      recordActivityEvent('warn', `All models rate limited: ${errMsg}`);
      finishBotActivity('Paused for rate limit');
    } else if (/GEMINI_API_KEY/i.test(errMsg)) {
      finalText = VOICE.missingKey;
      recordActivityEvent('error', 'API key missing — replied with key notice');
      finishBotActivity('Waiting for API key');
    } else {
      if (ctx.source !== 'discord') {
        failBotActivity('Failed to reply', `Notice: ${errMsg}`);
      }
      throw err;
    }

    await addMessage({
      channelId: ctx.channelId,
      channelName: ctx.channelName,
      source: ctx.source,
      role: 'assistant',
      authorName: process.env.BOT_NAME?.trim() || settings.botName,
      content: finalText,
      toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
    });

    return { replyText: finalText, toolsUsed };
  }
}

/**
 * Let the persona say something the operator didn't prompt (a reminder firing, for example).
 * Returns the text without saving it, so the caller can save it once it is actually delivered.
 */
export async function runSystemEvent(input: {
  channelId: string;
  isDm: boolean;
  operatorName: string;
  event: string;
  fallback: string;
}): Promise<string> {
  try {
    const contents = historyToContents(input.channelId, input.isDm, 8);
    contents.push({
      role: 'user',
      parts: [
        {
          text: `[system event, not written by ${input.operatorName}] ${input.event} Say it to them in your own voice, one or two short lines. Include what it is about.`,
        },
      ],
    });
    const systemInstruction = await buildSystemInstruction({
      channelId: input.channelId,
      operatorName: input.operatorName,
      where: input.isDm ? 'direct message' : 'a server channel',
      withTools: false,
    });
    const response = await generate(getAiClient(), contents, (model) => ({
      ...baseConfig(model),
      systemInstruction,
    }));
    const text = (response.text ?? '').trim();
    return text || input.fallback;
  } catch (err) {
    console.error('System event generation failed:', err);
    return input.fallback;
  }
}
