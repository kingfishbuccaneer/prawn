import 'dotenv/config';
import crypto from 'crypto';
import fs from 'fs';
import express, { type NextFunction, type Request, type Response } from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import type { AppStateSnapshot, TaskPriority } from './shared/types.ts';
import {
  connectDiscordBot,
  disconnectDiscordBot,
  getDiscordStatus,
  startReminderScheduler,
} from './server/discordBot.ts';
import { runChatTurn } from './server/geminiAgent.ts';
import {
  clearChannelMessages,
  createReminder,
  createTask,
  deleteReminder,
  deleteTask,
  flushStoreNow,
  getPersistedSnapshot,
  initStore,
  subscribeStateChanges,
  updateReminderStatus,
  updateSettings,
  updateTask,
} from './server/store.ts';
import { getActivitySnapshot } from './server/activity.ts';
import { getPersonaUpdates } from './server/persona.ts';

function buildSnapshot(): AppStateSnapshot {
  const persisted = getPersistedSnapshot();
  return {
    ...persisted,
    discord: getDiscordStatus(),
    activity: getActivitySnapshot(),
    personaUpdates: getPersonaUpdates(),
  };
}

// ---- Access control -------------------------------------------------------
// The dashboard only needs discord status, bot activity and persona updates, so
// anyone without the token gets a redacted snapshot. Every other route needs
// DASHBOARD_TOKEN (sent as the x-dashboard-token header or a Bearer token).

function getDashboardToken(): string {
  return (process.env.DASHBOARD_TOKEN ?? '').trim();
}

