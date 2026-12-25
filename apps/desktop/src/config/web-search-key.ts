/**
 * The user's own web search key (Tavily, for "Web search while drafting").
 *
 * It lives in main's protected AI key store like a provider's key, under this id
 * and bound to this address, so main sends it nowhere else and the window only
 * ever learns that one is saved (CASA H-1). Pure (zero imports): both sides use it.
 */
export const WEB_SEARCH_KEY_ID = 'web-search:tavily';

/** Where the search is asked, and the only origin the saved key may go to. */
export const WEB_SEARCH_URL = 'https://api.tavily.com/search';
