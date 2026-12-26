import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: a draft's subject or recipient (as the user
// typed them), the account database's full path (the OS user's home folder),
// an email-derived account id, or whatever the renderer sends over
// `drafts:debug` is written to app.log. The draft diagnostic lines were
// `logger.info` with whole option objects, and the release app.log keeps info.
// They are debug now (dropped at the release level) and carry explicit
// scalars, and the one error line on the subject-search path carries the
// error's class, not the ImapFlow error (whose `executedCommand` quotes the
// SEARCH SUBJECT it ran). The deletes themselves must behave exactly as before.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  active: 'acct-jane-sentinel-example-com--imap',
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
  dialog: {},
  shell: {},
  app: { getPath: () => '/tmp' },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: vi.fn(),
  getStorage: vi.fn(),
  getStorageFor: vi.fn(),
  getSyncEngine: vi.fn(),
  getSyncEngineFor: vi.fn(),
  getSmtpClient: vi.fn(),
  getSmtpClientFor: vi.fn(),
  setSmtpClient: vi.fn(),
  setSmtpClientFor: vi.fn(),
  getMainWindow: vi.fn(),
  getCurrentAccountId: vi.fn(() => h.active),
  getAllAccountIds: vi.fn(() => [h.active, 'acct-bob-sentinel-example-org--imap']),
  sendToWindow: vi.fn(),
}));
vi.mock('../../../../electron/services/oauth-service', () => ({ getValidAccessToken: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({ getPipelineUserName: vi.fn(() => 'Me') }));
vi.mock('../../../../electron/services/outbox-service', () => ({
  getOutboxQueue: vi.fn(),
  drainOutbox: vi.fn(),
  getOutboxQueueForAccount: vi.fn(),
  drainOutboxForAccount: vi.fn(),
  notifyOutboxChanged: vi.fn(),
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn() }));
vi.mock('../../../../electron/services/account-target', () => ({ resolveNamedOrActiveAccountTarget: vi.fn() }));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { DRAFT_SERVER_DELETE_FAILED_MESSAGE, deleteDraftsForThread, registerDraftHandlers, rendererDraftDebugFields } from '../../../../electron/ipc/draft-handlers';
import { resolveNamedOrActiveAccountTarget } from '../../../../electron/services/account-target';
import { agentWrote } from '../../../helpers/agent-drafts';

/** Text the user typed, an OS user name and an account id: none may reach a log line. */
const SUBJECT = 'SENTINEL-subject Payslip for Jane';
const TO = 'Jane SENTINEL-to <jane@example.com>';
const HOME_USER = 'SENTINEL-osuser';
const ACCOUNT = h.active;
const OTHER_ACCOUNT = 'acct-bob-sentinel-example-org--imap';
const SECRETS = [SUBJECT, 'SENTINEL-to', HOME_USER, ACCOUNT, OTHER_ACCOUNT, 'SENTINEL'];

function expectNoSecrets(logs: CapturedLogs): void {
  for (const secret of SECRETS) expect(logs.containing(secret), secret).toEqual([]);
}

interface FakeDb {
  name: string;
  prepare(sql: string): { all: (...a: unknown[]) => unknown[]; get: (...a: unknown[]) => unknown; run: (...a: unknown[]) => { changes: number } };
}

/** An account database whose draft rows match the subject-only cleanup. */
function makeStorage(dbName: string, rows: Array<{ message_id: string; uid: number }> = []) {
  const db: FakeDb = {
    name: dbName,
    prepare: (sql: string) => ({
      all: () => (/SELECT message_id/.test(sql) ? rows : []),
      get: () => rows[0],
      run: () => ({ changes: 1 }),
    }),
  };
  return { db, ...agentWrote(...rows.map((row) => row.message_id)), getFolders: async () => [{ id: 'f1', name: 'Drafts', path: 'Drafts', type: 'drafts' }] };
}

const dbPath = (file: string) => `/Users/${HOME_USER}/Library/Application Support/Sarv Inbox/${file}`;

/** An ImapFlow-shaped command error: it carries the command it ran, subject and all. */
function imapSearchError(): Error {
  return Object.assign(new Error('Command failed'), {
    code: 'NoConnection',
    responseText: 'Connection not available',
    executedCommand: `A9 UID SEARCH DRAFT SUBJECT "${SUBJECT}"`,
  });
}

const call = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!({}, ...args) as Promise<any>;

let logs: CapturedLogs;
beforeEach(() => {
  h.handlers.clear();
  vi.clearAllMocks();
  registerDraftHandlers();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => { logs.stop(); });

describe('drafts:delete — what reaches the log', () => {
  // Breaks: 'delete:start' logs `options` whole — the subject and To of the
  // subject-only cleanup — and 'delete:resolved' the DB's full path.
  it('logs the subject-only cleanup as booleans and counts, and still deletes', async () => {
    const search = vi.fn(async () => [5]);
    const deleteAndExpunge = vi.fn(async () => {});
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: makeStorage(dbPath('sarvinbox-1a2b.db')),
      syncEngine: { isConnected: () => true, deleteEmail: vi.fn(), onSpareConnection: (work: any) => work({ selectFolder: async () => {}, search, deleteAndExpunge }) },
      accountId: ACCOUNT,
    } as any);

    const res = await call('drafts:delete', { subject: SUBJECT, to: TO });

    expect(res).toMatchObject({ success: true, imap: true, deleted: 1 });
    expect(search).toHaveBeenCalledWith({ draft: true, subject: SUBJECT });
    expect(deleteAndExpunge).toHaveBeenCalledWith([5]);
    expectNoSecrets(logs);
    const start = logs.containing('delete:start');
    expect(start).toHaveLength(1);
    expect(start[0]).toContain('bySubject: true');
    expect(start[0]).toContain('hasMessageId: false');
    expect(logs.containing("dbFile: 'sarvinbox-1a2b.db'")).toHaveLength(1);
    expect(logs.containing("by: 'subject', changes: 1")).toHaveLength(1);
  });

  // Breaks (IMAP error): the subject search fails and the error line logs the
  // ImapFlow error whole, whose executedCommand names the subject.
  it('logs a failed subject search by error class and code, and queues nothing it cannot', async () => {
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: makeStorage(dbPath('sarvinbox-1a2b.db')),
      syncEngine: {
        isConnected: () => true,
        deleteEmail: vi.fn(),
        onSpareConnection: (work: any) => work({ selectFolder: async () => {}, search: async () => { throw imapSearchError(); } }),
      },
      accountId: ACCOUNT,
    } as any);

    const res = await call('drafts:delete', { subject: SUBJECT, to: TO });

    // Changed deliberately (CASA 6.2.1): this used to return the error's message.
    expect(res).toMatchObject({ success: true, imap: false, queued: 0, error: DRAFT_SERVER_DELETE_FAILED_MESSAGE });
    expect(JSON.stringify(res)).not.toContain('SENTINEL');
    expectNoSecrets(logs);
    expect(logs.containing('Failed to delete draft from IMAP')).toEqual([
      "[ERROR] [draft-handlers] [Drafts] Failed to delete draft from IMAP: { name: 'Error', code: 'NoConnection' }",
    ]);
  });

  // Breaks (transient, offline): the queued server delete logs the folder,
  // the UIDs or the options while it hands the removal to the durable queue.
  it('logs an offline delete as counts while it queues the server removal', async () => {
    const deleteEmail = vi.fn(async () => ({ success: true }));
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: makeStorage(dbPath('sarvinbox-1a2b.db'), [{ message_id: '<d1@example.com>', uid: 41 }]),
      syncEngine: { isConnected: () => false, deleteEmail },
      accountId: ACCOUNT,
    } as any);

    const res = await call('drafts:delete', { threadId: 't-1', subject: SUBJECT, to: TO, accountId: ACCOUNT });

    expect(res).toMatchObject({ success: true, imap: false, queued: 1 });
    expect(deleteEmail).toHaveBeenCalledWith('Drafts', 41, '<d1@example.com>'); // CHANGED: + the draft's Message-ID, so the queue can find it again after a UIDVALIDITY reset
    expectNoSecrets(logs);
    // CHANGED: the line also counts the deletes queued by Message-ID alone (none here).
    expect(logs.containing("delete:queued { reason: 'offline or no engine', uids: 1, byMessageId: 0, queued: 1 }")).toHaveLength(1);
  });

  // Breaks (multi-account): a delete for a draft of ANOTHER account writes
  // either account's id; what it may say is whether it named the active one.
  it('says whether the named account is the active one, without naming either', async () => {
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: makeStorage(dbPath('sarvinbox-9f9f.db'), [{ message_id: '<d2@example.org>', uid: 0 }]),
      syncEngine: { isConnected: () => false, deleteEmail: vi.fn() },
      accountId: OTHER_ACCOUNT,
    } as any);

    await call('drafts:delete', { messageId: '<d2@example.org>', accountId: OTHER_ACCOUNT });

    expectNoSecrets(logs);
    expect(logs.containing('namedAccountIsActive: false')).toHaveLength(1);
    expect(logs.containing("dbFile: 'sarvinbox-9f9f.db'")).toHaveLength(1);
  });

  // Breaks (idempotent re-run): the second discard of the same draft (nothing
  // left to delete) logs something the first did not — e.g. the options.
  it('logs nothing new and nothing secret when the same delete runs twice', async () => {
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: makeStorage(dbPath('sarvinbox-1a2b.db')),
      syncEngine: { isConnected: () => false, deleteEmail: vi.fn() },
      accountId: ACCOUNT,
    } as any);

    await call('drafts:delete', { subject: SUBJECT, to: TO });
    const first = logs.lines.length;
    await call('drafts:delete', { subject: SUBJECT, to: TO });

    expect(logs.lines.length).toBe(first * 2);
    expect(logs.lines.slice(first)).toEqual(logs.lines.slice(0, first));
    expectNoSecrets(logs);
  });

  // Breaks: the draft diagnostics go back to info, and every user's release
  // app.log gets the "immortal draft" investigation trail again.
  it('writes no draft diagnostic line at the release log level', async () => {
    logs.stop();
    logs = captureLogs({ setLogSink, setLogLevel, getLogLevel }, { level: 'info' });
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: makeStorage(dbPath('sarvinbox-1a2b.db'), [{ message_id: '<d1@example.com>', uid: 41 }]),
      syncEngine: { isConnected: () => false, deleteEmail: vi.fn(async () => ({ success: true })) },
      accountId: ACCOUNT,
    } as any);

    await call('drafts:delete', { threadId: 't-1', subject: SUBJECT, to: TO });

    expect(logs.containing('[DraftDebug]')).toEqual([]);
  });
});

