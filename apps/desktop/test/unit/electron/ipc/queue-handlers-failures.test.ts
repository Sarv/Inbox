import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CASA 6.2.1: the outbox:* and opqueue:* handlers answer a failure with a fixed
// sentence per channel, never the caught error's message. Changed
// deliberately: they used to return `(error as Error).message`, which for a
// storage failure names the database's tables or the file it lives in (and so
// the OS user). What breaks if this file fails: that text reaches the Outbox
// again, a channel loses its sentence, or the failure leaves no (or two)
// lines in app.log.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  storage: {} as Record<string, unknown>,
  engine: {} as Record<string, unknown>,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
}));
vi.mock('../../../../electron/shared', () => ({
  getStorage: () => h.storage,
  requireStorage: () => h.storage,
  getSyncEngine: () => h.engine,
  getCurrentAccountId: () => 'acct-1',
}));
vi.mock('../../../../electron/services/outbox-service', () => ({
  openOutboxes: () => [{ accountId: 'acct-1', storage: h.storage }],
  getOutboxQueueForAccount: () => ({ isInitialized: () => true, discard: broken }),
  isSendingConnected: () => false,
  notifyOutboxChanged: vi.fn(),
  retryOutboxOf: vi.fn(),
  retryEveryOutbox: vi.fn(),
}));
vi.mock('../../../../electron/services/accounts-registry', () => ({ listRegistryAccounts: () => [{ id: 'acct-1', email: 'one@example.test' }] }));
vi.mock('../../../../electron/services/account-target', async () => {
  const { UserFacingError } = await import('@sarvinbox/core');
  return {
    AccountUnavailableError: class extends UserFacingError {
      constructor(message = 'This account is not available right now.') { super(message, { code: 'ACCOUNT_UNAVAILABLE' }); }
    },
    requireAccountStorage: async () => h.storage,
    resolveNamedOrActiveAccountTarget: async () => ({ storage: h.storage, syncEngine: h.engine, accountId: 'acct-1' }),
  };
});

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerQueueHandlers } from '../../../../electron/ipc/queue-handlers';

const SENTINEL = 'SQLITE_ERROR: no such table: sentinel_pending_sends in /Users/sentinel/Library/sarvinbox-1.db';
const broken = async () => { throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_ERROR' }); };

/** A database whose every outbox and op-queue method fails like a broken one. */
const brokenStorage = Object.fromEntries([
  'getFolders', 'getAllSends', 'getPendingSendCounts', 'resetPendingSend', 'deletePendingSend', 'deleteFailedSends',
  'getFailedOperations', 'getPendingOperationCounts', 'deleteFailedOperations', 'deleteFailedOperation',
].map((name) => [name, broken]));
/** An engine whose retries and discards fail the same way. */
const brokenEngine = { retryFailedOperations: broken, retryFailedOperation: broken, discardFailedOperations: broken };

const invoke = (channel: string, ...args: unknown[]) =>
  h.handlers.get(channel)!({}, ...args) as Promise<Record<string, unknown>>;

let logs: CapturedLogs;
beforeEach(() => {
  h.handlers.clear();
  h.storage = brokenStorage;
  h.engine = brokenEngine;
  registerQueueHandlers();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => logs.stop());

describe('outbox:* and opqueue:* — a failure answers a fixed sentence, never the error text', () => {
  it.each([
    ['outbox:list', [], 'Could not load the Outbox.'],
    ['outbox:get', [1, 'acct-1'], 'Could not open this message from the Outbox.'],
    ['outbox:counts', [], 'Could not count the messages in the Outbox.'],
    ['outbox:retry', [1, 'acct-1'], 'Could not retry sending this message.'],
    ['outbox:retryAll', [], 'Could not retry the messages in the Outbox.'],
    ['outbox:delete', [1, 'acct-1'], 'Could not discard this message.'],
    ['outbox:discardAll', [], 'Could not discard the failed messages.'],
    ['opqueue:failed', [], 'Could not load the actions that failed on the server.'],
    ['opqueue:retry', [], 'Could not retry the failed actions.'],
    ['opqueue:discardAll', [], 'Could not discard the failed actions.'],
    ['opqueue:retryOne', [1, 'acct-1'], 'Could not retry this action.'],
    ['opqueue:delete', [1, 'acct-1'], 'Could not discard this action.'],
  ] as const)('%s answers its own sentence and logs one line without the message', async (channel, args, sentence) => {
    const answer = await invoke(channel, ...args);

    expect(answer).toEqual({ success: false, error: sentence });
    expect(JSON.stringify(answer)).not.toContain('sentinel');
    expect(logs.lines).toHaveLength(1);
    expect(logs.lines[0]).toContain(`[IPC] ${channel} failed`);
    expect(logs.lines[0]).toContain("code: 'SQLITE_ERROR'");
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // A row action that names no account is refused with the Outbox's own
  // sentence (a UserFacingError), not the channel's generic one.
  it.each([
    ['outbox:get', [1]],
    ['outbox:retry', [1]],
    ['outbox:delete', [1]],
    ['opqueue:retryOne', [1]],
    ['opqueue:delete', [1]],
  ] as const)('%s with no account says which account is missing', async (channel, args) => {
    const { OUTBOX_ACCOUNT_REQUIRED_MESSAGE } = await import('../../../../electron/services/outbox-target');
    expect(await invoke(channel, ...args)).toEqual({ success: false, error: OUTBOX_ACCOUNT_REQUIRED_MESSAGE });
  });

  // opqueue:counts had no caller and is gone (with its preload binding).
  it('no longer registers opqueue:counts', () => {
    expect(h.handlers.has('opqueue:counts')).toBe(false);
  });
});
