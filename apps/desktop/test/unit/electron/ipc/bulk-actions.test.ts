// The bulk mail actions, end to end in main: the real IPC handlers, two real
// account databases, the real durable queue and a fake server. Report spam used
// to block everybody in a conversation, the user included, and an action that
// did nothing used to answer success. Every test says what the user loses when
// it fails.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  logUserAction: vi.fn(async (..._args: any[]) => undefined),
  accounts: new Map<string, any>(),
  ownAddresses: (): Set<string> => new Set(['me@company.test', 'me@gmail.com']),
  reports: [] as Array<{ domain: string | null; verdict: string }>,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => h.handlers.set(name, fn) },
  dialog: {}, shell: {}, app: { getPath: () => tmpdir() },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => h.accounts.get('acct-a').storage,
  requireSyncEngine: () => h.accounts.get('acct-a').engine(),
  getSyncEngine: () => h.accounts.get('acct-a').engine(),
  getStorageFor: (id: string) => h.accounts.get(id)?.storage ?? null,
  getSyncEngineFor: (id: string) => h.accounts.get(id)?.engine() ?? null,
  getAllAccountRuntimes: () => [],
  getAccountIdForStorage: () => 'acct-a',
  getCurrentAccountId: () => 'acct-a',
  getMainWindow: () => null,
  sendToWindow: () => true,
}));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ deferBodyPrefetch: vi.fn() }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn(async () => null) }));
vi.mock('../../../../electron/services/reputation-service', () => ({
  reportSenderVerdict: (report: { domain: string | null; verdict: string }) => { h.reports.push({ domain: report.domain, verdict: report.verdict }); },
}));
vi.mock('../../../../electron/ipc/agent-handlers', () => ({ logUserAction: h.logUserAction }));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => [{ id: 'acct-a' }, { id: 'acct-b' }],
  isRegisteredAccountId: (id: string) => id === 'acct-a' || id === 'acct-b',
  readOwnAddresses: () => h.ownAddresses(),
}));

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { NO_ARCHIVE_FOLDER_MESSAGE, registerEmailHandlers } from '../../../../electron/ipc/email-handlers';
import { registerFolderHandlers } from '../../../../electron/ipc/folder-handlers';
import { CHANGE_NOT_STORED_MESSAGE } from '../../../../electron/services/held-mail-change';
import { NO_SPAM_FOLDER_MESSAGE, OWN_MAIL_NOT_SPAM_MESSAGE, settleSenders } from '../../../../electron/services/spam-verdict-actions';
import { openMailActionAccount, type MailActionAccount } from '../../../helpers/mail-action-harness';

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(900) });

const call = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!({}, ...args);
const bulk = (ids: string[], action: string, accountId?: string) => call('emails:bulkAction', ids, action, accountId);

let dir: string;
let a: MailActionAccount;
let b: MailActionAccount;
let logs: CapturedLogs;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bulk-actions-'));
  a = await openMailActionAccount(dir, 'a', [['Spam', '\\Junk'], ['Archive', '\\Archive'], ['Projects', null]]);
  // A plain IMAP account: no Archive, no Spam, and a folder "a" does not have.
  b = await openMailActionAccount(dir, 'b', [['Invoices', null]]);
  h.accounts.set('acct-a', a).set('acct-b', b);
  h.ownAddresses = () => new Set(['me@company.test', 'me@gmail.com']);
  h.reports.length = 0;
  h.logUserAction.mockClear();
  logs = captureLogs({ getLogLevel, setLogLevel, setLogSink });
  registerEmailHandlers();
  registerFolderHandlers();
});
afterEach(async () => {
  logs.stop();
  await a.close();
  await b.close();
  rmSync(dir, { recursive: true, force: true });
});

const blocked = async (account: MailActionAccount) => (await account.storage.getSpammers({ limit: 50 })).map((s) => s.email).sort();
const rowOf = async (account: MailActionAccount, id: string) => (await account.storage.getEmail(id))!;

