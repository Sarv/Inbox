import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The window asks for its folders, labels and snoozed mail as soon as it is up,
 * also when no account was ever added.
 *
 * What breaks if this file goes red: every first start writes error lines for
 * nothing (LT-089); or, worse, an account whose mailbox could not be opened, or
 * a list of accounts that could not be read, is shown as "no folders" with
 * nothing in the log.
 */
const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  storage: null as unknown,
  accounts: (() => []) as () => unknown[],
}));
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, fn: never) => h.handlers.set(name, fn) }, app: { getPath: () => '/home/someone' } }));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => { if (!h.storage) throw new Error('Storage not initialized'); return h.storage; },
  getSyncEngine: () => null, getCurrentAccountId: () => null, getStorageFor: () => null, getSyncEngineFor: () => null, getAllAccountRuntimes: () => [],
}));
vi.mock('../../../../electron/services/accounts-registry', () => ({ readRegistryAccounts: () => h.accounts(), isRegisteredAccountId: () => false, readOwnAddresses: () => [] }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: async () => null }));
vi.mock('../../../../electron/services/spam-verdict-actions', () => ({ blockSender: vi.fn() }));
vi.mock('../../../../electron/services/email-labels', () => ({ setEmailLabel: vi.fn() }));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerFolderHandlers } from '../../../../electron/ipc/folder-handlers';
import { registerLabelHandlers } from '../../../../electron/ipc/label-handlers';
import { registerMiscHandlers } from '../../../../electron/ipc/misc-handlers';

const ask = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!({}, ...args);
const NOTHING_YET: Array<[string, unknown]> = [['folders:list', []], ['labels:list', []], ['snooze:count', 0]];
let logs: CapturedLogs;

beforeEach(() => {
  h.storage = null;
  h.accounts = () => [];
  registerFolderHandlers(); registerLabelHandlers(); registerMiscHandlers();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => logs.stop());

describe('before the first account', () => {
  it.each(NOTHING_YET)('%s answers that there is nothing, without an error line', async (channel, data) => {
    expect(await ask(channel)).toEqual({ success: true, data });
    expect(logs.lines).toEqual([]);
  });

  it.each<[string, () => unknown[]]>([
    ['an account is configured whose mailbox is not open', () => [{ id: 'a' }]],
    ['the list of accounts cannot be read', () => { throw new Error('unreadable'); }],
  ])('still fails, with its line in the log, when %s', async (_why, accounts) => {
    h.accounts = accounts;
    for (const [channel] of NOTHING_YET) {
      expect(await ask(channel)).toMatchObject({ success: false });
      expect(logs.lines.filter((line) => line.includes(`${channel} failed`))).toHaveLength(1);
    }
  });

  // Breaks: a request that names an account is answered with "nothing there" instead of a refusal.
  it.each(['folders:list', 'labels:list'])('%s refuses an account that is not there', async (channel) => {
    expect(await ask(channel, 'acct-gone')).toMatchObject({ success: false, code: 'ACCOUNT_UNAVAILABLE' });
  });
});
