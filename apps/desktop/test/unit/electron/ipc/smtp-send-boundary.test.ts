import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { getLogLevel, setLogLevel, setLogSink, SendQueue, UNSENDABLE_PART_MESSAGE, type SendHooks } from '@sarvinbox/core';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails (CASA 3.1.4, a compromised window):
//   * a send from the window whose body or attachment NAMES a file or a URL
//     (`{ path }`, `{ href }`, `raw`) is queued — and nodemailer, building it,
//     reads that file or fetches that URL and mails what it got. Every send
//     channel must refuse it before anything reaches the outbox;
//   * `smtp:commitSend` answers success for a send it never reached (an id in
//     no outbox, an account whose outbox is not open), so the window shows
//     "Sent" / "Message sent." for mail that did not go.
// Legitimate sends — html with inline images, the composer's base64 files —
// must still be queued exactly as before.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: unknown[]) => unknown>(),
  /** The active account, as main's runtime pointer has it. */
  current: 'acct-1' as string | null,
  /** Each account's outbox queue — the ACTIVE one is what getOutboxQueue() is bound to. */
  queues: new Map<string, any>(),
  /** Accounts the registry lists and that can be opened. */
  known: new Set<string>(['acct-1', 'acct-2']),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
  dialog: {},
  app: { getPath: () => '/tmp', getName: () => 'Sarv Inbox Test', isPackaged: false },
  safeStorage: {},
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => [],
  registryAccountEmail: () => 'me@example.org',
}));
vi.mock('../../../../electron/shared', () => ({
  getStorage: vi.fn(() => null),
  getStorageFor: vi.fn(),
  getSyncEngine: vi.fn(() => null),
  getSyncEngineFor: vi.fn(),
  getSmtpClient: vi.fn(() => null),
  getSmtpClientFor: vi.fn(() => null),
  setSmtpClient: vi.fn(),
  setSmtpClientFor: vi.fn(),
  getMainWindow: vi.fn(),
  getCurrentAccountId: vi.fn(() => h.current),
}));
// The strict account resolution, as account-target.ts answers it: exactly that
// account, or "not available" — never the active one in its place.
vi.mock('../../../../electron/services/account-target', async () => {
  // As production refuses (1.5.3): typed, coded, fixed words — never the id.
  // A UserFacingError, as production's is: the handlers answer its sentence
  // only because of that (CASA 6.2.1).
  const { UserFacingError } = await import('@sarvinbox/core');
  class AccountUnavailableError extends UserFacingError {
    constructor(message = 'This account is not available right now.') { super(message, { code: 'ACCOUNT_UNAVAILABLE' }); this.name = 'AccountUnavailableError'; }
  }
  return {
    AccountUnavailableError,
    requireAccountStorage: vi.fn(async (id: string) => {
      if (!h.known.has(id)) throw new AccountUnavailableError();
      return { account: id };
    }),
  };
});
vi.mock('../../../../electron/services/oauth-service', () => ({ getValidAccessToken: vi.fn(async () => 'tok') }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({ getPipelineUserName: vi.fn(() => 'Me') }));
vi.mock('../../../../electron/services/outbox-service', () => ({
  getOutboxQueue: vi.fn(() => h.queues.get(h.current ?? '__default__') ?? { isInitialized: () => false }),
  drainOutbox: vi.fn(async () => {}),
  getOutboxQueueForAccount: vi.fn((id: string) => h.queues.get(id) ?? { isInitialized: () => false }),
  drainOutboxForAccount: vi.fn(async () => {}),
  notifyOutboxChanged: vi.fn(),
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn(async () => {}) }));
vi.mock('../../../../electron/services/pgp-service', () => ({ sendTransformFor: vi.fn(), getPgpKeyring: () => ({ signingKeyFor: vi.fn(async () => ({})) }) }));
vi.mock('../../../../electron/ipc/follow-up-handlers', () => ({ recordFollowUpForSend: vi.fn() }));

import * as sample from '../../../../../../packages/core/src/test-support/file-signatures';
import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerSmtpHandlers, SEND_ACCOUNT_UNAVAILABLE_MESSAGE, SEND_FAILED_MESSAGE, SEND_NOT_CONFIRMED_MESSAGE, SEND_NOT_IN_OUTBOX_MESSAGE } from '../../../../electron/ipc/smtp-handlers';
import { NO_SENDING_ACCOUNT_MESSAGE, OUTBOX_ACCOUNT_REQUIRED_MESSAGE } from '../../../../electron/services/outbox-target';

