import { getEventBus, getLogLevel, setLogLevel, setLogSink, type EmailRecord, type FolderRecord } from '@sarvinbox/core';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  meta: new Map<string, string>(),
  metaUnreadable: false,
  metaReadOnly: false,
  coreDb: null as unknown,
  runtimes: [] as Array<[string, { storage: any; syncEngine?: unknown }]>,
  sent: [] as Array<{ channel: string; payload: unknown }>,
}));
vi.mock('../../../../electron/services/core-db', () => ({
  readMeta: (key: string) => {
    if (h.metaUnreadable) throw new Error('file is not a database');
    return h.meta.get(key) ?? null;
  },
  writeMeta: (key: string, value: string) => {
    if (h.metaReadOnly) throw new Error('disk full');
    h.meta.set(key, value);
  },
  getCoreDb: () => h.coreDb,
  readAppSetting: () => null,
}));
vi.mock('../../../../electron/shared', () => ({
  getAllAccountRuntimes: () => h.runtimes,
  findStorageForEmail: (id: string) => h.runtimes.map(([, runtime]) => runtime.storage).find((storage) => storage.holds?.(id)) ?? null,
  getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => h.sent.push({ channel, payload }) } }),
  sendToWindow: (channel: string, payload: unknown) => { h.sent.push({ channel, payload }); return true; },
}));
vi.mock('../../../../electron/services/net-fetch', () => ({ chromiumFetch: async () => { throw new Error('no network in tests'); } }));
vi.mock('../../../../electron/services/oauth-service', () => ({ listSignedInAccounts: async () => [], getValidAccessToken: async () => null }));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { ACCOUNT_RUN_MARKS } from '../../../../electron/services/account-run-marks';
import {
  awaitFiling, fileLateSpam, FILING_REMEMBERED, isSettled, keepInInbox, LATE_FILING_WINDOW_S, settle,
} from '../../../../electron/services/late-spam-filing';
import { noteMailOpened, OPENED_REMEMBERED, wasOpened } from '../../../../electron/services/opened-mail';
import {
  FILE_AFTER_BODY_MS, kickSpamReputation, getSpamReputationState, runReputationPass, startSpamReputationScheduler, stopSpamReputationScheduler,
} from '../../../../electron/services/spam-reputation-service';
import { queueAnswers } from '../../../helpers/queue-answers';

/**
 * Filing the mail that only its body gave away as spam: the rules, the failures and the
 * clock. What the user's own actions do to it is tested with the real ones, in
 * late-spam-filing-actions.test.ts.
 *
 * What breaks if this file goes red, one way: phishing stays in the Inbox for good while the
 * Security page counts it as filed. The other way is worse: mail the user has read, kept or
 * taken back out of Spam is moved away from them, and a Spam folder empties itself.
 */

const NOW = 1_800_000_000;
const row = (id: string, over: Partial<EmailRecord> = {}): EmailRecord => ({
  id, messageId: `<${id}@bank.example>`, uid: 7, folderId: 'inbox', tags: '|INBOX|spam|', fromAddress: 'service@bank.example',
  spamScore: 6, spamUserVerdict: null, date: NOW - 60, ...over,
}) as EmailRecord;
const folder = (id: string, path: string, specialUse: string) => ({ id, name: path, path, specialUse }) as FolderRecord;
const FOLDERS = [folder('inbox', 'INBOX', '\\Inbox'), folder('junk', 'Junk E-mail', '\\Junk'), folder('work', 'Work', '')];

/** An account holding these messages, all of them just convicted by their body unless `waiting` says otherwise. */
function account(rows: EmailRecord[], over: { folders?: FolderRecord[]; trusted?: string[]; id?: string; waiting?: string[] } = {}) {
  const label = over.id ?? 'acct-1';
  const mail = new Map(rows.map((r) => [r.id, r]));
  const updateEmail = vi.fn(async (id: string, update: { tags?: string; folderId?: string }) => {
    mail.set(id, { ...mail.get(id)!, ...update });
  });
  const storage = {
    holds: (id: string) => mail.has(id),
    getEmail: vi.fn(async (id: string) => mail.get(id) ?? null),
    isTrustedSender: async (address: string) => (over.trusted ?? []).includes(address),
    getFolders: async () => over.folders ?? FOLDERS,
    updateEmail,
    recalculateFolderCounts: vi.fn(async () => {}),
    getEmailsPendingReputation: () => [], countEmailsPendingReputation: () => 0, applyReputationBatch: () => 0,
    getEmailsPendingLinkReputation: () => [], countEmailsPendingLinkReputation: () => 0, applyLinkReputationBatch: () => 0,
  };
  const engine = { moveToSpam: vi.fn(queueAnswers()) };
  for (const id of over.waiting ?? mail.keys()) awaitFiling(label, id);
  return { target: { storage, engine, label }, storage, engine, mail, updateEmail };
}
const waiting = (label = 'acct-1') => JSON.parse(h.meta.get(ACCOUNT_RUN_MARKS.spamWaiting + label) ?? '[]') as string[];