describe('drafts:save — what reaches the log', () => {
  // Breaks (transient: a busy database right after the APPEND): recording the
  // server UID on the local row fails and the draft diagnostic logs the error's
  // message, or the save around it logs the subject or recipient; the draft
  // must still count as saved to the server.
  it('logs a failed UID update by error class and code, and the save still succeeds', async () => {
    const appendMessage = vi.fn(async () => 77);
    const storage = makeStorage(dbPath('sarvinbox-1a2b.db'));
    const prepare = storage.db.prepare;
    storage.db.prepare = (sql: string) => {
      if (sql.startsWith('UPDATE emails SET uid')) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      return prepare(sql);
    };
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage,
      syncEngine: { isConnected: () => true, onSpareConnection: (work: any) => work({ appendMessage }) },
      accountId: ACCOUNT,
    } as any);

    const res = await call('drafts:save', { subject: SUBJECT, to: TO, body: `${SUBJECT} body`, accountEmail: 'jane@example.com' });

    expect(res).toMatchObject({ success: true, folderPath: 'Drafts' });
    expect(res.error).toBeUndefined();
    expect(appendMessage).toHaveBeenCalledWith('Drafts', expect.any(Buffer), ['\\Draft', '\\Seen']);
    expectNoSecrets(logs);
    expect(logs.containing("save:uid-update:error { error: { name: 'Error', code: 'SQLITE_BUSY' } }")).toHaveLength(1);
  });
});

