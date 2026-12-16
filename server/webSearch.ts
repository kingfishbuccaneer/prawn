export interface WebSearchHit {
  title: string;
  snippet: string;
}

export interface WebSearchResult {
  found: boolean;
  results?: WebSearchHit[];
  message?: string;
}

function stripHtml(s: string): string {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&#039;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .trim();
}

/**
 * Performs a lightweight web search and returns concise text snippets without external API keys.
 */
export async function searchWeb(query: string): Promise<WebSearchResult> {
  const cleanQuery = query.trim();
  if (!cleanQuery) {
    return { found: false, message: 'No search query was provided.' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    const res = await fetch(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(cleanQuery)}`, {
      signal: controller.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });

    if (!res.ok) {
      return { found: false, message: `Web search returned status ${res.status}.` };
    }

    const html = await res.text();
    const titles = [...html.matchAll(/class=['"]result-link['"][^>]*>([\s\S]*?)<\/a>/g)].map((m) =>
      stripHtml(m[1]),
    );
    const snippets = [...html.matchAll(/class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/g)].map(
      (m) => stripHtml(m[1]),
    );

    const results: WebSearchHit[] = [];
    for (let i = 0; i < Math.min(titles.length, 5); i++) {
      const title = titles[i] ?? '';
      const snippet = snippets[i] ?? '';
      if (title || snippet) {
        results.push({ title, snippet });
      }
    }

    if (results.length === 0) {
      return { found: false, message: `No web results found for "${cleanQuery}".` };
    }

    return { found: true, results };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      found: false,
      message: isAbort
        ? 'Web search timed out.'
        : err instanceof Error
          ? err.message
          : 'Web search failed',
    };
  } finally {
    clearTimeout(timeout);
  }
}
