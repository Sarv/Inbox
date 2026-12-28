import { ACTION_NOT_PLACED_MESSAGE, SEND_MAYBE_SENT_MESSAGE } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails:
//   * the Outbox's Retry reports what did not happen. An id that names no send
//     was answered "Message sent." (a missing row read as "the drain sent
//     it"), and a retry of a send SMTP had already taken (only its Sent copy
//     owed) or one being sent right now put it back to 'pending', so the same
//     mail went out twice;
//   * a row action reaches the wrong account. Outbox and failed-action rows are
//     numbered per account database, so send 1 exists in every account. An
//     action that carried only the id was resolved in whichever account was
//     active — an Outbox tab loaded for one account then retried, previewed or
//     discarded ANOTHER account's row 1. Every row action names its account
//     (the lists hand it out with each row), resolved strictly; none named is
//     refused.

type Row = { id: number; status: string; lastError?: string | null; smtpAccepted?: boolean; createdAt?: number; payload?: Record<string, unknown> };

const h = vi.hoisted(() => {
  /** One account's outbox: its rows, failed IMAP operations and drain. */
  const account = () => ({
    rows: new Map<number, Row>(),
    /** IMAP operations; `status` 'pending' is one re-armed (retried) and not failed any more. */
    ops: new Map<number, {
      id: number; type: string; status?: 'failed' | 'pending'; folderPath?: string; uid?: number; messageId?: string;
      data?: Record<string, unknown> | null; lastError?: string; attemptedCommand?: string; serverResponse?: string;
    }>(),
    folders: [] as Array<{ id: string; name: string; path: string; specialUse?: string }>,
    emails: [] as Array<{ id: string; messageId: string; subject: string | null; fromName: string | null; fromAddress: string }>,
    drain: vi.fn(async () => ({ sent: 0, queued: 0, failed: 0 })),
    reset: vi.fn(),
    retryOp: vi.fn(async (_id: number) => true),
    /** Retry all of this account's failed actions; how many there were. */
    retryOps: vi.fn(async () => 0),
    /** The account's own queue discards: the emails go back to how the server has them. */
    discardOps: vi.fn(async (_id?: number): Promise<number> => 0),
    connected: true,
    /** False: this account has no SMTP client at all yet. */
    hasClient: true,
    /** False: this account's runtime is not open, so its outbox is not listed. */
    open: true,
    /** True: reading this account's outbox fails (a database closed under it). */
    unreadable: false,
  });
  return {
    handlers: new Map<string, (...a: unknown[]) => unknown>(),
    accounts: new Map<string, ReturnType<typeof account>>(),
    account,
    current: 'acct-1' as string | null,
  };
});