function hasValidToken(req: Request): boolean {
  const expected = getDashboardToken();
  if (!expected) return false;
  const auth = req.get('authorization') ?? '';
  const provided = (req.get('x-dashboard-token') ?? (auth.startsWith('Bearer ') ? auth.slice(7) : '')).trim();
  if (!provided) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function requireToken(req: Request, res: Response, next: NextFunction): void {
  if (hasValidToken(req)) {
    next();
    return;
  }
  if (!getDashboardToken()) {
    res.status(403).json({ error: 'This API is disabled. Set DASHBOARD_TOKEN to enable it.' });
    return;
  }
  res.status(401).json({ error: 'Missing or invalid dashboard token.' });
}

function buildPublicSnapshot(): AppStateSnapshot {
  const full = buildSnapshot();
  return {
    tasks: [],
    reminders: [],
    messages: [],
    settings: { ...full.settings, systemPrompt: '', allowedChannelIds: [] },
    discord: { ...full.discord, channels: [] },
    activity: full.activity,
    personaUpdates: full.personaUpdates,
  };
}

const OPEN_ROUTES = new Set([
  'GET /api/state',
  'GET /api/events',
  'GET /api/state/download',
  'POST /api/discord/reconnect',
  'POST /api/discord/disconnect',
]);
let lastPublicReconnectAt = 0;

async function startServer(): Promise<void> {
  await initStore();
  startReminderScheduler();
  void connectDiscordBot();

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/state/download', async (_req, res) => {
    try {
      const filePath = path.resolve(process.cwd(), 'data/bot-state.json');
      const raw = await fs.promises.readFile(filePath, 'utf8');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="bot-state.json"');
      res.send(raw);
    } catch {
      res.status(404).json({ error: 'bot-state.json not found.' });
    }
  });

  app.use('/api', (req, res, next) => {
    if (
      (req.method === 'GET' && (req.path === '/state' || req.path === '/events' || req.path === '/state/download')) ||
      (req.method === 'POST' && (req.path === '/discord/reconnect' || req.path === '/discord/disconnect'))
    ) {
      next();
      return;
    }
    requireToken(req, res, next);
  });

  app.get('/api/state', (req, res) => {
    res.json(hasValidToken(req) ? buildSnapshot() : buildPublicSnapshot());
  });

  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const authed = hasValidToken(req);
    const pushState = () => {
      res.write(`data: ${JSON.stringify(authed ? buildSnapshot() : buildPublicSnapshot())}\n\n`);
    };

    pushState();
    const unsubscribe = subscribeStateChanges(pushState);
    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 25_000);

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      res.end();
    });
  });

  app.post('/api/chat', async (req, res) => {
    try {
      const body = req.body as Record<string, unknown>;
      const message = typeof body.message === 'string' ? body.message.trim() : '';
      if (!message) {
        res.status(400).json({ error: 'Message cannot be empty.' });
        return;
      }
      if (message.length > 4000) {
        res.status(400).json({ error: 'Message exceeds 4,000 character limit.' });
        return;
      }

      const channelId =
        typeof body.channelId === 'string' && body.channelId.trim()
          ? body.channelId.trim().slice(0, 64)
          : 'console';
      const channelName =
        typeof body.channelName === 'string' && body.channelName.trim()
          ? body.channelName.trim().slice(0, 64)
          : 'operator-console';
      const authorName =
        typeof body.authorName === 'string' && body.authorName.trim()
          ? body.authorName.trim().slice(0, 48)
          : 'Operator';

      const result = await runChatTurn({
        channelId,
        channelName,
        source: 'console',
        userId: 'operator',
        authorName,
        userMessage: message,
      });

      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to generate bot reply.';
      console.error('Chat endpoint error:', err);
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/chat/clear', async (req, res) => {
    const body = req.body as Record<string, unknown>;
    const channelId =
      typeof body?.channelId === 'string' && body.channelId.trim()
        ? body.channelId.trim().slice(0, 64)
        : 'console';
    await clearChannelMessages(channelId);
    res.json({ ok: true });
  });

  app.post('/api/tasks', async (req, res) => {
    const body = req.body as Record<string, unknown>;
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) {
      res.status(400).json({ error: 'Task title is required.' });
      return;
    }
    const rawPriority = typeof body.priority === 'string' ? body.priority : 'medium';
    const priority: TaskPriority =
      rawPriority === 'low' || rawPriority === 'medium' || rawPriority === 'high'
        ? rawPriority
        : 'medium';

    const task = await createTask({
      title,
      notes: typeof body.notes === 'string' ? body.notes : undefined,
      priority,
      dueDate: typeof body.dueDate === 'string' ? body.dueDate : undefined,
      source: 'console',
      channelId: 'dashboard',
      channelName: 'dashboard',
      createdBy: 'Operator',
    });
    res.status(201).json(task);
  });

  app.patch('/api/tasks/:id', async (req, res) => {
    const body = req.body as Record<string, unknown>;
    const updated = await updateTask(req.params.id, {
      title: typeof body.title === 'string' ? body.title : undefined,
      notes: typeof body.notes === 'string' ? body.notes : undefined,
      priority:
        body.priority === 'low' || body.priority === 'medium' || body.priority === 'high'
          ? body.priority
          : undefined,
      dueDate: typeof body.dueDate === 'string' ? body.dueDate : undefined,
      completed: typeof body.completed === 'boolean' ? body.completed : undefined,
    });
    if (!updated) {
      res.status(404).json({ error: 'Task not found.' });
      return;
    }
    res.json(updated);
  });

  app.delete('/api/tasks/:id', async (req, res) => {
    const deleted = await deleteTask(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: 'Task not found.' });
      return;
    }
    res.json({ ok: true });
  });

  app.post('/api/reminders', async (req, res) => {
    const body = req.body as Record<string, unknown>;
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const dueAtRaw = typeof body.dueAt === 'string' ? body.dueAt.trim() : '';
    if (!title) {
      res.status(400).json({ error: 'Reminder title is required.' });
      return;
    }
    const parsedDate = new Date(dueAtRaw);
    if (!dueAtRaw || Number.isNaN(parsedDate.getTime())) {
      res.status(400).json({ error: 'A valid dueAt date/time is required.' });
      return;
    }

    const channelId =
      typeof body.channelId === 'string' && body.channelId.trim()
        ? body.channelId.trim()
        : 'dashboard';
    const isDiscordTarget = /^\d{15,22}$/.test(channelId);

    const reminder = await createReminder({
      title,
      dueAt: parsedDate.toISOString(),
      source: isDiscordTarget ? 'discord' : 'console',
      channelId,
      channelName:
        typeof body.channelName === 'string' && body.channelName.trim()
          ? body.channelName.trim()
          : 'dashboard',
      userId: 'operator',
      userName: 'Operator',
    });
    res.status(201).json(reminder);
  });

  app.patch('/api/reminders/:id', async (req, res) => {
    const body = req.body as Record<string, unknown>;
    const status = body.status;
    if (
      status !== 'scheduled' &&
      status !== 'sent' &&
      status !== 'completed' &&
      status !== 'cancelled'
    ) {
      res.status(400).json({ error: 'Invalid reminder status.' });
      return;
    }
    const updated = await updateReminderStatus(req.params.id, status);
    if (!updated) {
      res.status(404).json({ error: 'Reminder not found.' });
      return;
    }
    res.json(updated);
  });

  app.delete('/api/reminders/:id', async (req, res) => {
    const deleted = await deleteReminder(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: 'Reminder not found.' });
      return;
    }
    res.json({ ok: true });
  });

  app.patch('/api/settings', async (req, res) => {
    const body = req.body as Record<string, unknown>;
    const updated = await updateSettings({
      botName: typeof body.botName === 'string' ? body.botName : undefined,
      systemPrompt: typeof body.systemPrompt === 'string' ? body.systemPrompt : undefined,
      triggerMode:
        body.triggerMode === 'mention_or_dm' || body.triggerMode === 'all_in_allowed'
          ? body.triggerMode
          : undefined,
      allowedChannelIds: Array.isArray(body.allowedChannelIds)
        ? (body.allowedChannelIds as string[])
        : undefined,
      timezone: typeof body.timezone === 'string' ? body.timezone : undefined,
    });
    res.json(updated);
  });

  app.post('/api/discord/reconnect', async (req, res) => {
    if (!hasValidToken(req)) {
      // Visitors may press the dashboard's Reconnect button, but not more than once every 30 s.
      const now = Date.now();
      if (now - lastPublicReconnectAt < 30_000) {
        res.status(429).json({ error: 'Reconnect was just requested. Try again in a moment.' });
        return;
      }
      lastPublicReconnectAt = now;
    }
    const discordStatus = await connectDiscordBot();
    res.json(discordStatus);
  });

  app.post('/api/discord/disconnect', async (_req, res) => {
    const discordStatus = await disconnectDiscordBot();
    res.json(discordStatus);
  });

  app.get('/api/state/download', (_req, res) => {
    const filePath = path.resolve(process.cwd(), 'data/bot-state.json');
    res.download(filePath, 'bot-state.json', (err) => {
      if (err && !res.headersSent) {
        res.status(404).json({ error: 'bot-state.json not found.' });
      }
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`RelayFlash server listening on http://0.0.0.0:${port}`);
  });
}

async function shutdown(signal: string): Promise<void> {
  console.log(`${signal} received, saving state before exit…`);
  await Promise.race([flushStoreNow(), new Promise((resolve) => setTimeout(resolve, 8000))]);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

void startServer();
