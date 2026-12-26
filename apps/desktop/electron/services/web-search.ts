/**
 * Web search for the reply drafter ("Web search while drafting"): one request to
 * Tavily with the user's own key. The key stays in main: it is read from the
 * protected AI key store, which hands it out for Tavily's address only.
 */
import { createLogger, failureCause } from '@sarvinbox/core';

import { WEB_SEARCH_KEY_ID, WEB_SEARCH_URL } from '../../src/config/web-search-key';

import { resolveAiKey } from './ai-secret-store';
import { chromiumFetch } from './net-fetch';

const logger = createLogger('web-search');

/** A search that takes longer is given up: the reply is written without it. */
const SEARCH_TIMEOUT_MS = 20_000;
const MAX_RESULTS = 5;

export interface WebSearchResult { title: string; url: string; snippet: string }

/**
 * The saved key, or null when there is none or it cannot be read right now (the reply
 * is then written without a search). `unmoved` is a key an older version left in the
 * window's settings and that could not be moved yet, because this computer has no
 * protected storage: the saved one wins.
 */
export async function webSearchKey(unmoved?: string): Promise<string | null> {
  try {
    const saved = await resolveAiKey(WEB_SEARCH_KEY_ID, WEB_SEARCH_URL);
    if (saved.status === 'found') return saved.key;
  } catch (error) {
    logger.warn(`[WebSearch] the saved key cannot be read right now: ${failureCause(error)}`);
  }
  return unmoved || null;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** What the web says about `query`; nothing when the search fails, which never stops a reply. */
export async function searchWeb(key: string, query: string): Promise<WebSearchResult[]> {
  try {
    const response = await chromiumFetch(WEB_SEARCH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: key, query, max_results: 3, search_depth: 'basic' }),
      // The key and the words from the mail go to this address and to no other.
      redirect: 'error',
      signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      logger.warn(`[WebSearch] the search was refused: HTTP ${response.status}`);
      return [];
    }
    const { results } = (await response.json()) as { results?: unknown };
    if (!Array.isArray(results)) return [];
    return results.slice(0, MAX_RESULTS).map((result: Record<string, unknown> | null) => ({
      title: text(result?.title), url: text(result?.url), snippet: text(result?.content),
    }));
  } catch (error) {
    logger.warn(`[WebSearch] the search failed: ${failureCause(error)}`);
    return [];
  }
}
