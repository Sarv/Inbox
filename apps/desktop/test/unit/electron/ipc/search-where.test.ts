import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { EmailRecord, FolderRecord, SearchRange } from '@sarvinbox/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Where a search looks: `in:`, `label:`, `from:me` and the range chosen beside
 * the box, through the real handlers over real account databases.
 *
 * What breaks if this file fails: "in:sent invoice" searches the open Inbox and
 * finds nothing, a label is ignored and every email comes back, "from me" lists
 * James, or the total beside the list counts a different set than the list.
 */

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  accounts: new Map<string, unknown>(),
  active: 'work',
  own: ['me@work.example', 'me@home.example'] as string[] | null,
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...args: unknown[]) => unknown) => h.handlers.set(name, fn), on: () => {} },
}));
vi.mock('../../../../electron/shared', () => ({ requireStorage: () => h.accounts.get(h.active) }));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => [],
  readOwnAddresses: () => {
    if (!h.own) throw new Error('registry unreadable');
    return new Set(h.own);
  },
  resolveAccountEmail: () => h.own?.[0] ?? '',
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({
  ensureAccountRuntime: async (id: string) => ({ storage: h.accounts.get(id) }),
}));
for (const service of [
  'ai-backlog-cap', 'ai-secret-store', 'conversation-extraction-scheduler', 'pipeline-ai-config-store', 'unified-pipeline-service',
  'antivirus-scan-service', 'attachment-warning-preferences', 'oauth-refresh-scheduler', 'outbox-service', 'reputation-service',
]) vi.doMock(`../../../../electron/services/${service}`, () => ({}));

import { openTestAccount, type TestAccount } from '../../../helpers/account-storage';

const { registerAIHandlers } = await import('../../../../electron/ipc/ai-handlers');
const { registerAccountsHandlers } = await import('../../../../electron/ipc/accounts-handlers');
const { serverSearchFolders, serverSearchWords } = await import('../../../../electron/services/search-place');

type Answer = { success: boolean; data: EmailRecord[]; range?: SearchRange; total?: number; failedAccountIds?: string[]; error?: string };
const invoke = (channel: string, payload: unknown) => h.handlers.get(channel)!(null, payload) as Promise<Answer>;
const ids = (answer: Answer) => answer.data.map((email) => email.id).sort();

const folder = (id: string, path: string, specialUse: string | null, name = path): FolderRecord => ({
  id, name, path, parentId: null, uidValidity: 1, lastSyncUid: null, lastSyncTime: null,
  totalCount: 0, unreadCount: 0, specialUse, subscribed: true, createdAt: 1, updatedAt: 1,
});