describe('draft error paths — what reaches the log', () => {
  /** A database whose every statement fails (busy: a transient condition). */
  const failingStorage = () => ({
    db: {
      name: dbPath('sarvinbox-dead.db'),
      prepare: () => { throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }); },
    },
    getFolders: async () => [{ id: 'f1', name: 'Drafts', path: 'Drafts', type: 'drafts' }],
  });

  // Breaks (transient: a busy database, a dropped queue write): the draft
  // diagnostics log an error's message (exact lines: class and code only), or
  // the request's subject and recipient on the way.
  it('logs every failed step by error class and code, and still answers', async () => {
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: failingStorage(),
      syncEngine: { isConnected: () => false, deleteEmail: vi.fn() },
      accountId: ACCOUNT,
    } as any);
    const failedCollect = await call('drafts:delete', { threadId: 't-1', subject: SUBJECT, to: TO });

    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValue({
      storage: makeStorage(dbPath('sarvinbox-1a2b.db'), [{ message_id: '<d1@example.com>', uid: 41 }]),
      syncEngine: { isConnected: () => false, deleteEmail: vi.fn(async () => { throw new Error('pending_operations write failed'); }) },
      accountId: ACCOUNT,
    } as any);
    const failedQueue = await call('drafts:delete', { threadId: 't-1' });

    expect(failedCollect).toMatchObject({ success: true, imap: false, queued: 0 });
    expect(failedQueue).toMatchObject({ success: true, imap: false, queued: 0 });
    expectNoSecrets(logs);
    expect(logs.containing("delete:collect:error { error: { name: 'Error', code: 'SQLITE_BUSY' } }")).toHaveLength(1);
    expect(logs.containing("delete:queue:error { uid: 41, error: { name: 'Error' } }")).toHaveLength(1);
  });

  // Breaks: the send-time cleanup of a thread's drafts logs the thread id, or
  // its failure logs the error's message.
  it('logs the send-time cleanup as a count, and its failure by class', async () => {
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValueOnce({
      storage: makeStorage(dbPath('sarvinbox-1a2b.db'), [{ message_id: '<d1@example.com>', uid: 41 }]),
      syncEngine: null,
      accountId: ACCOUNT,
    } as any);
    await deleteDraftsForThread(ACCOUNT, 'SENTINEL-thread');
    vi.mocked(resolveNamedOrActiveAccountTarget).mockResolvedValueOnce({ storage: failingStorage(), syncEngine: null, accountId: ACCOUNT } as any);
    await deleteDraftsForThread(ACCOUNT, 'SENTINEL-thread');

    expectNoSecrets(logs);
    expect(logs.containing('sendCleanup:start { count: 1 }')).toHaveLength(1);
    expect(logs.containing("sendCleanup:collect:error { error: { name: 'Error', code: 'SQLITE_BUSY' } }")).toHaveLength(1);
  });
});