/** The storage facade of one account, over its in-memory rows — ONE object per account, as a database is. */
const storages = new WeakMap<object, unknown>();
const storageOf = (id: string) => {
  const a = h.accounts.get(id)!;
  const readable = () => { if (a.unreadable) throw new Error('database is closed'); };
  if (!storages.has(a)) storages.set(a, {
    getAllSends: async () => { readable(); return [...a.rows.values()].map((row) => ({ ...row })); },
    getPendingSendCounts: async () => {
      readable();
      const rows = [...a.rows.values()];
      return { pending: rows.filter((r) => r.status !== 'failed' && !r.smtpAccepted).length, failed: rows.filter((r) => r.status === 'failed').length };
    },
    deleteFailedSends: async () => {
      readable();
      const failed = [...a.rows.values()].filter((r) => r.status === 'failed');
      for (const r of failed) a.rows.delete(r.id);
      return failed.length;
    },
    resetPendingSend: async (rowId: number) => { a.reset(rowId); const row = a.rows.get(rowId); if (row) row.status = 'pending'; },
    deletePendingSend: async (rowId: number) => { a.rows.delete(rowId); },
    getFailedOperations: async () => { readable(); return [...a.ops.values()].filter((op) => op.status !== 'pending'); },
    getPendingOperationCounts: async () => {
      readable();
      const pending = [...a.ops.values()].filter((op) => op.status === 'pending').length;
      return { pending, failed: a.ops.size - pending };
    },
    getFolders: async () => a.folders,
    getRowIdentities: async ({ messageIds }: { messageIds: string[] }) => a.emails.filter((email) => messageIds.includes(email.messageId)),
    getEmailTitles: async (ids: string[]) => a.emails.filter((email) => ids.includes(email.id)),
  });
  return storages.get(a) as any;
};
/** Every open account's outbox, the active one first — as outbox-service lists them. */
const openOutboxes = () => {
  const ids = [h.current, ...[...h.accounts.keys()].filter((id) => id !== h.current)];
  return ids.filter((id): id is string => !!id && !!h.accounts.get(id)?.open).map((id) => ({ accountId: id, storage: storageOf(id) }));
};
const sendingConnected = (id: string | null) => {
  const a = id ? h.accounts.get(id) : undefined;
  return !!a && a.hasClient !== false && a.connected;
};
const queueOf = (id: string) => ({
  isInitialized: () => true,
  processQueue: () => h.accounts.get(id)!.drain(),
  // As the send queue's: not a send that is being transmitted.
  discard: async (rowId: number) => {
    const { rows } = h.accounts.get(id)!;
    return rows.get(rowId)?.status === 'executing' ? false : (rows.delete(rowId), true);
  },
});

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
}));
vi.mock('../../../../electron/services/outbox-service', () => ({
  drainOutbox: vi.fn(async () => ({ sent: 0, queued: 0, failed: 0 })),
  notifyOutboxChanged: vi.fn(),
  getOutboxQueue: () => queueOf(h.current!),
  getOutboxQueueForAccount: (id: string) => queueOf(id),
  openOutboxes: () => openOutboxes(),
  isSendingConnected: (id: string | null) => sendingConnected(id),
  // The account's own queue drains it (its sending connected first: outbox-service).
  retryOutboxOf: vi.fn(async ({ accountId }: { accountId: string }) => h.accounts.get(accountId)!.drain()),
  retryEveryOutbox: vi.fn(async () => {
    const total = { sent: 0, queued: 0, failed: 0 };
    for (const { accountId } of openOutboxes()) {
      const r = await h.accounts.get(accountId)!.drain();
      total.sent += r.sent; total.queued += r.queued; total.failed += r.failed;
    }
    return total;
  }),
}));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  listRegistryAccounts: () => [{ id: 'acct-1', email: 'one@example.test' }, { id: 'acct-2', email: 'two@example.test' }],
}));
vi.mock('../../../../electron/services/account-target', async () => {
  // As production refuses (1.5.3): typed, coded, fixed words — never the id.
  // A UserFacingError, as production's is: the handlers answer its sentence
  // only because of that (CASA 6.2.1), so a plain Error here would test a
  // refusal production never throws.
  const { UserFacingError } = await import('@sarvinbox/core');
  class AccountUnavailableError extends UserFacingError {
    constructor(message = 'This account is not available right now.') { super(message, { code: 'ACCOUNT_UNAVAILABLE' }); this.name = 'AccountUnavailableError'; }
  }
  const strict = (id: string) => {
    if (!h.accounts.has(id)) throw new AccountUnavailableError();
    return storageOf(id);
  };
  return {
    AccountUnavailableError,
    requireAccountStorage: vi.fn(async (id: string) => strict(id)),
    resolveNamedOrActiveAccountTarget: vi.fn(async (id: string) => ({
      storage: strict(id),
      syncEngine: h.accounts.get(id)!.retryOps === null ? null : { discardFailedOperations: (opId?: number) => h.accounts.get(id)!.discardOps(opId), retryFailedOperation: (opId: number) => h.accounts.get(id)!.retryOp(opId), retryFailedOperations: () => h.accounts.get(id)!.retryOps() },
      accountId: id,
    })),
  };
});
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => storageOf(h.current!),
  getStorage: () => (h.current && h.accounts.has(h.current) ? storageOf(h.current) : null),
  getSyncEngine: () => null,
  getSmtpClient: () => ({ isConnected: () => h.accounts.get(h.current!)!.connected }),
  getSmtpClientFor: (id: string) => (h.accounts.get(id)?.hasClient === false ? null : { isConnected: () => h.accounts.get(id)?.connected ?? false }),
  getCurrentAccountId: () => h.current,
}));

import { ACTION_NOT_ACCEPTED_MESSAGE, DISCARD_TOO_LATE_MESSAGE, failedActionText, registerQueueHandlers, RETRY_NOT_IN_OUTBOX_MESSAGE } from '../../../../electron/ipc/queue-handlers';
import { OUTBOX_ACCOUNT_REQUIRED_MESSAGE, OUTBOX_ACCOUNT_UNAVAILABLE_MESSAGE } from '../../../../electron/services/outbox-target';
import { FAILURE_MESSAGES } from '../../../../electron/utils/ipc-failure';

registerQueueHandlers();
const call = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!(null, ...args) as Promise<any>;
const retry = (id: number, accountId: string | null = 'acct-1') => call('outbox:retry', id, accountId);
const acct = (id: string) => h.accounts.get(id)!;

beforeEach(() => {
  h.accounts = new Map([['acct-1', h.account()], ['acct-2', h.account()]]);
  h.current = 'acct-1';
});

