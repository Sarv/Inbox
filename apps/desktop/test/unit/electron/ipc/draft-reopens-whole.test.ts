import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: a draft comes back different from the one the
// user left. The save keeps everything they wrote; the read that reopens it used
// to drop its formatting, its pictures or its Bcc people, and the next save
// then wrote that loss over the good copy.

const h = vi.hoisted(() => ({ userData: '', handlers: new Map<string, (...args: any[]) => any>(), unreadable: false }));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => h.handlers.set(name, fn) },
  dialog: {},
  shell: {},
  app: { getPath: () => h.userData },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: vi.fn(),
  getStorageFor: vi.fn(),
  getSyncEngine: vi.fn(),
  getSyncEngineFor: vi.fn(),
  getMainWindow: vi.fn(),
  getCurrentAccountId: vi.fn(() => 'acct-1'),
  getAllAccountIds: vi.fn(() => ['acct-1']),
  sendToWindow: vi.fn(),
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn() }));
vi.mock('../../../../electron/services/account-target', () => ({ resolveNamedOrActiveAccountTarget: vi.fn() }));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
// The real registry, except when its aliases are to be unreadable.
vi.mock('../../../../electron/services/accounts-registry', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../electron/services/accounts-registry')>();
  return { ...real, readAccountAliases: (id: string) => {
    if (h.unreadable) throw new Error('database is locked');
    return real.readAccountAliases(id);
  } };
});
vi.mock('../../../../electron/services/db-key-store', () => ({ getDbEncryptionKey: vi.fn(() => 'k'.repeat(64)) }));

// eslint-disable-next-line import/order -- see local-mirror-content-hash.test.ts
import { FolderRepository } from '../../../../../../packages/storage-node/src/repositories/folder-repository';
import { newMigratedDb } from '../../../../../../packages/storage-node/src/test-support/test-db';
import { deleteDraft, deleteDraftsForThread, DRAFT_NOT_SAVED_MESSAGE, registerDraftHandlers, writeLocalDraftRow } from '../../../../electron/ipc/draft-handlers';
import { resolveNamedOrActiveAccountTarget } from '../../../../electron/services/account-target';
import { upsertRegistryAccount, upsertRegistryAccounts } from '../../../../electron/services/accounts-registry';
import { keepUnsentMessage, listUnsentMessages } from '../../../../electron/services/compose-journal';
import { sendToWindow } from '../../../../electron/shared';
import { agentWrote } from '../../../helpers/agent-drafts';

const TMP = mkdtempSync(join(tmpdir(), 'draft-whole-'));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const DRAFTS = 'Drafts';
const PICTURE = `data:image/png;base64,${Buffer.alloc(3000, 7).toString('base64')}`;
const WRITTEN = `<p>Hi <strong>all</strong>, <a href="https://example.test/x">this</a></p><ul><li><p>one</p></li></ul><img src="${PICTURE}">`;

let appended: string[];
let database: ReturnType<typeof newMigratedDb>;
let online: boolean;
const client = {
  appendMessage: vi.fn(async (_folder: string, _raw: Buffer, _flags?: string[]): Promise<number> => 0),
  search: vi.fn(async () => [1]),
  fetchMessageIdToUidMap: vi.fn(async () => new Map<string, number>()),
  selectFolder: vi.fn(async () => {}),
  deleteAndExpunge: vi.fn(async () => {}),
};
const call = (name: string, ...args: unknown[]) => h.handlers.get(name)!({}, ...args) as Promise<any>;