let dir: string;
let work: TestAccount;
let home: TestAccount;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'search-where-'));
  work = await openTestAccount(dir, 'work');
  home = await openTestAccount(dir, 'home');
  // `work` is a Gmail-shaped mailbox: the provider's own paths, a user's nested
  // folder, a folder whose name merely contains "sent", and a category's copy.
  work.run("DELETE FROM folders WHERE id = 'f-sent'");
  await work.storage.syncFolders([
    folder('f-inbox', 'INBOX', '\\Inbox'),
    folder('f-sent', '[Gmail]/Sent Mail', '\\Sent', 'Sent Mail'),
    folder('f-drafts', 'INBOX.Drafts', '\\Drafts'),
    folder('f-trash', 'Trash', '\\Trash'),
    folder('f-project', 'Clients/Project Falcon', null, 'Project Falcon'),
    folder('f-legal', 'sent-to-legal', null),
    folder('f-copy', 'Sarv Inbox/Finance', null, 'Finance'),
    folder('f-client-26', 'Clients/2026', null, '2026'),
    folder('f-taxes-26', 'Taxes/2026', null, '2026'),
    folder('f-meetings', 'Clients/Meetings', null, 'Meetings'),
  ]);
  const add = (account: TestAccount, id: string, folderId: string, tags: string, over: Partial<EmailRecord> = {}) =>
    account.add(`t-${id}`, { id, folderId, tags, subject: 'Invoice', cleanBody: 'invoice', fromAddress: 'raj@partner.example', toAddress: 'me@work.example', ...over });
  await add(work, 'inbox', 'f-inbox', '|INBOX|');
  await add(work, 'james', 'f-inbox', '|INBOX|', { fromAddress: 'james@merit.example' });
  await add(work, 'sent', 'f-sent', '|[Gmail]/Sent Mail|', { fromAddress: 'Me@Work.example', toAddress: 'raj@partner.example' });
  await add(work, 'sent-home', 'f-sent', '|[Gmail]/Sent Mail|', { fromAddress: 'me@home.example', toAddress: 'raj@partner.example' });
  await add(work, 'legal', 'f-legal', '|sent-to-legal|');
  await add(work, 'falcon', 'f-project', '|Clients/Project Falcon|');
  await add(work, 'trashed', 'f-trash', '|Trash|', { fromAddress: 'me@work.example' });
  await add(work, 'taxed', 'f-inbox', '|INBOX|Tax 2026|');
  await add(work, 'taxed-old', 'f-project', '|Clients/Project Falcon|Tax 2026|');
  await add(work, 'finance', 'f-inbox', '|INBOX|finance|');
  await add(work, 'extension', 'f-inbox', '|INBOX|vip|');
  await work.storage.createLabel({ name: 'Tax 2026', color: '#3b82f6' });
  // Labels inside others: the sidebar shows them as "Januar" and "Mahnung".
  for (const name of ['Rechnungen', 'Rechnungen/Januar', 'Berichte/Januar', 'Rechnungen/Mahnung', 'Clients/Finance']) await work.storage.createLabel({ name, color: '#3b82f6' });
  const paper = { subject: 'Beleg', cleanBody: 'beleg' };
  await add(work, 'jan-bill', 'f-inbox', '|INBOX|Rechnungen/Januar|', paper);
  await add(work, 'jan-report', 'f-project', '|Clients/Project Falcon|Berichte/Januar|', paper);
  await add(work, 'dunning', 'f-inbox', '|INBOX|Rechnungen/Mahnung|Berichte/Januar|', paper);
  await add(work, 'bills', 'f-inbox', '|INBOX|Rechnungen|', paper);
  // One name at the top level and inside another, and two folders of one name.
  for (const name of ['Angebote', 'Kunden/Angebote', 'Kunden/2026']) await work.storage.createLabel({ name, color: '#3b82f6' });
  const offer = { subject: 'Offerte', cleanBody: 'offerte' };
  await add(work, 'offer', 'f-inbox', '|INBOX|Angebote|', offer);
  await add(work, 'offer-client', 'f-project', '|Clients/Project Falcon|Kunden/Angebote|', offer);
  await add(work, 'offer-2026', 'f-client-26', '|Clients/2026|', offer);
  await add(work, 'offer-taxes', 'f-taxes-26', '|Taxes/2026|', offer);
  await add(work, 'offer-label', 'f-inbox', '|INBOX|Kunden/2026|', offer);

  await add(home, 'home-inbox', 'f-inbox', '|INBOX|');
  await add(home, 'home-sent', 'f-sent', '|Sent|', { fromAddress: 'me@home.example', toAddress: 'raj@partner.example' });

  registerAIHandlers();
  registerAccountsHandlers();
});
afterAll(async () => {
  await work.close();
  await home.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  h.accounts = new Map<string, unknown>([['work', work.storage], ['home', home.storage]]);
  h.active = 'work';
  h.own = ['me@work.example', 'me@home.example'];
});

/** A search run from the open Inbox, checked against the count its pager shows. */
async function searchFromInbox(query: Record<string, unknown>) {
  const answer = await invoke('ai:search', { textQuery: 'invoice', folderId: 'f-inbox', limit: 50, ...query });
  const count = await invoke('ai:searchCount', { textQuery: 'invoice', folderId: 'f-inbox', ...query }) as unknown as { data: number };
  expect(count.data).toBe(answer.data.length);
  return answer;
}