describe('outbox:retry', () => {
  // Breaks: THE regression — "not there afterwards" read as sent, for an id
  // that was never there. Refused, and nothing is reset or drained for it.
  it('refuses an id that names no send', async () => {
    expect(await retry(404)).toEqual({ success: false, notFound: true, error: RETRY_NOT_IN_OUTBOX_MESSAGE });
    expect(acct('acct-1').reset).not.toHaveBeenCalled();
    expect(acct('acct-1').drain).not.toHaveBeenCalled();
  });

  // The ordinary retry: re-armed, drained, gone afterwards → sent.
  it('reports a failed send that the drain then sent as sent', async () => {
    acct('acct-1').rows.set(1, { id: 1, status: 'failed', lastError: '451 later' });
    acct('acct-1').drain.mockImplementationOnce(async () => { acct('acct-1').rows.delete(1); return { sent: 1, queued: 0, failed: 0 }; });

    const res = await retry(1);

    expect(acct('acct-1').reset).toHaveBeenCalledWith(1);
    expect(res).toMatchObject({ success: true, data: { outcome: 'sent', connected: true, lastError: null } });
  });

  // Permanent: failed again, with the server's reason for the window.
  it('reports a send that failed again as failed, with its reason', async () => {
    acct('acct-1').rows.set(2, { id: 2, status: 'failed', lastError: '550 no such user' });
    acct('acct-1').drain.mockImplementationOnce(async () => { acct('acct-1').rows.get(2)!.status = 'failed'; return { sent: 0, queued: 0, failed: 1 }; });

    expect(await retry(2)).toMatchObject({ success: true, data: { outcome: 'failed', lastError: '550 no such user' } });
  });

  // Transient: offline, it is re-queued and will go when the connection returns.
  it('reports a re-armed send the drain could not reach as queued', async () => {
    acct('acct-1').connected = false;
    acct('acct-1').rows.set(3, { id: 3, status: 'failed' });

    expect(await retry(3)).toMatchObject({ success: true, data: { outcome: 'queued', connected: false } });
    expect(acct('acct-1').reset).toHaveBeenCalledWith(3);
  });

  // Breaks: a retry of a delivered send (SMTP took it; only the Sent copy is
  // owed) put it back to 'pending' and the drain SENT IT AGAIN.
  it('never re-arms a send SMTP already took', async () => {
    acct('acct-1').rows.set(4, { id: 4, status: 'append_pending', smtpAccepted: true });

    expect(await retry(4)).toMatchObject({ success: true, data: { outcome: 'sent' } });
    expect(acct('acct-1').reset).not.toHaveBeenCalled();
    expect(acct('acct-1').drain).not.toHaveBeenCalled();
    expect(acct('acct-1').rows.get(4)!.status).toBe('append_pending');
  });

  // Breaks: a retry while the drain is sending it puts the row back to
  // 'pending' mid-send, and the next drain sends it a second time.
  it('never re-arms a send that is being sent right now', async () => {
    acct('acct-1').rows.set(5, { id: 5, status: 'executing' });

    expect(await retry(5)).toMatchObject({ success: true, data: { outcome: 'queued' } });
    expect(acct('acct-1').reset).not.toHaveBeenCalled();
    expect(acct('acct-1').rows.get(5)!.status).toBe('executing');
  });

  // Breaks: the same for one the server has and has not confirmed yet.
  it('never re-arms a send that waits for the server\'s word', async () => {
    acct('acct-1').rows.set(5, { id: 5, status: 'handed_over' });
    expect(await retry(5)).toMatchObject({ success: true, data: { outcome: 'queued' } });
    expect(acct('acct-1').reset).not.toHaveBeenCalled();
  });

  // Breaks: the user cannot send it again at all, although only they can decide it.
  it('sends one that may have been sent again when the user asks for that one', async () => {
    acct('acct-1').rows.set(6, { id: 6, status: 'failed', lastError: SEND_MAYBE_SENT_MESSAGE });
    acct('acct-1').drain.mockImplementationOnce(async () => { acct('acct-1').rows.delete(6); return { sent: 1, queued: 0, failed: 0 }; });
    expect(await retry(6)).toMatchObject({ success: true, data: { outcome: 'sent' } });
    expect(acct('acct-1').reset).toHaveBeenCalledWith(6);
  });

  // Multi-account: a NON-active account's failed send is retried in, and
  // drained by, that account's own outbox — with its own connection state.
  it('retries the named account\'s row through that account\'s own queue', async () => {
    acct('acct-2').rows.set(1, { id: 1, status: 'failed' });
    acct('acct-2').connected = false;
    acct('acct-1').rows.set(1, { id: 1, status: 'failed' });

    expect(await retry(1, 'acct-2')).toMatchObject({ success: true, data: { outcome: 'queued', connected: false } });
    expect(acct('acct-2').reset).toHaveBeenCalledWith(1);
    expect(acct('acct-2').drain).toHaveBeenCalledTimes(1);
    expect(acct('acct-1').reset).not.toHaveBeenCalled();
    expect(acct('acct-1').drain).not.toHaveBeenCalled();
  });

  // An account whose SMTP was never connected reads as offline, not as a crash.
  it('reports a named account with no SMTP client yet as offline', async () => {
    acct('acct-2').rows.set(1, { id: 1, status: 'failed' });
    acct('acct-2').hasClient = false;

    expect(await retry(1, 'acct-2')).toMatchObject({ success: true, data: { outcome: 'queued', connected: false } });
  });
});