let logs: CapturedLogs;
beforeEach(() => {
  h.meta.clear();
  h.metaUnreadable = false;
  h.metaReadOnly = false;
  h.coreDb = new Database(':memory:');
  h.runtimes = [];
  h.sent = [];
  logs = captureLogs({ getLogLevel, setLogLevel, setLogSink });
});
afterEach(() => logs.stop());

describe('fileLateSpam', () => {
  // Breaks: the phishing mail of the finding stands in the Inbox for good, here and on the server.
  it('files what the body took over the line: here, on the server, once', async () => {
    const a = account([row('phish')]);

    expect(await fileLateSpam(a.target, NOW)).toBe(1);
    expect(a.updateEmail).toHaveBeenCalledWith('phish', { tags: '|spam|Junk E-mail|', folderId: 'junk' });
    expect(a.engine.moveToSpam).toHaveBeenCalledWith('INBOX', 7, 'phish', { file: expect.any(Function) });
    expect(a.storage.recalculateFolderCounts).toHaveBeenCalledTimes(1);

    expect(await fileLateSpam(a.target, NOW)).toBe(0);
    expect(a.engine.moveToSpam).toHaveBeenCalledTimes(1);
  });

  // Breaks: marked mail is hunted for in the Inbox, and what the user put there (or lived
  // with since before this pass existed) is moved to Spam.
  it('never looks for marked mail that nothing told it about', async () => {
    const a = account([row('old-marked')], { waiting: [] });
    expect(await fileLateSpam(a.target, NOW)).toBe(0);
    expect(a.storage.getEmail).not.toHaveBeenCalled();
  });

  // Breaks: mail the user has read, kept or judged is taken away, at once or (marked unread
  // again, unstarred, back from a snooze) days later, when they had put it aside to act on.
  it.each<[string, Partial<EmailRecord>]>([
    ['read', { tags: '|INBOX|spam|read|' }],
    ['answered', { tags: '|INBOX|spam|answered|' }],
    ['starred', { tags: '|INBOX|spam|starred|' }],
    ['snoozed', { tags: '|INBOX|spam|snoozed|', snoozeUntil: NOW + 86_400 }],
    ['back from a snooze', { tags: '|INBOX|spam|was_snoozed|' }],
    ['cleared', { spamUserVerdict: 'ham' }],
    ['reported', { spamUserVerdict: 'spam' }],
    ['no longer marked', { tags: '|INBOX|' }],
    ['judged milder since', { spamScore: 4 }],
    ['in another folder', { folderId: 'work', tags: '|Work|spam|' }],
    ['in a folder that is gone', { folderId: 'nowhere' }],
    ['just moved here, without a number yet', { uid: 0 }],
    ['older than the window', { date: NOW - LATE_FILING_WINDOW_S - 1 }],
  ])('leaves a message that is %s, for good', async (_case, over) => {
    const a = account([row('mine', over)]);
    expect(await fileLateSpam(a.target, NOW)).toBe(0);

    a.mail.set('mine', row('mine')); // whatever becomes of it
    expect(await fileLateSpam(a.target, NOW + 86_400)).toBe(0);
    expect(a.updateEmail).not.toHaveBeenCalled();
    expect(waiting()).toEqual([]);
  });

  // Breaks: a message disappears from under the person reading it, when opening it is what
  // fetched the body and mail is not marked read by opening it. Or it goes half an hour later.
  it('leaves a message that was opened, for good', async () => {
    noteMailOpened(['open']);
    const a = account([row('open')]);
    expect(await fileLateSpam(a.target, NOW)).toBe(0);
    expect(waiting()).toEqual([]);
  });

  // Breaks: a sender the user trusts loses mail to Spam; or a forger only has to copy a
  // trusted address to stay in the Inbox (the same rule as when mail arrives).
  it('leaves the mail of a trusted sender, but not a forgery of it', async () => {
    const forged = JSON.stringify({ spf: 'fail', dkim: 'fail', dmarc: 'fail' });
    const a = account(
      [row('real', { fromAddress: 'boss@work.example' }), row('forged', { fromAddress: 'boss@work.example', authStatus: forged })],
      { trusted: ['boss@work.example'] },
    );
    expect(await fileLateSpam(a.target, NOW)).toBe(1);
    expect(a.mail.get('real')!.folderId).toBe('inbox');
    expect(a.mail.get('forged')!.folderId).toBe('junk');
  });

  // Breaks: what the user does while a pass files other mail is overwritten: the star and
  // the deletion are gone, and both messages are in Spam.
  it('looks at each message again just before it moves it', async () => {
    const a = account([row('first'), row('starred'), row('deleted')]);
    let turns = 0;
    const filed = await fileLateSpam(a.target, NOW, async () => {
      if ((turns += 1) === 2) {
        a.mail.set('starred', row('starred', { tags: '|INBOX|spam|starred|' }));
        a.mail.set('deleted', row('deleted', { tags: '|Work|spam|', folderId: 'work' }));
      }
      return true;
    });
    expect(filed).toBe(1);
    expect(a.updateEmail.mock.calls.map(([id]) => id)).toEqual(['first']);
  });

  // Breaks: a mailbox with a lot of it holds the window still while it is filed.
  it('gives way to the window between two messages, also when nobody says how', async () => {
    const a = account(Array.from({ length: 3 }, (_, n) => row(`m${n}`)));
    const slow = a.storage.getEmail.getMockImplementation()!;
    a.storage.getEmail.mockImplementation((id) => { const until = Date.now() + 60; while (Date.now() < until); return slow(id); });
    let turns = 0;
    const clock = setInterval(() => { turns += 1; }, 1);
    await fileLateSpam(a.target, NOW);
    clearInterval(clock);
    expect(turns).toBeGreaterThan(0);
  });

  // Breaks: with no connection object the message is moved here only, and the next sync puts
  // it back; or it is given up although it only had to wait.
  it('waits for a server queue', async () => {
    const a = account([row('x')]);
    expect(await fileLateSpam({ ...a.target, engine: null }, NOW)).toBe(0);
    expect(a.updateEmail).not.toHaveBeenCalled();
    expect(await fileLateSpam(a.target, NOW)).toBe(1);
  });

  // Breaks: mail opened while its account was offline is filed when it connects.
  it('does not wait for one to see that the user had a say', async () => {
    const a = account([row('x', { tags: '|INBOX|spam|read|' })]);
    await fileLateSpam({ ...a.target, engine: null }, NOW);
    expect(waiting()).toEqual([]);
  });

  // Breaks: without a Spam folder every pass writes the row again for nothing, and weeks of
  // mail move at once on the day such a folder is made.
  it('leaves the mail of an account without a Spam folder', async () => {
    const a = account([row('x')], { folders: [FOLDERS[0]!] });
    expect(await fileLateSpam(a.target, NOW)).toBe(0);
    expect(a.updateEmail).not.toHaveBeenCalled();
    expect(waiting()).toEqual([]);
  });

  // Breaks: a core database that cannot be read counts as "nothing was filed yet", and
  // everything the user took back out of Spam is filed once more.
  it.each([
    ['cannot be read', () => { h.metaUnreadable = true; }],
    ['is not a list', () => { h.meta.set(`${ACCOUNT_RUN_MARKS.spamSettled}acct-1`, '{"a":1}'); }],
    ['is damaged', () => { h.meta.set(`${ACCOUNT_RUN_MARKS.spamSettled}acct-1`, '["a"'); }],
    ['cannot be written', () => { h.metaReadOnly = true; }],
  ])('files nothing while its memory %s, and says so once', async (_case, broken) => {
    const a = account([row('x'), row('y')]);
    broken();
    expect(await fileLateSpam(a.target, NOW)).toBe(0);
    expect(a.updateEmail).not.toHaveBeenCalled();
    expect(a.engine.moveToSpam).not.toHaveBeenCalled();
    expect(logs.lines).toHaveLength(1);

    // It was not the message's fault: it is filed when the memory is back.
    h.metaUnreadable = false;
    h.metaReadOnly = false;
    h.meta.delete(`${ACCOUNT_RUN_MARKS.spamSettled}acct-1`);
    expect(await fileLateSpam(a.target, NOW)).toBe(2);
  });

  // Breaks: one locked row (a database busy for a moment) is given up for good, or stops the rest.
  it('tries a message again that could not be written, and goes on with the others', async () => {
    const a = account([row('busy'), row('next')]);
    a.updateEmail.mockRejectedValueOnce(Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' }));
    const server = vi.fn(); // hears of a change only once it is made here: the queue takes the other one back
    a.engine.moveToSpam.mockImplementation(queueAnswers(server));

    expect(await fileLateSpam(a.target, NOW)).toBe(1);
    expect(a.mail.get('next')!.folderId).toBe('junk');
    expect(server).toHaveBeenCalledExactlyOnceWith('INBOX', 7, 'next', { file: expect.any(Function) });
    expect(waiting()).toEqual(['busy']);

    expect(await fileLateSpam(a.target, NOW)).toBe(1);
    expect(a.mail.get('busy')!.folderId).toBe('junk');
  });

  // Breaks: a server that refuses one move ends the pass with an unhandled rejection; a
  // recount that fails reports a filing as failed.
  it('is not undone by a refused server move or a failed recount', async () => {
    const a = account([row('x')]);
    a.engine.moveToSpam.mockImplementation(queueAnswers(() => { throw new Error('NO'); }));
    a.storage.recalculateFolderCounts.mockRejectedValue(new Error('SQLITE_BUSY'));
    expect(await fileLateSpam(a.target, NOW)).toBe(1);
    await new Promise((resolve) => setImmediate(resolve));
  });

  // Breaks: the log, which users send us, names the account, the folder or the sender.
  it('logs no address and no folder name', async () => {
    const a = account([row('x'), row('busy')], { id: 'acct-sentinel-example-org', folders: [FOLDERS[0]!, folder('junk', 'Sentinel spam', '\\Junk')] });
    a.engine.moveToSpam.mockImplementation(queueAnswers(() => { throw new Error('sentinel refusal'); }));
    a.updateEmail.mockImplementationOnce(async () => { throw new Error('sentinel row'); });
    await fileLateSpam(a.target, NOW);
    await new Promise((resolve) => setImmediate(resolve));
    expect(logs.lines.length).toBeGreaterThan(1);
    expect(logs.containing('entinel')).toEqual([]);
    expect(logs.containing('bank.example')).toEqual([]);
  });
});

describe('what is never filed again', () => {
  // Breaks: mail filed by the app and taken back out in webmail or on the phone comes back as
  // a new row when the Spam folder is synced first, and is filed again, and again.
  it('knows a message that came back under a new row', async () => {
    const a = account([row('first')]);
    await fileLateSpam(a.target, NOW);
    a.mail.delete('first');
    a.mail.set('second', row('second', { messageId: row('first').messageId }));
    awaitFiling('acct-1', 'second');

    expect(await fileLateSpam(a.target, NOW + 600)).toBe(0);
    expect(a.mail.get('second')!.folderId).toBe('inbox');
  });

  // Breaks: two accounts share one memory, it grows without end, or it keeps what it must
  // not: a Message-ID often names the sender's company.
  it('remembers per account, only the newest, and nothing to read', () => {
    const many = Array.from({ length: FILING_REMEMBERED + 1 }, (_, n) => ({ id: `m${n}`, messageId: `<m${n}@secret.example>` }));
    settle('acct-1', many);
    settle('acct-1', [many[1]!]);
    settle('acct-1', [{ id: 'row-only', messageId: '' }]);

    expect([many[0]!, many[1]!, many[2]!, many.at(-1)!, { id: 'row-only', messageId: '' }].map((email) => isSettled('acct-1', email)))
      .toEqual([false, true, false, true, true]);
    expect(isSettled('acct-2', many[1]!)).toBe(false);
    expect(h.meta.get(`${ACCOUNT_RUN_MARKS.spamSettled}acct-1`)).not.toContain('secret');
  });

  // Breaks: a user takes mail out of Trash before its text is here, and a moment later the
  // text sends it to Spam. Or a note that cannot be written fails the move itself.
  it('keeps what the user put into the Inbox, and never fails the move for it', async () => {
    const a = account([row('back')]);
    h.runtimes = [['other', { storage: account([], { id: 'other' }).storage }], ['acct-1', { storage: a.storage }]];
    await keepInInbox(a.storage, ['back', 'gone']);
    expect(await fileLateSpam(a.target, NOW)).toBe(0);
    expect(waiting()).toEqual([]);

    await keepInInbox({ getEmail: async () => row('back') }, ['back']); // no open account's
    h.metaReadOnly = true;
    await expect(keepInInbox(a.storage, ['back'])).resolves.toBeUndefined();
    expect(logs.lines).toHaveLength(1);
  });
});

describe('what was opened', () => {
  // Breaks: the list of opened mail grows for as long as the app runs.
  it('forgets the oldest', () => {
    noteMailOpened(['kept', 'old']);
    noteMailOpened(Array.from({ length: OPENED_REMEMBERED - 1 }, (_, n) => `n${n}`));
    noteMailOpened(['kept']);
    expect(['old', 'kept', 'n1'].map(wasOpened)).toEqual([false, true, true]);
  });
});

describe('when it runs', () => {
  const runtime = (id: string, a: ReturnType<typeof account>): [string, { storage: any; syncEngine: unknown }] =>
    [id, { storage: a.storage, syncEngine: { ...a.engine, isConnected: () => false } }];
  /** The body stage took this message over the line, as message-processor.ts says it. */
  const convict = (emailId: string) => getEventBus().emit({ type: 'email:spam-by-body', emailId, timestamp: 1 });
  const real = () => row('phish', { date: Math.floor(Date.now() / 1000) });
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    stopSpamReputationScheduler();
    vi.useRealTimers();
  });

  // Breaks: with link lookups and domain age switched off the pass ends before it files
  // anything, so those users keep the phishing in their Inbox.
  it('files with every lookup off, in every account, and has the lists read again', async () => {
    const work = account([row('w')], { id: 'work' });
    const home = account([row('h')], { id: 'home' });
    const summary = await runReputationPass({ targets: () => [work.target, home.target], links: () => null, age: () => null, now: () => NOW });
    expect(summary.filed).toBe(2);
    expect(h.sent).toEqual([
      { channel: 'folders:updated', payload: { accountId: 'work', folderPath: 'INBOX' } },
      { channel: 'folders:updated', payload: { accountId: 'home', folderPath: 'INBOX' } },
    ]);
  });

  // Breaks: phishing stays in the Inbox until the next pass, ten minutes on, or one in a
  // background account for good. An account that is offline at that moment files here only,
  // and the next sync puts the message back.
  it('files shortly after the body, once for all of that time, in the right account, offline too', async () => {
    const other = account([], { id: 'other' });
    const a = account([real(), row('second', { date: Math.floor(Date.now() / 1000) })], { waiting: [] });
    h.runtimes = [runtime('other', other), runtime('acct-1', a)];
    startSpamReputationScheduler();
    await vi.advanceTimersByTimeAsync(1_000);
    convict('phish');
    convict('second');
    convict('unknown'); // of an account that is not open
    expect(waiting()).toEqual(['phish', 'second']);
    await vi.advanceTimersByTimeAsync(FILE_AFTER_BODY_MS + 10);

    expect(a.engine.moveToSpam.mock.calls.map((call) => call.slice(0, 3))).toEqual([['INBOX', 7, 'phish'], ['INBOX', 7, 'second']]);
    expect(other.engine.moveToSpam).not.toHaveBeenCalled();
    expect(h.sent.map((m) => m.channel)).toEqual(['emails:tags-updated', 'emails:tags-updated', 'folders:updated', 'spam:reputation-progress']);
  });

  // Breaks (LT-078): mail the user starred before its text was judged stays in the Inbox, and
  // the open list does not mark it until something else has the list read again.
  it('tells the open list of the mark at once, in the right account', async () => {
    const a = account([row('phish', { tags: '|INBOX|spam|starred|' })], { waiting: [] });
    h.runtimes = [runtime('other', account([], { id: 'other' })), runtime('acct-1', a)];
    startSpamReputationScheduler();
    convict('phish');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.sent).toEqual([{ channel: 'emails:tags-updated', payload: { emailId: 'phish', tags: '|INBOX|spam|starred|', accountId: 'acct-1' } }]);

    // A row that cannot be read is said in the log, and is filed all the same.
    a.storage.getEmail.mockRejectedValue(new Error('busy'));
    convict('phish');
    await vi.advanceTimersByTimeAsync(0);
    expect(logs.containing('not told of a spam mark')).toHaveLength(1);
    expect(waiting()).toEqual(['phish']);
  });

  // Breaks: the app is closed in the seconds between the body and the filing, and the
  // message is forgotten.
  it('files after a restart what was waiting', async () => {
    const a = account([real()]);
    h.runtimes = [runtime('acct-1', a)];
    startSpamReputationScheduler();
    kickSpamReputation();
    await vi.advanceTimersByTimeAsync(300);
    expect(a.engine.moveToSpam).toHaveBeenCalledWith('INBOX', 7, 'phish', { file: expect.any(Function) });
  });

  // Breaks: a message that cannot be noted takes the body fetch down with it, or starts a pass
  // over nothing.
  it('leaves the message where it is when it cannot be noted', async () => {
    const a = account([real()], { waiting: [] });
    h.runtimes = [runtime('acct-1', a)];
    startSpamReputationScheduler();
    h.metaReadOnly = true;
    convict('phish');
    h.metaReadOnly = false;
    await vi.advanceTimersByTimeAsync(FILE_AFTER_BODY_MS + 10);
    expect(a.updateEmail).not.toHaveBeenCalled();
    expect(logs.containing('could not be noted')).toHaveLength(1);
  });

  // Breaks: "Run now" pressed while a filing pass runs does nothing, and says nothing.
  it('does not lose "Run now" to a filing pass, nor run the two at once', async () => {
    const a = account([real()], { waiting: [] });
    let release!: () => void;
    a.storage.isTrustedSender = () => new Promise<boolean>((resolve) => { release = () => resolve(false); });
    h.runtimes = [runtime('acct-1', a)];
    const { passes } = getSpamReputationState();
    startSpamReputationScheduler();
    convict('phish');
    await vi.advanceTimersByTimeAsync(FILE_AFTER_BODY_MS + 10);
    kickSpamReputation();
    await vi.advanceTimersByTimeAsync(300);
    expect(getSpamReputationState()).toMatchObject({ passes, running: false });

    release();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(getSpamReputationState().passes).toBe(passes + 1);
    expect(a.engine.moveToSpam).toHaveBeenCalledTimes(1);
  });

  // Breaks: a message convicted while a pass runs is filed only by the pass after it, ten
  // minutes on, because the running one had looked before.
  it('waits for a running pass, and files then what it did not see', async () => {
    const a = account([row('slow', { date: Math.floor(Date.now() / 1000) })]);
    let release!: () => void;
    a.storage.isTrustedSender = () => new Promise<boolean>((resolve) => { release = () => resolve(true); });
    h.runtimes = [runtime('acct-1', a)];
    startSpamReputationScheduler();
    kickSpamReputation();
    await vi.advanceTimersByTimeAsync(300);
    expect(getSpamReputationState().running).toBe(true);

    a.mail.set('phish', real());
    convict('phish');
    await vi.advanceTimersByTimeAsync(FILE_AFTER_BODY_MS + 10);
    expect(a.engine.moveToSpam).not.toHaveBeenCalled();
    a.storage.isTrustedSender = async () => false;
    release();
    await vi.advanceTimersByTimeAsync(FILE_AFTER_BODY_MS + 10);
    expect(a.engine.moveToSpam).toHaveBeenCalledWith('INBOX', 7, 'phish', { file: expect.any(Function) });
  });

  // Breaks: "Run now" says "nothing was waiting" for a pass that broke off, or waits for ever
  // for one; or a failure in between ends the passes for the rest of the session.
  it('says that a pass ended, and whether it got to its end', async () => {
    const before = getSpamReputationState().passes;
    const a = account([real()], { waiting: [] });
    h.runtimes = [runtime('acct-1', a)];
    startSpamReputationScheduler();
    convict('phish');
    h.runtimes = null as never;
    await vi.advanceTimersByTimeAsync(FILE_AFTER_BODY_MS + 10); // the filing pass fails by itself
    expect(getSpamReputationState().passes).toBe(before);

    kickSpamReputation();
    await vi.advanceTimersByTimeAsync(300);
    expect(getSpamReputationState()).toMatchObject({ passes: before + 1, failed: true, running: false });

    h.runtimes = [];
    kickSpamReputation();
    await vi.advanceTimersByTimeAsync(300);
    expect(getSpamReputationState()).toMatchObject({ passes: before + 2, failed: false });
  });

  // Breaks: a pass starts after quit began, on databases that are being closed.
  it('stops listening when it is stopped', async () => {
    const a = account([real()], { waiting: [] });
    h.runtimes = [runtime('acct-1', a)];
    startSpamReputationScheduler();
    convict('phish');
    stopSpamReputationScheduler();
    a.storage.getEmail.mockClear();
    convict('phish');
    await vi.advanceTimersByTimeAsync(FILE_AFTER_BODY_MS * 2);
    expect(a.storage.getEmail).not.toHaveBeenCalled();
  });
});