beforeEach(() => {
  h.userData = mkdtempSync(join(TMP, 'ud-'));
  h.handlers.clear();
  vi.clearAllMocks();
  appended = [];
  online = true;
  h.unreadable = false;
  const unconfigured = { imapConfig: null, smtpConfig: null, smtpConfigured: false };
  const accounts = [
    { id: 'acct-1', email: 'me@work.test', identities: ['me@work.test', 'sales@work.test'], ...unconfigured },
    { id: 'acct-2', email: 'me@home.test', identities: ['me@home.test', 'shop@home.test'], ...unconfigured },
  ];
  accounts.forEach(upsertRegistryAccount);
  upsertRegistryAccounts(accounts, () => false);
  const db = database = newMigratedDb();
  db.prepare('INSERT OR IGNORE INTO folders (id, name, path, special_use) VALUES (?, ?, ?, ?)').run('f-drafts', DRAFTS, DRAFTS, '\\Drafts');
  client.appendMessage.mockReset().mockImplementation(async (_folder, raw) => { appended.push(raw.toString('utf-8')); return 41 + appended.length; });
  vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
    accountId: 'acct-1',
    storage: { db, getFolders: async () => [{ id: 'f-drafts', name: DRAFTS, path: DRAFTS, specialUse: '\\Drafts', type: 'drafts' }] },
    syncEngine: { isConnected: () => online, onSpareConnection: (work: any) => work(client) },
  } as any);
  registerDraftHandlers();
});

const saveReply = (over: Record<string, unknown> = {}) => call('drafts:save', {
  to: 'client@example.test', subject: 'Re: Quote', body: 'Hi all, this', htmlBody: WRITTEN,
  inReplyTo: '<parent@example.test>', accountId: 'acct-1', accountEmail: 'me@work.test', ...over,
});
const reopen = async () => (await call('drafts:find-for-thread', ['<parent@example.test>'], 'acct-1')).data;

describe('a reply draft saved and found again', () => {
  // Breaks (compose-4): it reopens as plain text, or with its pasted picture
  // replaced by a reference nothing can show — and is sent that way.
  it('has its formatting and its pictures, and says it is HTML', async () => {
    expect(await saveReply()).toMatchObject({ success: true });
    expect(await reopen()).toMatchObject({ contentType: 'html', rawBody: WRITTEN });
  });

  // Breaks: a text draft claims to be HTML and reopens as its message source.
  it('says a text draft is text', async () => {
    await saveReply({ htmlBody: undefined });
    expect(await reopen()).toMatchObject({ contentType: 'text', cleanBody: 'Hi all, this' });
  });

  // Breaks (compose-5): the people in Bcc vanish from a reopened draft, here or
  // on another computer, and never get the mail.
  it('has its Bcc people, on this computer and in the server copy', async () => {
    await saveReply({ cc: 'team@example.test', bcc: 'boss@example.test, legal@example.test' });
    expect(await reopen()).toMatchObject({ toAddress: 'client@example.test', ccAddress: 'team@example.test', bccAddress: 'boss@example.test, legal@example.test' });
    expect(appended[0]).toMatch(/^Bcc: boss@example\.test, legal@example\.test\r?$/m);
  });

  // Breaks (W27): "Doe, Jane" <jane@…> comes back as a bare address, and the mail
  // goes out without her name: from this computer, or synced from another one.
  it('has the names of the people it goes to', async () => {
    await saveReply({ to: '"Doe, Jane" <jane@example.org>, kim@example.org' });
    expect((await reopen()).toAddress).toBe('"Doe, Jane" <jane@example.org>, kim@example.org');
    expect(appended[0]).toMatch(/^To: "Doe, Jane" <jane@example\.org>, kim@example\.org\r?$/m);
    database.prepare("UPDATE emails SET to_address = 'jane@example.org', to_names = 'Doe, Jane', cc_address = 'lee@example.org', cc_names = 'Lee', bcc_address = 'al@example.org', bcc_names = 'Al'").run();
    expect(await reopen()).toMatchObject({ toNames: 'Doe, Jane', ccNames: 'Lee', bccNames: 'Al' });
  });

  // Breaks: a reply draft to a mail whose Message-ID another mail has too is found on this computer only by an id
  // of ours, and that id is what other mail programs read in the copy on the server.
  it('names the mail it answers by its own id here and by the real one on the server', async () => {
    const own = `<missing-shared-${'0'.repeat(32)}-same@broken.test>`;
    await saveReply({ inReplyTo: own, references: `<root@example.test> ${own}` });
    expect((await call('drafts:find-for-thread', [own], 'acct-1')).data).toMatchObject({ rawBody: WRITTEN });
    expect(appended[0]).toMatch(/^In-Reply-To: <same@broken\.test>\r?$/m);
    expect(appended[0]).toMatch(/^References: <root@example\.test>\s+<same@broken\.test>\r?$/m);
    expect(appended[0]).not.toContain('<missing-');
    await saveReply({ references: undefined });
    expect(appended[1]).toMatch(/^References: <parent@example\.test>\r?$/m);
  });

  // Breaks: a draft written again under its own Message-ID keeps the Bcc people
  // and the format of the version before.
  it('takes the new Bcc people and format when the same draft is written again', async () => {
    const { storage } = await vi.mocked(resolveNamedOrActiveAccountTarget)('acct-1') as any;
    const row = {
      messageId: '<same@example.test>', folderPath: DRAFTS, to: 'a@x.test', cc: '', bcc: 'old@x.test', subject: 's', bodyText: 'plain', bodyHtml: '',
      inReplyTo: '<parent@example.test>', fromAddress: 'me@work.test', rawMessage: 'Subject: s',
    };
    await writeLocalDraftRow(storage, row);
    await writeLocalDraftRow(storage, { ...row, bcc: 'new@x.test', bodyHtml: '<p>rich</p>' });
    expect(await reopen()).toMatchObject({ bccAddress: 'new@x.test', contentType: 'html', rawBody: '<p>rich</p>' });
  });
});

