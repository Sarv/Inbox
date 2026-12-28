import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';

import { createSearchAISlice } from '../../../../../src/store/slices/search-ai-slice';

/**
 * The search store's log lines say which fields a search used and whether one
 * is on — never what the user typed. And what is typed stays on this computer:
 * no search asks an AI provider.
 *
 * What breaks if this file fails: a release app.log gets the user's search text
 * (`[Store] parsed query: {"textQuery":…}` on every search, `searchQuery=<text>`
 * on every category switch), or that text is sent to the AI provider.
 */

const SENTINEL = 'SENTINEL-QUERY-c7e2';
const h = vi.hoisted(() => ({
  provider: vi.fn(),
  aiAssist: vi.fn(),
}));
vi.mock('../../../../../src/components/email-list/CategoryBadges', () => ({
  clearCategoryBadgeCache: vi.fn(), applyEmailCategories: vi.fn(),
  getCachedCategorySlugs: vi.fn(() => []), warmCategoryDefs: vi.fn(),
}));
vi.mock('../../../../../src/services/agent-settings', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isAIAssistEnabled: () => h.aiAssist(),
}));
vi.mock('../../../../../src/services/ai-service', () => ({
  getDefaultProvider: () => h.provider(),
  getAIHealth: vi.fn(),
  reportAIHealthy: vi.fn(), reportAIUnhealthy: vi.fn(), syncAIProviderToMain: vi.fn(),
}));

const api = {
  search: vi.fn(async (): Promise<{ success: boolean; data?: unknown[] }> => ({ success: true, data: [] })),
  searchCount: vi.fn(async () => ({ success: true, data: 0 })),
  emailsSearch: vi.fn(async () => ({ success: true, data: [{ id: 'fallback' }] })),
  getByCategory: vi.fn(async (): Promise<{ success: boolean; data?: unknown[]; error?: string }> => ({ success: true, data: [] })),
  startCategorization: vi.fn(async () => {}),
  stopCategorization: vi.fn(),
};

// Static imports, no vi.resetModules: the mocks above are guaranteed to be in
// place for a static import, and the slice reads window/localStorage per call.
function harness(state: Record<string, unknown> = {}) {
  vi.stubGlobal('window', {
    electronAPI: {
      ai: { search: api.search, searchCount: api.searchCount, getByCategory: api.getByCategory, getCategoryCounts: async () => ({ success: true, data: {} }) },
      aiCategorization: { start: api.startCategorization, stop: api.stopCategorization },
      accounts: { unifiedSearch: vi.fn(), unifiedInbox: vi.fn() },
      emails: { search: api.emailsSearch, searchServer: vi.fn(async () => ({ success: true, data: { skipped: true } })) },
    },
  });
  const store = createStore<any>((set, get, zApi) => ({
    ...createSearchAISlice(set, get, zApi),
    activeAccountId: 'account-a', accounts: [{ id: 'account-a' }],
    folders: [{ id: 'inbox', path: 'INBOX' }], selectedFolderId: 'inbox', selectedVirtualFolder: null,
    inboxType: 'default', inboxSections: [], emails: [], emailsPage: 0, emailsTotal: 0,
    selectedEmailId: null, sectionData: {}, viewingSnoozed: false,
    ...state,
  }));
  return { get: store.getState, set: store.setState };
}

const consoleLines = (): string[] => (['log', 'info', 'warn', 'error', 'debug'] as const)
  .flatMap((method) => vi.mocked(console[method]).mock.calls)
  .map((args) => args.map((arg) => (typeof arg === 'string' ? arg : arg instanceof Error ? `${arg.stack} ${arg.message}` : JSON.stringify(arg))).join(' '));