describe('what the Failed actions list is told', () => {
  const SERVER_TEXT = 'sentinel-server-text about INBOX/Private';

  // CASA 6.2.1. Breaks: the server's reply or the command we sent (which names
  // the folder and the message) reaches the window again.
  it('names the IMAP response code, never the reply or the command', async () => {
    acct('acct-1').ops.set(9, {
      id: 9, type: 'move', status: 'failed',
      lastError: `Command failed ${SERVER_TEXT}`,
      attemptedCommand: 'UID MOVE 42 "INBOX/Private"',
      serverResponse: `NO [TRYCREATE] ${SERVER_TEXT}`,
    });

    const [op] = (await call('opqueue:failed')).data;

    expect(op).toMatchObject({ id: 9, accountId: 'acct-1', lastError: 'The server did not accept this change (TRYCREATE).' });
    expect(op).not.toHaveProperty('attemptedCommand');
    expect(op).not.toHaveProperty('serverResponse');
    expect(JSON.stringify(op)).not.toContain('sentinel');
    expect(JSON.stringify(op)).not.toContain('Private');
  });

  // Breaks: a recognised failure (a dropped connection) loses its sentence and
  // code, or a reply with no response code invents one.
  it('words a recognised failure with its code, and an unknown one in fixed words', () => {
    expect(failedActionText({ lastError: 'Connection not available' })).toEqual({
      lastError: FAILURE_MESSAGES.NETWORK_UNREACHABLE, lastErrorCode: 'NETWORK_UNREACHABLE',
    });
    expect(failedActionText({ lastError: SERVER_TEXT, serverResponse: `NO ${SERVER_TEXT} [ALERT]` })).toEqual({ lastError: ACTION_NOT_ACCEPTED_MESSAGE });
    expect(failedActionText({ lastError: 'x', serverResponse: 'NO [not an atom] y' })).toEqual({ lastError: ACTION_NOT_ACCEPTED_MESSAGE });
    // The message was not found: the server refused nothing, and the Outbox says what happened.
    expect(failedActionText({ lastError: ACTION_NOT_PLACED_MESSAGE, serverResponse: null })).toEqual({ lastError: ACTION_NOT_PLACED_MESSAGE });
    expect(failedActionText({ lastError: null, serverResponse: null })).toEqual({ lastError: null });
  });
});

describe('which email a failed action is about', () => {
  const FOLDERS = [
    { id: 'f1', name: 'INBOX', path: 'INBOX' },
    { id: 'f2', name: 'Bin', path: 'INBOX.Bin', specialUse: '\\Trash' },
    { id: 'f3', name: 'Fairs', path: 'INBOX.Fairs' },
  ];
  const listed = async () => (await call('opqueue:failed')).data;

  // Breaks (LT-060): THE regression. The Outbox says "moveToTrash in INBOX ·
  // UID 4282 · 0 retries", and nobody can tell which email that is.
  it('names its subject, its sender and the folders as the app does', async () => {
    acct('acct-1').folders = FOLDERS;
    acct('acct-1').emails = [
      { id: 'e1', messageId: '<fair@x.example>', subject: 'Fair 3', fromName: 'Mia', fromAddress: 'mia@x.example' },
      { id: 'e2', messageId: '<bare@x.example>', subject: null, fromName: null, fromAddress: 'leo@x.example' },
    ];
    acct('acct-1').ops.set(1, { id: 1, type: 'move', folderPath: 'INBOX', uid: 12, data: { destPath: 'INBOX.Fairs', emailIdsByUid: { 12: 'e1' } } });
    // Only its Message-ID is on record, as other programs write it.
    acct('acct-1').ops.set(2, { id: 2, type: 'moveToTrash', folderPath: 'INBOX', uid: 13, messageId: '<bare@x.example>', data: { destPath: 'INBOX.Bin' } });
    expect(await listed()).toMatchObject([
      { id: 1, subject: 'Fair 3', sender: 'Mia', folderName: 'Inbox', destinationName: 'Fairs' },
      { id: 2, subject: '', sender: 'leo@x.example', folderName: 'Inbox', destinationName: 'Trash' },
    ]);
  });

  // Breaks: an action on an email that is gone from this computer, or in a
  // folder that is, empties the whole list or borrows another email's subject.
  it('lists an action whose email or folder is not here any more, without a subject', async () => {
    acct('acct-1').folders = FOLDERS;
    acct('acct-1').ops.set(1, { id: 1, type: 'setLabel', folderPath: 'Old', uid: 9, messageId: '', data: { label: 'Club' } });
    acct('acct-1').ops.set(2, { id: 2, type: 'markRead', folderPath: 'INBOX', uid: 9, data: null });
    const [labelled, read] = await listed();
    expect(labelled).toMatchObject({ folderName: 'Old', destinationName: 'Club' });
    expect(read).not.toHaveProperty('destinationName');
    for (const op of [labelled, read]) expect(op).not.toHaveProperty('subject');
  });
});