describe('the Drafts folder in numbers', () => {
  const counts = () => database.prepare('SELECT total_count AS total, unread_count AS unread FROM folders WHERE path = ?').get(DRAFTS);
  const recount = vi.fn();
  /** What the window reads when it is told that a draft was saved or removed. */
  let seen: unknown[];
  beforeEach(async () => {
    const target = await vi.mocked(resolveNamedOrActiveAccountTarget)('acct-1') as any;
    const folders = new FolderRepository(() => database);
    recount.mockReset().mockImplementation((paths: string[]) => folders.recalculateFolderCounts(paths));
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({ ...target, storage: { ...target.storage, recalculateFolderCounts: recount } });
    seen = [];
    vi.mocked(sendToWindow).mockImplementation((channel: string) => { if (channel.startsWith('drafts:')) seen.push([channel, counts()]); return true; });
  });

  // Breaks (W26, AI-28, x-settings-2): the user's own draft counts as unread
  // mail, and the list over it says "1-4 of 3" until some later sync.
  it('counts a draft at once, and never as unread', async () => {
    const { messageId } = await saveReply();
    expect(seen).toEqual([['drafts:saved', { total: 1, unread: 0 }]]);
    await saveReply({ inReplyTo: '<other@example.test>', messageId: undefined, htmlBody: undefined });
    expect(counts()).toEqual({ total: 2, unread: 0 });
    // Written again, it is the same one draft.
    const { storage } = await vi.mocked(resolveNamedOrActiveAccountTarget)('acct-1') as any;
    await writeLocalDraftRow(storage, {
      messageId, folderPath: DRAFTS, to: 'a@x.test', cc: '', bcc: '', subject: 's', bodyText: 'plain', bodyHtml: '',
      inReplyTo: '', fromAddress: 'me@work.test', rawMessage: 'Subject: s',
    });
    expect(database.prepare("SELECT COUNT(*) AS n FROM emails WHERE instr(tags, '|read|') = 0").get()).toEqual({ n: 0 });

    await call('drafts:delete', { messageId, accountId: 'acct-1' });
    expect(seen.at(-1)).toEqual(['drafts:removed', { total: 1, unread: 0 }]);
  });

  // Breaks: the draft of a reply that was sent stays in the number.
  it('counts again when a sent reply takes its draft away', async () => {
    const { messageId } = await saveReply();
    const target = await vi.mocked(resolveNamedOrActiveAccountTarget)('acct-1') as any;
    // The AI's own draft: what a send takes away of a conversation.
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({ ...target, storage: { ...target.storage, ...agentWrote(messageId) } });
    const { thread_id: threadId } = database.prepare('SELECT thread_id FROM emails').get() as { thread_id: string };
    await deleteDraftsForThread('acct-1', threadId);
    expect(seen.at(-1)).toEqual(['drafts:removed', { total: 0, unread: 0 }]);
  });

  // Breaks: a locked database while counting makes a saved draft look lost.
  it('saves and discards all the same when it cannot be counted', async () => {
    recount.mockRejectedValue(new Error('database is locked'));
    const saved = await saveReply();
    expect(saved).toMatchObject({ success: true });
    await call('drafts:delete', { messageId: saved.messageId, accountId: 'acct-1' });
    expect(database.prepare('SELECT COUNT(*) AS n FROM emails').get()).toEqual({ n: 0 });
  });
});

