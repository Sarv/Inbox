// Names already stored wrongly, corrected from the mail. Real SQLite.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { EmailRecord } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../core/src/test-support/heavy-test-timeout';
import { SQLiteStorage } from '../../src/sqlite-storage';

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(1_000) });

const T0 = 1_770_000_000;
const ME = 'me@home.example';
const FAILED = JSON.stringify({ spf: 'fail', dkim: 'fail', dmarc: 'fail', overall: 'fail' });

let dir: string;
let storage: SQLiteStorage;
let ownAddresses: () => ReadonlySet<string>;
let sequence = 0;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'contact-names-'));
  ownAddresses = () => new Set([ME]);
  storage = new SQLiteStorage({
    dbPath: join(dir, 'a.db'), sharedContactsPath: join(dir, 'contacts.db'), accountId: 'acct-a', ownAddresses: () => ownAddresses(),
  });
  await storage.initialize();
  await storage.syncFolders([['f-inbox', 'INBOX', '\\Inbox'], ['f-sent', 'Gesendet', '\\Sent']].map(([id, path, specialUse]) => ({
    id, name: path, path, specialUse, parentId: null, uidValidity: 1, lastSyncUid: null, lastSyncTime: null, totalCount: 0,
    unreadCount: 0, subscribed: true, createdAt: T0, updatedAt: T0,
  })) as never);
});
afterEach(async () => {
  await storage.close();
  rmSync(dir, { recursive: true, force: true });
});

const db = () => (storage as any).db;
const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
/** Mail as it is stored now, headers already right. */
const mail = async (fromAddress: string, fromName: string | null, over: Partial<EmailRecord> = {}) => {
  sequence += 1;
  const id = `m${sequence}`;
  await storage.insertEmailBatch([{
    id, messageId: `<${id}@x>`, threadId: `t-${id}`, folderId: 'f-inbox', uid: sequence, tags: '|INBOX|', subject: 's', fromAddress, fromName,
    toAddress: ME, ccAddress: null, date: T0 + sequence, receivedDate: T0, cleanBody: 'x', rawBody: 'x', contentType: 'text',
    contentHash: id, hasAttachments: false, attachmentCount: 0, createdAt: T0, updatedAt: T0, ...over,
  } as EmailRecord]);
  await settle();
};
const sentTo = (toAddress: string, over: Partial<EmailRecord> = {}) => mail(ME, 'Me', { folderId: 'f-sent', tags: '|Gesendet|', toAddress, ...over });
/** The name an older version left on the contact. */
const storedAs = (email: string, name: string, columns: Record<string, unknown> = {}) => {
  const set = { name, ...columns };
  expect(db().prepare(`UPDATE shared.contacts SET ${Object.keys(set).map((key) => `${key} = ?`).join(', ')} WHERE email = ?`)
    .run(...Object.values(set), email).changes).toBe(1);
};
const contact = async (email: string) => (await storage.getContactByEmail(email))!;
const nameOf = async (email: string) => (await contact(email)).name;

describe('machine mailboxes shown as their domain', () => {
  // Breaks: "Shop News <news@shop.test>" stays "shop.test" on screen for ever,
  // since a name once stored is never replaced by later mail.
  it('get their own display name, once', async () => {
    await mail('news@shop.test', 'Shop News');
    await mail('notifications@tracker.test', 'Priya Rao');
    storedAs('news@shop.test', 'shop.test');

    expect(await storage.correctContactNames('service')).toBe(1);
    expect(await nameOf('news@shop.test')).toBe('Shop News');
    // The person a notification is about never becomes the robot's name.
    expect(await nameOf('notifications@tracker.test')).toBe('tracker.test');
    expect(await storage.correctContactNames('service')).toBe(0);
  });

  // Breaks: a forged or a damaged From names the shop.
  it('take it from the newest sound message only', async () => {
    await mail('news@shop.test', 'Shop News');
    await mail('news@shop.test', 'Shop \u0013 News');
    await mail('news@shop.test', 'Shop Refund Team', { authStatus: FAILED } as never);
    storedAs('news@shop.test', 'shop.test');
    expect(await storage.correctContactNames('service')).toBe(1);
    expect(await nameOf('news@shop.test')).toBe('Shop News');
  });
});

