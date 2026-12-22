import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The Outbox's IPC surface — specifically, what a send row looks like by the
 * time the renderer sees it.
 *
 * The regression this exists for: `smtp_accepted` (SMTP took the message; only
 * its Sent-folder copy is outstanding) was dropped by this mapper, so the
 * Outbox had no way to tell a message already sitting in the recipient's inbox
 * from one still waiting to go out — and listed it as "Queued", with a Discard
 * bin beside it.
 */

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  sends: [] as Array<Record<string, unknown>>,
  storageThrows: false,
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      h.handlers.set(channel, fn);
    },
  },
}));

// The active account's database: one object, as the outbox lists it.
const activeStorage = { getAllSends: async () => h.sends };

vi.mock('../../../../electron/services/outbox-service', () => ({
  drainOutbox: vi.fn(async () => ({ sent: 0, queued: 0, failed: 0 })),
  notifyOutboxChanged: vi.fn(),
  // Every open account's outbox; with no storage open there is none.
  openOutboxes: () => (h.storageThrows ? [] : [{ accountId: 'acct-1', storage: activeStorage }]),
  isSendingConnected: () => false,
  retryOutboxOf: vi.fn(),
  retryEveryOutbox: vi.fn(),
}));
vi.mock('../../../../electron/services/accounts-registry', () => ({ listRegistryAccounts: () => [] }));

vi.mock('../../../../electron/shared', () => ({
  getStorage: () => (h.storageThrows ? null : activeStorage),
  requireStorage: () => {
    if (h.storageThrows) throw new Error('Storage not initialized');
    return activeStorage;
  },
  getSyncEngine: () => null,
  getSmtpClient: () => null,
  getSmtpClientFor: () => null,
  getCurrentAccountId: () => 'acct-1',
}));
// Row actions resolve their account strictly; the lists only read the active one.
vi.mock('../../../../electron/services/account-target', () => ({
  requireAccountStorage: vi.fn(),
  resolveNamedOrActiveAccountTarget: vi.fn(),
}));

const call = async (channel: string, ...args: unknown[]) => {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`no handler for ${channel}`);
  return handler({}, ...args) as Promise<{ success: boolean; data?: unknown; error?: string }>;
};

beforeEach(async () => {
  h.handlers.clear();
  h.sends = [];
  h.storageThrows = false;
  const { registerQueueHandlers } = await import('../../../../electron/ipc/queue-handlers');
  registerQueueHandlers();
});

describe('outbox:list', () => {
  it('carries the durability flags, so a delivered send can be told apart', async () => {
    h.sends = [{
      id: 7,
      payload: { to: ['friend@example.test'], subject: 'hi' },
      status: 'append_pending',
      retryCount: 0,
      lastError: null,
      nextRetryAt: null,
      scheduledAt: null,
      smtpAccepted: true,
      sentAppendPending: true,
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_000,
    }];

    const res = await call('outbox:list');
    expect(res.success).toBe(true);
    expect((res.data as Array<Record<string, unknown>>)[0]).toMatchObject({
      id: 7,
      // Whose row it is, for the actions on it (a row id is per account).
      accountId: 'acct-1',
      to: 'friend@example.test',
      subject: 'hi',
      status: 'append_pending',
      smtpAccepted: true,
      sentAppendPending: true,
    });
  });

  // An ordinary queued send must NOT arrive looking delivered: the flags are
  // absent on older rows, and `undefined` would read as "not accepted" only by
  // luck.
  it('reports a plain queued send as neither accepted nor pending-append', async () => {
    h.sends = [{
      id: 8,
      payload: { to: 'solo@example.test' },
      status: 'pending',
      retryCount: 0,
      lastError: null,
      nextRetryAt: null,
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_000,
    }];

    const [row] = (await call('outbox:list')).data as Array<Record<string, unknown>>;
    expect(row).toMatchObject({ to: 'solo@example.test', subject: '', smtpAccepted: false, sentAppendPending: false });
  });

  it('reports a storage failure instead of throwing at the renderer', async () => {
    h.storageThrows = true;
    // Changed deliberately (CASA 6.2.1): this used to return the error's message.
    expect(await call('outbox:list')).toEqual({ success: false, error: 'Could not load the Outbox.' });
  });
});