describe('who a draft is from', () => {
  const from = () => /^From: (.*?)\r?$/m.exec(appended.at(-1)!)?.[1];
  const domain = () => /^Message-ID: <[^@]+@([^>]+)>/im.exec(appended.at(-1)!)?.[1];

  // Breaks (gaps-10): a draft answering work mail carries the private address in
  // the work mailbox, because the window named the active account's; finished
  // from webmail, the wrong address reaches the client.
  it('is the account that owns it, never an address or a name the window sends', async () => {
    expect(await saveReply({ accountEmail: 'me@home.test', accountName: 'Someone Else' })).toMatchObject({ success: true });
    expect([from(), domain()]).toEqual(['me@work.test', 'work.test']);
    expect(await reopen()).toMatchObject({ fromAddress: 'me@work.test' });

    // The active account, for a draft that names none.
    await saveReply({ accountId: undefined, accountEmail: 'me@home.test' });
    expect(from()).toBe('me@work.test');
  });

  // Breaks: a draft written as an alias comes back as the main address, and is sent as it.
  it('is the chosen alias of the account', async () => {
    await saveReply({ from: 'Sales@work.test' });
    expect(from()).toBe('Sales@work.test');
    expect(await reopen()).toMatchObject({ fromAddress: 'Sales@work.test' });
  });

  // Breaks: whatever address the window names becomes the sender.
  it.each([
    ['an address nobody knows', 'boss@bank.test'], ['another account', 'me@home.test'], ['the alias of another account', 'shop@home.test'], ['a header', 'x@work.test\r\nBcc: spy@evil.test'], ['no text', { address: 'me@home.test' }],
  ])('is the account itself when the alias is %s', async (_name, alias) => {
    expect(await saveReply({ from: alias })).toMatchObject({ success: true });
    expect(from()).toBe('me@work.test');
    expect(appended[0]).not.toContain('spy@evil.test');
  });

  // Breaks: text is lost because the sender could not be looked up.
  it('is still saved when the aliases or the account cannot be read', async () => {
    h.unreadable = true;
    expect(await saveReply({ from: 'sales@work.test' })).toMatchObject({ success: true });
    expect(from()).toBe('me@work.test');
    expect(await saveReply({ accountId: 'acct-gone' })).toMatchObject({ success: true });
    expect(await reopen()).toMatchObject({ rawBody: WRITTEN });
  });
});