describe('Report spam on a whole conversation', () => {
  /** A scam, the user's own reply from Sent, a copy of it that came back, and a colleague's answer. */
  const conversation = async (account = a) => ({
    scam: await account.receive('INBOX', { threadId: 't', fromAddress: 'offer@scam.test', date: 100 }),
    reply: await account.receive('Sent', { threadId: 't', fromAddress: 'me@company.test', date: 200 }),
    copy: await account.receive('INBOX', { threadId: 't', fromAddress: 'Me@Company.test', date: 200 }),
    colleague: await account.receive('INBOX', { threadId: 't', fromAddress: 'colleague@company.test', date: 300 }),
    second: await account.receive('INBOX', { threadId: 't', fromAddress: 'offer@scam.test', date: 400 }),
  });

  // THE regression: the user's address and the colleague's were blocked, so
  // their next mail went to Spam, and the reply left Sent, here and on the server.
  it('blocks only the outside sender and leaves the user\'s own mail where it is', async () => {
    const mail = await conversation();
    await a.connect();
    const answer = await bulk(Object.values(mail), 'spam');

    expect(answer).toMatchObject({ success: true, data: { failedIds: [] } });
    expect([...answer.data.skippedIds].sort()).toEqual([mail.reply, mail.copy].sort());
    expect(await blocked(a)).toEqual(['offer@scam.test']);
    expect(await a.folderOf(mail.reply)).toBe('Sent');
    expect(await a.folderOf(mail.copy)).toBe('INBOX');
    expect((await rowOf(a, mail.reply)).spamUserVerdict ?? null).toBeNull();
    expect(a.onServer('Sent')).toHaveLength(1);
    // Moving the whole received conversation stays.
    for (const id of [mail.scam, mail.colleague, mail.second]) {
      expect(await a.folderOf(id)).toBe('Spam');
      expect(await rowOf(a, id)).toMatchObject({ spamUserVerdict: 'spam' });
    }
    expect(a.onServer('Spam')).toHaveLength(3);
    // One opinion, about the scammer: never the user's own company.
    expect(h.reports).toEqual([{ domain: 'scam.test', verdict: 'spam' }]);
  });

  // Breaks: a hijacked contact is reported, stays trusted, and trust lets the
  // next scam from that address through.
  it('ends the trust in the sender, and only in that sender', async () => {
    const mail = await conversation();
    await a.storage.trustSender('offer@scam.test');
    await a.storage.trustSender('colleague@company.test');
    await bulk(Object.values(mail), 'spam');
    expect(await a.storage.isTrustedSender('offer@scam.test')).toBe(false);
    expect(await a.storage.isTrustedSender('colleague@company.test')).toBe(true);
  });

  // Breaks: "could not read whose addresses are ours" is taken for "none are
  // ours" and the user is blocked after all.
  it('blocks nobody while the own addresses cannot be read, and still files the mail and ends the trust', async () => {
    const mail = await conversation();
    await a.storage.trustSender('offer@scam.test');
    h.ownAddresses = () => { throw Object.assign(new Error('locked /Users/sentinel'), { code: 'SQLITE_BUSY' }); };
    expect(await bulk(Object.values(mail), 'spam')).toMatchObject({ success: true });
    expect(await blocked(a)).toEqual([]);
    expect(h.reports).toEqual([]);
    expect(await a.storage.isTrustedSender('offer@scam.test')).toBe(false);
    expect(await a.folderOf(mail.scam)).toBe('Spam');
    expect(await a.folderOf(mail.reply)).toBe('Sent');
    expect(logs.containing('sentinel')).toEqual([]);
    expect(logs.containing('no sender is blocked: SQLITE_BUSY')).toHaveLength(1);
  });

  // Breaks: reporting only your own reply answers success and does nothing.
  it('says so when only the user\'s own mail was chosen', async () => {
    const mail = await conversation();
    expect(await bulk([mail.reply], 'spam')).toEqual({
      success: false, error: OWN_MAIL_NOT_SPAM_MESSAGE, data: { processedIds: [], queuedIds: [], failedIds: [mail.reply] },
    });
    expect(await a.folderOf(mail.reply)).toBe('Sent');
    expect(await blocked(a)).toEqual([]);
    // The reader's single message is the same rule.
    expect(await call('emails:moveToSpam', mail.reply)).toEqual({ success: false, error: OWN_MAIL_NOT_SPAM_MESSAGE });
  });

  // Breaks: a scam that forges the user's own address cannot be reported any more.
  it('files mail that forges the user\'s address, without blocking that address', async () => {
    const forged = await a.receive('INBOX', {
      threadId: 't', fromAddress: 'me@company.test', authStatus: JSON.stringify({ spf: 'fail', dkim: 'fail', dmarc: 'fail' }),
    });
    const other = await a.receive('INBOX', { threadId: 't', fromAddress: 'offer@scam.test' });
    expect(await bulk([forged, other], 'spam')).toMatchObject({ success: true, data: { processedIds: expect.arrayContaining([forged, other]) } });
    expect(await a.folderOf(forged)).toBe('Spam');
    expect(await blocked(a)).toEqual(['offer@scam.test']);
  });

  // Breaks: a second click (or a retry) blocks somebody new or moves again.
  it('is the same when done twice', async () => {
    const mail = await conversation();
    await a.connect();
    await bulk(Object.values(mail), 'spam');
    expect(await bulk(Object.values(mail), 'spam')).toMatchObject({ success: true });
    expect(await blocked(a)).toEqual(['offer@scam.test']);
    expect(a.onServer('Spam')).toHaveLength(3);
  });

  // Breaks: mail of another account is reported in the account on screen.
  it('works on the named account only', async () => {
    await b.close();
    b = await openMailActionAccount(dir, 'b2', [['Spam', '\\Junk']]);
    h.accounts.set('acct-b', b);
    const mail = await conversation(b);
    expect(await bulk(Object.values(mail), 'spam', 'acct-b')).toMatchObject({ success: true });
    expect(await blocked(b)).toEqual(['offer@scam.test']);
    expect(await blocked(a)).toEqual([]);
  });

  // Breaks: reported while offline and the app closed: the mail is back in the
  // Inbox on the server and on every other device.
  it('reaches the server at the next start when the app was offline', async () => {
    const mail = await conversation();
    expect(await bulk([mail.scam, mail.second], 'spam')).toMatchObject({ success: true, data: { queuedIds: [mail.scam, mail.second] } });
    expect(a.onServer('Spam')).toHaveLength(0);
    a.restart();
    await a.connect();
    expect(a.onServer('Spam')).toHaveLength(2);
  });
});