describe('every Outbox row action names its account', () => {
  // Breaks: the window is handed rows with no owner, so it cannot name one.
  it('hands out the account with every listed send and failed action', async () => {
    acct('acct-1').rows.set(1, { id: 1, status: 'failed' });
    acct('acct-1').ops.set(9, { id: 9, type: 'move' });

    const sends = await call('outbox:list');
    const ops = await call('opqueue:failed');

    expect(sends.data).toEqual([expect.objectContaining({ id: 1, accountId: 'acct-1' })]);
    expect(ops.data).toEqual([expect.objectContaining({ id: 9, accountId: 'acct-1' })]);
  });

  /** Both accounts hold row 1: a send that failed, and a failed IMAP action. */
  const bothHoldRowOne = () => {
    for (const id of ['acct-1', 'acct-2']) {
      acct(id).rows.set(1, { id: 1, status: 'failed' });
      acct(id).ops.set(1, { id: 1, type: 'move' });
    }
  };

  const ACTIONS: Array<[string, (accountId?: string | null) => unknown[]]> = [
    ['outbox:get', (a) => [1, a]],
    ['outbox:retry', (a) => [1, a]],
    ['outbox:delete', (a) => [1, a]],
    ['opqueue:retryOne', (a) => [1, a]],
    ['opqueue:delete', (a) => [1, a]],
  ];

  /** Nothing at all happened to either account's row 1. */
  const untouched = () => {
    for (const id of ['acct-1', 'acct-2']) {
      expect(acct(id).rows.get(1)).toEqual({ id: 1, status: 'failed' });
      expect(acct(id).ops.has(1)).toBe(true);
      expect(acct(id).reset).not.toHaveBeenCalled();
      expect(acct(id).drain).not.toHaveBeenCalled();
      expect(acct(id).retryOp).not.toHaveBeenCalled();
    }
  };

  // Breaks: THE regression — the Outbox tab was loaded for acct-1, the active
  // account became acct-2, and an action carrying only the id hit acct-2's
  // row 1. With no account named, nothing is touched in any account.
  it.each(ACTIONS)('%s with no account is refused and touches no row', async (channel, args) => {
    bothHoldRowOne();
    h.current = 'acct-2';

    for (const missing of [undefined, null, '']) {
      const res = await call(channel, ...args(missing));
      expect(res).toMatchObject({ success: false, error: OUTBOX_ACCOUNT_REQUIRED_MESSAGE });
    }
    untouched();
  });

  // Breaks: an account that is not configured is resolved to some account anyway.
  // Changed deliberately (1.5.3): the refusal is fixed words. It used to be
  // "Account <id> is not available", and the id spells its owner's address —
  // shown in the Outbox, and logged by every caller.
  it.each(ACTIONS)('%s for an account that is not configured is refused', async (channel, args) => {
    bothHoldRowOne();
    const res = await call(channel, ...args('acct-ghost'));
    expect(res).toMatchObject({ success: false, error: OUTBOX_ACCOUNT_UNAVAILABLE_MESSAGE });
    expect(JSON.stringify(res)).not.toContain('acct-ghost');
    untouched();
  });

  // After the switch, naming acct-1 reaches acct-1's row 1 — and only it.
  it('reaches the named account\'s row after the active account changed', async () => {
    bothHoldRowOne();
    h.current = 'acct-2';

    expect((await call('outbox:get', 1, 'acct-1')).success).toBe(true);
    await call('opqueue:retryOne', 1, 'acct-1');
    expect(acct('acct-1').retryOp).toHaveBeenCalledWith(1);
    await call('outbox:delete', 1, 'acct-1');
    await call('opqueue:delete', 1, 'acct-1');

    expect(acct('acct-1').rows.has(1)).toBe(false);
    expect(acct('acct-1').discardOps).toHaveBeenCalledWith(1);
    expect(acct('acct-2').rows.get(1)).toEqual({ id: 1, status: 'failed' });
    expect(acct('acct-2').discardOps).not.toHaveBeenCalled();
    expect(acct('acct-2').retryOp).not.toHaveBeenCalled();
  });

  // Changed on purpose (LT-026): the account's own queue discards the action, so
  // the email goes back to how the server has it. That it touches a failed action
  // only, never a pending one, and nothing twice, is tested where it is decided
  // (discarded-actions.test.ts). Breaks: a second click is reported as a success
  // that did something, or the row goes and the email stays as it was changed.
  it('opqueue:delete lets the account\'s queue discard it, and says how many that were', async () => {
    acct('acct-1').discardOps.mockResolvedValueOnce(1);
    expect(await call('opqueue:delete', 1, 'acct-1')).toEqual({ success: true, data: { deleted: 1 } });
    expect(await call('opqueue:delete', 1, 'acct-1')).toEqual({ success: true, data: { deleted: 0 } });
    expect(acct('acct-1').discardOps.mock.calls).toEqual([[1], [1]]);
  });

  // Breaks (transient): a database that fails mid-discard is answered with its
  // text (a path, SQL), or throws at the renderer, instead of a fixed sentence.
  it('opqueue:delete answers a storage failure with a fixed sentence, and a missing engine too', async () => {
    acct('acct-1').discardOps.mockRejectedValueOnce(new Error('SQLITE_BUSY SENTINEL /Users/someone/db'));
    expect(await call('opqueue:delete', 1, 'acct-1')).toEqual({ success: false, error: 'Could not discard this action.' });
    (acct('acct-1') as { retryOps: unknown }).retryOps = null; // its engine is not there yet
    expect(await call('opqueue:delete', 1, 'acct-1')).toEqual({ success: false, error: 'Sync engine not available' });
  });
});

