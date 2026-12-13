// Every line the bot can say without asking the model. Edit these to taste.
export const VOICE = {
  emptyMention: '...yeah?',
  error: "...sorry. that didn't go through. say it again?",
  blocked: '...i lost that one. say it again?',
  emptyFallback: '...mm.',
  doneFallback: '...done.',
  reminderFallback: (title: string) => `...hey. you asked me to remind you: ${title}`,
};
