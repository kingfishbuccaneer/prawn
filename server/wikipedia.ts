const USER_AGENT = 'PrawnBot/1.0 (https://github.com/aomorifishmarket)';

export interface WikipediaResult {
  found: boolean;
  title?: string;
  description?: string;
  extract?: string;
  relatedTitles?: string[];
  message?: string;
}

function stripHtml(html: string): string {
  return html.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, '&');
}

/**
 * Searches Wikipedia and returns an article summary and key facts.
 */
export async function searchWikipedia(query: string): Promise<WikipediaResult> {
  const cleanQuery = query.trim();
  if (!cleanQuery) {
    return { found: false, message: 'No search query was provided.' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    // 1. Try direct page summary first
    const summaryUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(cleanQuery.replace(/\s+/g, '_'))}`;
    const directRes = await fetch(summaryUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    });

    if (directRes.ok) {
      const data = (await directRes.json()) as {
        type?: string;
        title?: string;
        description?: string;
        extract?: string;
      };

      if (data.type === 'standard' && data.extract) {
        return {
          found: true,
          title: data.title || cleanQuery,
          description: data.description,
          extract: data.extract,
        };
      }
    }

    // 2. Fall back to search API
    const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(cleanQuery)}&utf8=&format=json&srlimit=4`;
    const searchRes = await fetch(searchUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    });

    if (!searchRes.ok) {
      return { found: false, message: `Wikipedia search failed with status ${searchRes.status}.` };
    }

    const searchData = (await searchRes.json()) as {
      query?: {
        search?: Array<{ title: string; snippet: string }>;
      };
    };

    const hits = searchData.query?.search;
    if (!hits || hits.length === 0) {
      return { found: false, message: `No Wikipedia article found for "${cleanQuery}".` };
    }

    const topHit = hits[0];
    const related = hits.slice(1).map((h) => h.title);

    // Fetch summary for top hit
    const topSummaryUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(topHit.title.replace(/\s+/g, '_'))}`;
    const topSummaryRes = await fetch(topSummaryUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    });

    if (topSummaryRes.ok) {
      const topData = (await topSummaryRes.json()) as {
        type?: string;
        title?: string;
        description?: string;
        extract?: string;
      };

      if (topData.extract) {
        return {
          found: true,
          title: topData.title || topHit.title,
          description: topData.description,
          extract: topData.extract,
          relatedTitles: related.length > 0 ? related : undefined,
        };
      }
    }

    // If summary endpoint didn't have extract, use the stripped snippet
    return {
      found: true,
      title: topHit.title,
      extract: stripHtml(topHit.snippet),
      relatedTitles: related.length > 0 ? related : undefined,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      found: false,
      message: isAbort ? 'Wikipedia lookup timed out.' : (err instanceof Error ? err.message : 'Wikipedia lookup failed'),
    };
  } finally {
    clearTimeout(timeout);
  }
}
