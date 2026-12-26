import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LISTING_EXCLUDED_FOLDERS, type EmailRecord, type FolderRecord } from '@sarvinbox/core';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { heavyTestTimeout } from '../../../core/src/test-support/heavy-test-timeout';
import { SQLiteStorage } from '../../src/sqlite-storage';

vi.mock('better-sqlite3', async () => ({ default: (await import('../../src/test-support/test-db')).TestDatabaseCtor }));

// Renaming a label, on the real schema. The mail carries the label's NAME, and
// so do the filters that apply it. What breaks if this file goes red: a user
// renames "Clients" with 200 emails and finds the new label empty, the filter
// goes on using the old name, or the mail loses a flag or a folder on the way.

// Every test opens a real mailbox database.
vi.setConfig({ testTimeout: heavyTestTimeout(800), hookTimeout: heavyTestTimeout(800) });

const T0 = 1_700_000_000;
const folder = (id: string, path: string): FolderRecord => ({
  id, name: path, path, parentId: null, uidValidity: 1, lastSyncUid: null, lastSyncTime: null, totalCount: 0, unreadCount: 0,
  specialUse: null, subscribed: true, createdAt: T0, updatedAt: T0,
});

let dir: string;
let storage: SQLiteStorage;
let db: Database.Database;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'label-rename-'));
  storage = new SQLiteStorage({ dbPath: join(dir, 'mail.db') });
  await storage.initialize();
  await storage.syncFolders([folder('f-inbox', 'INBOX'), folder('f-projects', 'Projects')]);
  ({ db } = storage as unknown as { db: Database.Database });
});
afterEach(async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  await storage.close();
  rmSync(dir, { recursive: true, force: true });
});

const mail = async (id: string, tags: string, folderId = 'f-inbox') => {
  db.prepare('INSERT INTO threads (id, subject, first_message_id, last_message_id, last_message_date) VALUES (?, ?, ?, ?, ?)').run(id, 'S', id, id, T0);
  await storage.getRepositories().email.insert({
    id, messageId: `<${id}@example.test>`, threadId: id, folderId, uid: 1, tags, subject: 'S', fromAddress: 'a@example.test',
    toAddress: 'me@example.test', date: T0, receivedDate: T0, cleanBody: 'text', rawBody: '<p>text</p>', contentType: 'html', contentHash: id, hasAttachments: false, attachmentCount: 0, hasEmbedding: false,
  } as unknown as EmailRecord);
};
const tagsOf = () => Object.fromEntries((db.prepare('SELECT id, tags FROM emails ORDER BY id').all() as Array<{ id: string; tags: string }>).map((row) => [row.id, row.tags]));
const names = async () => (await storage.getLabels()).map((label) => label.name);
/** What the label's own view shows. */
const shown = async (name: string) => (await storage.getEmailsByDynamicCategory(name, { limit: 100, offset: 0 })).map((row) => row.id).sort();
/** Names that no list can hold, as an older version let them be made. */
const oldLabel = (name: string, synced = 0) => db.prepare('INSERT INTO labels (id, name, synced_to_server) VALUES (?, ?, ?)').run(`l-${name}`, name, synced);
const filter = (value: string, enabled = true) => storage.createFilterRule({
  name: value, enabled, conditions: [{ field: 'from', operator: 'contains', value }], actions: [{ type: 'star' }, { type: 'applyLabel', value }, { type: 'moveToFolder', value }],
});