// Breaks: THE regression (1.5.3 review). The Outbox read only the ACTIVE
// account's outbox: a reply sent as acct-2 while acct-1 was active — scheduled
// for 9:00, held, or failing — was invisible there and missing from the badge,
// and Retry all / Discard all never reached it.
describe('the Outbox covers every open account', () => {
  it('lists every open account\'s sends, the active one\'s first, each naming its account', async () => {
    acct('acct-1').rows.set(1, { id: 1, status: 'pending' });
    acct('acct-2').rows.set(1, { id: 1, status: 'failed', lastError: '550 no such user' });

    const res = await call('outbox:list');

    expect(res.data).toEqual([
      expect.objectContaining({ id: 1, accountId: 'acct-1', otherAccount: false, accountEmail: '' }),
      expect.objectContaining({ id: 1, accountId: 'acct-2', otherAccount: true, accountEmail: 'two@example.test', status: 'failed' }),
    ]);
  });

  // Only open outboxes: an account whose runtime is not open has no database
  // open to read, and listing does not open one.
  it('lists nothing of an account whose runtime is not open', async () => {
    acct('acct-1').rows.set(1, { id: 1, status: 'pending' });
    acct('acct-2').rows.set(1, { id: 1, status: 'pending' });
    acct('acct-2').open = false;

    expect((await call('outbox:list')).data).toEqual([expect.objectContaining({ accountId: 'acct-1' })]);
  });

  it('counts every open account\'s waiting and failed sends for the badge', async () => {
    acct('acct-1').rows.set(1, { id: 1, status: 'pending' });
    acct('acct-2').rows.set(1, { id: 1, status: 'pending' });
    acct('acct-2').rows.set(2, { id: 2, status: 'failed' });
    acct('acct-2').rows.set(3, { id: 3, status: 'append_pending', smtpAccepted: true });

    expect(await call('outbox:counts')).toEqual({ success: true, data: { pending: 2, failed: 1 } });
  });

  // Partial: one database closed under its account must not hide the others —
  // but the active account's own outbox failing is still the error it was.
  it('leaves out another account it cannot read, and still fails on the active one', async () => {
    acct('acct-1').rows.set(1, { id: 1, status: 'pending' });
    acct('acct-2').unreadable = true;
    expect((await call('outbox:list')).data).toEqual([expect.objectContaining({ accountId: 'acct-1' })]);
    expect(await call('outbox:counts')).toEqual({ success: true, data: { pending: 1, failed: 0 } });

    acct('acct-1').unreadable = true;
    // Changed deliberately (CASA 6.2.1): this used to return the error's message.
    expect(await call('outbox:list')).toEqual({ success: false, error: 'Could not load the Outbox.' });
    expect(await call('outbox:counts')).toEqual({ success: false, error: 'Could not count the messages in the Outbox.' });
  });

  it('Retry all re-arms and drains every open account\'s failed sends', async () => {
    acct('acct-1').rows.set(1, { id: 1, status: 'failed' });
    acct('acct-2').rows.set(1, { id: 1, status: 'failed' });
    acct('acct-2').rows.set(2, { id: 2, status: 'pending' });

    const res = await call('outbox:retryAll');

    expect(res).toMatchObject({ success: true, data: { retried: 2, connected: true } });
    expect(acct('acct-1').reset).toHaveBeenCalledWith(1);
    expect(acct('acct-2').reset).toHaveBeenCalledWith(1);
    expect(acct('acct-2').reset).not.toHaveBeenCalledWith(2);
    expect(acct('acct-1').drain).toHaveBeenCalledTimes(1);
    expect(acct('acct-2').drain).toHaveBeenCalledTimes(1);
  });

  // Breaks: Retry all, pressed for the mail that did not leave, sends people a second time
  // what they may already have.
  it('Retry all leaves what may have been sent alone, and says how many', async () => {
    acct('acct-1').rows.set(1, { id: 1, status: 'failed', lastError: '550 no such user' });
    acct('acct-1').rows.set(2, { id: 2, status: 'failed', lastError: SEND_MAYBE_SENT_MESSAGE });
    acct('acct-2').rows.set(1, { id: 1, status: 'failed', lastError: SEND_MAYBE_SENT_MESSAGE });
    acct('acct-2').connected = false; // nothing of it was re-armed, so that it cannot send matters to nobody
    expect((await call('outbox:retryAll')).data).toMatchObject({ retried: 1, maybeSent: 2, connected: true });
    expect(acct('acct-1').reset.mock.calls).toEqual([[1]]);
    expect(acct('acct-2').reset).not.toHaveBeenCalled();
    expect(acct('acct-2').rows.get(1)!.status).toBe('failed');
  });

  // Transient: an account it re-armed that still cannot send makes the batch
  // "offline"; one with nothing to retry does not.
  it('Retry all reports offline only when an account it re-armed cannot send', async () => {
    acct('acct-1').rows.set(1, { id: 1, status: 'failed' });
    acct('acct-2').connected = false;
    expect((await call('outbox:retryAll')).data).toMatchObject({ retried: 1, connected: true });

    acct('acct-2').rows.set(1, { id: 1, status: 'failed' });
    expect((await call('outbox:retryAll')).data).toMatchObject({ retried: 1, connected: false });
  });

  it('Discard all discards every open account\'s failed sends and keeps the rest', async () => {
    acct('acct-1').rows.set(1, { id: 1, status: 'failed' });
    acct('acct-2').rows.set(1, { id: 1, status: 'failed' });
    acct('acct-2').rows.set(2, { id: 2, status: 'pending' });

    expect(await call('outbox:discardAll')).toEqual({ success: true, data: { removed: 2 } });
    expect([...acct('acct-2').rows.keys()]).toEqual([2]);
    expect(acct('acct-1').rows.size).toBe(0);
  });
});

