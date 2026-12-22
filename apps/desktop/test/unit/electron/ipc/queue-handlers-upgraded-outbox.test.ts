import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SEND_ATTEMPT_FAILED_MESSAGE, SEND_NOT_SENT_MESSAGE, SENT_COPY_PENDING_MESSAGE } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: an Outbox row that failed under 1.5.3 or
// earlier still holds the server's or the client's own words ("550 <bob@…>:
// no such user", a host name), and the Outbox list, its preview and Retry pass
// that stored text to the window as is (CASA 6.2.1). Storage migration v108
// rewrites it on upgrade; these tests open a REAL account database that went
// through that upgrade and read it back through the IPC handlers the window
// calls, so the migration and the handlers cannot disagree about what is shown.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  storage: null as unknown,
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      h.handlers.set(channel, fn);
    },
  },
}));
vi.mock('../../../../electron/services/outbox-service', () => ({
  notifyOutboxChanged: vi.fn(),
  openOutboxes: () => [{ accountId: 'acct-1', storage: h.storage }],
  isSendingConnected: () => false,
  // Not connected: a retry re-arms the row and nothing drains it.
  retryOutboxOf: vi.fn(async () => ({ sent: 0, queued: 0, failed: 0 })),
  retryEveryOutbox: vi.fn(),
}));
vi.mock('../../../../electron/services/outbox-target', () => ({
  requireOutboxAccount: vi.fn(),
  requireOutboxOwner: vi.fn(),
  requireOutboxQueueFor: vi.fn(async () => ({ storage: h.storage, accountId: 'acct-1' })),
  requireOutboxStorageFor: vi.fn(async () => h.storage),
}));
vi.mock('../../../../electron/services/accounts-registry', () => ({ listRegistryAccounts: () => [] }));
vi.mock('../../../../electron/services/account-target', () => ({ resolveNamedOrActiveAccountTarget: vi.fn() }));
vi.mock('../../../../electron/shared', () => ({
  getStorage: () => h.storage,
  requireStorage: () => h.storage,
  getSyncEngine: () => null,
  getCurrentAccountId: () => 'acct-1',
}));

import { registerQueueHandlers } from '../../../../electron/ipc/queue-handlers';
import { openTestAccount, type TestAccount } from '../../../helpers/account-storage';

const RECIPIENT = 'bob.sentinel@example.org';
const RAW_REFUSAL = `Message failed: 550 5.1.1 <${RECIPIENT}>: Recipient address rejected`;
const RAW_TIMEOUT = 'Connection timeout to smtp.sentinel-host.example:587';
const RAW_APPEND = 'Command failed: NO [OVERQUOTA] Sent of sentinel@example.org is over quota';

let dir = '';
let account: TestAccount;

const call = async (channel: string, ...args: unknown[]) => {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`no handler for ${channel}`);
  return handler({}, ...args) as Promise<{ success: boolean; data?: unknown; error?: string }>;
};

/**
 * The account database as 1.5.3 left it: three failed sends holding the raw
 * text it stored, one that never failed, and the schema one step short of
 * v108. Reopening it is the upgrade: initialize() runs the pending migration.
 */
async function upgradedAccount(): Promise<TestAccount> {
  const old = await openTestAccount(dir, 'acct-1');
  const payload = JSON.stringify({ to: [RECIPIENT], subject: 'Quote' });
  old.run("INSERT INTO pending_sends (id, payload, status, retry_count, last_error) VALUES (1, ?, 'failed', 5, ?)", payload, RAW_REFUSAL);
  old.run("INSERT INTO pending_sends (id, payload, status, retry_count, last_error, next_retry_at) VALUES (2, ?, 'pending', 2, ?, 4102444800)", payload, RAW_TIMEOUT);
  old.run(`INSERT INTO pending_sends (id, payload, status, last_error, smtp_accepted, sent_append_pending, raw_mime, sent_message_id)
           VALUES (3, ?, 'append_pending', ?, 1, 1, 'MIME', '<m3@x>')`, payload, RAW_APPEND);
  old.run("INSERT INTO pending_sends (id, payload, status) VALUES (4, ?, 'pending')", payload);
  old.run('DELETE FROM schema_version WHERE version >= 108');
  await old.close();
  return openTestAccount(dir, 'acct-1');
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'upgraded-outbox-'));
  h.handlers.clear();
  account = await upgradedAccount();
  h.storage = account.storage;
  registerQueueHandlers();
});

afterEach(async () => {
  await account.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('an Outbox upgraded from 1.5.3', () => {
  // Breaks: the list shows the server's refusal (the rejected recipient) under
  // a failed send, or a delivered message's IMAP reply.
  it('outbox:list shows each old row with the sentence for its state, never the stored text', async () => {
    const res = await call('outbox:list');

    expect(res.success).toBe(true);
    const rows = res.data as Array<{ id: number; lastError: string | null }>;
    expect(rows.map((row) => [row.id, row.lastError])).toEqual([
      [1, SEND_NOT_SENT_MESSAGE],
      [2, SEND_ATTEMPT_FAILED_MESSAGE],
      [3, SENT_COPY_PENDING_MESSAGE],
      [4, null],
    ]);
    const shown = JSON.stringify(rows.map((row) => row.lastError));
    expect(shown).not.toContain('sentinel');
    expect(shown).not.toContain('550');
  });

  // Breaks: the preview of a failed send quotes the server's reply.
  it('outbox:get (the preview) shows the sentence', async () => {
    const res = await call('outbox:get', 1, 'acct-1');

    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({ status: 'failed', lastError: SEND_NOT_SENT_MESSAGE });
  });

  // Breaks: Retry's answer about the row quotes the text it held before.
  it('outbox:retry answers with the sentence the row now holds', async () => {
    const res = await call('outbox:retry', 1, 'acct-1');

    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({ outcome: 'queued', lastError: SEND_NOT_SENT_MESSAGE });
  });
});