const DIR = mkdtempSync(join(tmpdir(), 'smtp-send-boundary-'));
const SECRET_FILE = join(DIR, 'SENTINEL-hosts');
writeFileSync(SECRET_FILE, 'SENTINEL-file-content');
afterAll(() => rmSync(DIR, { recursive: true, force: true }));
const URL = 'http://127.0.0.1:9/SENTINEL-url';

const call = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!(null, ...args) as Promise<any>;

/** A recording queue: what reached the outbox, by entry point. */
function recordingQueue() {
  return {
    isInitialized: () => true,
    enqueueAndSend: vi.fn(async () => ({ status: 'success', messageId: '<m@x>' })),
    enqueueHeld: vi.fn(async () => ({ id: 41 })),
    scheduleSend: vi.fn(async () => ({ id: 42 })),
  };
}

/**
 * The ways the window sends mail, each with the message as its first argument.
 * (`smtp:send` is gone: nothing in the window called it; every send goes
 * through these two.)
 */
const SEND_CHANNELS: Array<[string, unknown[]]> = [
  ['smtp:sendWithUndo', [5000]],
  ['smtp:scheduleSend', [1_800_000_000]],
];

const mail = (over: Record<string, unknown>) => ({ to: ['bob@example.org'], subject: 'Hi', body: 'hello', ...over });

