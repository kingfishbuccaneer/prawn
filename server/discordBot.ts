import {
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  PermissionFlagsBits,
  PresenceUpdateStatus,
  type Message,
} from 'discord.js';
import type { DiscordChannelInfo, DiscordStatus } from '../shared/types.ts';
import { bubbleDelayMs, toBubbles } from './bubbles.ts';
import { runChatTurn, runSystemEvent } from './geminiAgent.ts';
import { formatLocal } from './time.ts';
import { VOICE } from './voice.ts';
import {
  addMessage,
  getDueScheduledReminders,
  getSettings,
  notifyStateChange,
  updateReminderStatus,
} from './store.ts';
import {
  failBotActivity,
  finishBotActivity,
  recordActivityEvent,
  setBotActivity,
} from './activity.ts';

const DEBOUNCE_MS = 2000; // wait for the operator to finish a burst of texts
const REMINDER_RETRY_MS = 60_000;

let client: Client | null = null;
let schedulerHandle: ReturnType<typeof setInterval> | null = null;

export function updatePresence(statusType: 'online' | 'idle' | 'dnd'): void {
  if (!client || !client.user) return;
  const presence =
    statusType === 'online'
      ? PresenceUpdateStatus.Online
      : statusType === 'idle'
        ? PresenceUpdateStatus.Idle
        : PresenceUpdateStatus.DoNotDisturb;
  try {
    client.user.setPresence({ status: presence });
  } catch (err) {
    console.error('Failed to update bot presence:', err);
  }
}

