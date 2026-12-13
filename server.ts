import 'dotenv/config';
import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import type { AppStateSnapshot, TaskPriority } from './shared/types.ts';
import {
  connectDiscordBot,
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

async function startServer(): Promise<void> {
  await initStore();
  startReminderScheduler();
  void connectDiscordBot();

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/state', (_req, res) => {
    res.json(buildSnapshot());
  });

  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const pushState = () => {
      res.write(`data: ${JSON.stringify(buildSnapshot())}\n\n`);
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

  app.post('/api/discord/reconnect', async (_req, res) => {
    const discordStatus = await connectDiscordBot();
    res.json(discordStatus);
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

void startServer();
