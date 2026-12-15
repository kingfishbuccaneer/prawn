// Every line the bot can say without asking the model. Edit these to taste.
export const VOICE = {
  emptyMention: '...yeah?',
  error: "...sorry. that didn't go through. say it again?",
  blocked: '...i lost that one. say it again?',
  emptyFallback: '...mm.',
  doneFallback: '...done.',
  reminderFallback: (title: string) => `...hey. you asked me to remind you: ${title}`,
  rateLimited: "...i'm a bit overwhelmed right now (rate limit reached). give me a couple minutes to recharge...",
  missingKey: '...i cannot reach my brain right now. GEMINI_API_KEY needs to be checked in Settings > Secrets.',
};