let status: DiscordStatus = {
  tokenConfigured: Boolean(process.env.DISCORD_BOT_TOKEN?.trim()),
  state: 'disconnected',
  botTag: null,
  botId: null,
  guildCount: 0,
  channels: [],
  connectedAt: null,
  lastError: null,
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function getOwnerId(): string {
  return process.env.OWNER_ID?.trim() ?? '';
}

export function getDiscordStatus(): DiscordStatus {
  return {
    ...status,
    tokenConfigured: Boolean(process.env.DISCORD_BOT_TOKEN?.trim()),
    channels: [...status.channels],
  };
}

export async function fetchDiscordChannelHistory(
  channelId: string,
  limit = 100,
): Promise<Array<{ id: string; authorName: string; role: 'user' | 'assistant'; content: string; timestamp: string }>> {
  if (!client || status.state !== 'connected') return [];
  const targetLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  try {
    const channel = await client.channels.fetch(channelId);
    if (!channel || !channel.isTextBased() || !('messages' in channel)) return [];

    const collected: Array<{
      id: string;
      authorName: string;
      role: 'user' | 'assistant';
      content: string;
      timestamp: string;
      createdTimestamp: number;
    }> = [];
    const botId = client.user?.id;
    let before: string | undefined;

    while (collected.length < targetLimit) {
      const batchSize = Math.min(100, targetLimit - collected.length);
      const fetched = await channel.messages.fetch(before ? { limit: batchSize, before } : { limit: batchSize });
      if (fetched.size === 0) break;

      const batch = [...fetched.values()];
      for (const m of batch) {
        if (!m.content.trim()) continue;
        collected.push({
          id: m.id,
          authorName: m.member?.displayName ?? m.author.displayName ?? m.author.username,
          role: (botId && m.author.id === botId) || m.author.bot ? ('assistant' as const) : ('user' as const),
          content: m.content,
          timestamp: m.createdAt.toISOString(),
          createdTimestamp: m.createdTimestamp,
        });
      }

      const oldest = batch[batch.length - 1];
      if (!oldest || fetched.size < batchSize) break;
      before = oldest.id;
    }

    return collected
      .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
      .map(({ id, authorName, role, content, timestamp }) => ({
        id,
        authorName,
        role,
        content,
        timestamp,
      }));
  } catch (err) {
    console.error(`Failed to fetch Discord history for ${channelId}:`, err);
    const msg = err instanceof Error ? err.message : 'Unknown error';
    recordActivityEvent('error', `Failed to read Discord history: ${msg}`);
    return [];
  }
}

function collectTextChannels(c: Client): DiscordChannelInfo[] {
  const list: DiscordChannelInfo[] = [];
  for (const guild of c.guilds.cache.values()) {
    const botPrincipal = guild.members.me ?? c.user;
    if (!botPrincipal) continue;
    for (const ch of guild.channels.cache.values()) {
      if (ch.type !== ChannelType.GuildText && ch.type !== ChannelType.GuildAnnouncement) continue;
      const perms = ch.permissionsFor(botPrincipal);
      if (!perms || !perms.has(PermissionFlagsBits.ViewChannel) || !perms.has(PermissionFlagsBits.SendMessages)) {
        continue;
      }
      list.push({ id: ch.id, name: ch.name, guildId: guild.id, guildName: guild.name });
    }
  }
  return list.sort((a, b) => a.guildName.localeCompare(b.guildName) || a.name.localeCompare(b.name));
}

type Target = {
  send: (content: string) => Promise<unknown>;
  sendTyping?: () => Promise<unknown>;
};

/** Send text as separate chat bubbles, with a short typing pause between them. */
async function sendBubbles(target: Target, text: string): Promise<boolean> {
  const bubbles = toBubbles(text);
  if (bubbles.length === 0) return false;
  for (let i = 0; i < bubbles.length; i++) {
    if (i > 0) {
      try {
        await target.sendTyping?.();
      } catch {
        // typing indicator is cosmetic
      }
      await sleep(bubbleDelayMs(bubbles[i]));
    }
    await target.send(bubbles[i]);
  }
  return true;
}

// ---- Incoming messages: gate, batch bursts, answer ----

interface Pending {
  texts: string[];
  message: Message;
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
}
const pending = new Map<string, Pending>();

function enqueue(message: Message, text: string): void {
  let p = pending.get(message.channelId);
  if (!p) {
    p = { texts: [], message, timer: null, running: false };
    pending.set(message.channelId, p);
  }
  p.texts.push(text);
  p.message = message;
  if (p.timer) clearTimeout(p.timer);
  p.timer = setTimeout(() => void flush(message.channelId), DEBOUNCE_MS);
}

async function flush(channelId: string): Promise<void> {
  const p = pending.get(channelId);
  if (!p) return;
  p.timer = null;
  if (p.running || p.texts.length === 0) return;

  p.running = true;
  const batch = p.texts.splice(0);
  try {
    await processBatch(p.message, batch.join('\n'));
  } finally {
    p.running = false;
    if (p.texts.length > 0) {
      if (p.timer) clearTimeout(p.timer);
      p.timer = setTimeout(() => void flush(channelId), DEBOUNCE_MS);
    } else if (!p.timer) {
      pending.delete(channelId);
    }
  }
}

async function processBatch(message: Message, text: string): Promise<void> {
  const isDm = !message.guild;
  const channelName = isDm
    ? `dm-${message.author.username}`
    : 'name' in message.channel && typeof message.channel.name === 'string'
      ? message.channel.name
      : message.channelId;
  const channel = message.channel;
  if (!('send' in channel)) return;

  try {
    setBotActivity(
      'reading',
      isDm ? 'Reading incoming DM…' : 'Reading channel message…',
      isDm ? 'Received DM, reading context…' : `Received message in #${channelName}`,
    );
    await channel.sendTyping().catch(() => undefined);
    const { replyText } = await runChatTurn({
      channelId: message.channelId,
      channelName,
      source: 'discord',
      userId: message.author.id,
      authorName: message.member?.displayName ?? message.author.displayName ?? message.author.username,
      userMessage: text,
      isDm,
    });
    setBotActivity('replying', 'Sending reply…');
    await sendBubbles(channel, replyText);
    finishBotActivity('Reply sent');
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    failBotActivity('Failed to reply', `Notice: ${errMsg}`);
    try {
      if (/rate limit|quota|RESOURCE_EXHAUSTED/i.test(errMsg)) {
        await channel.send(VOICE.rateLimited);
      } else if (/GEMINI_API_KEY/i.test(errMsg)) {
        await channel.send(VOICE.missingKey);
      } else {
        await channel.send(VOICE.error);
      }
    } catch {
      // permissions may have changed
    }
  }
}

async function handleDiscordMessage(message: Message): Promise<void> {
  if (message.author.bot || !client?.user) return;
  if (message.author.id !== getOwnerId()) return; // owner only

  const settings = getSettings();
  const isDm = !message.guild;
  const isMentioned = message.mentions.has(client.user);

  if (settings.triggerMode === 'mention_or_dm') {
    if (!isDm && !isMentioned) return;
  } else if (!isDm && settings.allowedChannelIds.length > 0) {
    if (!settings.allowedChannelIds.includes(message.channelId)) return;
  }

  const cleanedText = message.content.replace(new RegExp(`<@!?${client.user.id}>`, 'g'), '').trim();

  if (!cleanedText) {
    if ('send' in message.channel) await message.channel.send(VOICE.emptyMention);
    return;
  }
  enqueue(message, cleanedText);
}

// ---- Connection ----

export async function connectDiscordBot(): Promise<DiscordStatus> {
  const token = process.env.DISCORD_BOT_TOKEN?.trim();

  if (client) {
    try {
      await client.destroy();
    } catch {
      // ignore teardown errors
    }
    client = null;
  }

  if (!token) {
    status = {
      tokenConfigured: false,
      state: 'disconnected',
      botTag: null,
      botId: null,
      guildCount: 0,
      channels: [],
      connectedAt: null,
      lastError: null,
    };
    notifyStateChange();
    return getDiscordStatus();
  }

  if (!getOwnerId()) {
    const msg = 'OWNER_ID is not set. Add your Discord user id to the secrets so the bot only answers you.';
    console.error(msg);
    status = { ...status, tokenConfigured: true, state: 'error', lastError: msg };
    notifyStateChange();
    return getDiscordStatus();
  }

  status = { ...status, tokenConfigured: true, state: 'connecting', lastError: null };
  notifyStateChange();

  const nextClient = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel],
  });

  nextClient.once(Events.ClientReady, (readyClient) => {
    status = {
      tokenConfigured: true,
      state: 'connected',
      botTag: readyClient.user.tag,
      botId: readyClient.user.id,
      guildCount: readyClient.guilds.cache.size,
      channels: collectTextChannels(readyClient),
      connectedAt: new Date().toISOString(),
      lastError: null,
    };
    notifyStateChange();
  });

  const refreshChannels = () => {
    if (!client) return;
    status = { ...status, guildCount: client.guilds.cache.size, channels: collectTextChannels(client) };
    notifyStateChange();
  };
  nextClient.on(Events.GuildCreate, refreshChannels);
  nextClient.on(Events.ChannelCreate, refreshChannels);
  nextClient.on(Events.ChannelUpdate, refreshChannels);
  nextClient.on(Events.ChannelDelete, refreshChannels);
  nextClient.on(Events.GuildRoleUpdate, refreshChannels);
  nextClient.on(Events.GuildMemberUpdate, (_old, newMember) => {
    if (client?.user && newMember.id === client.user.id) refreshChannels();
  });

  nextClient.on(Events.MessageCreate, (message) => {
    void handleDiscordMessage(message).catch((err) => console.error('handleDiscordMessage failed:', err));
  });

  nextClient.on(Events.Error, (error) => {
    status = { ...status, state: 'error', lastError: error.message };
    notifyStateChange();
  });

  client = nextClient;

  try {
    await nextClient.login(token);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Discord login failed.';
    status = {
      tokenConfigured: true,
      state: 'error',
      botTag: null,
      botId: null,
      guildCount: 0,
      channels: [],
      connectedAt: null,
      lastError: message,
    };
    notifyStateChange();
  }

  return getDiscordStatus();
}

