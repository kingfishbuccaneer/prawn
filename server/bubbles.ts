export function splitDiscordMessage(text: string, maxLen = 1950): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    let cut = remaining.lastIndexOf('\n', maxLen);
    if (cut < maxLen * 0.5) cut = remaining.lastIndexOf(' ', maxLen);
    if (cut < maxLen * 0.3) cut = maxLen;
    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

function splitCodeBlock(block: string, maxLen: number): string[] {
  if (block.length <= maxLen) return [block];
  const m = /^```(\w*)\n?([\s\S]*?)\n?```$/.exec(block);
  if (!m) return splitDiscordMessage(block, maxLen);
  const [, lang, body] = m;
  const budget = maxLen - lang.length - 10;
  return splitDiscordMessage(body, budget).map((c) => '```' + lang + '\n' + c + '\n```');
}

/** One bubble per line. Code fences stay whole. Long lines are split to fit Discord. */
export function toBubbles(text: string, maxLen = 1950): string[] {
  const out: string[] = [];
  for (const seg of text.split(/(```[\s\S]*?```)/)) {
    if (!seg.trim()) continue;
    if (seg.startsWith('```')) {
      out.push(...splitCodeBlock(seg.trim(), maxLen));
      continue;
    }
    for (const line of seg.split('\n')) {
      const t = line.trim();
      if (t) out.push(...splitDiscordMessage(t, maxLen));
    }
  }
  return out;
}

export function bubbleDelayMs(text: string): number {
  return Math.min(350 + text.length * 30, 2500);
}