describe('renaming a label', () => {
  it('takes its mail, its filters and the labels under it along, and nothing else', async () => {
    const clients = await storage.createLabel({ name: 'Clients', color: '#111111' });
    for (const name of ['Clients/2026', 'Clients B', 'Old/Clients']) await storage.createLabel({ name });
    await mail('one', '|INBOX|read|Clients|starred|');
    await mail('both', '|INBOX|Clients|Clients/2026|');
    await mail('under', '|INBOX|Clients/2026|');
    await mail('others', '|INBOX|Clients B|Old/Clients|clients|');
    // "Customers" was a label once: the tag is still on the mail.
    await mail('already', '|INBOX|Customers|Clients|');
    const rules = [await filter('Clients'), await filter('Clients/2026', false), await filter('Clients B')];

    expect(await storage.updateLabel(clients.id, { name: 'Customers' })).toMatchObject({ id: clients.id, name: 'Customers', color: '#111111' });

    expect(await names()).toEqual(['Clients B', 'Customers', 'Customers/2026', 'Old/Clients']);
    expect(tagsOf()).toEqual({
      one: '|INBOX|read|Customers|starred|', both: '|INBOX|Customers|Customers/2026|', under: '|INBOX|Customers/2026|',
      others: '|INBOX|Clients B|Old/Clients|clients|', already: '|INBOX|Customers|',
    });
    expect(await shown('Customers')).toEqual(['already', 'both', 'one']);
    expect(await shown('Clients')).toEqual([]);
    const after = await storage.getFilterRules();
    expect(rules.map((rule) => after.find((row) => row.id === rule.id)!.actions.map((action) => action.value))).toEqual([
      // A filter that files into a FOLDER of that name keeps its folder.
      [undefined, 'Customers', 'Clients'], [undefined, 'Customers/2026', 'Clients/2026'], [undefined, 'Clients B', 'Clients B'],
    ]);
  });

  // Breaks: a second rename, or the way back, leaves mail behind; or a label
  // moved under its own name meets the one that is there on the way.
  it('can be done again, and undone', async () => {
    const work = await storage.createLabel({ name: 'Work' });
    await storage.createLabel({ name: 'Work/Old' });
    await storage.createLabel({ name: 'Work/Old/Older' });
    await mail('a', '|INBOX|Work|');
    await mail('b', '|INBOX|Work/Old|');
    await mail('c', '|INBOX|Work/Old/Older|Work|');
    const start = tagsOf();

    await storage.updateLabel(work.id, { name: 'Work/Old' });
    expect(await names()).toEqual(['Work/Old', 'Work/Old/Old', 'Work/Old/Old/Older']);
    expect(tagsOf()).toEqual({ a: '|INBOX|Work/Old|', b: '|INBOX|Work/Old/Old|', c: '|INBOX|Work/Old/Old/Older|Work/Old|' });

    await storage.updateLabel(work.id, { name: 'Work' });
    expect(await names()).toEqual(['Work', 'Work/Old', 'Work/Old/Older']);
    expect(tagsOf()).toEqual(start);
    // Its own name in another case, and its own name again.
    await storage.updateLabel(work.id, { name: 'WORK' });
    await storage.updateLabel(work.id, { name: ' WORK ', color: '#123456' });
    expect(await shown('WORK')).toEqual(['a', 'c']);
  });

  // Breaks: a crash or a full disk half way leaves half of the mail under a
  // name that no label has.
  it('is all or nothing', async () => {
    const clients = await storage.createLabel({ name: 'Clients', color: '#111111' });
    await storage.createLabel({ name: 'Clients/2026' });
    await mail('one', '|INBOX|Clients|');
    await filter('Clients');
    // The last thing a rename writes.
    db.exec("CREATE TRIGGER full BEFORE UPDATE ON filter_rules BEGIN SELECT RAISE(ABORT, 'disk full'); END");

    await expect(storage.updateLabel(clients.id, { name: 'Customers', color: '#222222' })).rejects.toThrow('disk full');
    expect(await names()).toEqual(['Clients', 'Clients/2026']);
    expect(tagsOf()).toEqual({ one: '|INBOX|Clients|' });
    expect((await storage.getLabels())[0].color).toBe('#111111');

    db.exec('DROP TRIGGER full');
    await storage.updateLabel(clients.id, { name: 'Customers', color: '#222222' });
    expect(await shown('Customers')).toEqual(['one']);
  });

  // Breaks: two labels own one tag, or a label takes a name that hides its mail;
  // or it is refused only after part of it was renamed.
  it.each([
    ['taxes', 'There is already a label "taxes". Choose another name.'],
    ['Archive/2026', 'There is already a label "Archive/2026". Choose another name.'],
    ['Trash', '"Trash" cannot be a label name. Choose another name.'],
    // No folder of this account, and still its mail would be in no list.
    ['Sent Items', '"Sent Items" cannot be a label name. Choose another name.'],
    ['projects', '"projects" is already a folder or category. Choose another label name.'],
    ['Finance', '"Finance" is already a folder or category. Choose another label name.'],
    // A category's name on its tab, not only its tag (LT-129).
    ['needs response', '"needs response" is already a folder or category. Choose another label name.'],
    // Its own name is free, but the label under it would land on another one.
    ['Kept', 'There is already a label "Kept/2026". Choose another name.'],
  ])('is refused for "%s", with the reason, and changes nothing', async (name, reason) => {
    const clients = await storage.createLabel({ name: 'Clients' });
    for (const other of ['Clients/2026', 'Taxes', 'Kept/2026']) await storage.createLabel({ name: other });
    oldLabel('Archive / 2026');
    await mail('one', '|INBOX|Clients|');
    const before = await names();
    await expect(storage.updateLabel(clients.id, { name })).rejects.toThrow(reason);
    expect(await names()).toEqual(before);
    expect(tagsOf()).toEqual({ one: '|INBOX|Clients|' });
  });

  // Breaks: renaming a label that is on the server, too, takes the mail out of
  // the folder there (as the app shows it) until it is read again; or the folder,
  // which is in the list of folders from now on, shows Inbox mail that only had
  // the label.
  it('leaves the server folder of the same name its mail', async () => {
    const taxes = await storage.createLabel({ name: 'Taxes' }, true);
    await storage.createLabel({ name: 'Taxes/2026' }, true);
    await storage.syncFolders([folder('f-inbox', 'INBOX'), folder('f-projects', 'Projects'), folder('f-taxes', 'Taxes')]);
    await mail('one', '|INBOX|Taxes|');
    await mail('filed', '|Taxes|read|', 'f-taxes');
    expect(await storage.updateLabel(taxes.id, { name: 'Tax office' })).toMatchObject({ name: 'Tax office', syncedToServer: false });
    expect((await storage.getLabels()).map((label) => label.syncedToServer)).toEqual([false, false]);
    expect(tagsOf()).toEqual({ one: '|INBOX|Tax office|', filed: '|Taxes|read|Tax office|' });
    expect(await shown('Tax office')).toEqual(['filed', 'one']);
  });

  // Breaks: a label from before there was a rule cannot get a better name, or
  // getting one marks all mail unread, or takes the category off it.
  it('gives a label with a name it should not have a better one', async () => {
    for (const name of ['read', 'finance', 'a|b', 'Trash']) oldLabel(name);
    await mail('one', '|INBOX|read|finance|a_b|');
    await mail('two', '|INBOX|Trash|read|New|');
    expect(await storage.updateLabel('l-read', { color: '#abcdef' })).toMatchObject({ name: 'read', color: '#abcdef' });
    await storage.updateLabel('l-read', { name: 'New' });
    await storage.updateLabel('l-finance', { name: 'Money' });
    await storage.updateLabel('l-a|b', { name: 'Both' });
    // Not a folder of this account: the label is what put the mail out of sight.
    await storage.updateLabel('l-Trash', { name: 'Old things' });
    expect(tagsOf()).toEqual({ one: '|INBOX|read|finance|Both|New|Money|', two: '|INBOX|Old things|read|New|' });
  });

  // Breaks: one filter saved badly by an older version stops every rename.
  it('is not stopped by a filter that cannot be read', async () => {
    const clients = await storage.createLabel({ name: 'Clients' });
    const [bad, none, odd, good] = [await filter('Clients'), await filter('Clients'), await filter('Clients'), await filter('Clients')];
    const store = db.prepare('UPDATE filter_rules SET actions = ? WHERE id = ?');
    store.run('{not json', bad.id);
    store.run('{"type":"applyLabel"}', none.id);
    store.run('[null,{"type":"applyLabel"}]', odd.id);
    await storage.updateLabel(clients.id, { name: 'Customers' });
    const actions = (id: string) => (db.prepare('SELECT actions FROM filter_rules WHERE id = ?').get(id) as { actions: string }).actions;
    expect([actions(bad.id), actions(none.id), actions(odd.id)]).toEqual(['{not json', '{"type":"applyLabel"}', '[null,{"type":"applyLabel"}]']);
    expect(actions(good.id)).toContain('{"type":"applyLabel","value":"Customers"}');
  });

  // Breaks: labels an older version let be called "Sent Items" or "bin" keep the
  // name on their mail, and the mail stays out of every list.
  it('brings back the mail that a name had hidden', async () => {
    for (const name of ['Sent Items', 'bin']) oldLabel(name);
    await mail('sent', '|INBOX|Sent Items|');
    await mail('bin', '|INBOX|bin|');
    expect(await shown('Sent Items')).toEqual([]);
    await storage.updateLabel('l-Sent Items', { name: 'Post' });
    await storage.updateLabel('l-bin', { name: 'Old things' });
    expect(tagsOf()).toEqual({ sent: '|INBOX|Post|', bin: '|INBOX|Old things|' });
    expect([await shown('Post'), await shown('Old things')]).toEqual([['sent'], ['bin']]);
  });
});