describe('ai:search — a folder named in the query', () => {
  // Breaks: "in:sent" stays in the open Inbox, so mail the user sent is never
  // found; or the Sent folder is only known under one provider's name for it.
  it.each(['sent', 'Sent', 'Sent Mail', '[Gmail]/Sent Mail', 'sent-mail'])('in:%s searches the Sent folder instead of the open one', async (name) => {
    const answer = await searchFromInbox({ labels: [name] });
    expect(ids(answer)).toEqual(['sent', 'sent-home']);
    expect(answer.range).toMatchObject({ kind: 'folder', folder: { id: 'f-sent', specialUse: '\\Sent' }, servers: [{ id: 'f-sent' }] });
  });

  // Breaks: a user's own folder cannot be searched by its name, or only when
  // typed letter for letter with its full path.
  it.each(['Clients/Project Falcon', 'project falcon', 'project-falcon'])('in:%s finds the user\'s own folder', async (name) => {
    expect(ids(await searchFromInbox({ labels: [name] }))).toEqual(['falcon', 'taxed-old']);
  });

  // Breaks: "in:meetings" on the user's own folder mixes in all mail the AI sorted as a meeting.
  it('takes a name for the user\'s folder before it takes it for an AI category', async () => {
    await work.add('t-met', { id: 'met', folderId: 'f-meetings', tags: '|Clients/Meetings|', subject: 'Protokoll', cleanBody: 'protokoll' });
    await work.add('t-sorted', { id: 'sorted', tags: '|INBOX|meeting|', subject: 'Protokoll', cleanBody: 'protokoll' });
    const answer = await searchFromInbox({ textQuery: 'protokoll', labels: ['meetings'] });
    expect(ids(answer)).toEqual(['met']);
    expect(answer.range).toMatchObject({ kind: 'folder', folder: { id: 'f-meetings' } });
  });

  // Breaks: Trash and Spam, which every other search leaves out, cannot be searched at all.
  it.each(['trash', 'bin'])('in:%s searches the Trash', async (name) => {
    expect(ids(await searchFromInbox({ labels: [name] }))).toEqual(['trashed']);
  });

  // Breaks: a folder and a label together widen the search to either of them.
  it('narrows by every name: a folder and a label, or two folders', async () => {
    expect(ids(await searchFromInbox({ labels: ['project falcon', 'tax 2026'] }))).toEqual(['taxed-old']);
    expect(ids(await searchFromInbox({ labels: ['inbox', 'sent'] }))).toEqual([]);
  });
});