export async function disconnectDiscordBot(): Promise<DiscordStatus> {
  if (client) {
    try {
      await client.destroy();
    } catch {
      // ignore
    }
    client = null;
  }
  status = {
    ...status,
    state: 'disconnected',
    botTag: null,
    botId: null,
    guildCount: 0,
    channels: [],
    connectedAt: null,
    lastError: null,
  };
  setBotActivity('idle', 'Bot disconnected / offline');
  recordActivityEvent('info', 'Discord gateway disconnected');
  notifyStateChange();
  return getDiscordStatus();
}

// ---- Outgoing: reminders ----

/** Deliver text to a channel (or, failing that, to the user's DMs). Returns true only if it was sent. */
export async function dispatchChannelNotification(
  channelId: string,
  text: string,
  userId?: string,
): Promise<boolean> {
  if (!client || status.state !== 'connected') return false;
  try {
    const channel = await client.channels.fetch(channelId);
    if (channel && channel.isTextBased() && 'send' in channel) {
      const ping = !channel.isDMBased() && userId && /^\d+$/.test(userId) ? `<@${userId}> ` : '';
      return await sendBubbles(channel, ping + text);
    }
  } catch (err) {
    console.error(`Failed to send to channel ${channelId}:`, err);
  }
  if (userId && /^\d+$/.test(userId)) {
    try {
      const user = await client.users.fetch(userId);
      return await sendBubbles(await user.createDM(), text);
    } catch (err) {
      console.error(`Failed to DM user ${userId}:`, err);
    }
  }
  return false;
}

export function startReminderScheduler(): void {
  if (schedulerHandle) return;

  const retryAt = new Map<string, number>();
  let ticking = false;

  const tick = async () => {
    if (ticking || status.state !== 'connected') return; // never mark anything sent while offline
    ticking = true;
    try {
      for (const reminder of getDueScheduledReminders(Date.now())) {
        if ((retryAt.get(reminder.id) ?? 0) > Date.now()) continue;

        const settings = getSettings();
        const dueText = formatLocal(new Date(reminder.dueAt), settings.timezone);
        const text = await runSystemEvent({
          channelId: reminder.channelId,
          isDm: reminder.channelName.startsWith('dm-'),
          operatorName: reminder.userName,
          event: `The reminder you scheduled just fired: "${reminder.title}" (it was due ${dueText}, ${settings.timezone}).`,
          fallback: VOICE.reminderFallback(reminder.title),
        });

        const delivered =
          reminder.source === 'discord'
            ? await dispatchChannelNotification(reminder.channelId, text, reminder.userId)
            : true;

        if (!delivered) {
          retryAt.set(reminder.id, Date.now() + REMINDER_RETRY_MS);
          continue;
        }

        retryAt.delete(reminder.id);
        await updateReminderStatus(reminder.id, 'sent', new Date().toISOString());
        await addMessage({
          channelId: reminder.channelId,
          channelName: reminder.channelName,
          source: reminder.source,
          role: 'reminder',
          authorName: process.env.BOT_NAME?.trim() || settings.botName,
          content: text,
        });
      }
    } catch (err) {
      console.error('Reminder tick failed:', err);
    } finally {
      ticking = false;
    }
  };

  schedulerHandle = setInterval(() => {
    void tick();
  }, 10_000);
}
