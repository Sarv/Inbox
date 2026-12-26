import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `ai:search` runs the structured query the renderer parsed from what the user
 * typed into search. Its info line used to log that query object whole (words,
 * senders, recipients, subject, labels), and a release app.log keeps info.
 *
 * What breaks if this file fails: a user's search text reaches app.log, or the
 * search stops passing its filters to storage while the log line is changed.
 */

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: unknown[]) => unknown>(),
  searchEmails: vi.fn(),
  searchEmailsCount: vi.fn(),
  getFolder: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => ({
    searchEmails: h.searchEmails, searchEmailsCount: h.searchEmailsCount, getFolder: h.getFolder,
    getFolders: async () => [{ id: 'folder-1', path: 'INBOX', name: 'INBOX' }],
    getLabels: async () => [{ name: 'SENTINEL-search-label' }],
    getCategoryDefinitions: () => [],
  }),
}));
vi.mock('../../../../electron/services/accounts-registry', () => ({ readRegistryAccounts: () => [] }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn() }));
vi.mock('../../../../electron/services/ai-backlog-cap', () => ({ getAutoBacklogCap: vi.fn(), setAutoBacklogCap: vi.fn() }));
vi.mock('../../../../electron/services/ai-secret-store', () => ({
  listAiSecretIds: vi.fn(), setAiSecret: vi.fn(), deleteAiSecret: vi.fn(), revertAiSecret: vi.fn(), isSecureStorageAvailable: vi.fn(), resolveAiKey: vi.fn(),
}));
vi.mock('../../../../electron/services/conversation-extraction-scheduler', () => ({
  setAIProviderConfigured: vi.fn(),
  setBackgroundSplitEnabled: vi.fn(),
}));
vi.mock('../../../../electron/services/pipeline-ai-config-store', () => ({ clearPipelineAIConfig: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({ onCategoryDefinitionUpserted: vi.fn() }));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerAIHandlers } from '../../../../electron/ipc/ai-handlers';

registerAIHandlers();
const search = (query: Record<string, unknown>) => h.handlers.get('ai:search')!({}, query) as Promise<any>;
const searchCount = (query: Record<string, unknown>) => h.handlers.get('ai:searchCount')!({}, query) as Promise<any>;

const SENTINEL = 'SENTINEL-search';
let logs: CapturedLogs;
beforeEach(() => {
  h.searchEmails.mockReset().mockImplementation(async (query: { limit?: number; headersOnly?: boolean }) =>
    // The probe for a tag nobody uses: no email carries it.
    (query.limit === 1 && query.headersOnly ? [] : [{ id: 'e1' }]));
  h.searchEmailsCount.mockReset().mockResolvedValue(1);
  h.getFolder.mockReset().mockResolvedValue({ path: 'INBOX' });
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => { logs.stop(); });

describe('ai:search and ai:searchCount — what reaches the log', () => {
  // Breaks: '[AI Search] Executing structured query:' dumps the query object.
  it('logs which filters are set, never what they hold, and still searches with them', async () => {
    const res = await search({
      textQuery: `${SENTINEL} words`, subject: `${SENTINEL} subject`, from: `${SENTINEL}@bank.example`,
      to: 'Jane SENTINEL', cc: `${SENTINEL}-cc`, labels: [`${SENTINEL}-label`], doesntHave: `${SENTINEL}-not`,
      isUnread: true, folderId: 'folder-1', range: 'folder', aiCategory: 'invoice', limit: 50, offset: 100,
    });

    // Changed on purpose (search range): the answer says where it looked, and
    // a label is a filter now (a tag on the email); storage ignored `labels`.
    expect(res).toMatchObject({ success: true, data: [{ id: 'e1' }], range: { kind: 'folder', folder: { path: 'INBOX' } } });
    expect(h.searchEmails).toHaveBeenCalledWith(expect.objectContaining({
      query: `${SENTINEL} words`, subject: `${SENTINEL} subject`, from: `${SENTINEL}@bank.example`,
      tags: [`${SENTINEL}-label`], folderPath: 'INBOX', aiCategory: 'invoice', limit: 50, offset: 100,
    }));
    expect(logs.containing(SENTINEL)).toEqual([]);
    expect(logs.containing('Executing structured query')).toEqual([
      '[INFO] [ai-handlers] [AI Search] Executing structured query: '
        + 'fields=cc,doesntHave,from,isUnread,labels,range,subject,textQuery,to folder=set aiCategory=set limit=50 offset=100',
    ]);
    expect(logs.containing('[AI Search] Found 1 results (folder=INBOX, aiCategory=set)')).toHaveLength(1);
  });

  // Breaks: a name typed after in: that is no folder (the user's own words)
  // is written to the log when nothing is found for it.
  it('logs how many names were unknown, never the names', async () => {
    const res = await search({ labels: [`${SENTINEL}-no-such-label`] });

    expect(res).toMatchObject({ success: true, data: [], range: { unknown: [`${SENTINEL}-no-such-label`] } });
    expect(h.searchEmails).not.toHaveBeenCalledWith(expect.objectContaining({ sortBy: 'date' }));
    expect(logs.containing(SENTINEL)).toEqual([]);
    expect(logs.containing('[AI Search] Found 0 results (unknown folders or labels=1)')).toHaveLength(1);
  });

  // Breaks: a custom category's slug (made from the name the user typed, e.g.
  // "SENTINEL-project-x" -> sentinel_project_x) is written by either search line.
  it('logs a category filter as set, never its slug, and still filters by it', async () => {
    const slug = 'sentinel_project_falcon';

    await search({ aiCategory: slug });

    expect(h.searchEmails).toHaveBeenCalledWith(expect.objectContaining({ aiCategory: slug }));
    expect(logs.containing('sentinel_project')).toEqual([]);
    expect(logs.containing('aiCategory=set')).toHaveLength(2);
  });

  // Breaks: a search for read mail (isUnread: false) logs as unfiltered
  // (fields=none) while the search really narrowed to read mail.
  it('logs a false boolean filter as set, since false narrows the search too', async () => {
    await search({ isUnread: false });

    expect(h.searchEmails).toHaveBeenCalledWith(expect.objectContaining({ isUnread: false }));
    expect(logs.containing('Executing structured query')).toEqual([
      '[INFO] [ai-handlers] [AI Search] Executing structured query: fields=isUnread folder=all aiCategory=none limit=default offset=0',
    ]);
  });

  // Breaks: a query with no filters, or a page number the renderer did not
  // send, logs as something other than the defaults the search really used.
  it('logs an empty query with the defaults', async () => {
    await search({});

    expect(logs.containing('Executing structured query')).toEqual([
      '[INFO] [ai-handlers] [AI Search] Executing structured query: fields=none folder=all aiCategory=none limit=default offset=0',
    ]);
  });

  // Breaks (failure path): a full-text search error names the query's tokens,
  // and the error line logs it whole.
  it('logs a failed search by error class and code', async () => {
    h.searchEmails.mockRejectedValue(Object.assign(new Error(`fts5: syntax error near "${SENTINEL}"`), { code: 'SQLITE_ERROR' }));

    const res = await search({ textQuery: `${SENTINEL} (` });

    // Changed deliberately (CASA 6.2.1): the answer was the error's message,
    // which quoted the query's words; now the channel's sentence, and the one
    // line is the shared IPC failure line.
    expect(res).toEqual({ success: false, error: 'Could not search your mail.' });
    expect(logs.containing(SENTINEL)).toEqual([]);
    expect(logs.containing("[IPC] ai:search failed { name: 'Error', code: 'SQLITE_ERROR' }")).toHaveLength(1);
  });

  // Breaks (failure path, the sibling handler): the renderer sends the same
  // query to ai:searchCount, and its error line logged the error whole.
  it('logs a failed count by error class and code, and still answers', async () => {
    h.searchEmailsCount.mockRejectedValue(Object.assign(new Error(`fts5: syntax error near "${SENTINEL}"`), { code: 'SQLITE_ERROR' }));

    const res = await searchCount({ textQuery: `${SENTINEL} (`, subject: SENTINEL });

    // Changed deliberately (CASA 6.2.1): as for ai:search above.
    expect(res).toEqual({ success: false, error: 'Could not count the search results.' });
    expect(h.searchEmailsCount).toHaveBeenCalledWith(expect.objectContaining({ query: `${SENTINEL} (`, subject: SENTINEL }));
    expect(logs.containing(SENTINEL)).toEqual([]);
    expect(logs.lines).toEqual(["[ERROR] [IPC] ai:searchCount failed { name: 'Error', code: 'SQLITE_ERROR' }"]);
  });

  // Breaks: a successful count starts logging the query (it logs nothing today).
  it('counts without logging anything', async () => {
    const res = await searchCount({ textQuery: `${SENTINEL} words` });

    expect(res).toEqual({ success: true, data: 1 });
    expect(logs.lines).toEqual([]);
  });
});

// CASA revalidation. What breaks if these fail: a search or count limited to a
// folder this mailbox does not have (a folder removed on the server, an id from
// another account, a stale view) quietly drops the folder and searches the
// whole active mailbox — results the caller never asked for, and a total that
// disagrees with the folder. The category routes already answer empty / 0.
describe('ai:search and ai:searchCount — a folder this mailbox does not have', () => {
  it('searches nothing and counts zero for an unknown folder id', async () => {
    h.getFolder.mockResolvedValue(null);

    await expect(search({ textQuery: 'invoice', folderId: 'folder-gone' })).resolves.toEqual({ success: true, data: [] });
    await expect(searchCount({ textQuery: 'invoice', folderId: 'folder-gone' })).resolves.toEqual({ success: true, data: 0 });

    expect(h.getFolder).toHaveBeenCalledWith('folder-gone');
    expect(h.searchEmails).not.toHaveBeenCalled();
    expect(h.searchEmailsCount).not.toHaveBeenCalled();
    expect(logs.containing('[AI Search] Found 0 results (folder=not in this mailbox)')).toHaveLength(1);
  });

  // A folder row without a path cannot limit the search to anything.
  it('treats a folder with no path as unknown', async () => {
    h.getFolder.mockResolvedValue({ id: 'f1', path: '' });

    await expect(search({ folderId: 'f1' })).resolves.toEqual({ success: true, data: [] });
    await expect(searchCount({ folderId: 'f1' })).resolves.toEqual({ success: true, data: 0 });
    expect(h.searchEmails).not.toHaveBeenCalled();
    expect(h.searchEmailsCount).not.toHaveBeenCalled();
  });

  // Breaks: a folder id that is not a string (a number, an object) reaches the
  // folder lookup, or is read as "no folder" and searches everything.
  it.each([42, { id: 'f1' }, ['f1'], true])('matches nothing for a folder id of the wrong type (%j)', async (folderId) => {
    await expect(search({ folderId })).resolves.toEqual({ success: true, data: [] });
    await expect(searchCount({ folderId })).resolves.toEqual({ success: true, data: 0 });
    expect(h.getFolder).not.toHaveBeenCalled();
    expect(h.searchEmails).not.toHaveBeenCalled();
    expect(h.searchEmailsCount).not.toHaveBeenCalled();
  });

  // Breaks: the fix over-reaches, and a search with no folder (All mail, a
  // virtual view) or a real folder stops returning anything.
  it.each([undefined, null, ''])('still searches the whole mailbox when no folder is named (%j)', async (folderId) => {
    await expect(search({ textQuery: 'invoice', folderId })).resolves.toMatchObject({ success: true, data: [{ id: 'e1' }], range: { kind: 'view' } });
    await expect(searchCount({ textQuery: 'invoice', folderId })).resolves.toEqual({ success: true, data: 1 });
    expect(h.getFolder).not.toHaveBeenCalled();
    expect(h.searchEmails).toHaveBeenCalledWith(expect.objectContaining({ folderPath: undefined, scope: 'all' }));
    expect(h.searchEmailsCount).toHaveBeenCalledWith(expect.objectContaining({ folderPath: undefined, scope: 'all' }));
  });

  it('limits a known folder to its path, for the page and the total alike', async () => {
    await search({ textQuery: 'invoice', folderId: 'folder-1', tags: ['otp'] });
    await searchCount({ textQuery: 'invoice', folderId: 'folder-1', tags: ['otp'] });
    const same = expect.objectContaining({ query: 'invoice', folderPath: 'INBOX', scope: 'folder', tags: ['otp'], collapseThreads: true });
    expect(h.searchEmails).toHaveBeenCalledWith(same);
    expect(h.searchEmailsCount).toHaveBeenCalledWith(same);
  });

  // Failure path: a folder lookup that throws is an error, never a whole-mailbox search.
  it('answers an error when the folder lookup fails', async () => {
    h.getFolder.mockRejectedValue(Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }));

    // Changed deliberately (CASA 6.2.1): each channel's sentence, not the error's message.
    await expect(search({ folderId: 'folder-1' })).resolves.toEqual({ success: false, error: 'Could not search your mail.' });
    await expect(searchCount({ folderId: 'folder-1' })).resolves.toEqual({ success: false, error: 'Could not count the search results.' });
    expect(h.searchEmails).not.toHaveBeenCalled();
    expect(h.searchEmailsCount).not.toHaveBeenCalled();
  });
});