describe('ai:search — a label or category named in the query', () => {
  // Breaks: "label:tax-2026" is ignored and every email that says "invoice"
  // comes back as if it carried the label, or only the open folder is looked in.
  it.each(['Tax 2026', 'tax-2026'])('label:%s finds every email with the label, whatever folder it is in', async (name) => {
    const answer = await searchFromInbox({ labels: [name] });
    expect(ids(answer)).toEqual(['taxed', 'taxed-old']);
    expect(answer.range).toMatchObject({ kind: 'mailbox' });
    expect(answer.range!.servers![0]).toMatchObject({ path: 'INBOX' });
  });

  // THE regression (SET-D28): "label:Januar" answered that no label has that
  // name, with "Januar" in the sidebar. Two labels of that name are both meant.
  it.each([
    ['Mahnung', ['dunning']],
    ['Januar', ['dunning', 'jan-bill', 'jan-report']],
    ['Rechnungen/Januar', ['jan-bill']],
    ['rechnungen/januar', ['jan-bill']],
    ['Rechnungen', ['bills']], // its own name, not the labels in it
  ])('label:%s finds a label inside another by the name the sidebar shows', async (name, found) => {
    const answer = await searchFromInbox({ textQuery: 'beleg', labels: [name] });
    expect(ids(answer)).toEqual(found);
    expect(answer.range).toMatchObject({ kind: 'mailbox' });
    expect(answer.range).not.toHaveProperty('unknown');
  });

  // Breaks: a label at the top level hides the ones of the same name inside
  // others, and nothing says that their mail was left out.
  it('finds the label at the top level and those inside others of the same name', async () => {
    expect(ids(await searchFromInbox({ textQuery: 'offerte', labels: ['angebote'] }))).toEqual(['offer', 'offer-client']);
    expect(ids(await searchFromInbox({ textQuery: 'offerte', labels: ['Kunden/Angebote'] }))).toEqual(['offer-client']);
  });

  // Breaks (WEBMAIL-LABEL-EMPTY-ON-INBOX-ROOT): mail another device moved into the folder of a label is
  // in the label's list, but not found under it when the server calls that folder something else.
  it('finds the mail in the folder of a label, whatever the server calls it', async () => {
    const club = await openTestAccount(dir, 'club');
    try {
      await club.storage.syncFolders([folder('f-inbox', 'INBOX', '\\Inbox'), folder('f-board', 'INBOX.Board', null, 'Board'), folder('f-minutes', 'INBOX.Board.Minutes', null, 'Minutes')]);
      for (const name of ['Board', 'Board/Minutes']) await club.storage.createLabel({ name }, true);
      const paper = { subject: 'Minutes', cleanBody: 'minutes' };
      await club.add('t-l', { id: 'labelled', tags: '|INBOX|Board/Minutes|', ...paper });
      await club.add('t-f', { id: 'filed', folderId: 'f-minutes', tags: '|INBOX.Board.Minutes|', ...paper });
      await club.add('t-b', { id: 'board', folderId: 'f-board', tags: '|INBOX.Board|', ...paper });
      h.accounts.set('club', club.storage);
      h.active = 'club';
      for (const name of ['Board/Minutes', 'minutes']) expect(ids(await searchFromInbox({ textQuery: 'minutes', labels: [name] }))).toEqual(['filed', 'labelled']);
      expect(ids(await searchFromInbox({ textQuery: 'minutes', labels: ['Board'] }))).toEqual(['board']);
    } finally {
      await club.close();
    }
  });

  // Breaks: an AI category hides a label of the user's of the same name, or the
  // other way round.
  it('finds a category and a label of the same name together', async () => {
    await work.add('t-cat', { id: 'cat', tags: '|INBOX|finance|', subject: 'Rundbrief', cleanBody: 'rundbrief' });
    await work.add('t-lab', { id: 'lab', tags: '|INBOX|Clients/Finance|', subject: 'Rundbrief', cleanBody: 'rundbrief' });
    expect(ids(await searchFromInbox({ textQuery: 'rundbrief', labels: ['Finance'] }))).toEqual(['cat', 'lab']);
  });

  // Breaks: of two folders called "2026" (on Gmail that is what labels are) only
  // the first one the server listed is searched, and nothing says so.
  it('finds the mail of every folder and label of the name, whatever is open', async () => {
    const all = ['offer-2026', 'offer-label', 'offer-taxes'];
    const answer = await searchFromInbox({ textQuery: 'offerte', labels: ['2026'] });
    expect(ids(answer)).toEqual(all);
    // The name says where to look, so it is what goes when another place is chosen.
    expect(answer.range).toMatchObject({ kind: 'mailbox', named: ['2026'] });
    // As one folder does, they replace the open folder also when that was chosen.
    expect(ids(await searchFromInbox({ textQuery: 'offerte', labels: ['2026'], range: 'folder' }))).toEqual(all);
    // Its whole path is one folder and no other.
    expect((await searchFromInbox({ textQuery: 'offerte', labels: ['Taxes/2026'] })).range).toMatchObject({ kind: 'folder', folder: { id: 'f-taxes-26' } });
  });

  it('narrows by every label named, also when one of them is two', async () => {
    expect(ids(await searchFromInbox({ textQuery: 'beleg', labels: ['Januar', 'Mahnung'] }))).toEqual(['dunning']);
  });

  // Breaks: "label:finance" opens the server's copy of the category, which
  // holds only the mail already copied there.
  it('takes an AI category as the category, not as the folder that copies it', async () => {
    expect(ids(await searchFromInbox({ labels: ['Finance'] }))).toEqual(['finance']);
  });

  // Breaks: mail an extension tagged can no longer be found by label:.
  it('finds a tag that is no label but is on an email', async () => {
    expect(ids(await searchFromInbox({ labels: ['vip'] }))).toEqual(['extension']);
  });

  // Breaks: the label escapes the folder the user chose to stay in.
  it('stays in the open folder when the user chose it', async () => {
    const answer = await searchFromInbox({ labels: ['Tax 2026'], range: 'folder' });
    expect(ids(answer)).toEqual(['taxed']);
    expect(answer.range).toMatchObject({ kind: 'folder', folder: { id: 'f-inbox' } });
  });

  // Breaks: a mistyped name finds everything (the word is dropped) or an empty
  // list with no reason given.
  it('finds nothing for a name that is no folder and no label, and says which', async () => {
    const answer = await searchFromInbox({ labels: ['Projekt Falke', 'tax-2026'] });
    expect(answer).toMatchObject({ success: true, data: [], range: { unknown: ['Projekt Falke'] } });
  });

  // Breaks: a query of the wrong shape crosses IPC and takes the search down.
  it('ignores names that are not text', async () => {
    expect(ids(await searchFromInbox({ labels: [7, null, ' '], tags: 'vip' }))).toEqual(['extension', 'finance', 'inbox', 'james', 'taxed']);
  });
});

