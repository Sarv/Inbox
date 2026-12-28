import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CASA 6.2.1: the signatures/sender/snooze/spammers handlers answer a failure
// with a fixed sentence per channel, never the caught error's message.
// Changed deliberately: they used to return `(error as Error).message`, which
// for a storage failure can name the database's tables or the file it lives
// in. What breaks if this file fails: that text reaches the window again, a
// channel loses its sentence, a failure leaves no (or two) lines in app.log,
// or a channel removed for having no caller is registered again.

const SENTINEL_PATH = '/Users/sentinel/Library/sarvinbox-1.db';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  storage: null as unknown,
  named: new Map<string, unknown>(),
  ownAddresses: (): Set<string> => new Set(['me@company.test']),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => {
    if (h.storage === 'not-open') throw new Error(`Storage not initialized ${SENTINEL_PATH}`);
    return h.storage;
  },
}));
vi.mock('../../../../electron/services/account-target', () => ({
  openAccountStorages: () => [{ accountId: null, storage: h.storage }],
  requireNamedOrActiveStorage: async (accountId?: string) => (accountId ? h.named.get(accountId) : h.storage),
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({
  ensureAccountRuntime: async (accountId: string) => (h.named.has(accountId) ? { storage: h.named.get(accountId) } : null),
}));

vi.mock('../../../../electron/services/accounts-registry', () => ({ readOwnAddresses: () => h.ownAddresses() }));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { NOT_AN_ADDRESS_MESSAGE, registerMiscHandlers } from '../../../../electron/ipc/misc-handlers';
import { OWN_ADDRESS_NOT_BLOCKED_MESSAGE } from '../../../../electron/services/spam-verdict-actions';

const SENTINEL = 'SQLITE_ERROR: no such table: sentinel_spammers in /Users/sentinel/Library/sarvinbox-1.db';
const broken = () => { throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_ERROR' }); };

/** A time to snooze to: refused once it has passed. */
const LATER = 4_000_000_000;

/** A storage whose every method fails like a broken database. */
const brokenStorage = new Proxy({}, { get: () => broken });

const invoke = (channel: string, ...args: unknown[]) =>
  h.handlers.get(channel)!({}, ...args) as Promise<{ success: boolean; error?: string; code?: string; data?: unknown }>;

let logs: CapturedLogs;
beforeEach(() => {
  h.handlers.clear();
  h.storage = brokenStorage;
  registerMiscHandlers();
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(() => logs.stop());

describe('misc handlers — a failure answers a fixed sentence, never the error text', () => {
  it.each([
    ['signatures:list', [{}], 'Could not load the saved signatures.'],
    ['signatures:getByEmail', ['a@b.test'], 'Could not load the saved signature.'],
    ['signatures:save', [{ email: 'a@b.test', htmlSelector: 'div', confidence: 'high' }], 'Could not save the signature.'],
    ['signatures:delete', ['s1'], 'Could not delete the signature.'],
    ['signatures:clear', [], 'Could not clear the saved signatures.'],
    ['sender:getStats', ['a@b.test'], "Could not load this sender's details."],
    ['sender:listVip', [], 'Could not load your VIP senders.'],
    ['snooze:set', ['e1', LATER], 'Could not snooze the email.'],
    ['snooze:remove', ['e1'], 'Could not unsnooze the email.'],
    ['snooze:opened', ['e1'], 'Could not update the email.'],
    ['snooze:listEmails', [{ limit: 10 }], 'Could not load your snoozed emails.'],
    ['snooze:count', [], 'Could not count your snoozed emails.'],
    ['spammers:add', [{ email: 'a@b.test' }], 'Could not block the sender.'],
    ['spammers:remove', ['a@b.test'], 'Could not unblock the sender.'],
    ['spammers:list', [{}], 'Could not load your blocked senders.'],
  ] as const)('%s answers its own sentence and logs one line without the message', async (channel, args, sentence) => {
    const answer = await invoke(channel, ...args);
    expect(answer).toEqual({ success: false, error: sentence });
    expect(JSON.stringify(answer)).not.toContain('sentinel');
    expect(logs.lines).toHaveLength(1);
    expect(logs.lines[0]).toContain(`[IPC] ${channel} failed`);
    expect(logs.lines[0]).toContain("code: 'SQLITE_ERROR'");
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // A storage that is not open yet (requireStorage throws) is answered in the
  // channel's own words like any other failure, never with the thrown text.
  it('answers the channel sentence when storage is not open', async () => {
    h.storage = 'not-open';
    const answer = await invoke('snooze:count');
    expect(answer).toEqual({ success: false, error: 'Could not count your snoozed emails.' });
    expect(JSON.stringify(answer)).not.toContain('sentinel');
    expect(logs.lines).toHaveLength(1);
    expect(logs.containing('sentinel')).toEqual([]);
  });

  // Success answers are untouched by the conversion.
  it('answers success as before', async () => {
    h.storage = {
      getSenderStats: async () => ({ email: 'a@b.test', receivedCount: 1, readCount: 0, deletedCount: 0 }),
      getSenderEngagement: async () => ({ received: 4, read: 2, deleted: 1 }),
      getSpammers: async () => [{ email: 'x@y.test' }],
      getSpammerCount: async () => 1,
      getSnoozedCount: async () => 3,
    };
    expect(await invoke('sender:getStats', 'a@b.test')).toEqual({
      success: true, data: { email: 'a@b.test', receivedCount: 4, readCount: 2, deletedCount: 1 },
    });
    expect(await invoke('spammers:list', {})).toEqual({ success: true, data: { spammers: [{ email: 'x@y.test' }], total: 1 } });
    expect(await invoke('snooze:count')).toEqual({ success: true, data: 3 });
    expect(logs.lines).toEqual([]);
  });
});

// Breaks: a message snoozed or woken from All Inboxes is looked for in the
// account on screen, so it stays in the list (or another account's row moves).
describe('snooze:set / snooze:remove', () => {
  it('writes to the account the row belongs to, and to the one on screen when none is named', async () => {
    const calls: string[] = [];
    const recording = (name: string) => ({
      getEmail: async (id: string) => ({ id, tags: '|INBOX|' }),
      getFolders: async () => [],
      // The whole conversation of the message: the window names one of it.
      snoozeConversation: async (id: string, until: number) => { calls.push(`${name} snooze ${id} ${until}`); return [id]; },
      unsnoozeConversation: async (id: string) => { calls.push(`${name} wake ${id}`); return []; },
      forgetWasSnoozed: async (id: string) => { calls.push(`${name} opened ${id}`); },
    });
    h.storage = recording('active');
    h.named.set('acct-b', recording('b'));
    expect(await invoke('snooze:set', 'e1', LATER, 'acct-b')).toEqual({ success: true });
    expect(await invoke('snooze:remove', 'e1', 'acct-b')).toEqual({ success: true });
    expect(await invoke('snooze:opened', 'e1', 'acct-b')).toEqual({ success: true });
    expect(await invoke('snooze:set', 'e2', LATER + 0.5)).toEqual({ success: true });
    expect(await invoke('snooze:remove', 'e2')).toEqual({ success: true });
    expect(await invoke('snooze:opened', 'e2')).toEqual({ success: true });
    expect(calls).toEqual([
      `b snooze e1 ${LATER}`, 'b wake e1', 'b opened e1', `active snooze e2 ${LATER}`, 'active wake e2', 'active opened e2',
    ]);
  });

  // Breaks: a snooze to yesterday takes the mail away and brings it back within
  // the minute as unread, or a broken time hides it for good.
  it.each([1, Math.floor(Date.now() / 1000), Number.NaN, Number.POSITIVE_INFINITY, null])('refuses %s: that time has passed', async (until) => {
    const snoozeConversation = vi.fn();
    h.storage = { getEmail: async () => ({ tags: '|INBOX|' }), getFolders: async () => [], snoozeConversation };
    expect(await invoke('snooze:set', 'e1', until)).toEqual({ success: false, error: 'That time has already passed. Pick a later one.' });
    expect(snoozeConversation).not.toHaveBeenCalled();
  });

  // Breaks: the window is told "snoozed" for mail in the Trash, where a snooze
  // is taken off at once, and it never comes back.
  it('refuses mail in the Trash or Spam folder of the account, whatever it is called', async () => {
    const snoozeConversation = vi.fn();
    const folders = [{ id: 'f', name: 'Papierkorb', path: 'Papierkorb', specialUse: '\\Trash' }];
    for (const tags of ['|Papierkorb|read|', '|Junk|']) {
      h.storage = { getEmail: async () => ({ tags }), getFolders: async () => folders, snoozeConversation };
      expect(await invoke('snooze:set', 'e1', LATER)).toEqual({
        success: false, error: 'Mail in Trash or Spam cannot be snoozed. Move it to the Inbox first.',
      });
    }
    expect(snoozeConversation).not.toHaveBeenCalled();
  });

  // Breaks: a row whose mail was deleted for good comes back into the list with an error.
  it('says that mail is gone', async () => {
    const gone = { success: false, error: 'Email not found', gone: true };
    h.storage = { getEmail: async () => null, unsnoozeConversation: async () => null };
    expect(await invoke('snooze:set', 'e1', LATER)).toEqual(gone);
    expect(await invoke('snooze:remove', 'e1')).toEqual(gone);
    // Deleted between the look at it and the snooze.
    h.storage = { getEmail: async () => ({ tags: '|INBOX|' }), getFolders: async () => [], snoozeConversation: async () => [] };
    expect(await invoke('snooze:set', 'e1', LATER)).toEqual(gone);
  });
});

// Breaks (mail-list-18): Snoozed, opened from All Inboxes, lists one account and
// says the others have nothing snoozed.
describe('snooze:listEmails / snooze:count', () => {
  const snoozed = (total: number, ...times: Array<number | null>) => ({
    getSnoozedEmailRecords: async ({ limit = 100 }: { limit?: number }) => times.slice(0, limit).map((snoozeUntil, i) => ({ id: `e${i}`, threadId: `t${i}`, snoozeUntil })),
    getSnoozedCount: async () => total,
  });
  const listed = (answer: unknown) => (answer as { data: Array<{ accountId?: string; id: string }> }).data.map(({ accountId, id }) => `${accountId ?? 'active'}/${id}`);

  it('lists the account on screen with its number', async () => {
    h.storage = snoozed(7, 5, 6);
    const answer = await invoke('snooze:listEmails', { limit: 1 });
    expect(listed(answer)).toEqual(['active/e0']);
    expect(answer).toMatchObject({ success: true, total: 7 });
    expect(listed(await invoke('snooze:listEmails'))).toEqual(['active/e0', 'active/e1']);
  });

  it('lists all the given accounts, soonest back first, page by page', async () => {
    h.named = new Map<string, unknown>([['a', snoozed(3, 10, 30, 30)], ['b', snoozed(2, 20, 30)]]);
    const page = (offset: number) => invoke('snooze:listEmails', { limit: 2, offset, accountIds: ['a', 'b'] });
    expect(listed(await page(0))).toEqual(['a/e0', 'b/e0']);
    expect(listed(await page(2))).toEqual(['a/e1', 'a/e2']);
    const last = await page(4);
    expect(listed(last)).toEqual(['b/e1']);
    expect(last).toMatchObject({ success: true, total: 5, failedAccountIds: [] });
    expect(await invoke('snooze:count', ['a', 'b'])).toEqual({ success: true, data: 5 });
  });

  it('keeps a conversation together, at the time its first mail comes back', async () => {
    h.named = new Map<string, unknown>([['a', {
      getSnoozedEmailRecords: async () => [{ id: 'late', threadId: 't', snoozeUntil: 50 }, { id: 'soon', threadId: 't', snoozeUntil: 5 }, { id: 'lone', threadId: null, snoozeUntil: null }],
      getSnoozedCount: async () => 2,
    }], ['b', snoozed(1, 20)]]);
    expect(listed(await invoke('snooze:listEmails', { accountIds: ['a', 'b'] }))).toEqual(['a/late', 'a/soon', 'b/e0', 'a/lone']);
  });

  // An account that cannot be read is named; when none can, that is a failure and not an empty view.
  it('tells a failed account from an empty one', async () => {
    h.named = new Map<string, unknown>([['a', snoozed(1, 10)], ['broken', brokenStorage]]);
    expect(await invoke('snooze:listEmails', { accountIds: ['a', 'broken', 'removed'] })).toMatchObject({ success: true, total: 1, failedAccountIds: ['broken', 'removed'] });
    expect(await invoke('snooze:count', ['a', 'broken'])).toEqual({ success: true, data: 1 });
    expect(await invoke('snooze:listEmails', { accountIds: ['broken'] })).toEqual({ success: false, error: 'Could not load your snoozed emails.' });
    expect(await invoke('snooze:count', ['broken'])).toEqual({ success: false, error: 'Could not count your snoozed emails.' });
    expect(logs.containing('sentinel')).toEqual([]);
  });
});

// Settings, Blocked senders. Breaks: the user blocks a sender they once trusted
// and the mail keeps coming (trust wins at arrival), or blocks one of their own
// addresses and their notes to self land in Spam.
describe('spammers:add', () => {
  const lists = () => {
    const calls: string[] = [];
    h.storage = {
      addSpammer: async (s: { email: string }) => { calls.push(`block ${s.email}`); },
      untrustSender: async (email: string) => { calls.push(`untrust ${email}`); },
    };
    return calls;
  };
  afterEach(() => { h.ownAddresses = () => new Set(['me@company.test']); });

  it('ends the trust in the sender it blocks', async () => {
    const calls = lists();
    expect(await invoke('spammers:add', { email: 'x@y.test' })).toEqual({ success: true });
    expect(calls).toEqual(['untrust x@y.test', 'block x@y.test']);
  });

  // Breaks: "notanaddress" is taken into the blocked list, where it blocks nobody while the
  // user believes that it does.
  it.each([
    'notanaddress', 'example.com', '@example.com', '  ', 'a@b', 'x@y.test, z@y.test', undefined, 7,
  ])('refuses %j, which is not one email address', async (email) => {
    const calls = lists();
    expect(await invoke('spammers:add', { email })).toEqual({ success: false, error: NOT_AN_ADDRESS_MESSAGE });
    expect(await invoke('spammers:add')).toEqual({ success: false, error: NOT_AN_ADDRESS_MESSAGE });
    expect(calls).toEqual([]);
  });

  // Breaks: an address pasted with its name is stored whole, and no mail ever matches it.
  it('blocks the address in what was pasted, under the name typed or the one beside it', async () => {
    const added: unknown[] = [];
    h.storage = { untrustSender: async () => {}, addSpammer: async (s: unknown) => { added.push(s); } };
    await invoke('spammers:add', { email: 'J. Doe <j@y.test>', reason: 'r' });
    await invoke('spammers:add', { email: 'J. Doe <j@y.test>', name: 'Junk', id: 'not mine to choose' });
    await invoke('spammers:add', { email: 'j@y.test' });
    expect(added).toEqual([
      { email: 'j@y.test', name: 'J. Doe', reason: 'r' }, { email: 'j@y.test', name: 'Junk', reason: undefined }, { email: 'j@y.test', name: undefined, reason: undefined },
    ]);
  });

  it('says it when the address is the user\'s own, and blocks nobody when that cannot be read', async () => {
    const calls = lists();
    expect(await invoke('spammers:add', { email: ' ME@company.test ' })).toEqual({ success: false, error: OWN_ADDRESS_NOT_BLOCKED_MESSAGE });
    h.ownAddresses = () => { throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_ERROR' }); };
    expect(await invoke('spammers:add', { email: 'x@y.test' })).toEqual({ success: false, error: 'Could not block the sender.' });
    expect(calls).toEqual([]);
  });
});

// CASA 3.1.4 (less IPC surface): nothing in the app called these, so they
// were removed. Breaks if one is registered again without a caller.
describe('channels with no caller stay removed', () => {
  it.each([
    'signatures:getBySelector', 'processor:processEmails', 'processor:processEmail',
    'sender:setVip', 'sender:setBlocked', 'sender:listBlocked',
    'snooze:list', 'snooze:get', 'snooze:checkDue',
    'spammers:isSpammer', 'spammers:count',
  ])('%s is not registered', (channel) => {
    expect(h.handlers.has(channel)).toBe(false);
  });
});
