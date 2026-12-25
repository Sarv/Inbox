import type { SendEmailOptions } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Who a message is from. What breaks if this file fails: recipients see a bare
 * address (or a name made from it) instead of the user's name, the copy in Sent
 * shows someone else than the message did, or a name that cannot be read stops
 * mail from leaving.
 */

const h = vi.hoisted(() => ({
  storage: null as unknown,
  readSenderName: vi.fn<(accountId: string | null, address: string) => string | null>(),
  recordFollowUp: vi.fn(),
  client: {
    config: {} as Record<string, unknown>,
    isConnected: () => true,
    getConfig() { return this.config; },
    connect: vi.fn(),
    sendEmail: vi.fn(),
  },
}));

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, dialog: {}, app: { getPath: () => '/tmp' } }));
vi.mock('../../../../electron/shared', () => ({
  getStorage: () => h.storage, getStorageFor: () => h.storage,
  getCurrentAccountId: () => 'acct-a',
  getSmtpClient: () => h.client, getSmtpClientFor: () => h.client,
  setSmtpClient: vi.fn(), setSmtpClientFor: vi.fn(), getMainWindow: () => null,
  getSyncEngine: () => null, getSyncEngineFor: () => null,
  getAccountIdForStorage: () => 'acct-a',
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn() }));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  registryAccountEmail: () => 'ram@example.test', readRegistryAccounts: () => [], readSenderName: h.readSenderName,
}));
vi.mock('../../../../electron/services/oauth-service', () => ({ getAccessTokenForMailHost: vi.fn(async () => 'fresh') }));
vi.mock('../../../../electron/services/pgp-service', () => ({ sendTransformFor: vi.fn() }));
vi.mock('../../../../electron/services/outbox-service', () => ({
  drainOutbox: vi.fn(), drainOutboxForAccount: vi.fn(), notifyOutboxChanged: vi.fn(),
}));
vi.mock('../../../../electron/ipc/draft-handlers', () => ({ deleteDraftsForThread: vi.fn() }));
vi.mock('../../../../electron/ipc/follow-up-handlers', () => ({ recordFollowUpForSend: h.recordFollowUp }));

import { newMigratedDb } from '../../../../../../packages/storage-node/src/test-support/test-db';
import { sendEmailFromMain } from '../../../../electron/ipc/smtp-handlers';

const options: SendEmailOptions = { to: ['client@example.test'], subject: 'Hi', body: 'x' };
const nameSent = (call = 0) => h.client.sendEmail.mock.calls[call]![2] as string | null;
let db: ReturnType<typeof newMigratedDb>;
/** Who the copy in Sent says the message is from. */
const mirrored = () => db.prepare('SELECT from_name AS name, from_address AS address FROM emails').all();

beforeEach(() => {
  db = newMigratedDb();
  db.prepare('INSERT INTO folders (id, name, path, special_use) VALUES (?, ?, ?, ?)').run('sent', 'Sent', 'Sent', '\\Sent');
  h.storage = {
    db,
    getFolders: async () => [{ id: 'sent', name: 'Sent', path: 'Sent', specialUse: '\\Sent' }],
    getEmailsByMessageIds: async () => [],
  };
  h.client.config = { from: 'ram@example.test', username: 'ram@example.test', host: 'smtp.example.test' };
  h.client.sendEmail.mockReset().mockResolvedValue({ success: true, messageId: '<m1@example.test>' });
  h.readSenderName.mockReset().mockReturnValue('Ramesh Choudhary');
  h.recordFollowUp.mockReset();
});
afterEach(() => { db.close(); });

describe('the name in From', () => {
  it('is the sending account\'s, and the Sent copy shows the same', async () => {
    expect(await sendEmailFromMain(options)).toMatchObject({ success: true });
    expect(h.readSenderName).toHaveBeenCalledExactlyOnceWith('acct-a', 'ram@example.test');
    expect(nameSent()).toBe('Ramesh Choudhary');
    expect(mirrored()).toEqual([{ name: 'Ramesh Choudhary', address: 'ram@example.test' }]);
  });

  // Multi-account: a reply sent from another mailbox carries that one's name.
  it('is asked of the account that sends, not of the active one', async () => {
    await sendEmailFromMain({ ...options, accountId: 'acct-b' });
    expect(h.readSenderName).toHaveBeenCalledWith('acct-b', 'ram@example.test');
  });

  // Breaks: mail sent as sales@ shows in Sent, and in its reminder, as ram@.
  it('follows a chosen alias, in the Sent copy and the follow-up reminder too', async () => {
    h.readSenderName.mockReturnValue(null);
    await sendEmailFromMain({ ...options, from: 'sales@example.test' });
    expect(h.readSenderName).toHaveBeenCalledWith('acct-a', 'sales@example.test');
    expect(nameSent()).toBeNull();
    expect(mirrored()).toEqual([{ name: '', address: 'sales@example.test' }]);
    expect(h.recordFollowUp.mock.calls[0]![3]).toBe('sales@example.test');
  });

  // Breaks: a locked settings store holds every outgoing message back.
  it('never blocks a send when it cannot be read', async () => {
    h.readSenderName.mockImplementation(() => { throw new Error('database is locked'); });
    expect(await sendEmailFromMain(options)).toMatchObject({ success: true });
    expect(nameSent()).toBeNull();
  });

  // Breaks: after an hour the access token expires, and from then on mail
  // leaves without the name.
  it('is the same on the retry after a token refresh', async () => {
    h.client.config = { ...h.client.config, authMethod: 'oauth2', oauthProvider: 'gmail' };
    h.client.sendEmail.mockResolvedValueOnce({ success: false, error: 'Invalid credentials: token expired' });
    expect(await sendEmailFromMain(options)).toMatchObject({ success: true });
    expect([nameSent(0), nameSent(1)]).toEqual(['Ramesh Choudhary', 'Ramesh Choudhary']);
  });

  it('asks for no name when the account has no address at all', async () => {
    h.client.config = {};
    await sendEmailFromMain(options);
    expect(h.readSenderName).not.toHaveBeenCalled();
  });
});