describe('ai:search — mail from and to the user', () => {
  // Breaks: "from me" lists James and everybody else with "me" in the address,
  // and nothing the user wrote, because the open Inbox holds none of it.
  it('from:me finds what the user sent from any of their addresses', async () => {
    const answer = await searchFromInbox({ from: 'me' });
    expect(ids(answer)).toEqual(['sent', 'sent-home']);
    expect(answer.range).toMatchObject({ kind: 'mailbox' });
    expect(answer.range!.servers![0]).toMatchObject({ id: 'f-sent' });
    expect(ids(await searchFromInbox({ from: 'Me', labels: ['trash'] }))).toEqual(['trashed']);
  });

  // Breaks: "to me" is read as the letters "me" in any recipient.
  it('to:me finds mail addressed to the user in the open folder', async () => {
    expect(ids(await searchFromInbox({ to: 'me' }))).toEqual(['extension', 'finance', 'inbox', 'james', 'taxed']);
    expect(ids(await searchFromInbox({ to: 'me', labels: ['sent'] }))).toEqual([]);
  });

  // Breaks: an account list that cannot be read reads as "you sent nothing".
  it('fails out loud when the user\'s addresses cannot be read', async () => {
    h.own = null;
    expect(await invoke('ai:search', { from: 'me' })).toEqual({ success: false, error: 'Could not search your mail.' });
    // Every other search still works.
    expect(ids(await searchFromInbox({ from: 'james' }))).toEqual(['james']);
  });
});

describe('ai:search — the range chosen beside the box', () => {
  // Breaks: "All mail" stays in the open folder, or leaves out what was sent;
  // or it starts to bring back deleted mail.
  it.each([{ range: 'all' }, { labels: ['all'] }, { labels: ['anywhere'] }])('%o searches every folder but Trash, Spam and Drafts', async (query) => {
    const answer = await searchFromInbox(query);
    expect(ids(answer)).toEqual(['extension', 'falcon', 'finance', 'inbox', 'james', 'legal', 'sent', 'sent-home', 'taxed', 'taxed-old']);
    expect(answer.range).toMatchObject({ kind: 'mailbox' });
    expect(answer.range!.servers![0]).toMatchObject({ path: 'INBOX' });
  });

  // Breaks: a plain search leaves the open folder, or the All Email list
  // starts to mix in sent mail (it leaves it out on purpose).
  it('leaves a plain search where it was: the open folder, or all mail without Sent', async () => {
    const inFolder = await searchFromInbox({});
    expect(ids(inFolder)).toEqual(['extension', 'finance', 'inbox', 'james', 'taxed']);
    expect(inFolder.range).toMatchObject({ kind: 'folder', folder: { id: 'f-inbox' } });
    const inView = await searchFromInbox({ folderId: undefined });
    expect(ids(inView)).toEqual(['extension', 'falcon', 'finance', 'inbox', 'james', 'legal', 'taxed', 'taxed-old']);
    expect(inView.range).toMatchObject({ kind: 'view' });
  });

  // Breaks: the widest search quietly answers for a folder that is gone.
  it('still finds nothing for an open folder this mailbox does not have', async () => {
    expect(await searchFromInbox({ folderId: 'gone' })).toEqual({ success: true, data: [] });
  });
});