const expectNoQueryInLog = () => {
  const lines = consoleLines();
  for (const line of lines) expect(line).not.toContain(SENTINEL);
  return lines.join('\n');
};

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null });
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  h.provider.mockReset().mockReturnValue({ id: 'p', type: 'custom', model: 'm' });
  h.aiAssist.mockReset().mockReturnValue(true);
  for (const fn of Object.values(api)) fn.mockClear();
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Changed on purpose (search is read on this computer, never by an AI): there is
// no model answer, confidence or "AI-powered" line any more, and a failed search
// says so instead of listing whatever a plain text search of every folder found.
describe('search logs field names, never the query', () => {
  // Breaks: the parsed query (textQuery, from, a folder's name) is dumped on
  // every search.
  it('logs which fields a search used, once', async () => {
    const { get } = harness();
    await get().search(`from:${SENTINEL} in:"${SENTINEL} folder" ${SENTINEL}`);
    const log = expectNoQueryInLog();
    expect(log).toContain('search folder=all aiCategory=none fields=from,labels,textQuery');
    expect(log.match(/fields=/g)).toHaveLength(1);
  });

  // Breaks: a search the parser does not know (`mentions:raj`), or any other,
  // goes to the AI provider although one is set up.
  it.each([`mentions:${SENTINEL} budget`, `after:2026-12-01 ${SENTINEL}`, `what did ${SENTINEL} send?`])('asks no AI provider about %s', async (query) => {
    const { get } = harness();
    await get().search(query);
    expect(api.search).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(h.provider).not.toHaveBeenCalled();
    expectNoQueryInLog();
  });

  // Breaks: a search failure's message (an FTS error names its terms) is
  // logged, or the search of one folder quietly becomes a search of them all.
  it('logs a failed search by class and runs no other search in its place', async () => {
    api.search.mockRejectedValueOnce(new Error(`fts5: syntax error near "${SENTINEL}"`));
    const { get } = harness();
    await get().search(SENTINEL);
    expect(api.emailsSearch).not.toHaveBeenCalled();
    expect(get()).toMatchObject({ searchResults: [], searching: false, searchError: 'Could not search your mail. Try again.' });
    expect(expectNoQueryInLog()).toContain('search failed {"name":"Error"}');
  });

  // Breaks: switching AI category while a search is active logs the search
  // text, or the category: `[View] Selected: AI Category "<slug>"` and `search
  // with context: {"aiCategory":"<slug>"}`, where a custom category's slug is
  // made from the name the user typed for it.
  it('says a search and a category are set when switching category, never which', async () => {
    const custom = `${SENTINEL}-client-projects`;
    const { get } = harness({ searchQuery: SENTINEL });
    await get().loadAICategoryEmails(custom);
    expect(api.searchCount).toHaveBeenCalledWith(expect.objectContaining({ textQuery: SENTINEL, aiCategory: custom, folderId: 'inbox' }));
    const log = expectNoQueryInLog();
    expect(log).toContain('[View] selected an AI category (aiCategory=set, folder=set, search=set)');
    expect(log).toContain('search folder=set aiCategory=set fields=textQuery');
  });
});

describe('the background signature check is gone', () => {
  // Breaks: each arriving email's HTML goes to the AI provider again, for an
  // answer nothing in the app uses.
  it('leaves the store no way to run it', () => {
    expect(harness().get()).not.toHaveProperty('processRecentEmailsForSignatures');
  });
});

describe('the AI category list logs no category and no error text', () => {
  const custom = `${SENTINEL}-client-projects`;

  // Breaks: a failed category load logs main's error string (which can name
  // the custom category) or a thrown error's message, or stops clearing the
  // spinner. A failure main reports and one that throws are told apart.
  it('logs a failure main reports by whether it gave a reason, and a throw by class', async () => {
    api.getByCategory.mockResolvedValueOnce({ success: false, error: `no category named ${custom}` });
    const { get } = harness({ searchQuery: '', selectedFolderId: null });
    await get().loadAICategoryEmails(custom);
    expect(api.getByCategory).toHaveBeenCalledWith(custom, expect.any(Number), 0, undefined);
    expect(get().loadingEmails).toBe(false);
    let log = expectNoQueryInLog();
    expect(log).toContain('[View] selected an AI category (aiCategory=set, folder=all, search=none)');
    expect(log).toContain('main could not load AI category emails (error=set)');

    api.getByCategory.mockResolvedValueOnce({ success: false });
    await get().loadAICategoryEmails(`${custom}-other`);
    expect(expectNoQueryInLog()).toContain('main could not load AI category emails (error=none)');

    api.getByCategory.mockRejectedValueOnce(Object.assign(new Error(`SQLITE_ERROR near "${custom}"`), { code: 'SQLITE_ERROR' }));
    await get().loadAICategoryEmails(`${custom}-third`);
    expect(get().loadingEmails).toBe(false);
    log = expectNoQueryInLog();
    expect(log).toContain('failed to load AI category emails {"name":"Error","code":"SQLITE_ERROR"}');
  });
});