// The drafts:cleanup sweep (no caller in the app) is gone with its three
// sweep-only tests. Its file-name fallback is still how drafts:delete names the
// database, so that test moved here.
describe('drafts:delete — naming the database', () => {
  // Breaks: a database handle with no file name (an in-memory one) or one
  // that throws when asked fails the discard's log line, or falls back to
  // something that is not a fixed word (the throw's text names the path).
  it('names a database it cannot name by a fixed word', async () => {
    const unnamed = makeStorage('');
    const throwing = makeStorage(dbPath('sarvinbox-1a2b.db'));
    Object.defineProperty(throwing.db, 'name', { get: () => { throw new Error(`closed: ${dbPath('sarvinbox-1a2b.db')}`); } });
    vi.mocked(resolveNamedOrActiveAccountTarget).mockImplementation(async (accountId?: string | null) => ({
      storage: accountId === ACCOUNT ? unnamed : throwing,
      syncEngine: null,
      accountId,
    }) as any);

    const first = await call('drafts:delete', { messageId: '<d1@example.com>', accountId: ACCOUNT });
    const second = await call('drafts:delete', { messageId: '<d2@example.org>', accountId: OTHER_ACCOUNT });

    expect(first).toMatchObject({ success: true });
    expect(second).toMatchObject({ success: true });
    expectNoSecrets(logs);
    expect(logs.containing("dbFile: 'unknown'")).toHaveLength(1);
    expect(logs.containing("dbFile: 'error'")).toHaveLength(1);
  });
});

describe('drafts:debug — the renderer passthrough', () => {
  // Breaks: whatever the renderer sends is logged verbatim (today ids and
  // account ids; tomorrow anything a caller adds, a subject included).
  it('logs only the allowlisted scalars of a listed event', async () => {
    const res = await call('drafts:debug', 'store.discardDraft', {
      messageId: '<SENTINEL-mid@example.com>', threadId: 'SENTINEL-thread', passedAccountId: ACCOUNT, resolvedAcct: ACCOUNT,
      snapshotFound: true, removedCount: 2, subject: SUBJECT,
    });

    expect(res).toEqual({ success: true });
    expectNoSecrets(logs);
    const [line] = logs.containing('renderer:store.discardDraft');
    expect(line).toContain('snapshotFound: true');
    expect(line).toContain('removedCount: 2');
    expect(line).toContain('has_messageId: true');
    expect(line).toContain('passedAccountId_is_resolvedAcct: true');
  });

  // Breaks: an event name the renderer made up (it can carry any text) is
  // written, with its payload.
  it('logs an unlisted event by a fixed name and nothing else', async () => {
    await call('drafts:debug', `SENTINEL ${SUBJECT}`, { subject: SUBJECT });

    expectNoSecrets(logs);
    expect(logs.containing('renderer:unlisted {}')).toHaveLength(1);
  });
});

