import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The unsubscribe IPC boundary.
 *
 * What breaks if this suite goes red is not a button — it is the rule that
 * makes the button safe. The renderer sends a message id and a ROUTE; the main
 * process resolves that route against the message's OWN stored headers. Let a
 * URL cross this boundary, or let a route resolve against a header that never
 * declared it, and a click inside a crafted email becomes an unauthenticated
 * POST from the reader's network to an address the attacker chose.
 *
 * Also pinned: the multi-account read (an All-Inboxes message must be read from
 * ITS account's database), that every failure path answers rather than
 * throwing — this handler is driven by a user action with a dialog in front of
 * it — and that the sender's page opens only through the external-link gate,
 * which names the sender's host in a warning first (CASA 5.1.2).
 */

const ONE_CLICK_HEADER = '<https://brand.example/u/abc>, <mailto:leave@brand.example>';
const ONE_CLICK_BODY = 'List-Unsubscribe=One-Click';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: any[]) => any>(),
  emails: new Map<string, Record<string, unknown>>(),
  otherEmails: new Map<string, Record<string, unknown>>(),
  thirdEmails: new Map<string, Record<string, unknown>>(),
  // The external-link gate. Its own rules are tested in external-link-gate.test.ts.
  openExternal: vi.fn(async (_url: string, _parent: unknown): Promise<string> => 'opened'),
  window: { id: 'main-window' },
  sender: { id: 'renderer' },
  // The result type is spelled out so a test can hand back a failure with a
  // null status (a request that never got an answer) without widening it.
  postOneClick: vi.fn(
    async (_url: string, _body: string): Promise<{ ok: boolean; status: number | null; error?: string }> =>
      ({ ok: true, status: 200 }),
  ),
  enqueueAndSend: vi.fn(async (_options: Record<string, unknown>) => ({ status: 'success' })),
  otherEnqueueAndSend: vi.fn(async (_options: Record<string, unknown>) => ({ status: 'success' })),
  notified: 0,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => h.handlers.set(name, fn) },
}));
vi.mock('../../../../electron/services/external-link-gate', () => ({
  openExternalUrl: (url: string, parent: unknown) => h.openExternal(url, parent),
  windowOfSender: (event: { sender?: unknown } | null) => (event?.sender === h.sender ? h.window : null),
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => ({ getEmail: async (id: string) => h.emails.get(id) ?? null }),
  getStorageFor: (id: string) =>
    id === 'acct-2' ? { getEmail: async (emailId: string) => h.otherEmails.get(emailId) ?? null } : null,
  getSyncEngine: () => null,
  getSyncEngineFor: () => null,
  getAllAccountRuntimes: () => new Map(),
  getCurrentAccountId: () => 'acct-1',
}));
// The REAL account-target resolution (strict: a named account is that account
// or an error) over a registry that lists acct-1, acct-2, acct-3 and acct-held:
// acct-3 configured but with no runtime open until asked for, acct-held
// configured but not openable (held for maintenance).
vi.mock('../../../../electron/services/accounts-registry', () => ({
  isRegisteredAccountId: (id: string) => ['acct-1', 'acct-2', 'acct-3', 'acct-held'].includes(id),
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({
  ensureAccountRuntime: vi.fn(async (id: string) =>
    id === 'acct-3' ? { storage: { getEmail: async (emailId: string) => h.thirdEmails.get(emailId) ?? null }, syncEngine: null } : null),
}));
vi.mock('../../../../electron/services/outbox-service', () => ({
  getOutboxQueue: () => ({ enqueueAndSend: h.enqueueAndSend }),
  getOutboxQueueForAccount: () => ({ enqueueAndSend: h.otherEnqueueAndSend }),
  notifyOutboxChanged: () => { h.notified += 1; },
}));
vi.mock('../../../../electron/services/unsubscribe-service', () => ({
  postOneClick: (url: string, body: string) => h.postOneClick(url, body),
}));

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerUnsubscribeHandlers } from '../../../../electron/ipc/unsubscribe-handlers';
import { ACCOUNT_UNAVAILABLE_MESSAGE } from '../../../../electron/services/account-target';

registerUnsubscribeHandlers();
const run = (emailId: string, route: string, accountId?: string) =>
  h.handlers.get('unsubscribe:run')!({ sender: h.sender }, emailId, route, accountId);

beforeEach(() => {
  h.emails.clear();
  h.otherEmails.clear();
  h.thirdEmails.clear();
  h.notified = 0;
  vi.clearAllMocks();
  h.openExternal.mockResolvedValue('opened');
  h.postOneClick.mockResolvedValue({ ok: true, status: 200 });
  h.emails.set('bulk-1', {
    id: 'bulk-1',
    listUnsubscribe: ONE_CLICK_HEADER,
    listUnsubscribePost: ONE_CLICK_BODY,
  });
});

describe('unsubscribe:run', () => {
  it('posts the one-click request to the address the sender published', async () => {
    expect(await run('bulk-1', 'one-click')).toEqual({ success: true, route: 'one-click' });
    expect(h.postOneClick).toHaveBeenCalledWith('https://brand.example/u/abc', ONE_CLICK_BODY);
    expect(h.openExternal).not.toHaveBeenCalled();
  });

  // THE regression. A message with no List-Unsubscribe-Post offers a PAGE, and
  // posting to it anyway is a write the sender never agreed to receive. The
  // route is refused, never quietly downgraded to the page.
  it('refuses one-click on a message that never declared it', async () => {
    h.emails.set('page-only', { id: 'page-only', listUnsubscribe: ONE_CLICK_HEADER, listUnsubscribePost: null });

    const result = await run('page-only', 'one-click');
    expect(result.success).toBe(false);
    expect(h.postOneClick).not.toHaveBeenCalled();
    expect(h.openExternal).not.toHaveBeenCalled();
  });

  it('opens the sender page in the browser and says the reader is not done yet', async () => {
    h.emails.set('page-only', { id: 'page-only', listUnsubscribe: ONE_CLICK_HEADER, listUnsubscribePost: null });

    expect(await run('page-only', 'page')).toEqual({ success: true, route: 'page', needsBrowser: true });
    // Through the gate, attached to the window that asked: the address is the
    // sender's choice, so its host is named in a warning before it opens.
    expect(h.openExternal).toHaveBeenCalledWith('https://brand.example/u/abc', h.window);
  });

  // Breaks: Cancel on the link warning reads as a failure ("The unsubscribe
  // request failed") or as done ("Finish unsubscribing in your browser").
  it('answers cancelled when the reader declines the link warning', async () => {
    h.emails.set('page-only', { id: 'page-only', listUnsubscribe: ONE_CLICK_HEADER, listUnsubscribePost: null });
    h.openExternal.mockResolvedValueOnce('cancelled');

    expect(await run('page-only', 'page')).toEqual({ success: false, cancelled: true });
  });

  // Breaks: a page the gate refused or could not open is reported as opened,
  // so the reader is told to finish in a browser that never opened.
  it.each(['failed', 'refused', 'busy'])('reports a page the gate answered %s as not opened', async (outcome) => {
    h.emails.set('page-only', { id: 'page-only', listUnsubscribe: ONE_CLICK_HEADER, listUnsubscribePost: null });
    h.openExternal.mockResolvedValueOnce(outcome);

    expect(await run('page-only', 'page')).toEqual({ success: false, error: "The sender's unsubscribe page could not be opened" });
  });

  it('sends a mailto unsubscribe through the outbox', async () => {
    h.emails.set('list-1', { id: 'list-1', listUnsubscribe: '<mailto:leave@brand.example?subject=stop>' });

    expect(await run('list-1', 'mailto')).toEqual({ success: true, route: 'mailto' });
    expect(h.enqueueAndSend).toHaveBeenCalledWith({
      to: ['leave@brand.example'],
      subject: 'stop',
      body: 'unsubscribe',
      accountId: undefined,
    });
    // The Outbox screen has to learn about the new row, or it shows a stale list.
    expect(h.notified).toBe(1);
  });

  // Multi-account: an All-Inboxes message belongs to another account's DB, and
  // its unsubscribe mail must go out from THAT account, not the active one.
  it('reads and sends from the owning account', async () => {
    h.otherEmails.set('bulk-2', { id: 'bulk-2', listUnsubscribe: '<mailto:leave@other.example>' });

    expect(await run('bulk-2', 'mailto', 'acct-2')).toEqual({ success: true, route: 'mailto' });
    expect(h.otherEnqueueAndSend).toHaveBeenCalledWith(
      expect.objectContaining({ to: ['leave@other.example'], accountId: 'acct-2' }),
    );
    expect(h.enqueueAndSend).not.toHaveBeenCalled();
  });

  // Breaks: THE regression (CASA 3.1.4) — a named account that is not
  // configured fell back to the ACTIVE account's database, so an active
  // message's id paired with a wrong account id ran its one-click POST (or
  // opened its page) under another account's name. A named account is that
  // account or an error; nothing is read, posted, opened or sent.
  // Changed deliberately (1.5.3): the refusal is fixed words
  // (ACCOUNT_UNAVAILABLE_MESSAGE, an AccountUnavailableError). It used to be
  // "Account <id> is not available", and an id spells its owner's address —
  // shown in the window and written to app.log by every caller that logged it.
  it.each([
    ['not configured', 'acct-ghost'],
    ['configured but not openable', 'acct-held'],
  ])('refuses an account that is %s without falling back', async (_label, accountId) => {
    h.emails.set('list-1', { id: 'list-1', listUnsubscribe: '<mailto:leave@brand.example>' });

    for (const [emailId, route] of [['bulk-1', 'one-click'], ['bulk-1', 'page'], ['list-1', 'mailto']]) {
      // Changed deliberately (CASA 6.2.1): ipcFailure adds the refusal's code.
      expect(await run(emailId, route, accountId)).toEqual({ success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE, code: 'ACCOUNT_UNAVAILABLE' });
    }
    expect(h.postOneClick).not.toHaveBeenCalled();
    expect(h.openExternal).not.toHaveBeenCalled();
    expect(h.enqueueAndSend).not.toHaveBeenCalled();
    expect(h.otherEnqueueAndSend).not.toHaveBeenCalled();
  });

  // Multi-account: a configured account with no runtime open yet is opened and
  // read — its own message, never the active account's of the same id.
  it('reads a configured account whose runtime was not open yet from its own database', async () => {
    h.thirdEmails.set('bulk-3', { id: 'bulk-3', listUnsubscribe: ONE_CLICK_HEADER, listUnsubscribePost: ONE_CLICK_BODY });

    expect(await run('bulk-3', 'one-click', 'acct-3')).toEqual({ success: true, route: 'one-click' });
    // The active account's message of that id is not this account's: not found.
    expect(await run('bulk-1', 'one-click', 'acct-3')).toEqual({ success: false, error: 'Email not found' });
    expect(h.postOneClick).toHaveBeenCalledTimes(1);
  });

  // Naming the active account is the same as naming none.
  it('reads the active account when it is named', async () => {
    expect(await run('bulk-1', 'one-click', 'acct-1')).toEqual({ success: true, route: 'one-click' });
  });

  it('refuses a route the message does not offer at all', async () => {
    h.emails.set('plain', { id: 'plain', listUnsubscribe: null, listUnsubscribePost: null });

    for (const route of ['one-click', 'page', 'mailto']) {
      expect((await run('plain', route)).success).toBe(false);
    }
    expect(h.postOneClick).not.toHaveBeenCalled();
    expect(h.enqueueAndSend).not.toHaveBeenCalled();
  });

  // Nothing but the three known routes reaches the resolver, and an id that is
  // not a string never reaches storage.
  it('rejects a malformed request without touching storage', async () => {
    expect((await run('bulk-1', 'DELETE')).success).toBe(false);
    expect((await run('', 'one-click')).success).toBe(false);
    expect((await run(null as unknown as string, 'one-click')).success).toBe(false);
    expect(h.postOneClick).not.toHaveBeenCalled();
  });

  it('answers rather than throwing when the message is gone', async () => {
    expect(await run('missing', 'one-click')).toEqual({ success: false, error: 'Email not found' });
  });

  // A transient network failure is reported to the reader, and nothing is
  // recorded as done — clicking again has to stay safe.
  it('passes a failed POST back as the reason it failed', async () => {
    h.postOneClick.mockResolvedValue({ ok: false, status: null, error: 'ETIMEDOUT' });
    expect(await run('bulk-1', 'one-click')).toEqual({ success: false, error: 'ETIMEDOUT' });
  });

  // Changed deliberately (CASA 6.2.1): the answer used to be the outbox
  // error's own text; it is now the handler's fixed sentence.
  it('answers rather than throwing when the outbox rejects the mail', async () => {
    h.emails.set('list-1', { id: 'list-1', listUnsubscribe: '<mailto:leave@brand.example>' });
    h.enqueueAndSend.mockRejectedValue(new Error('SendQueue not initialized'));

    expect(await run('list-1', 'mailto')).toEqual({ success: false, error: 'The unsubscribe request failed.' });
  });

  // CASA 6.2.1. Breaks: a failure whose text quotes a path or the server's
  // reply reaches the window or app.log again, or leaves no (or two) lines.
  it('answers a thrown failure with the fixed sentence and logs one line without its text', async () => {
    h.emails.set('list-1', { id: 'list-1', listUnsubscribe: '<mailto:leave@brand.example>' });
    h.enqueueAndSend.mockRejectedValue(Object.assign(
      new Error('SQLITE_ERROR: no such table: sentinel_outbox in /Users/sentinel/outbox.db'), { code: 'SQLITE_ERROR' },
    ));
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    let answer: unknown;
    try {
      answer = await run('list-1', 'mailto');
    } finally {
      logs.stop();
    }

    expect(answer).toEqual({ success: false, error: 'The unsubscribe request failed.' });
    expect(JSON.stringify(answer)).not.toContain('sentinel');
    expect(logs.containing('[IPC] unsubscribe:run mailto failed')).toHaveLength(1);
    expect(logs.containing("code: 'SQLITE_ERROR'")).toHaveLength(1);
    expect(logs.containing('sentinel')).toEqual([]);
  });
});