describe('deleting a label', () => {
  const idOf = async (name: string) => (await storage.getLabels()).find((label) => label.name === name)!.id;
  const rule = (name: string, actions: Array<{ type: string; value?: string }>, enabled = true) => storage.createFilterRule({
    name, enabled, conditions: [{ field: 'from', operator: 'contains', value: 'x' }], actions: actions as never,
  });
  const rules = async () => Object.fromEntries((await storage.getFilterRules()).map((row) => [row.name, [row.enabled, row.actions.map((action) => action.type)]]));

  // Breaks (LT-127): the filter goes on putting a label on new mail that nobody can see, and a label
  // of that name made next year has all of it.
  it('takes it off the mail and out of the filters, and nothing else', async () => {
    for (const name of ['Orders', 'Orders/2026', 'Orders B']) await storage.createLabel({ name });
    await mail('one', '|INBOX|Orders|read|');
    await mail('two', '|INBOX|Orders/2026|Orders B|orders|');
    await rule('only', [{ type: 'applyLabel', value: 'Orders' }]);
    await rule('both', [{ type: 'star' }, { type: 'applyLabel', value: 'Orders' }]);
    await rule('no-ai', [{ type: 'applyLabel', value: 'Orders' }, { type: 'skipAI' }]);
    await rule('off', [{ type: 'applyLabel', value: 'Orders' }, { type: 'star' }], false);
    await rule('other', [{ type: 'applyLabel', value: 'Orders B' }]);
    await rule('folder', [{ type: 'moveToFolder', value: 'Orders' }]);
    await storage.deleteLabel(await idOf('Orders'));

    expect(await names()).toEqual(['Orders B', 'Orders/2026']);
    expect(tagsOf()).toEqual({ one: '|INBOX|read|', two: '|INBOX|Orders/2026|Orders B|orders|' });
    expect(await rules()).toEqual({
      only: [false, []], both: [true, ['star']], 'no-ai': [true, ['skipAI']], off: [false, ['star']],
      other: [true, ['applyLabel']], folder: [true, ['moveToFolder']],
    });
    // Made again, it is empty.
    await storage.createLabel({ name: 'Orders' });
    expect(await shown('Orders')).toEqual([]);
    // One that is gone already: nothing to do.
    await storage.deleteLabel('no-such-label');
    expect(await names()).toEqual(['Orders', 'Orders B', 'Orders/2026']);
  });

  // Breaks: the open list goes on showing the deleted label on its mail until something else changes.
  it('has the lists read again', async () => {
    await storage.createLabel({ name: 'Orders' });
    const holder = storage as unknown as { readModel: { schedule(): void } };
    const scheduled = vi.spyOn(holder.readModel, 'schedule');
    await storage.deleteLabel(await idOf('Orders'));
    expect(scheduled).toHaveBeenCalled();
  });

  // Breaks: deleting a label takes mail out of the server folder of that name, or marks it unread;
  // or it leaves Inbox mail, which only had the label, in the list of that folder.
  it('leaves a tag that is a folder\'s, a category\'s, a flag\'s or another label\'s', async () => {
    for (const name of ['read', 'finance', 'a|b', 'a_b']) oldLabel(name);
    await storage.createLabel({ name: 'Projects' }, true);
    await mail('one', '|INBOX|read|finance|a_b|Projects|');
    await mail('filed', '|Projects|read|', 'f-projects');
    for (const name of ['read', 'finance', 'a|b', 'Projects']) await storage.deleteLabel(await idOf(name));
    expect(tagsOf()).toEqual({ one: '|INBOX|read|finance|a_b|', filed: '|Projects|read|' });
    await storage.deleteLabel(await idOf('a_b'));
    expect(tagsOf()).toEqual({ one: '|INBOX|read|finance|', filed: '|Projects|read|' });
  });

  // Breaks: a full disk half way leaves the label gone and its filters running.
  it('is all or nothing', async () => {
    await storage.createLabel({ name: 'Orders' });
    await mail('one', '|INBOX|Orders|');
    await rule('only', [{ type: 'applyLabel', value: 'Orders' }]);
    db.exec("CREATE TRIGGER full BEFORE UPDATE ON filter_rules BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await expect(storage.deleteLabel(await idOf('Orders'))).rejects.toThrow('disk full');
    expect([await names(), tagsOf(), await rules()]).toEqual([['Orders'], { one: '|INBOX|Orders|' }, { only: [true, ['applyLabel']] }]);
  });
});

describe('making a label', () => {
  // Breaks: a name is let through that takes the mail out of the lists, the
  // search and the label's own view. Whatever is accepted must show its mail.
  it('refuses every name that would hide its mail, and shows the mail of the others', async () => {
    const tried = [...LISTING_EXCLUDED_FOLDERS, ...LISTING_EXCLUDED_FOLDERS.map((name) => name.toUpperCase()), 'Deleted Messages', 'Bin', 'Post', 'Trash day', 'Clients/Sent'];
    const accepted: string[] = [];
    for (const [i, name] of tried.entries()) {
      if (await storage.labelNameProblem(name)) continue;
      await storage.createLabel({ name });
      await mail(`m${i}`, `|INBOX|${name}|`);
      accepted.push(name);
      expect(await shown(name)).toEqual([`m${i}`]);
      expect((await storage.searchEmails({ query: '', tags: [name] })).map((row) => row.id)).toEqual([`m${i}`]);
    }
    expect(accepted).toEqual(['Post', 'Trash day', 'Clients/Sent']);
  });

  // Breaks: "Trash", "read" or a folder's name becomes a label, and putting it
  // on a mail hides the mail, marks it read, or is undone by the next sync.
  it('refuses a name that is taken or used by the app, and says why', async () => {
    await storage.createLabel({ name: 'Clients' });
    for (const [name, reason] of [
      ['CLIENTS', 'There is already a label "CLIENTS". Choose another name.'], ['Read', '"Read" cannot be a label name. Choose another name.'],
      ['Projects', '"Projects" is already a folder or category. Choose another label name.'], ['promotions', '"promotions" is already a folder or category. Choose another label name.'],
      ['Needs Response', '"Needs Response" is already a folder or category. Choose another label name.'], ['Papierkorb', '"Papierkorb" cannot be a label name. Choose another name.'],
    ]) {
      expect(await storage.labelNameProblem(name)).toBe(reason);
      await expect(storage.createLabel({ name })).rejects.toThrow(reason);
    }
    expect(await names()).toEqual(['Clients']);
    expect(await storage.labelNameProblem('Clients B')).toBeUndefined();
  });

  // Breaks: a label from before the rule cannot get another colour, or a better name.
  it('leaves an old label with a category\'s name as it is', async () => {
    oldLabel('Needs Response');
    expect(await storage.updateLabel('l-Needs Response', { name: 'Needs Response', color: '#123456' })).toMatchObject({ color: '#123456' });
    expect(await storage.updateLabel('l-Needs Response', { name: 'To answer' })).toMatchObject({ name: 'To answer' });
  });

  // Breaks: "Show in webmail" makes the folder on the server, and then the
  // label is refused because of that very folder.
  it('may have the name of the folder that was just made for it', async () => {
    expect(await storage.createLabel({ name: 'Projects' }, true)).toMatchObject({ name: 'Projects', syncedToServer: true });
    await expect(storage.createLabel({ name: 'projects' }, true)).rejects.toThrow('There is already a label "projects".');
  });
});