// Breaks: THE regression. An email of another account that was
// archived in All Inboxes, and that the server never took: the Outbox said "No
// failed actions", no number appeared beside it, and Retry all did not reach it.
describe('the failed actions cover every open account', () => {
  const failedIn = (id: string, opId: number, status?: 'pending') => acct(id).ops.set(opId, { id: opId, type: 'move', ...(status && { status }) });

  it('lists them, the active account\'s first, each naming its account', async () => {
    failedIn('acct-2', 1);
    failedIn('acct-1', 1);
    failedIn('acct-2', 2, 'pending'); // still on its way: not a failed one
    expect((await call('opqueue:failed')).data).toEqual([
      expect.objectContaining({ id: 1, accountId: 'acct-1', otherAccount: false, accountEmail: '' }),
      expect.objectContaining({ id: 1, accountId: 'acct-2', otherAccount: true, accountEmail: 'two@example.test' }),
    ]);
  });

  it('counts them beside the Outbox, but none that is still on its way', async () => {
    failedIn('acct-1', 1);
    failedIn('acct-2', 1);
    failedIn('acct-2', 2, 'pending');
    acct('acct-2').rows.set(1, { id: 1, status: 'failed' });
    expect(await call('outbox:counts')).toEqual({ success: true, data: { pending: 0, failed: 3 } });
  });

  // An account whose database cannot be read is left out; the active one's is an error, never "none".
  it('leaves out another account it cannot read, and fails on the active one', async () => {
    failedIn('acct-1', 1);
    acct('acct-2').unreadable = true;
    expect((await call('opqueue:failed')).data).toHaveLength(1);
    acct('acct-1').unreadable = true;
    expect(await call('opqueue:failed')).toEqual({ success: false, error: 'Could not load the actions that failed on the server.' });
  });

  it('"Retry all" reaches each account that has any, and tells the number', async () => {
    const { notifyOutboxChanged } = await import('../../../../electron/services/outbox-service');
    vi.mocked(notifyOutboxChanged).mockClear();
    failedIn('acct-2', 1);
    acct('acct-2').retryOps.mockResolvedValue(1);
    expect(await call('opqueue:retry')).toEqual({ success: true, data: { retried: 1 } });
    expect(acct('acct-1').retryOps).not.toHaveBeenCalled();
    expect(notifyOutboxChanged).toHaveBeenCalled();
  });

  // Breaks: one account's failure keeps the others from being retried, or is reported as done.
  it('"Retry all" tries every account and says when one could not be', async () => {
    failedIn('acct-1', 1);
    failedIn('acct-2', 1);
    acct('acct-1').retryOps.mockRejectedValue(new Error('SENTINEL'));
    expect(await call('opqueue:retry')).toEqual({ success: false, error: 'Could not retry the failed actions.' });
    expect(acct('acct-2').retryOps).toHaveBeenCalledOnce();
    (acct('acct-1') as { retryOps: unknown }).retryOps = null; // its engine is not there yet
    expect(await call('opqueue:retry')).toEqual({ success: false, error: 'Could not retry the failed actions.' });
  });

  // Breaks: "Discard all" leaves another account's failed ones, or one account
  // that cannot do it keeps the others from it or is reported as done.
  it('"Discard all" reaches each account that has any, and says when one could not', async () => {
    failedIn('acct-1', 1);
    failedIn('acct-2', 1);
    acct('acct-1').discardOps.mockResolvedValue(1);
    acct('acct-2').discardOps.mockResolvedValue(2);
    expect(await call('opqueue:discardAll')).toEqual({ success: true, data: { removed: 3 } });
    expect(acct('acct-2').discardOps).toHaveBeenCalledWith(undefined);
    acct('acct-1').discardOps.mockRejectedValue(new Error('SENTINEL'));
    expect(await call('opqueue:discardAll')).toEqual({ success: false, error: 'Could not discard the failed actions.' });
    expect(acct('acct-2').discardOps).toHaveBeenCalledTimes(2);
  });

  // Breaks: the number beside the Outbox stays for a minute after the last one is gone.
  it.each([['opqueue:retryOne'], ['opqueue:delete']])('%s tells the number', async (channel) => {
    const { notifyOutboxChanged } = await import('../../../../electron/services/outbox-service');
    vi.mocked(notifyOutboxChanged).mockClear();
    failedIn('acct-2', 1);
    expect(await call(channel, 1, 'acct-2')).toMatchObject({ success: true });
    expect(notifyOutboxChanged).toHaveBeenCalledOnce();
  });
});