describe('ai:search — the folders the mail server is asked about', () => {
  type Shape = Partial<FolderRecord>;
  const box = (path: string, over: Shape = {}): FolderRecord => ({
    ...folder(`s-${path}`, path, null), uidValidity: 7, lastSyncTime: 9, totalCount: 4, serverMessageCount: 4, backfillComplete: true, ...over,
  });
  const INBOX = box('INBOX', { specialUse: '\\Inbox' });
  const SENT = box('Sent', { specialUse: '\\Sent' });
  const asked = async (folders: FolderRecord[], range: SearchRange, query: Record<string, unknown> = {}) =>
    (await serverSearchFolders({ getFolders: async () => folders } as never, query, range)).map(({ path }) => path);
  const ALL: SearchRange = { kind: 'mailbox' };

  // THE regression (LT-074): with "All mail" chosen the server is asked about the
  // Inbox only, and mail in a folder that is not kept here is never found.
  it('is every folder all mail means, first those whose mail is not all here', async () => {
    const folders = [
      box('Archive', { specialUse: '\\Archive' }), INBOX, box('Kunden & Co', { serverMessageCount: 9 }), SENT, box('Neu', { backfillComplete: false }),
      box('Reisen', { syncEnabled: false, lastSyncTime: null, uidValidity: null, totalCount: 0 }),
      box('Drafts', { specialUse: '\\Drafts' }), box('Junk', { specialUse: '\\Junk' }), box('Trash', { specialUse: '\\Trash' }), box('Sarv Inbox/Finance'),
      box('Old', { serverMessageCount: undefined }),
    ];
    expect(await asked(folders, ALL)).toEqual(['INBOX', 'Kunden & Co', 'Neu', 'Reisen', 'Archive', 'Sent', 'Old']);
    // Mail the user wrote is looked for in Sent first.
    expect(await asked(folders, ALL, { from: 'me' })).toEqual(['Sent', 'Kunden & Co', 'Neu', 'Reisen', 'Archive', 'INBOX', 'Old']);
    // The list of all mail leaves Sent out, so the server is not asked about it.
    expect(await asked(folders, { kind: 'view' })).not.toContain('Sent');
  });

  // Breaks: a folder that only holds other folders is asked about, the server
  // refuses, and every search says "1 folder could not be searched".
  it('leaves out a name that only holds other folders', async () => {
    const holder = (path: string) => box(path, { lastSyncTime: null, uidValidity: null, totalCount: 0, backfillComplete: undefined });
    expect(await asked([INBOX, holder('Projekte'), box('Projekte/2026'), holder('Lists'), box('Lists.dev'), holder('Alone')], ALL))
      .toEqual(['INBOX', 'Alone', 'Projekte/2026', 'Lists.dev']);
    // A new account whose folders are still being read: nothing is known to be a mere name yet.
    expect(await asked([INBOX, holder('Projekte'), holder('Projekte/2026')], ALL)).toEqual(['INBOX', 'Projekte', 'Projekte/2026']);
  });

  // Breaks: on Gmail every label is searched one after the other for the mail
  // that All Mail finds at once.
  it('is the Inbox and All Mail on Gmail', async () => {
    const gmail = [INBOX, box('[Gmail]/All Mail', { specialUse: '\\All' }), box('[Gmail]/Sent Mail', { specialUse: '\\Sent' }), box('Reisen')];
    expect(await asked(gmail, ALL)).toEqual(['INBOX', '[Gmail]/All Mail']);
    expect(await asked(gmail, ALL, { from: 'me' })).toEqual(['[Gmail]/Sent Mail', '[Gmail]/All Mail']);
  });

  // Breaks: "in:reisen" asks about other folders too; or a mailbox whose folders
  // are not known yet fails the search.
  it('is the one folder that is searched, and none while no folder is known', async () => {
    const reisen = { id: 's-Reisen', path: 'Reisen', name: 'Reisen', specialUse: null };
    expect(await asked([INBOX, box('Reisen'), SENT], { kind: 'folder', folder: reisen })).toEqual(['Reisen']);
    expect(await asked([], ALL)).toEqual([]);
  });
});