describe('names stored damaged', () => {
  // Breaks: "Łukasz" stays "Aukasz" and "Shop – News" keeps a control character
  // after the message headers themselves were repaired.
  it('are read again from the repaired mail, wherever that names the person', async () => {
    await mail('lukasz@client.test', 'Łukasz Nowak');
    storedAs('lukasz@client.test', 'Aukasz Nowak', { enrichment: JSON.stringify({ fullName: 'Aukasz Nowak', designation: 'Buyer' }) });
    await mail('club@client.test', 'Season’s Club');
    storedAs('club@client.test', 'Season\u0019s Club');
    await sentTo('Čapek Old <capek@client.test>', { date: T0 });
    await sentTo('Čapek <capek@client.test>, =?bad\u0013 <club@client.test>', { date: T0 + 9_000 });
    storedAs('capek@client.test', '\u000capek');

    expect(await storage.correctContactNames('damaged')).toBe(3);
    expect(await contact('lukasz@client.test')).toMatchObject({ name: 'Łukasz Nowak', enrichment: { fullName: 'Łukasz Nowak', designation: 'Buyer' } });
    expect(await nameOf('club@client.test')).toBe('Season’s Club');
    expect(await nameOf('capek@client.test')).toBe('Čapek');
    expect(await storage.correctContactNames('damaged')).toBe(0);
  });

  // Breaks: a good name is swapped for whatever the newest mail says, or a name
  // the user typed, or their own, is overwritten by mail.
  it('are the only names that change', async () => {
    await mail('asha@client.test', 'Asha');
    await mail('asha@client.test', 'Asha 🎉 on holiday');
    await mail('typed@client.test', 'Łukasz');
    storedAs('typed@client.test', 'Aukasz', { enrichment_source: 'user', enrichment: JSON.stringify({ fullName: 'Aukasz' }) });
    await mail('nick@client.test', 'Łukasz');
    storedAs('nick@client.test', 'Aukasz', {
      display_name: 'My Aukasz', enrichment_source: 'user', enrichment: JSON.stringify({ fullName: 'Somebody Else' }),
    });
    await mail(ME, 'Łukasz', { fromAddress: ME });
    storedAs(ME, 'Aukasz');
    await mail('gone@client.test', 'Still \uFFFD broken');
    await mail('odd@client.test', 'Łukasz');
    storedAs('odd@client.test', 'Aukasz', { enrichment: 'null' });

    expect(await storage.correctContactNames('damaged')).toBe(2);
    expect(await nameOf('asha@client.test')).toBe('Asha');
    expect(await nameOf('typed@client.test')).toBe('Aukasz');
    // The name from mail under it is put right; what the user typed still shows.
    expect(await contact('nick@client.test')).toMatchObject({ name: 'Łukasz', displayName: 'My Aukasz', enrichment: { fullName: 'Somebody Else' } });
    expect(await nameOf(ME)).toBe('Aukasz');
    expect(await nameOf('gone@client.test')).toBe('Still \uFFFD broken');
    expect(await nameOf('odd@client.test')).toBe('Łukasz');
  });

  // Breaks: the correction is recorded as done although nobody could tell which
  // addresses are the user's own.
  it('are left alone, with an error, while the accounts cannot be read', async () => {
    await mail('news@shop.test', 'Shop News');
    storedAs('news@shop.test', 'shop.test');
    ownAddresses = () => { throw new Error('locked'); };
    await expect(storage.correctContactNames('service')).rejects.toThrow('locked');
    expect(await nameOf('news@shop.test')).toBe('shop.test');
  });

  // Breaks: a name the user or newer mail set while the mailbox was being read
  // is overwritten; a large mailbox is read without a pause.
  it('yields between pieces and keeps what changed meanwhile', async () => {
    for (let i = 0; i < 30; i += 1) await mail(`news@shop${i}x.test`, `Shop${i}x News`);
    db().prepare("UPDATE shared.contacts SET name = substr(email, 6) WHERE email LIKE 'news@%'").run();
    const correcting = storage.correctContactNames('service');
    storedAs('news@shop3x.test', 'Renamed');
    db().prepare("DELETE FROM shared.contacts WHERE email = 'news@shop4x.test'").run();
    expect(await correcting).toBe(28);
    expect(await nameOf('news@shop3x.test')).toBe('Renamed');
  });
});
