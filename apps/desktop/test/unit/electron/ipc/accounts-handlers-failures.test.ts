import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CASA 6.2.1: what the accounts:* read channels tell the window when they
 * fail. Changed deliberately: they used to return `(error as Error).message`,
 * and a core-DB or mailbox-DB error names the table or the file — whose path
 * carries the user's home folder and the account id (which spells out the
 * address).
 *
 * What breaks if this file fails: that text reaches the window again, a
 * channel loses its sentence, or the failure leaves no line (or the text) in
 * app.log.
 */

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  pageFails: null as Error | null,
}));

const SENTINEL = 'SENTINEL SQLITE_CORRUPT in /Users/sentinel/Library/sarvinbox-acct-sentinel-x.com.db';
const broken = () => { throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_CORRUPT' }); };

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...args: unknown[]) => unknown) => h.handlers.set(name, fn), on: () => {} },
}));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  listRegistryAccounts: () => broken(),
  readRegistryAccounts: () => broken(),
  getRegistryActiveAccountId: () => broken(),
}));
vi.mock('../../../../electron/services/account-removal-impact', () => ({ accountRemovalImpact: async () => broken() }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: async () => null }));
vi.mock('../../../../electron/services/antivirus-scan-service', () => ({}));
vi.mock('../../../../electron/services/attachment-warning-preferences', () => ({}));
vi.mock('../../../../electron/services/oauth-refresh-scheduler', () => ({}));
vi.mock('../../../../electron/services/outbox-service', () => ({}));
vi.mock('../../../../electron/services/reputation-service', () => ({}));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({}));
vi.mock('../../../../electron/shared', () => ({}));
vi.mock('../../../../electron/utils/thread-page', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../electron/utils/thread-page')>();
  return {
    ...actual,
    pageThreadMatches: (...args: Parameters<typeof actual.pageThreadMatches>) => {
      if (h.pageFails) throw h.pageFails;
      return actual.pageThreadMatches(...args);
    },
  };
});

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerAccountsHandlers } from '../../../../electron/ipc/accounts-handlers';

/** An account list whose iteration fails like a broken read: the seam for the whole-request catch. */
const failingIds = { map: broken, [Symbol.iterator]: broken } as unknown as string[];

let logs: CapturedLogs;
beforeEach(() => {
  h.handlers.clear();
  h.pageFails = null;
  registerAccountsHandlers();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => logs.stop());

describe('accounts:* — a failure answers a fixed sentence, never the error text', () => {
  it.each([
    ['accounts:list', [], 'Could not load your accounts.'],
    ['accounts:getActive', [], 'Could not read which account is active.'],
    // Never a count: the remove dialog would then say nothing is lost.
    ['accounts:removalImpact', ['acct-a'], 'Could not check what removing this account deletes.'],
    ['accounts:unifiedInbox', [{ accountIds: failingIds }], 'Could not load All Inboxes.'],
    ['accounts:unifiedCategoryCounts', [failingIds], 'Could not count the emails in each category.'],
    ['accounts:unreadSummary', [failingIds], 'Could not count unread emails.'],
  ] as const)('%s answers its own sentence and logs one line without the message', async (channel, args, sentence) => {
    const answer = await h.handlers.get(channel)!(null, ...args);
    expect(answer).toEqual({ success: false, error: sentence });
    expect(JSON.stringify(answer)).not.toContain('SENTINEL');
    const lines = logs.lines.filter((line) => line.includes(`[IPC] ${channel} failed`));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("code: 'SQLITE_CORRUPT'");
    expect(logs.containing('SENTINEL')).toEqual([]);
  });

  // Breaks: the merge step's failure (after every account answered) reaches
  // the window as its message instead of the sentence.
  it('accounts:unifiedInbox answers the sentence when the merge fails', async () => {
    h.pageFails = Object.assign(new Error(SENTINEL), { code: 'ERR_MERGE' });
    const answer = await h.handlers.get('accounts:unifiedInbox')!(null, { accountIds: [] });
    expect(answer).toEqual({ success: false, error: 'Could not load All Inboxes.' });
    expect(logs.containing('SENTINEL')).toEqual([]);
  });
});
