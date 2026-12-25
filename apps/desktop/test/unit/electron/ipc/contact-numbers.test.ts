// The numbers on a contact's page, on two real mailboxes that share one address
// book: what the app sends, and how the two blocks of the page agree.
import { getEventBus } from '@sarvinbox/core';
import type { SQLiteStorage } from '@sarvinbox/storage-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  open: [] as Array<{ accountId: string | null; storage: any }>,
  handlers: new Map<string, (...args: any[]) => any>(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => h.handlers.set(name, fn) },
  dialog: {}, shell: {}, app: { getPath: () => '/nowhere' },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => h.open[0].storage,
  getStorage: () => h.open[0].storage,
  getStorageFor: vi.fn(), getSyncEngine: vi.fn(), getSyncEngineFor: vi.fn(), getSmtpClient: vi.fn(), getSmtpClientFor: vi.fn(),
  setSmtpClient: vi.fn(), setSmtpClientFor: vi.fn(), getMainWindow: vi.fn(), getCurrentAccountId: vi.fn(),
  getAllAccountIds: () => [], sendToWindow: vi.fn(),
}));
vi.mock('../../../../electron/services/oauth-service', () => ({ getValidAccessToken: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({ getPipelineUserName: () => 'Me' }));
vi.mock('../../../../electron/services/outbox-service', () => ({
  getOutboxQueue: vi.fn(), drainOutbox: vi.fn(), getOutboxQueueForAccount: vi.fn(), drainOutboxForAccount: vi.fn(), notifyOutboxChanged: vi.fn(),
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn() }));
vi.mock('../../../../electron/services/account-target', () => ({
  resolveNamedOrActiveAccountTarget: vi.fn(), openAccountStorages: () => h.open,
}));

import { registerMiscHandlers } from '../../../../electron/ipc/misc-handlers';
import { writeLocalSentRow } from '../../../../electron/ipc/smtp-handlers';
import { contactDirectory, mailRecord, settle, type ContactDirectory } from '../../../helpers/contact-directory';

const ASHA = 'asha@client.test';

let directory: ContactDirectory;
let work: SQLiteStorage;
let home: SQLiteStorage;

beforeEach(async () => {
  directory = contactDirectory(h.open);
  work = await directory.mailbox('acct-me-acme-test--imap-acme-test');
  home = await directory.mailbox('acct-me-home-test--imap-home-test');
  registerMiscHandlers();
});
afterEach(async () => {
  await settle();
  await directory.close();
});

const engagement = async (email = ASHA) => {
  const answer = await h.handlers.get('sender:getStats')!({}, email);
  expect(answer.success).toBe(true);
  return answer.data;
};

describe('a mail sent from the app', () => {
  const send = (over: Record<string, string> = {}) => writeLocalSentRow({
    messageId: '<new@me.test>', subject: 'Quote', to: 'New Client <new@client.test>', cc: ASHA, bcc: '', fromAddress: 'me@acme.test',
    fromName: 'Me', bodyText: 'Hello', bodyHtml: '', inReplyTo: '', references: '', ...over,
  }, work);

  // Breaks: somebody the user first writes to from this app is never a contact,
  // and "Sent" stays 0 however often they write.
  it('makes its recipients contacts and counts them once, also after the Sent folder syncs', async () => {
    await send();
    await settle();
    await work.insertEmailBatch([mailRecord('server', {
      messageId: '<new@me.test>', folderId: 'f-sent', tags: '|Sent|read|', fromAddress: 'me@acme.test',
      toAddress: 'New Client <new@client.test>', ccAddress: ASHA,
    })]);
    await settle();
    for (const [email, name] of [['new@client.test', 'New Client'], [ASHA, null]] as const) {
      expect(await work.getContactByEmail(email)).toMatchObject({ emailCount: 1, sentCount: 1, receivedCount: 0, ...(name ? { name } : {}) });
    }
    expect((await work.getSenderStats('new@client.test'))?.sentToCount).toBe(1);
  });


  // Breaks: an extension that learns whom the user writes to (VIP Senders) never
  // hears of a message sent here: the Sent sync finds this row and says nothing.
  it('is told to the extensions once, without its text, and to nobody else', async () => {
    const heard: Array<{ type: string; folder: string; email: { toAddress: string; rawBody: string; cleanBody: string } }> = [];
    const off = getEventBus().onAll((event) => { heard.push(event as never); });
    try {
      await send();
      await send();
      expect(heard.map(({ type, folder, email }) => [type, folder, email.toAddress, email.rawBody + email.cleanBody]))
        .toEqual([['email:sent-copy', 'Sent', 'New Client <new@client.test>', '']]);
    } finally { off(); }
  });

  // Breaks: a read that fails just after the send makes the send itself look failed.
  it('is kept when the extensions cannot be told', async () => {
    vi.spyOn(work, 'getEmail').mockRejectedValueOnce(new Error('database is locked'));
    await send();
    vi.restoreAllMocks();
    expect(await work.getEmail('new@me.test')).toMatchObject({ subject: 'Quote' });
  });
});

describe('"Received" and "opened of … received"', () => {
  // Breaks: with two accounts the page says "Received 3" and right below it
  // "1 opened of 2 received".
  it('count the same mail: that of every account', async () => {
    await work.insertEmailBatch([mailRecord('w1', { tags: '|INBOX|read|' }), mailRecord('w2')]);
    await home.insertEmailBatch([mailRecord('h1', { tags: '|Trash|read|' })]);
    await settle();
    const contact = await work.getContactByEmail(ASHA);
    expect(contact?.receivedCount).toBe(3);
    expect(await engagement()).toMatchObject({ receivedCount: contact?.receivedCount, readCount: 2, deletedCount: 1 });
  });

  // Breaks: a person who only wrote to the other account has no engagement
  // block; or that account's VIP mark shows in this one.
  it('also for somebody only another account knows', async () => {
    await home.insertEmailBatch([mailRecord('h1', { tags: '|INBOX|read|' })]);
    await settle();
    await home.setSenderVip(ASHA, true);
    expect(await engagement()).toMatchObject({ receivedCount: 1, readCount: 1, isVip: false });
    expect(await engagement('nobody@client.test')).toBeNull();
  });

  // Breaks: after all of a person's mail is gone the page says "Received 0"
  // above "1 opened of 2 received".
  it('are both 0 once the mail is gone', async () => {
    await work.insertEmailBatch([mailRecord('w1'), mailRecord('w2', { tags: '|INBOX|read|' })]);
    await settle();
    await work.deleteEmails(['w1', 'w2']);
    await work.recountContacts();
    expect((await work.getContactByEmail(ASHA))?.receivedCount).toBe(0);
    expect(await engagement()).toMatchObject({ receivedCount: 0, readCount: 0, deletedCount: 0 });
  });

  // Breaks: an account that cannot be read makes the page show the other one's
  // number as if it were everything.
  it('answer nothing when one account cannot be read', async () => {
    await work.insertEmailBatch([mailRecord('w1')]);
    await settle();
    vi.spyOn(home, 'getSenderEngagement').mockRejectedValueOnce(new Error('database is locked'));
    expect(await h.handlers.get('sender:getStats')!({}, ASHA)).toEqual({ success: false, error: "Could not load this sender's details." });
  });
});