let logs: CapturedLogs;
beforeEach(() => {
  vi.clearAllMocks();
  h.handlers.clear();
  h.current = 'acct-1';
  h.known = new Set(['acct-1', 'acct-2']);
  h.queues = new Map<string, any>([['acct-1', recordingQueue()], ['acct-2', recordingQueue()]]);
  registerSmtpHandlers();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => { logs.stop(); });

describe('send channels refuse a part that names a file or a URL', () => {
  const unsendable: Array<[string, Record<string, unknown>]> = [
    ['an html body { path }', { htmlBody: { path: SECRET_FILE } }],
    ['a text body { href }', { body: { href: URL } }],
    ['an attachment with a path', { attachments: [{ filename: 'hosts.txt', path: SECRET_FILE, contentType: 'text/plain' }] }],
    ['an attachment with an href', { attachments: [{ filename: 'x.txt', href: URL }] }],
    ['an attachment with raw', { attachments: [{ raw: { path: SECRET_FILE } }] }],
    ['an attachment whose content is { path }', { attachments: [{ filename: 'hosts.txt', content: { path: SECRET_FILE } }] }],
    ['an attachment whose content is bytes, not the base64 the app sends', { attachments: [{ filename: 'a', content: new Uint8Array([1, 2]) }] }],
  ];

  // Breaks: THE regression — the part reaches the outbox, and the drain's
  // MailComposer reads the file (or fetches the URL) and mails it. Refused
  // before the outbox, with a plain error; the log names the field only.
  it.each(SEND_CHANNELS.flatMap(([channel, rest]) => unsendable.map(([label, parts]) => [channel, label, parts, rest] as const)))(
    '%s refuses %s, queueing nothing',
    async (channel, _label, parts, rest) => {
      const result = await call(channel, mail(parts), ...rest);

      expect(result).toEqual({ success: false, error: UNSENDABLE_PART_MESSAGE });
      for (const queue of [...h.queues.values()] as Array<ReturnType<typeof recordingQueue>>) {
        expect(queue.enqueueAndSend).not.toHaveBeenCalled();
        expect(queue.enqueueHeld).not.toHaveBeenCalled();
        expect(queue.scheduleSend).not.toHaveBeenCalled();
      }
      expect(logs.containing('Refused a send from the window')).toHaveLength(1);
      expect(logs.containing('SENTINEL')).toEqual([]);
    },
  );

  // Breaks: a malformed request (no message at all) throws out of a handler
  // instead of being answered.
  it.each(SEND_CHANNELS)('%s answers a request with no message', async (channel, rest) => {
    expect(await call(channel, undefined, ...rest)).toEqual({ success: false, error: UNSENDABLE_PART_MESSAGE });
  });

  // Breaks: the guard blocks what the composer really sends — html with an
  // inline image (a cid reference and a pasted data: URI), files as base64
  // strings carrying the composer's own size/type fields, a forward's files,
  // another account's send.
  it.each(SEND_CHANNELS)('%s still queues html with inline images and the composer\'s files', async (channel, rest) => {
    const legit = mail({
      htmlBody: '<p>see</p><img src="cid:logo@x"><img src="data:image/png;base64,iVBORw0KGgo=">',
      attachments: [
        // Real file starts: main also checks each file's bytes against its name (CASA 5.2.1).
        { filename: 'logo.png', content: sample.png().toString('base64'), contentType: 'image/png', encoding: 'base64', size: sample.png().length },
        { filename: 'forwarded.pdf', content: sample.pdf().toString('base64'), contentType: 'application/octet-stream', encoding: 'base64', size: sample.pdf().length, type: 'attachment' },
      ],
      accountId: 'acct-2',
    });

    const result = await call(channel, legit, ...rest);

    expect(result.success).toBe(true);
    expect(result.accountId).toBe('acct-2');
    const other = h.queues.get('acct-2') as ReturnType<typeof recordingQueue>;
    const queued = [...other.enqueueAndSend.mock.calls, ...other.enqueueHeld.mock.calls, ...other.scheduleSend.mock.calls] as unknown[][];
    expect(queued).toHaveLength(1);
    expect(queued[0][0]).toBe(legit);
  });
});

const PAYLOAD = { to: ['bob@example.org'], subject: 'Hi', body: 'hello' };

/** A real SendQueue over an in-memory outbox; `send` is what SMTP answers. */
function realQueue(send: (payload: unknown, hooks: SendHooks) => Promise<unknown>, connected = true) {
  const rows = new Map<number, any>();
  let seq = 0;
  const storage = {
    async savePendingSend(payload: unknown, nextRetryAt?: number) { const id = ++seq; rows.set(id, { id, payload, status: 'pending', retryCount: 0, nextRetryAt: nextRetryAt ?? null }); return id; },
    async clearSendHold(id: number) { const r = rows.get(id); if (r?.status === 'pending') r.nextRetryAt = null; },
    async scheduleSend(payload: unknown, sendAt: number) { const id = ++seq; rows.set(id, { id, payload, status: 'pending', retryCount: 0, nextRetryAt: sendAt, scheduledAt: sendAt }); return id; },
    // Mirror the real SQL guards: only a send still WAITING can be cancelled or moved.
    async cancelHeldSend(id: number) { const r = rows.get(id); if (r?.status === 'pending' && r.nextRetryAt > Math.floor(Date.now() / 1000)) { rows.delete(id); return true; } return false; },
    async rescheduleSend(id: number, sendAt: number) { const r = rows.get(id); if (r?.status === 'pending' && r.nextRetryAt > Math.floor(Date.now() / 1000)) { r.nextRetryAt = sendAt; return true; } return false; },
    async getAllSends() { return [...rows.values()].map((r) => ({ ...r })); },
    async getAppendPendingSends() { return []; },
    async getDueSends(now: number) { return [...rows.values()].filter((r) => r.status === 'pending' && (r.nextRetryAt == null || r.nextRetryAt <= now)); },
    async updatePendingSendStatus(id: number, status: string) { rows.get(id).status = status; },
    async deletePendingSend(id: number) { rows.delete(id); },
    async markPendingSendFailed(id: number, lastError: string) { Object.assign(rows.get(id), { status: 'failed', lastError }); },
    async updatePendingSendAttempt(id: number, retryCount: number, lastError: string, nextRetryAt: number) { Object.assign(rows.get(id), { status: 'pending', retryCount, lastError, nextRetryAt }); },
  };
  const queue = new SendQueue();
  queue.initialize({ storage: storage as any, sendFn: send as any, isConnected: () => connected });
  return { queue, rows };
}

describe('smtp:commitSend says what became of the send', () => {
  // Breaks: an undo-window commit of a send that went out is not reported as sent.
  it('reports a send it released and SMTP took as sent', async () => {
    const { queue } = realQueue(async () => ({ success: true, messageId: '<m@x>' }));
    const { id } = await queue.enqueueHeld(PAYLOAD as any, 60_000);
    h.queues.set('acct-1', queue);
    expect(await call('smtp:commitSend', id, 'acct-1')).toEqual({ success: true, outcome: 'sent' });
  });

  // Breaks (W1): the window shows "Sent" and nobody hears that one of the
  // recipients was refused. The addresses are the user's own, not the reply's.
  it('names the recipients the server refused', async () => {
    const { queue, rows } = realQueue(async () => ({ success: true, messageId: '<m@x>', refused: ['bob@example.org'] }));
    const { id } = await queue.enqueueHeld({ ...PAYLOAD, to: ['amy@example.org', 'bob@example.org'] } as any, 60_000);
    h.queues.set('acct-1', queue);
    expect(await call('smtp:commitSend', id, 'acct-1')).toEqual({ success: true, outcome: 'sent', refused: ['bob@example.org'] });
    expect([...rows.values()]).toMatchObject([{ status: 'failed', payload: { queued: { onlyTo: ['bob@example.org'] } } }]);
  });

  // Transient: offline, it is in the outbox and will go — success, not "sent".
  it('reports an offline commit as queued', async () => {
    const { queue } = realQueue(async () => ({ success: true }), false);
    const { id } = await queue.enqueueHeld(PAYLOAD as any, 60_000);
    h.queues.set('acct-1', queue);
    expect(await call('smtp:commitSend', id, 'acct-1')).toEqual({ success: true, outcome: 'queued' });
  });

  // Permanent: refused for good — not a success, with the stored reason.
  it('reports a send refused for good as failed', async () => {
    const { queue } = realQueue(async () => ({ success: false, error: '550 rejected', transient: false }));
    const { id } = await queue.enqueueHeld(PAYLOAD as any, 60_000);
    h.queues.set('acct-1', queue);
    // Changed deliberately (CASA 6.2.1): this used to return the error's message
    // (the server's reply, which can quote the refused recipient).
    expect(await call('smtp:commitSend', id, 'acct-1')).toEqual({ success: false, outcome: 'failed', failed: 1, error: SEND_FAILED_MESSAGE });
  });

  // Breaks: "could not be sent" for a message the server has: the user writes it again, and
  // the other side has both.
  it('does not call a send failed that the server got and never confirmed', async () => {
    const { queue, rows } = realQueue(async (_payload, hooks) => {
      hooks.onHandedOver!();
      return { success: false, maybeSent: true, transient: false, error: 'ECONNRESET SENTINEL' };
    });
    const { id } = await queue.enqueueHeld(PAYLOAD as any, 60_000);
    h.queues.set('acct-1', queue);
    expect(await call('smtp:commitSend', id, 'acct-1')).toEqual({ success: false, outcome: 'failed', failed: 1, error: SEND_NOT_CONFIRMED_MESSAGE });
    expect(SEND_NOT_CONFIRMED_MESSAGE).toMatch(/may already have been sent/);
    expect([...rows.values()]).toMatchObject([{ status: 'failed' }]);
  });

  // A failure with no stored reason still reads as a failure, with a reason.
  it('gives a failed send a reason even when none was stored', async () => {
    const { queue } = realQueue(async () => ({ success: true }));
    vi.spyOn(queue, 'commitHeld').mockResolvedValueOnce({ outcome: 'failed', sent: 0, queued: 0, failed: 1 });
    h.queues.set('acct-1', queue);
    // Changed deliberately (CASA 6.2.1): one fixed sentence for every failed
    // send, stored reason or not (it used to fall back to this only without one).
    expect(await call('smtp:commitSend', 3, 'acct-1')).toEqual({ success: false, outcome: 'failed', failed: 1, error: SEND_FAILED_MESSAGE });
  });

  // Breaks: THE regression — an id that names no send was answered
  // `{ success: true }`, and the window showed "Sent".
  // Breaks (W8): the window cannot say which message was just sent, so a reply
  // to it answers nothing.
  it('says at once what the message is called', async () => {
    const { queue } = realQueue(async () => ({ success: true }));
    h.queues.set('acct-1', queue);
    const answer = await call('smtp:sendWithUndo', mail({}), 60_000);
    expect(answer).toMatchObject({ success: true, accountId: 'acct-1', messageId: expect.stringMatching(/^<[^<>@]+@[^<>@]+>$/) });
    const { newOutboxMessageId } = await import('../../../../electron/ipc/smtp-handlers');
    expect(newOutboxMessageId(mail({ from: 'Amy <amy@alias.example>' }) as any)).toMatch(/@alias\.example>$/);
    expect(newOutboxMessageId(mail({}) as any)).toMatch(/@example\.org>$/); // the account's own address
  });

  it('refuses an id that is in no outbox', async () => {
    const send = vi.fn(async () => ({ success: true }));
    h.queues.set('acct-1', realQueue(send).queue);
    expect(await call('smtp:commitSend', 999, 'acct-1')).toEqual({ success: false, notFound: true, error: SEND_NOT_IN_OUTBOX_MESSAGE });
    expect(send).not.toHaveBeenCalled();
  });

  // Breaks: THE regression, multi-account — a named account whose outbox is
  // not open threw "SendQueue not initialized", which was answered
  // `{ success: true, deferred: true }`: "it will go out", for nothing.
  it.each([
    ['not configured', 'acct-ghost'],
    ['configured, but its outbox is not wired', 'acct-2'],
  ])('refuses a send for an account that is %s', async (_label, accountId) => {
    h.queues.set('acct-2', new SendQueue());
    expect(await call('smtp:commitSend', 7, accountId)).toEqual({ success: false, unavailable: true, error: SEND_ACCOUNT_UNAVAILABLE_MESSAGE });
  });

  // Partial: the release failed but the send is in the outbox; its hold runs
  // out on its own and the next drain sends it.
  it('reports a release that failed as deferred, still a success', async () => {
    const { queue } = realQueue(async () => ({ success: true }));
    const { id } = await queue.enqueueHeld(PAYLOAD as any, 60_000);
    vi.spyOn(queue as any, 'processQueue').mockRejectedValueOnce(new Error('SQLITE_BUSY'));
    h.queues.set('acct-1', queue);
    expect(await call('smtp:commitSend', id, 'acct-1')).toEqual({ success: true, outcome: 'deferred', deferred: true });
  });

  // Breaks: an unreadable outbox is answered with a guess ("deferred").
  it('answers an unreadable outbox with an error, not a guess', async () => {
    const { queue } = realQueue(async () => ({ success: true }));
    vi.spyOn(queue as any, 'commitHeld').mockRejectedValueOnce(new Error('database disk image is malformed'));
    h.queues.set('acct-1', queue);
    const result = await call('smtp:commitSend', 1, 'acct-1');
    expect(result.success).toBe(false);
    expect(result.deferred).toBeUndefined();
  });
});

describe('a held or scheduled send is named by its account, end to end', () => {
  // Breaks: the window cannot name the outbox its row is in — it is told only
  // the row id, a number that exists in every account's outbox.
  it.each(SEND_CHANNELS)('%s says whose outbox holds the row', async (channel, rest) => {
    expect(await call(channel, mail({}), ...rest)).toMatchObject({ success: true, accountId: 'acct-1' });
    expect(await call(channel, mail({ accountId: 'acct-2' }), ...rest)).toMatchObject({ success: true, accountId: 'acct-2' });
    // Naming the active account is the same outbox as naming none.
    expect(await call(channel, mail({ accountId: 'acct-1' }), ...rest)).toMatchObject({ success: true, accountId: 'acct-1' });
  });

  // Breaks: before any account is active (the start-up slot) a send was
  // persisted into an outbox the window could never name again — no Undo, no
  // Send now. Refused instead, nothing written; the composer keeps the draft.
  it.each(SEND_CHANNELS)('%s refuses to persist a send with no account to own it', async (channel, rest) => {
    h.current = null;
    expect(await call(channel, mail({}), ...rest)).toEqual({ success: false, error: NO_SENDING_ACCOUNT_MESSAGE });
    for (const queue of [...h.queues.values()] as Array<ReturnType<typeof recordingQueue>>) {
      expect(queue.enqueueAndSend).not.toHaveBeenCalled();
      expect(queue.enqueueHeld).not.toHaveBeenCalled();
      expect(queue.scheduleSend).not.toHaveBeenCalled();
    }
  });

  // Breaks: a send-as account that is not configured is persisted somewhere
  // anyway (or its queue slot is created on demand). Strict: refused.
  // Changed deliberately (1.5.3): with fixed words, not the account's id —
  // the id spells its owner's address (see the log-privacy block below).
  it.each(SEND_CHANNELS)('%s refuses a send-as account that is not configured', async (channel, rest) => {
    const result = await call(channel, mail({ accountId: 'acct-ghost' }), ...rest);
    // Changed deliberately (CASA 6.2.1): the refusal now carries its stable code too.
    expect(result).toEqual({ success: false, error: SEND_ACCOUNT_UNAVAILABLE_MESSAGE, code: 'ACCOUNT_UNAVAILABLE' });
  });

  /** acct-1 holds send 1 (the undo window); acct-2 has its OWN send 1, scheduled for tomorrow. */
  async function twoOutboxesWithRowOne() {
    const sentBy = { a: vi.fn(async () => ({ success: true })), b: vi.fn(async () => ({ success: true })) };
    const a = realQueue(sentBy.a);
    const b = realQueue(sentBy.b);
    await a.queue.enqueueHeld(PAYLOAD as any, 60_000);
    const tomorrow = Math.floor(Date.now() / 1000) + 86_400;
    await b.queue.scheduleSend(PAYLOAD as any, tomorrow);
    h.queues.set('acct-1', a.queue);
    h.queues.set('acct-2', b.queue);
    return { a, b, sentBy, tomorrow };
  }

  // Breaks: THE regression. The user sends from acct-1 and switches to acct-2
  // within the undo window; the commit carried no account and was resolved in
  // the ACTIVE account — releasing acct-2's send 1, a mail scheduled for
  // tomorrow, today. A row action with no account is refused and touches nothing.
  it.each([
    ['smtp:commitSend', [1]],
    ['smtp:cancelSend', [1]],
    ['smtp:rescheduleSend', [1, 1_900_000_000]],
  ] as const)('%s with no account touches no outbox', async (channel, args) => {
    const { a, b, sentBy, tomorrow } = await twoOutboxesWithRowOne();
    h.current = 'acct-2';

    const result = await call(channel, ...args);

    expect(result.success).toBe(false);
    expect(result.error).toBe(OUTBOX_ACCOUNT_REQUIRED_MESSAGE);
    expect(sentBy.a).not.toHaveBeenCalled();
    expect(sentBy.b).not.toHaveBeenCalled();
    expect(a.rows.get(1)).toMatchObject({ status: 'pending' });
    expect(a.rows.get(1)!.nextRetryAt).not.toBeNull();
    // The time it was scheduled for, not the clock read again: a second may tick over in between.
    expect(b.rows.get(1)).toMatchObject({ status: 'pending', nextRetryAt: tomorrow });
  });

  // The same switch, with the account named: the commit reaches acct-1's row
  // and acct-2's scheduled send is untouched.
  it('releases the named account\'s row after a switch, not the active account\'s', async () => {
    const { a, b, sentBy } = await twoOutboxesWithRowOne();
    h.current = 'acct-2';

    expect(await call('smtp:commitSend', 1, 'acct-1')).toEqual({ success: true, outcome: 'sent' });
    expect(sentBy.a).toHaveBeenCalledTimes(1);
    expect(a.rows.has(1)).toBe(false);
    expect(sentBy.b).not.toHaveBeenCalled();
    expect(b.rows.get(1)).toMatchObject({ status: 'pending' });
  });

  // Same for Undo: the named account's held send is cancelled, the other kept.
  it('cancels the named account\'s row after a switch, not the active account\'s', async () => {
    const { a, b } = await twoOutboxesWithRowOne();
    h.current = 'acct-2';

    expect(await call('smtp:cancelSend', 1, 'acct-1')).toEqual({ success: true, cancelled: true });
    expect(a.rows.has(1)).toBe(false);
    expect(b.rows.has(1)).toBe(true);
  });

  // And for "pick a new time": the named account's scheduled send moves.
  it('moves the named account\'s scheduled row, not the active account\'s', async () => {
    const { a, b } = await twoOutboxesWithRowOne();
    const heldUntil = a.rows.get(1)!.nextRetryAt;
    h.current = 'acct-1';

    expect(await call('smtp:rescheduleSend', 1, 1_900_000_000, 'acct-2')).toEqual({ success: true, moved: true });
    expect(b.rows.get(1)!.nextRetryAt).toBe(1_900_000_000);
    expect(a.rows.get(1)!.nextRetryAt).toBe(heldUntil);
  });

  // Breaks: an unknown account is resolved to some outbox anyway.
  it('refuses cancel and reschedule for an account that is not configured', async () => {
    await twoOutboxesWithRowOne();
    // Changed deliberately (CASA 6.2.1): the refusal now carries its stable code too.
    expect(await call('smtp:cancelSend', 1, 'acct-ghost')).toEqual({ success: false, cancelled: false, error: SEND_ACCOUNT_UNAVAILABLE_MESSAGE, code: 'ACCOUNT_UNAVAILABLE' });
    expect(await call('smtp:rescheduleSend', 1, 1_900_000_000, 'acct-ghost')).toEqual({ success: false, moved: false, error: SEND_ACCOUNT_UNAVAILABLE_MESSAGE, code: 'ACCOUNT_UNAVAILABLE' });
  });
});

// Breaks (log privacy): an account id spells its owner's address
// (`acct-<local part>-<domain>--<host>`). A send for an account that could not
// be opened answered "Account <id> is not available" — shown in the composer
// and the Outbox — and every caller logged that error whole. The answer is
// fixed words now, and a log line names the account by its label only.
describe('an account that cannot be opened is never named by its id', () => {
  const OWNER = 'acct-sentinelowner-example-org--imap-example-org';

  it.each([
    ['smtp:sendWithUndo', () => call('smtp:sendWithUndo', mail({ accountId: OWNER }), 5000)],
    ['smtp:scheduleSend', () => call('smtp:scheduleSend', mail({ accountId: OWNER }), 1_800_000_000)],
    ['smtp:commitSend', () => call('smtp:commitSend', 1, OWNER)],
    ['smtp:cancelSend', () => call('smtp:cancelSend', 1, OWNER)],
    ['smtp:rescheduleSend', () => call('smtp:rescheduleSend', 1, 1_900_000_000, OWNER)],
  ])('%s answers and logs without the id', async (_channel, run) => {
    const result = await run();

    expect(result).toMatchObject({ success: false, error: SEND_ACCOUNT_UNAVAILABLE_MESSAGE });
    expect(JSON.stringify(result)).not.toContain('sentinelowner');
    expect(logs.containing('sentinelowner')).toEqual([]);
    // Still attributable: the account's label is in the log.
    expect(logs.lines.some((line) => line.includes('acct#'))).toBe(true);
  });
});

// CASA 6.2.1. Changed deliberately: these handlers used to answer
// `(error as Error).message`. A failed outbox write names the database (and so
// the OS user) or quotes SQL. What breaks if this fails: that text reaches the
// composer or the Outbox again, a channel loses its sentence, or the failure
// leaves no (or two) lines in app.log.
describe('the send channels answer a failure with a fixed sentence', () => {
  const SENTINEL = 'SQLITE_ERROR: disk I/O error in /Users/sentinel-user/Library/sarvinbox-1.db';
  const broken = async () => { throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_IOERR' }); };
  const queueOf = (id: string) => h.queues.get(id) as ReturnType<typeof recordingQueue> & Record<string, unknown>;

  it.each([
    ['smtp:sendWithUndo', () => { queueOf('acct-1').enqueueHeld.mockImplementationOnce(broken); }, () => call('smtp:sendWithUndo', mail({}), 5000), { error: 'Could not send the message.' }],
    ['smtp:scheduleSend', () => { queueOf('acct-1').scheduleSend.mockImplementationOnce(broken); }, () => call('smtp:scheduleSend', mail({}), 1_800_000_000), { error: 'Could not schedule the message.' }],
    ['smtp:rescheduleSend', () => { queueOf('acct-1').rescheduleSend = broken; }, () => call('smtp:rescheduleSend', 1, 1_900_000_000, 'acct-1'), { error: 'Could not change when the message is sent.', moved: false }],
    ['smtp:cancelSend', () => { queueOf('acct-1').cancelHeld = broken; }, () => call('smtp:cancelSend', 1, 'acct-1'), { error: 'Could not cancel sending the message.', cancelled: false }],
  ] as const)('%s answers its own sentence and logs one line without the message', async (channel, arrange, run, expected) => {
    arrange();

    const result = await run();

    expect(result).toEqual({ success: false, ...expected });
    expect(JSON.stringify(result)).not.toContain('sentinel');
    expect(logs.containing('sentinel')).toEqual([]);
    const failed = logs.containing(`[IPC] ${channel} failed`);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain("code: 'SQLITE_IOERR'");
  });

  // A row action that names no account is refused with the Outbox's sentence.
  it('refuses a cancel that names no account with the Outbox sentence', async () => {
    const { OUTBOX_ACCOUNT_REQUIRED_MESSAGE } = await import('../../../../electron/services/outbox-target');
    expect(await call('smtp:cancelSend', 1)).toEqual({ success: false, cancelled: false, error: OUTBOX_ACCOUNT_REQUIRED_MESSAGE });
  });

  // smtp:send and smtp:isConnected had no caller and are gone.
  it('no longer registers smtp:send or smtp:isConnected', () => {
    expect(h.handlers.has('smtp:send')).toBe(false);
    expect(h.handlers.has('smtp:isConnected')).toBe(false);
  });
});