describe('rendererDraftDebugFields', () => {
  // Breaks: the InlineReply dismiss event loses the facts the investigation
  // used (unified view, which account replied vs. which is active).
  it('keeps the InlineReply dismiss facts as booleans', () => {
    expect(rendererDraftDebugFields('InlineReply.handleDismiss', {
      messageId: 'm', draftMessageId: '', replyAccountId: 'a', threadId: undefined,
      isUnifiedView: true, viewAccountId: 'b', activeAccountId: 'a',
    })).toEqual({
      event: 'InlineReply.handleDismiss',
      fields: {
        isUnifiedView: true,
        has_messageId: true, has_draftMessageId: false, has_threadId: false,
        has_replyAccountId: true, has_viewAccountId: true, has_activeAccountId: true,
        replyAccountId_is_activeAccountId: true, viewAccountId_is_activeAccountId: false,
      },
    });
  });

  // Breaks: a wrongly typed field (a string where a flag or count belongs) is
  // written as it came.
  it('drops a flag or count of the wrong type, and a payload that is not an object', () => {
    expect(rendererDraftDebugFields('store.discardDraft', { snapshotFound: 'SENTINEL', removedCount: 'SENTINEL' }).fields)
      .toEqual({ has_messageId: false, has_threadId: false, has_passedAccountId: false, has_resolvedAcct: false });
    expect(rendererDraftDebugFields('store.discardDraft', { removedCount: Number.POSITIVE_INFINITY }).fields).not.toHaveProperty('removedCount');
    expect(rendererDraftDebugFields('store.discardDraft', 'SENTINEL').fields).toEqual({
      has_messageId: false, has_threadId: false, has_passedAccountId: false, has_resolvedAcct: false,
    });
  });

  // Breaks: an inherited property name passes as a listed event.
  it('treats a prototype key or a non-string event as unlisted', () => {
    expect(rendererDraftDebugFields('constructor', {})).toEqual({ event: 'unlisted', fields: {} });
    expect(rendererDraftDebugFields(42, {})).toEqual({ event: 'unlisted', fields: {} });
  });
});

// CASA 6.2.1. Changed deliberately: the draft handlers used to answer the
// caught error's message (a database path, an ImapFlow reply quoting the
// draft's subject). What breaks if this fails: that text reaches the composer
// again, a channel loses its sentence, or the failure leaves no (or two)
// lines in app.log.
describe('draft channels answer a failure with a fixed sentence', () => {
  const failure = () => Object.assign(new Error(`SQLITE_ERROR in ${dbPath('sarvinbox-1a2b.db')} for ${SUBJECT}`), { code: 'SQLITE_ERROR' });

  it.each([
    ['drafts:save', () => call('drafts:save', { subject: SUBJECT, to: TO, body: 'b', accountEmail: 'jane@example.com', accountId: ACCOUNT }), 'Could not save the draft.'],
    ['drafts:find-for-thread', () => call('drafts:find-for-thread', ['<m1@example.com>'], ACCOUNT), 'Could not open the saved draft.'],
    ['drafts:delete', () => call('drafts:delete', { threadId: 't-1', accountId: ACCOUNT }), 'Could not discard the draft.'],
  ] as const)('%s answers its own sentence and logs one line without the message', async (channel, run, sentence) => {
    vi.mocked(resolveNamedOrActiveAccountTarget).mockRejectedValue(failure());

    const res = await run();

    expect(res).toEqual({ success: false, error: sentence });
    expect(JSON.stringify(res)).not.toContain('SENTINEL');
    expectNoSecrets(logs);
    const failed = logs.containing(`[IPC] ${channel} failed`);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain("code: 'SQLITE_ERROR'");
  });

  // A refusal written for the user keeps its words: meeting data asked for
  // from anything but the main window's own frame.
  it('drafts:get-calendar-availability keeps the window-only refusal', async () => {
    const { CALENDAR_METADATA_WINDOW_ONLY_MESSAGE } = await import('../../../../electron/ipc/draft-handlers');
    expect(await call('drafts:get-calendar-availability', '<m1@example.com>', ACCOUNT)).toEqual({ success: false, error: CALENDAR_METADATA_WINDOW_ONLY_MESSAGE });
  });

  // drafts:get-folder and drafts:cleanup had no caller and are gone.
  it('no longer registers drafts:get-folder or drafts:cleanup', () => {
    expect(h.handlers.has('drafts:get-folder')).toBe(false);
    expect(h.handlers.has('drafts:cleanup')).toBe(false);
  });
});