describe('ai:search — the order of the results', () => {
  // Breaks: results jump between dates because the best word match, or the
  // AI's favourite, is put first.
  it('is newest first, however well an older email matches', async () => {
    await work.add('t-old', { id: 'order-old', tags: '|INBOX|', subject: 'zebra zebra zebra', cleanBody: 'zebra', date: 100 });
    await work.add('t-new', { id: 'order-new', tags: '|INBOX|', subject: 'Trip', cleanBody: 'one long story with a zebra in it, and much more to say', date: 300 });
    await work.add('t-mid', { id: 'order-mid', tags: '|INBOX|', subject: 'zebra', cleanBody: 'zebra', date: 200 });
    const answer = await invoke('ai:search', { textQuery: 'zebra', folderId: 'f-inbox' });
    expect(answer.data.map((email) => email.id)).toEqual(['order-new', 'order-mid', 'order-old']);
  });
});

describe('ai:search — mail the server matched', () => {
  // Breaks: an email the server found by its text is downloaded, its text is
  // not here, and neither the list nor the total has it.
  it('lists it, counts it, and drops it when it is not in the folder searched', async () => {
    await work.add('t-far', { id: 'far', uid: 501, tags: '|INBOX|', subject: 'Re: hello', cleanBody: '', rawBody: '', date: 400 });
    await work.add('t-far-trash', { id: 'far-trash', uid: 502, folderId: 'f-trash', tags: '|Trash|', subject: 'Re: hello', cleanBody: '', rawBody: '' });
    const serverMatchIds = work.storage.serverMatchedEmailIds('f-inbox', [501, 502], 'zeppelin');
    expect(serverMatchIds).toEqual(['far']);
    expect(work.storage.serverMatchedEmailIds('f-inbox', [], 'zeppelin')).toEqual([]);
    expect(ids(await searchFromInbox({ textQuery: 'zeppelin' }))).toEqual([]);
    expect(ids(await searchFromInbox({ textQuery: 'zeppelin', serverMatchIds: [...serverMatchIds, 'far-trash'] }))).toEqual(['far']);
  });

  // Breaks: a list of the wrong shape crosses IPC and takes the search down.
  it.each([['no list', 'far'], ['no texts', [7, null, { id: 'far' }]]])('ignores %s', async (_shape, serverMatchIds) => {
    expect(ids(await searchFromInbox({ textQuery: 'zeppelin', serverMatchIds }))).toEqual([]);
  });
});

describe('accounts:unifiedSearch — where All Inboxes looks', () => {
  const search = (searchQuery: Record<string, unknown>) =>
    invoke('accounts:unifiedSearch', { accountIds: ['work', 'home'], searchQuery: { textQuery: 'invoice', ...searchQuery } });

  // Breaks: "in:sent" on All Inboxes searches only the inboxes, or searches one
  // account's Sent folder under the other account's name for it.
  it('resolves a folder name in each account by itself', async () => {
    const answer = await search({ labels: ['sent'] });
    expect(ids(answer)).toEqual(['home-sent', 'sent', 'sent-home']);
    expect(answer.total).toBe(3);
    expect(answer.range).toMatchObject({ kind: 'folder', folder: { specialUse: '\\Sent' } });
    // No one account's folder id: opening it in another account would be wrong.
    expect(answer.range?.folder).not.toHaveProperty('id');
  });

  // Breaks: a folder only one account has is called unknown.
  it('finds a folder that only one account has, and says so only when none has it', async () => {
    const found = await search({ labels: ['project falcon'] });
    expect(ids(found)).toEqual(['falcon', 'taxed-old']);
    expect(found.range?.unknown).toBeUndefined();
    const missing = await search({ labels: ['Projekt Falke'] });
    expect(missing).toMatchObject({ success: true, data: [], total: 0, range: { unknown: ['Projekt Falke'] } });
  });

  // Breaks: "from me" on All Inboxes finds other people, or only one account's mail.
  it('finds what the user sent from any account', async () => {
    expect(ids(await search({ from: 'me' }))).toEqual(['home-sent', 'sent', 'sent-home']);
  });

  // Breaks: a plain search leaves the inboxes.
  it('leaves a plain search in the inboxes', async () => {
    const answer = await search({});
    expect(ids(answer)).toEqual(['extension', 'finance', 'home-inbox', 'inbox', 'james', 'taxed']);
    expect(answer.range).toMatchObject({ kind: 'folder', folder: { path: 'INBOX' } });
  });

  // Breaks: a search in no account at all crashes the window.
  it('answers without a range when there is no account to search', async () => {
    expect(await invoke('accounts:unifiedSearch', { accountIds: [], searchQuery: {} })).toMatchObject({ success: true, data: [], range: undefined });
  });
});