describe('the draft of a message that is sent', () => {
  const COMPOSER = { composeId: 'c-1', inReplyTo: undefined };
  const drafts = () => database.prepare("SELECT message_id AS id, subject FROM emails WHERE instr(tags, '|draft|') > 0 ORDER BY subject").all();

  // Breaks (compose-10): a message sent while its draft was still being saved
  // leaves that draft behind, and it opens again as if it had never been sent.
  it('is removed when it lands after the send, and never before', async () => {
    await saveReply({ composeId: 'c-2', inReplyTo: undefined, subject: 'Somebody else' });
    client.appendMessage.mockClear();
    let land!: (uid: number) => void;
    client.appendMessage.mockReturnValueOnce(new Promise((resolve) => { land = resolve; }));
    const saving = saveReply(COMPOSER);
    await vi.waitFor(() => expect(client.appendMessage).toHaveBeenCalled());
    const removing = deleteDraft({ composeId: 'c-1', accountId: 'acct-1' });
    land(41);
    await saving;
    await removing;
    expect(drafts()).toEqual([expect.objectContaining({ subject: 'Somebody else' })]);
    // The composer is done: naming it again removes nothing.
    await deleteDraft({ composeId: 'c-1', accountId: 'acct-1' });
    expect(drafts()).toHaveLength(1);
  });

  // Breaks: every quick message, and every reply to a conversation without a
  // draft, has the mail server open the Drafts folder and search it for nothing.
  it.each([
    ['it was never saved', { composeId: 'c-1' }], ['its conversation has none', { composeId: 'c-1', threadId: 'no-such-thread' }],
  ])('costs no trip to the server when %s', async (_why, named) => {
    expect(await deleteDraft({ ...named, accountId: 'acct-1' })).toMatchObject({ success: true, queued: 0 });
    expect(client.selectFolder).not.toHaveBeenCalled();
    expect(client.fetchMessageIdToUidMap).not.toHaveBeenCalled();
  });

  // Breaks: only the first of several saves is removed, or the wrong one.
  it('is the last one its composer saved', async () => {
    await saveReply(COMPOSER);
    await saveReply({ ...COMPOSER, subject: 'Newer' });
    await deleteDraft({ composeId: 'c-1', accountId: 'acct-1' });
    expect(drafts()).toEqual([expect.objectContaining({ subject: 'Re: Quote' })]);
  });

  // Breaks: sending "Report" deletes every other draft with "Report" in its
  // subject, on this computer and on the server, because its own was gone.
  it('is never looked for by its subject once it was named', async () => {
    await saveReply({ composeId: 'other', inReplyTo: undefined });
    for (const named of [{ composeId: 'c-9' }, { messageId: '<gone@test>' }, { threadId: 'no-such-thread' }]) {
      await deleteDraft({ ...named, subject: 'Re: Quote', to: 'client@example.test', accountId: 'acct-1' });
    }
    expect(drafts()).toHaveLength(1);
    expect(client.search).not.toHaveBeenCalled();
  });
});

describe('a draft that could not be stored anywhere', () => {
  // Breaks: the save says it worked while the text is neither on this computer
  // nor on the server, so nothing warns before the composer is closed.
  it.each([['offline', false], ['refused by the server', true]])('is a failed save (%s)', async (_why, connected) => {
    online = connected;
    client.appendMessage.mockRejectedValue(new Error('NO'));
    database.prepare('DELETE FROM folders').run();
    expect(await saveReply()).toEqual({ success: false, error: DRAFT_NOT_SAVED_MESSAGE });
  });

  // Breaks: writing while offline is reported as a failure although it is kept.
  it('is a kept draft when only the server is missing', async () => {
    online = false;
    expect(await saveReply()).toMatchObject({ success: true });
    expect(await reopen()).toMatchObject({ subject: 'Re: Quote' });
  });
});

describe('a message in the journal of unsent ones, once its draft is saved', () => {
  const keep = (rev: number) => keepUnsentMessage({ composeId: 'c-j', rev, mode: 'new', to: '', subject: 'S', htmlBody: '<p>x</p>', attachments: [] });
  const waiting = () => listUnsentMessages().some((entry) => entry.composeId === 'c-j');

  // Breaks: a saved draft is offered as unsent at the next start, or the words
  // typed while it was being saved are lost with it.
  it('goes when the draft covers it, and stays when more was typed since', async () => {
    keep(3);
    await saveReply({ composeId: 'c-j', journalRev: 2 });
    expect(waiting()).toBe(true);
    await saveReply({ composeId: 'c-j' });
    expect(waiting()).toBe(true);
    await saveReply({ composeId: 'c-j', journalRev: 3 });
    expect(waiting()).toBe(false);
  });

  // Breaks: a draft stored nowhere takes the only copy of the text with it.
  it('stays when the draft could not be saved', async () => {
    keep(3);
    online = false;
    database.prepare('DELETE FROM folders').run();
    expect(await saveReply({ composeId: 'c-j', journalRev: 3 })).toMatchObject({ success: false });
    expect(waiting()).toBe(true);
  });
});