describe('AI categorization runs log through the shared logger, without the profile', () => {
  const lineFor = (text: string) => consoleLines().find((line) => line.includes(text));

  // Breaks: these lines go back to raw console output (unstructured in
  // app.log), or one of them starts naming the user's address, which the run
  // hands to main: the address of the account on screen, never the profile's.
  it('logs a stop, a run already going, AI Assist off, no provider, and a start', async () => {
    vi.stubGlobal('localStorage', { getItem: (key: string) => (key === 'sarvinbox-settings' ? JSON.stringify({ profileEmail: `${SENTINEL}@profile.example` }) : null) });
    const { get, set } = harness({ aiProcessing: true, accounts: [{ id: 'account-b', email: 'other@me.example' }, { id: 'account-a', email: `${SENTINEL}@me.example` }] });

    await get().processEmailsForAICategorization();
    expect(lineFor('AI categorization already in progress')).toMatch(/\[INFO\] \[SearchStore\]/);

    get().stopAIProcessing();
    expect(api.stopCategorization).toHaveBeenCalledTimes(1);
    expect(get().aiProcessing).toBe(false);
    expect(lineFor('AI processing stopped by the user')).toMatch(/\[INFO\] \[SearchStore\]/);

    h.aiAssist.mockReturnValueOnce(false);
    await get().processEmailsForAICategorization();
    expect(lineFor('AI Assist is off, not sending mail for categorization')).toMatch(/\[INFO\] \[SearchStore\]/);

    h.provider.mockReturnValueOnce(null);
    await get().processEmailsForAICategorization();
    expect(lineFor('no AI provider configured, skipping categorization')).toMatch(/\[INFO\] \[SearchStore\]/);
    expect(api.startCategorization).not.toHaveBeenCalled();

    set({ aiProcessing: false });
    await get().processEmailsForAICategorization();
    expect(api.startCategorization).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'p' }), 'bulk', expect.objectContaining({ userEmail: `${SENTINEL}@me.example` }),
    );
    expect(lineFor('starting AI categorization in the main process')).toMatch(/\[INFO\] \[SearchStore\]/);
    expectNoQueryInLog();
  });
});

describe('handing the provider to the pipeline', () => {
  // Breaks: main is told the profile address from Settings (or the first account's), and
  // learns the mail of the account on screen as somebody else's.
  it('sends the address of the account on screen, and none while it is unknown', async () => {
    vi.stubGlobal('localStorage', { getItem: (key: string) => (key === 'sarvinbox-settings' ? JSON.stringify({ profileEmail: 'profile@elsewhere.example' }) : null) });
    const setAIConfig = vi.fn(async () => {});
    const setConfig = vi.fn(async () => {});
    const { getAIHealth } = await import('../../../../../src/services/ai-service');
    vi.mocked(getAIHealth).mockReturnValue({ healthy: true } as ReturnType<typeof getAIHealth>);
    const { get, set } = harness({ accounts: [{ id: 'account-b', email: 'other@me.example' }, { id: 'account-a', email: 'mine@me.example' }] });
    Object.assign((window as unknown as { electronAPI: object }).electronAPI, { agent: { setAIConfig, setConfig } });

    get().startAutoAICategorization();
    expect(setAIConfig).toHaveBeenCalledTimes(1);
    expect(setConfig.mock.calls).toEqual([[{ userEmail: 'mine@me.example' }]]);

    set({ accounts: [] });
    get().startAutoAICategorization();
    expect(setAIConfig).toHaveBeenCalledTimes(2);
    expect(setConfig).toHaveBeenCalledTimes(1);
  });
});
