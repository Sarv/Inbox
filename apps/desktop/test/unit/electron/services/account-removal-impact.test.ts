import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What the "Remove account?" dialog is told will be deleted. Real account
 * databases.
 *
 * What breaks if this file fails: a user removes an account to fix its sign-in
 * and loses the messages they scheduled, because the dialog said nothing, showed
 * a zero it never counted, or counted another account's.
 */

const h = vi.hoisted(() => ({
  resolve: vi.fn<(id: string) => Promise<unknown>>(),
  beingWritten: vi.fn<() => Array<{ accountId?: string }>>(),
}));
vi.mock('../../../../electron/services/compose-journal', () => ({ listUnsentMessages: h.beingWritten }));
vi.mock('../../../../electron/services/account-target', () => ({ requireAccountStorage: h.resolve }));

import { accountRemovalImpact } from '../../../../electron/services/account-removal-impact';
import { openTestAccount, type TestAccount } from '../../../helpers/account-storage';

const NOW = () => Math.floor(Date.now() / 1000);
const NOTHING = { waiting: 0, scheduled: 0, failed: 0, unfinished: 0, localDrafts: 0, filters: 0, labels: 0, snoozes: 0, followUps: 0 };
const mail = (subject: string) => ({ to: ['client@example.com'], subject, body: 'x' });

let dir = '';
let a: TestAccount;
let b: TestAccount;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'removal-impact-'));
  [a, b] = await Promise.all([openTestAccount(dir, 'a'), openTestAccount(dir, 'b')]);
  h.beingWritten.mockReset().mockReturnValue([]);
  h.resolve.mockReset().mockImplementation(async (id) => {
    if (id === 'acct-a') return a.storage;
    if (id === 'acct-b') return b.storage;
    throw new Error('not available');
  });
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all([a.close(), b.close()]);
  rmSync(dir, { recursive: true, force: true });
});

describe('accountRemovalImpact', () => {
  it('counts what only that account\'s database holds', async () => {
    const hour = NOW() + 3600;
    await a.storage.savePendingSend(mail('queued'));
    await a.storage.savePendingSend(mail('in the undo time'), hour);
    await a.storage.scheduleSend(mail('monday'), hour);
    await a.storage.scheduleSend(mail('tuesday'), hour);
    const failed = await a.storage.savePendingSend(mail('refused'));
    a.run("UPDATE pending_sends SET status = 'failed' WHERE id = ?", failed);
    // Delivered already; only its copy in Sent is owed. Nothing is lost.
    await a.storage.markSendAppendPending(await a.storage.savePendingSend(mail('sent')), 'raw', '<m@example.com>');
    await a.storage.createFilterRule({ name: 'News', conditions: [], actions: [] });
    await a.storage.createLabel({ name: 'Clients' });
    await a.storage.createLabel({ name: 'Travel' });
    await a.add('t1', { id: 'e1' });
    await a.storage.snoozeEmail('e1', hour);
    await a.storage.createFollowUp({ messageId: '<f@example.com>', subject: '', recipients: '', fromAddress: '', sentAt: NOW(), dueAt: hour });

    expect(await accountRemovalImpact('acct-a')).toEqual({ waiting: 2, scheduled: 2, failed: 1, unfinished: 0, localDrafts: 0, filters: 1, labels: 2, snoozes: 1, followUps: 1 });
    // Multi-account: the other mailbox has none of it.
    expect(await accountRemovalImpact('acct-b')).toEqual(NOTHING);
  });

  // Breaks: a letter somebody is half way through goes with the account, and nothing
  // said so: it is in no Outbox and on no server.
  it('counts the messages still being written from that account', async () => {
    h.beingWritten.mockReturnValue([{ accountId: 'acct-a' }, { accountId: 'acct-b' }, { accountId: 'acct-a' }, {}]);
    expect(await accountRemovalImpact('acct-a')).toEqual({ ...NOTHING, unfinished: 2 });
    expect(await accountRemovalImpact('acct-b')).toEqual({ ...NOTHING, unfinished: 1 });
  });

  // Breaks: a draft written while the server was away is deleted for good, and the question names a label but not the draft.
  it('counts the drafts that are on no server, of that account', async () => {
    const draft = (id: string, uid: number | null, more = {}) => a.add(id, { id, uid, folderId: 'f-drafts', tags: '|INBOX.Drafts|draft|read|', ...more } as never);
    await draft('offline', 0); await draft('refused', 0);
    // On the server, also when its number is not known here; a draft that was thrown away; a sent copy the server owes.
    await draft('saved', 12); await draft('renumbered', null);
    await draft('discarded', 0, { folderId: 'f-trash', tags: '|Trash|draft|' });
    await a.add('sent', { id: 'sent', uid: 0, folderId: 'f-sent', tags: '|Sent|' } as never);
    expect(await accountRemovalImpact('acct-a')).toEqual({ ...NOTHING, localDrafts: 2 });
    expect(await accountRemovalImpact('acct-b')).toEqual(NOTHING);
    // Not readable is not "none": neither the drafts nor the folders that say where they are.
    vi.spyOn(a.storage, 'getFolders').mockRejectedValueOnce(new Error('unreadable'));
    await expect(accountRemovalImpact('acct-a')).rejects.toThrow();
  });

  it('only reads: the messages are still there, and still due, afterwards', async () => {
    await a.storage.scheduleSend(mail('monday'), NOW() + 3600);
    const before = await a.storage.getAllSends();
    await accountRemovalImpact('acct-a');
    expect(await a.storage.getAllSends()).toEqual(before);
  });

  // Unreadable is not "nothing": each of these must reach the dialog as a failure.
  it('throws when the account, or any one of the counts, cannot be read', async () => {
    await expect(accountRemovalImpact('acct-gone')).rejects.toThrow();
    a.run('DROP TABLE follow_ups');
    await expect(accountRemovalImpact('acct-a')).rejects.toThrow();
    h.beingWritten.mockImplementation(() => { throw new Error('journal locked'); });
    await expect(accountRemovalImpact('acct-b')).rejects.toThrow();
  });

  // Breaks: a mailbox that never finishes opening leaves the dialog counting,
  // with Remove switched off, for ever.
  it('gives up on an account that does not open', async () => {
    vi.useFakeTimers();
    h.resolve.mockReturnValue(new Promise(() => {}));
    const outcome = accountRemovalImpact('acct-a').then(() => 'counted', () => 'gave up');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await outcome).toBe('gave up');
  });
});