describe('accounts:unifiedSearch — accounts that cannot be searched', () => {
  const accountIds = ['work', 'home'];
  const search = (searchQuery: Record<string, unknown>) => invoke('accounts:unifiedSearch', { accountIds, searchQuery });
  const broken = () => new Proxy(home.storage, {
    get: (target, key) => (key === 'searchEmails' ? async () => { throw new Error('database disk image is malformed'); } : Reflect.get(target, key)),
  });

  // Breaks: one account's database fails, its mail is missing from the results,
  // and nothing says so: the user believes the mail does not exist.
  it.each([
    ['its search fails', broken],
    ['its database could not be opened', () => undefined],
  ])('names the account when %s, and still answers for the others', async (_why, storage) => {
    h.accounts.set('home', storage());
    const answer = await search({ textQuery: 'invoice' });
    expect(ids(answer)).toEqual(['extension', 'finance', 'inbox', 'james', 'taxed']);
    expect(answer).toMatchObject({ success: true, total: 5, failedAccountIds: ['home'] });
    // TRANSIENT: the next search reaches it again, and names nobody.
    h.accounts.set('home', home.storage);
    const again = await search({ textQuery: 'invoice' });
    expect(ids(again)).toContain('home-inbox');
    expect(again).not.toHaveProperty('failedAccountIds');
  });

  // Breaks: no account could be searched and the answer is "nothing found".
  it('fails when no account could be searched', async () => {
    h.accounts = new Map();
    expect(await search({ textQuery: 'invoice' })).toEqual({ success: false, error: 'Could not search All Inboxes.' });
    // The user's own addresses cannot be read: "from me" fails in every account.
    h.accounts = new Map<string, unknown>([['work', work.storage], ['home', home.storage]]);
    h.own = null;
    expect(await search({ from: 'me' })).toEqual({ success: false, error: 'Could not search All Inboxes.' });
  });

  // Breaks: an account that was just added, with no folders yet, is reported as broken.
  it('does not call an account without folders a failure', async () => {
    h.accounts.set('home', { getFolders: async () => [] });
    expect(await search({ textQuery: 'invoice' })).not.toHaveProperty('failedAccountIds');
  });
});

describe('serverSearchWords — "me" on the mail server', () => {
  // Breaks: the server is asked for the letters "me", which match other people.
  it('asks for the account\'s own address', () => {
    expect(serverSearchWords({ from: 'me', to: 'ME', subject: 'x' }, {})).toEqual({ from: 'me@work.example', to: 'me@work.example', subject: 'x' });
    expect(serverSearchWords({ from: 'james' }, {})).toEqual({ from: 'james' });
  });

  // Breaks: an unknown address searches the server for nobody in particular
  // under the name "me".
  it('leaves the word out when the address is not known', () => {
    h.own = [];
    expect(serverSearchWords({ from: 'me', subject: 'x' }, {})).toEqual({ from: undefined, subject: 'x' });
  });
});
