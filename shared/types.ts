export type TaskPriority = 'low' | 'medium' | 'high';

export type MessageSource = 'discord' | 'console';

export type TriggerMode = 'mention_or_dm' | 'all_in_allowed';

export type ReminderStatus = 'scheduled' | 'sent' | 'completed' | 'cancelled';

export interface TaskItem {
  id: string;
  title: string;
  notes?: string;
  priority: TaskPriority;
  dueDate: string; // YYYY-MM-DD
  completed: boolean;
  source: MessageSource;
  channelId: string;
  channelName: string;
  createdBy: string;
  createdAt: string;
  completedAt?: string;
}

export interface ReminderItem {
  id: string;
  title: string;
  dueAt: string; // ISO timestamp
  status: ReminderStatus;
  source: MessageSource;
  channelId: string;
  channelName: string;
  userId: string;
  userName: string;
  createdAt: string;
  sentAt?: string;
}

export interface ToolActionSummary {
  tool: string;
  summary: string;
  ok: boolean;
}

export interface ChatMessageItem {
  id: string;
  channelId: string;
  channelName: string;
  source: MessageSource;
  role: 'user' | 'assistant' | 'reminder';
  authorName: string;
  content: string;
  timestamp: string;
  toolsUsed?: ToolActionSummary[];
}

export interface BotSettings {
  botName: string;
  systemPrompt: string;
  triggerMode: TriggerMode;
  allowedChannelIds: string[];
  timezone: string;
}

export interface DiscordChannelInfo {
  id: string;
  name: string;
  guildId: string;
  guildName: string;
}

export interface DiscordStatus {
  tokenConfigured: boolean;
  state: 'disconnected' | 'connecting' | 'connected' | 'error';
  botTag: string | null;
  botId: string | null;
  guildCount: number;
  channels: DiscordChannelInfo[];
  connectedAt: string | null;
  lastError: string | null;
}

export type BotActivityPhase =
  | 'idle'
  | 'reading'
  | 'thinking'
  | 'tool'
  | 'replying'
  | 'error';

export interface BotActivityEvent {
  id: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  timestamp: string;
}

export interface BotActivitySnapshot {
  phase: BotActivityPhase;
  summary: string;
  startedAt: string | null;
  updatedAt: string;
  events: BotActivityEvent[];
}

export interface PersonaUpdateItem {
  id: string;
  timestamp: string;
  preview: string;
  fullLength: number;
}

export interface AppStateSnapshot {
  tasks: TaskItem[];
  reminders: ReminderItem[];
  messages: ChatMessageItem[];
  settings: BotSettings;
  discord: DiscordStatus;
  activity: BotActivitySnapshot;
  personaUpdates: PersonaUpdateItem[];
}