describe('a message in the Outbox, as it is', () => {
  beforeEach(() => { h.accounts.clear(); h.accounts.set('acct-1', h.account()); h.current = 'acct-1'; });
  const rows = () => h.accounts.get('acct-1')!.rows;
  const list = async () => (await call('outbox:list')).data as Record<string, unknown>[];

  // Breaks (W20): THE regression. Discard while the message is being sent
  // answers that it will not go out, and it is delivered.
  it('is not discarded while it is being sent, and the window is told', async () => {
    rows().set(1, { id: 1, status: 'executing' });
    expect(await call('outbox:delete', 1, 'acct-1')).toEqual({ success: false, sending: true, error: DISCARD_TOO_LATE_MESSAGE });
    expect(rows().has(1)).toBe(true);
    rows().get(1)!.status = 'failed';
    expect(await call('outbox:delete', 1, 'acct-1')).toEqual({ success: true });
    expect(rows().has(1)).toBe(false);
  });

  // Breaks (W29): a message to people in Cc and Bcc only shows no recipient at
  // all; Retry gives a message a new time and moves it to the end.
  it('is listed with everybody on it, at the time it was sent', async () => {
    rows().set(1, { id: 1, status: 'pending', createdAt: 900, payload: { cc: ['c@x.example'], bcc: ['b@x.example'], queued: { at: 100 } } });
    rows().set(2, { id: 2, status: 'pending', createdAt: 200, payload: { to: ['a@x.example', 'd@x.example'] } });
    expect(await list()).toMatchObject([
      { id: 1, to: '', cc: 'c@x.example', bcc: 'b@x.example', createdAt: 100 },
      { id: 2, to: 'a@x.example, d@x.example', cc: '', bcc: '', createdAt: 200 },
    ]);
    expect((await call('outbox:get', 1, 'acct-1')).data).toMatchObject({ to: [], cc: ['c@x.example'], bcc: ['b@x.example'], createdAt: 100 });
  });

  // Breaks (W1): the message kept for one refused person looks unsent for
  // everybody, and the user writes to all of them again.
  it('names only those who did not get it', async () => {
    const payload = { to: ['a@x.example'], cc: ['c@x.example'], bcc: ['gone@x.example'], queued: { at: 1, onlyTo: ['gone@x.example'] } };
    rows().set(1, { id: 1, status: 'failed', payload });
    expect(await list()).toMatchObject([{ to: 'gone@x.example', cc: '', bcc: '' }]);
    expect((await call('outbox:get', 1, 'acct-1')).data).toMatchObject({ to: ['gone@x.example'], cc: [], bcc: [] });
  });
});
