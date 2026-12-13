import 'dotenv/config';
import { initStore } from './server/store.ts';
import { connectDiscordBot, startReminderScheduler } from './server/discordBot.ts';

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));

await initStore();
await connectDiscordBot();
startReminderScheduler(); // starts after login; ticks are skipped until Discord reports connected