describe('Report spam on an answer to mail that is filed elsewhere', () => {
  /** A stranger's mail, filed before somebody who was copied on it answered to all. */
  const answered = async (folder = 'Archive') => ({
    first: await a.receive(folder, { threadId: 't', fromAddress: 'offer@scam.test', fromName: 'Offers', date: 100 }),
    answer: await a.receive('INBOX', { threadId: 't', fromAddress: 'copied@elsewhere.test', date: 200 }),
  });

  // THE regression: whoever answered was blocked, so their next, unrelated mail
  // went to Spam unseen, and the spammer's next one arrived in the Inbox.
  it.each(['Archive', 'Projects', 'Trash', 'Spam'])('blocks who started it, not who answered (first mail in %s)', async (folder) => {
    const { first, answer } = await answered(folder);
    expect(await bulk([answer], 'spam')).toMatchObject({ success: true, data: { processedIds: [answer] } });
    expect(await blocked(a)).toEqual(['offer@scam.test']);
    // Only what the user reported is moved: the rest stays where it was filed.
    expect([await a.folderOf(answer), await a.folderOf(first)]).toEqual(['Spam', folder]);
    expect(h.reports).toEqual([{ domain: 'scam.test', verdict: 'spam' }]);
  });

  // Breaks: with the first mail in Trash the answer is all the reader shows, and
  // that took the way of a single message: whoever answered was blocked.
  it('says the same when the answer is all there is on screen', async () => {
    const { answer } = await answered('Trash');
    expect(await call('emails:moveToSpam', answer, undefined, true)).toEqual({ success: true });
    expect(await blocked(a)).toEqual(['offer@scam.test']);
  });

  // Breaks: "Report spam" in the menu of one message blocks somebody else.
  it('blocks the sender of a message that was picked out of its conversation', async () => {
    const { answer } = await answered();
    expect(await call('emails:moveToSpam', answer)).toEqual({ success: true });
    expect(await blocked(a)).toEqual(['copied@elsewhere.test']);
  });

  // Breaks: a scam that comes as an answer to a friend's mail blocks the friend,
  // whose next mail is lost in Spam.
  it.each<[string, (mail: { first: string }) => Promise<unknown>]>([
    ['the user wrote to them', () => a.storage.upsertSenderStats({ email: 'offer@scam.test', sentToCount: 1 })],
    ['the user trusts them', () => a.storage.trustSender('offer@scam.test')],
    ['the user said their mail is not spam', ({ first }) => a.storage.setSpamUserVerdict(first, 'ham')],
  ])('blocks nobody when %s', async (_why, arrange) => {
    const mail = await answered();
    await arrange(mail);
    await a.storage.trustSender('copied@elsewhere.test');
    const trusted = await a.storage.isTrustedSender('offer@scam.test');
    expect(await bulk([mail.answer], 'spam')).toMatchObject({ success: true });
    expect(await a.folderOf(mail.answer)).toBe('Spam');
    expect(await blocked(a)).toEqual([]);
    expect(h.reports).toEqual([]);
    // Trust in the reported mail's sender ends with every report; nobody else's does.
    expect(await a.storage.isTrustedSender('copied@elsewhere.test')).toBe(false);
    expect(await a.storage.isTrustedSender('offer@scam.test')).toBe(trusted);
  });

  // Breaks: a spammer the user once told to stop can never be blocked again.
  it('blocks who started it when their own mail is reported, known or not', async () => {
    await answered();
    await a.storage.upsertSenderStats({ email: 'offer@scam.test', sentToCount: 1 });
    const again = await a.receive('INBOX', { threadId: 't', fromAddress: 'Offer@scam.test', date: 300 });
    await bulk([again], 'spam');
    expect(await blocked(a)).toEqual(['offer@scam.test']);
  });

  // Breaks: a conversation that cannot be read is taken for one without other
  // mail, and whoever answered is blocked after all.
  it('blocks nobody when the conversation cannot be read, and still files the mail', async () => {
    const { answer } = await answered();
    vi.spyOn(a.storage, 'getThreadLightRowsSync').mockImplementation(() => { throw new Error('sentinel offer@scam.test'); });
    expect(await bulk([answer], 'spam')).toMatchObject({ success: true, data: { processedIds: [answer] } });
    expect(await blocked(a)).toEqual([]);
    expect(await a.folderOf(answer)).toBe('Spam');
    expect(logs.containing('nobody in it is blocked')).toHaveLength(1);
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Breaks: the first message is removed by a sync meanwhile, and the answer is blamed.
  it('blocks nobody when the first message is gone by then', async () => {
    const { first, answer } = await answered();
    const read = a.storage.getEmail.bind(a.storage);
    vi.spyOn(a.storage, 'getEmail').mockImplementation(async (id: string) => (id === first ? null : read(id)));
    await bulk([answer], 'spam');
    expect(await blocked(a)).toEqual([]);
  });

  // Breaks: two conversations of one spammer reported at once count as two reports
  // of them, and "Not spam" on both no longer takes the block back.
  it('counts whoever started several of the reported conversations once', async () => {
    const answers: string[] = [];
    for (const threadId of ['t1', 't2']) {
      await a.receive('Archive', { threadId, fromAddress: 'offer@scam.test', date: 100 });
      answers.push(await a.receive('INBOX', { threadId, fromAddress: `${threadId}@elsewhere.test`, date: 200 }));
    }
    const alone = await a.receive('INBOX', { threadId: 'u', fromAddress: 'x@y.test', date: 200 });
    await bulk([...answers, alone], 'spam');
    expect((await blocked(a)).sort()).toEqual(['offer@scam.test', 'x@y.test']);
    await bulk([...answers, alone], 'notspam');
    expect(await blocked(a)).toEqual([]);
  });

  // Breaks: a colleague who only answered another colleague's mail is blocked.
  it('never blocks a colleague who only answered, and drafts and sent copies start nothing', async () => {
    await a.receive('Archive', { threadId: 't', fromAddress: 'boss@company.test', date: 100 });
    const answer = await a.receive('INBOX', { threadId: 't', fromAddress: 'colleague@company.test', date: 200 });
    await bulk([answer], 'spam');
    expect(await blocked(a)).toEqual([]);

    await a.receive('Sent', { threadId: 'u', fromAddress: 'alias@other.test', date: 100 });
    const only = await a.receive('INBOX', { threadId: 'u', fromAddress: 'x@y.test', date: 200 });
    await bulk([only], 'spam');
    expect(await blocked(a)).toEqual(['x@y.test']);
  });

  // Breaks: "Not spam" after a wrong report leaves whoever started the
  // conversation blocked, and nothing on screen says so.
  it.each<[string, (id: string) => Promise<unknown>]>([
    ['the list', (id) => bulk([id], 'notspam')],
    ['the reader', (id) => call('emails:moveFromSpam', id)],
  ])('is taken back by "Not spam" from %s', async (_where, notSpam) => {
    const { answer } = await answered();
    await bulk([answer], 'spam');
    expect(await blocked(a)).toEqual(['offer@scam.test']);
    expect(await notSpam(answer)).toMatchObject({ success: true });
    expect(await blocked(a)).toEqual([]);
  });

  // Breaks: the Inbox Agent's card names one sender and another one is unblocked,
  // or blocked, unseen.
  it('is neither made nor taken back by the Inbox Agent, whose card names only the sender of the mail', async () => {
    const { answer } = await answered();
    await bulk([answer], 'spam');
    const asAgent = async (verdict: 'spam' | 'ham') =>
      settleSenders({ storage: a.storage, ownAddresses: h.ownAddresses }, [(await a.storage.getEmail(answer))!], verdict);
    await asAgent('ham');
    expect(await blocked(a)).toEqual(['offer@scam.test']);
    await asAgent('spam');
    expect((await blocked(a)).sort()).toEqual(['copied@elsewhere.test', 'offer@scam.test']);
  });

  // Breaks: "Not spam" on an answer lifts a block the user made for another
  // reason, and the spammer's mail arrives again.
  it.each([['before', true], ['after', false]])('leaves a block that was made %s that report', async (_when, isBefore) => {
    const block = () => a.storage.addSpammer({ email: 'offer@scam.test', reason: 'Marked as spam by user' });
    const { answer } = await answered();
    if (isBefore) await block();
    await bulk([answer], 'spam');
    if (!isBefore) await block();
    await bulk([answer], 'notspam');
    expect(await blocked(a)).toEqual(['offer@scam.test']);
  });

  // Breaks: the blocked list cannot be read, and "Not spam" fails or lifts a block unseen.
  it('leaves the block when the list cannot be read, and still answers', async () => {
    const { answer } = await answered();
    await bulk([answer], 'spam');
    const unreadable = vi.spyOn(a.storage, 'getSpammers').mockRejectedValueOnce(new Error('sentinel offer@scam.test'));
    expect(await bulk([answer], 'notspam')).toMatchObject({ success: true });
    unreadable.mockRestore();
    expect(await blocked(a)).toEqual(['offer@scam.test']);
    expect(logs.containing('stays as listed')).toHaveLength(1);
    expect(logs.containing('sentinel')).toEqual([]);
  });
});

describe('Not spam on several messages', () => {
  // THE regression: the lowercase `spam` tag stayed, and that tag alone keeps
  // mail out of every category view, the AI's sorting and the calendar.
  it('takes the spam tag off with the folder, stores the verdict and unblocks the senders', async () => {
    const ids = [
      await a.receive('Spam', { tags: '|Spam|spam|read|', fromAddress: 'shop@fine.test' }),
      await a.receive('Spam', { tags: '|spam|Spam|', fromAddress: 'club@fine.test' }),
    ];
    await a.storage.addSpammer({ email: 'shop@fine.test' });
    await a.connect();
    expect(await bulk(ids, 'notspam')).toMatchObject({ success: true, data: { processedIds: ids } });
    expect((await rowOf(a, ids[0])).tags).toBe('|read|INBOX|');
    expect((await rowOf(a, ids[1])).tags).toBe('|INBOX|');
    for (const id of ids) expect(await rowOf(a, id)).toMatchObject({ spamUserVerdict: 'ham' });
    expect(await blocked(a)).toEqual([]);
    expect(a.onServer('INBOX')).toHaveLength(2);
    expect(a.onServer('Spam')).toHaveLength(0);
  });

  // Breaks: mail the filter only tagged, in another folder, is dragged into the Inbox.
  it('only clears the tag of mail that is not in Spam', async () => {
    const id = await a.receive('Projects', { tags: '|Projects|spam|' });
    expect(await bulk([id], 'notspam')).toMatchObject({ success: true, data: { processedIds: [id] } });
    expect(await a.folderOf(id)).toBe('Projects');
    expect(await rowOf(a, id)).toMatchObject({ tags: '|Projects|', spamUserVerdict: 'ham' });
  });
});

describe('an action that cannot be done says so', () => {
  // Breaks: Archive answers success, the rows leave the screen, and come back.
  it('Archive without an Archive folder, for one message and for several', async () => {
    const ids = [await b.receive('INBOX'), await b.receive('INBOX')];
    expect(await bulk(ids, 'archive', 'acct-b')).toEqual({
      success: false, error: NO_ARCHIVE_FOLDER_MESSAGE, data: { processedIds: [], queuedIds: [], failedIds: ids },
    });
    expect(await call('emails:archive', ids[0], 'acct-b')).toEqual({ success: false, error: NO_ARCHIVE_FOLDER_MESSAGE });
    expect(await b.folderOf(ids[0])).toBe('INBOX');
  });

  // Breaks: Report spam answers success while the scam stays in the Inbox.
  it('Report spam without a Spam folder changes nothing', async () => {
    const id = await b.receive('INBOX', { fromAddress: 'offer@scam.test' });
    expect(await bulk([id], 'spam', 'acct-b')).toMatchObject({ success: false, error: NO_SPAM_FOLDER_MESSAGE, data: { failedIds: [id] } });
    expect(await call('emails:moveToSpam', id, 'acct-b')).toEqual({ success: false, error: NO_SPAM_FOLDER_MESSAGE });
    expect(await blocked(b)).toEqual([]);
    expect(await rowOf(b, id)).toMatchObject({ tags: '|INBOX|' });
  });

  // THE regression of mail-list-3: ids sent to the wrong account were answered
  // as done. Every action now names what it did not do.
  it.each(['archive', 'spam', 'notspam', 'markRead', 'markUnread', 'star', 'unstar', 'delete'])('%s names the messages it did not find', async (action) => {
    const mine = await a.receive(action === 'notspam' ? 'Spam' : 'INBOX');
    const answer = await bulk([mine, 'not-in-this-account'], action);
    expect(answer).toMatchObject({ success: false, data: { processedIds: [mine], failedIds: ['not-in-this-account'] } });
  });

  // Breaks: a message sync removed meanwhile comes back on screen as a ghost.
  it.each(['emails:archive', 'emails:moveToSpam', 'emails:moveFromSpam'])('%s tells the window when the message is gone', async (channel) => {
    expect(await call(channel, 'gone-id')).toMatchObject({ success: false, gone: true });
  });

  // Breaks: a move the queue could not store leaves the mail in Archive here
  // and in the Inbox on the server, or keeps a verdict for mail that never moved.
  it.each([['archive', 'bulkArchive'], ['spam', 'bulkMoveToSpam']] as const)('%s puts the rows back when the change could not be stored', async (action, method) => {
    const id = await a.receive('INBOX', { fromAddress: 'offer@scam.test', tags: '|INBOX|read|' });
    const before = await rowOf(a, id);
    vi.spyOn(a.engine().operationQueue, method).mockRejectedValue(new Error('disk full /Users/sentinel'));
    expect(await bulk([id], action)).toMatchObject({ success: false, data: { processedIds: [], failedIds: [id] } });
    expect(await rowOf(a, id)).toMatchObject({ folderId: before.folderId, tags: before.tags, uid: before.uid });
    expect((await rowOf(a, id)).spamUserVerdict ?? null).toBeNull();
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Breaks: a report of snoozed mail fails, and the mail is awake in the Inbox.
  it('puts a snooze back with the row', async () => {
    const until = Math.floor(Date.now() / 1000) + 86_400;
    const id = await a.receive('INBOX', { fromAddress: 'offer@scam.test' });
    await a.storage.snoozeEmail(id, until);
    const before = await rowOf(a, id);
    vi.spyOn(a.engine().operationQueue, 'bulkMoveToSpam').mockRejectedValue(new Error('disk full'));
    expect(await bulk([id], 'spam')).toMatchObject({ success: false });
    expect(await rowOf(a, id)).toMatchObject({ tags: before.tags, snoozeUntil: until, snoozeOriginalTags: '|INBOX|', folderId: before.folderId });
  });

  // Breaks: one folder's database error loses the action for the whole selection.
  it('goes on with the other folders when one fails', async () => {
    const inbox = await a.receive('INBOX');
    const project = await a.receive('Projects');
    const update = a.storage.updateEmail.bind(a.storage);
    vi.spyOn(a.storage, 'updateEmail').mockImplementation(async (id, patch) => {
      if (id === inbox) throw new Error('database is locked');
      return update(id, patch);
    });
    expect(await bulk([inbox, project], 'archive')).toMatchObject({ success: false, data: { processedIds: [project], failedIds: [inbox] } });
    vi.restoreAllMocks();
    expect(await a.folderOf(project)).toBe('Archive');
    expect(await a.folderOf(inbox)).toBe('INBOX');
  });
});

describe('an account in a bad state', () => {
  const withoutEngine = () => h.accounts.set('acct-a', { ...a, engine: () => null });

  // Breaks: before the account has a queue (it is still starting), mail leaves
  // the Inbox here only, and the next sync brings it back without a word.
  it('refuses to move mail while there is no queue, one message or several', async () => {
    const [inbox, spam] = [await a.receive('INBOX', { fromAddress: 'offer@scam.test' }), await a.receive('Spam', { tags: '|Spam|spam|' })];
    withoutEngine();
    for (const action of ['archive', 'spam', 'delete']) expect(await bulk([inbox], action)).toMatchObject({ success: false, data: { failedIds: [inbox] } });
    expect(await bulk([spam], 'notspam')).toMatchObject({ success: false, data: { failedIds: [spam] } });
    for (const [channel, id] of [['emails:moveToSpam', inbox], ['emails:moveFromSpam', spam], ['emails:moveToTrash', inbox]]) {
      expect(await call(channel, id)).toMatchObject({ success: false, error: CHANGE_NOT_STORED_MESSAGE });
    }
    expect(await rowOf(a, inbox)).toMatchObject({ folderId: 'f-inbox', tags: '|INBOX|' });
    expect(await rowOf(a, spam)).toMatchObject({ folderId: 'f-spam', tags: '|Spam|spam|' });
    expect(await blocked(a)).toEqual([]);
  });

  // Breaks: a read mark made in the first seconds after a start disappears at once.
  it('keeps a read mark or a star made while there is no queue', async () => {
    const id = await a.receive('INBOX');
    withoutEngine();
    expect(await bulk([id], 'markRead')).toMatchObject({ success: true, data: { processedIds: [id] } });
    expect(await bulk([id], 'star')).toMatchObject({ success: true });
    expect((await rowOf(a, id)).tags).toBe('|INBOX|read|starred|');
  });

  // Breaks: a row an old version stored without tags makes the action throw.
  it('acts on a message stored without tags', async () => {
    const ids = [await a.receive('INBOX', { tags: '' }), await a.receive('INBOX', { tags: '' }), await a.receive('INBOX', { tags: '' })];
    expect(await bulk([ids[0]], 'markRead')).toMatchObject({ success: true });
    expect(await bulk([ids[1]], 'spam')).toMatchObject({ success: true });
    expect(await bulk([ids[2]], 'notspam')).toMatchObject({ success: true });
    expect((await rowOf(a, ids[0])).tags).toBe('|read|');
    expect((await rowOf(a, ids[1])).tags).toBe('|spam|Spam|');
    expect((await rowOf(a, ids[2])).spamUserVerdict).toBe('ham');
  });

  // Breaks: a folder count that could not be refreshed turns a done action into
  // "could not archive", and the rows come back on screen.
  it('has done the action when only the folder counts could not be refreshed', async () => {
    const ids = [await a.receive('INBOX'), await a.receive('INBOX'), await a.receive('INBOX')];
    vi.spyOn(a.storage, 'recalculateFolderCounts').mockRejectedValue(new Error('locked /Users/sentinel'));
    expect(await bulk([ids[0]], 'archive')).toMatchObject({ success: true });
    expect(await call('emails:archive', ids[1])).toMatchObject({ success: true });
    expect(await call('emails:moveToTrash', ids[2])).toMatchObject({ success: true });
    vi.restoreAllMocks();
    expect(await Promise.all(ids.map((id) => a.folderOf(id)))).toEqual(['Archive', 'Archive', 'Trash']);
    expect(logs.containing('sentinel')).toEqual([]);
  });
});

describe('moving and copying several messages to a folder', () => {
  // THE regression of mail-list-19: only one account's mail moved and the
  // answer was success, so the other rows vanished until the next refresh.
  it('names the messages of another account it did not move', async () => {
    const mine = await b.receive('INBOX');
    const theirs = await a.receive('INBOX');
    const dest = (await b.storage.getFolders()).find((f) => f.path === 'Invoices')!.id;
    expect(await call('emails:bulkMoveToFolder', [mine, theirs, mine], dest, 'acct-b')).toMatchObject({
      success: false, data: { processedIds: [mine], failedIds: [theirs] },
    });
    expect(await b.folderOf(mine)).toBe('Invoices');
    expect(await a.folderOf(theirs)).toBe('INBOX');
    expect(await call('emails:bulkCopyToFolder', [mine], 'no-such-folder', 'acct-b')).toMatchObject({
      success: false, error: expect.any(String), data: { processedIds: [], failedIds: [mine] },
    });
    expect(await call('emails:bulkCopyToFolder', [mine], dest, 'unknown')).toMatchObject({ success: false, code: 'ACCOUNT_UNAVAILABLE' });
  });

  // Breaks: one unreadable message ends the move for all after it.
  it('goes on after a message that throws', async () => {
    const [first, second] = [await b.receive('INBOX'), await b.receive('INBOX')];
    const dest = (await b.storage.getFolders()).find((f) => f.path === 'Invoices')!.id;
    const get = b.storage.getEmail.bind(b.storage);
    vi.spyOn(b.storage, 'getEmail').mockImplementation(async (id) => { if (id === first) throw new Error('locked /Users/sentinel'); return get(id); });
    expect(await call('emails:bulkMoveToFolder', [first, second], dest, 'acct-b')).toMatchObject({ success: false, data: { processedIds: [second], failedIds: [first] } });
    vi.restoreAllMocks();
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Breaks: the Move menu in "All Inboxes" lists the folders of another account,
  // and the move fails or lands in a folder of the same name.
  it('lists the folders of the account that is asked for', async () => {
    const paths = async (accountId?: string) => (await call('folders:list', accountId)).data.map((f: { path: string }) => f.path);
    expect(await paths('acct-b')).toContain('Invoices');
    expect(await paths('acct-b')).not.toContain('Projects');
    expect(await paths()).toContain('Projects');
    expect(await call('folders:list', 'unknown')).toMatchObject({ success: false, code: 'ACCOUNT_UNAVAILABLE' });
  });
});

// Mail another device filed elsewhere loses its number here until the next
// comparison with the server; its Message-ID still names it.
describe('mail whose number is not known here', () => {
  const unnumbered = async (path = 'Projects') => {
    const id = await a.receive(path);
    await a.storage.updateEmail(id, { uid: null as never });
    return { id, mid: (await rowOf(a, id)).messageId };
  };
  const nothingLeft = async () => {
    expect(await a.storage.getPendingOperations()).toEqual([]);
    expect(await a.storage.getFailedOperations()).toEqual([]);
  };

  // Breaks: e, d, ! or s on such mail changes the app alone; the phone and the next sync say otherwise.
  it('is archived, deleted, reported and starred on the server, one or several at a time', async () => {
    await a.connect();
    const [one, archived, deleted, spam, spamOne, flagged] = [await unnumbered(), await unnumbered(), await unnumbered(), await unnumbered(), await unnumbered(), await unnumbered()];

    expect(await call('emails:archive', one.id)).toEqual({ success: true });
    expect(await bulk([archived.id], 'archive')).toMatchObject({ success: true });
    expect(await bulk([deleted.id], 'delete')).toMatchObject({ success: true, data: { processedIds: [deleted.id], failedIds: [] } });
    expect(await bulk([spam.id], 'spam')).toMatchObject({ success: true });
    expect(await call('emails:moveToSpam', spamOne.id)).toMatchObject({ success: true });
    expect(await call('emails:markRead', flagged.id, true)).toEqual({ success: true });
    expect(await call('emails:markStarred', flagged.id, true)).toEqual({ success: true });

    await vi.waitFor(() => expect(a.onServer('Spam').sort()).toEqual([spam.mid, spamOne.mid].sort()));
    expect(a.onServer('Archive')).toEqual([one.mid, archived.mid]);
    expect(a.onServer('Trash')).toEqual([deleted.mid]);
    expect(a.onServer('Projects')).toEqual([flagged.mid]);
    expect(a.server.flagsOf('Projects', a.server.uidsIn('Projects')[0])?.sort()).toEqual(['\\Flagged', '\\Seen']);
    expect(await bulk([flagged.id], 'unstar')).toMatchObject({ success: true });
    expect(a.server.flagsOf('Projects', a.server.uidsIn('Projects')[0])).toEqual(['\\Seen']);
    await vi.waitFor(nothingLeft);
  });

  // Breaks: "Delete forever" of such mail removes it here and leaves it in Trash on the server, from where it comes back.
  it('is deleted forever on the server too', async () => {
    await a.connect();
    const mail = await unnumbered('Trash');
    const kept = await a.receive('Trash');
    expect(await call('emails:bulkAction', [mail.id], 'delete', undefined, true)).toMatchObject({ success: true });
    expect(await a.folderOf(mail.id)).toBeNull();
    expect(a.onServer('Trash')).toEqual([(await rowOf(a, kept)).messageId]);
    await nothingLeft();
  });

  // Breaks: mail nothing can name on the server is deleted here alone, and the next sync brings it back.
  it('stays where it is when it has no Message-ID either', async () => {
    const id = await a.receive('INBOX', { messageId: '<missing-01@sarvinbox.local>' });
    await a.storage.updateEmail(id, { uid: null as never });
    expect(await bulk([id], 'delete')).toMatchObject({ success: false, data: { failedIds: [id] } });
    expect(await a.folderOf(id)).toBe('INBOX');
    expect(await bulk([id], 'star')).toMatchObject({ success: true });
    expect(logs.containing('1 row(s) had neither a server UID nor a Message-ID')).toHaveLength(1);
  });
});

describe('moving mail to a folder that another device was quicker with', () => {
  const projects = async () => (await a.storage.getFolderByPath('Projects'))!;
  const moveToProjects = async (id: string) => call('emails:moveToFolder', id, (await projects()).id);

  // Breaks: drag and drop of such mail moves it in the app only; on the server it stays where the phone put it.
  it('moves it from where it is now', async () => {
    await a.connect();
    const id = await a.receive('INBOX');
    const { uid, messageId } = await rowOf(a, id);
    a.server.expungeOnServer('INBOX', uid!);
    a.server.addMessage('Archive', { messageId });

    expect(await moveToProjects(id)).toMatchObject({ success: true });

    await vi.waitFor(() => expect(a.onServer('Projects')).toEqual([messageId]));
    expect(a.onServer('Archive')).toEqual([]);
    await vi.waitFor(async () => expect(await rowOf(a, id)).toMatchObject({ uid: 1, folderId: (await projects()).id }));
  });

  // Breaks: a number this computer remembers wrongly sends somebody else's mail to the folder.
  it('never moves the message that holds the remembered number now', async () => {
    await a.connect();
    const id = await a.receive('INBOX');
    const { messageId } = await rowOf(a, id);
    const other = await a.receive('INBOX');
    const otherRow = await rowOf(a, other);
    a.server.expungeOnServer('INBOX', (await rowOf(a, id)).uid!);
    a.server.addMessage('Archive', { messageId });
    await a.storage.updateEmail(id, { uid: otherRow.uid });

    await moveToProjects(id);

    await vi.waitFor(() => expect(a.onServer('Projects')).toEqual([messageId]));
    expect(a.onServer('INBOX')).toEqual([otherRow.messageId]);
  });

  // Breaks: a connection that drops during the look-up loses the move for good.
  // CHANGED: the queue compares the number and the message when it sends the
  // move, so that a quit before that loses nothing; it used to be a search first.
  it('is sent by its number when the server will not say which message has it', async () => {
    await a.connect();
    const id = await a.receive('INBOX');
    const { messageId } = await rowOf(a, id);
    vi.spyOn(a.server, 'fetchMessagesByUID').mockRejectedValueOnce(new Error('NO fetch is off'));

    await moveToProjects(id);

    await vi.waitFor(() => expect(a.onServer('Projects')).toEqual([messageId]));
    expect(logs.containing('the numbers could not be checked')).toHaveLength(1);
  });
});
