import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { accountLogLabel, getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: data keyed by something EVERY mailbox holds
// lands in the wrong one. A sender address, a thread id, a Message-ID and a
// label name all exist in both of these accounts' databases (thread ids come
// from headers). These handlers used to resolve a named account LENIENTLY: when
// it could not be resolved (removed, held for maintenance) they quietly used
// the ACTIVE account instead — trusting a sender there (its mail then bypasses
// the spam filter), deleting the active account's drafts of the same
// conversation, reopening its draft in another account's composer, or creating
// a label in it. Now a named account that cannot be resolved is an error the
// caller sees, and the active account's database is untouched.
//
// Real account databases (the built storage facade over temp files) and the
// REAL account-target resolver; only the runtime registry, the account
// registry and the handlers' unrelated edges are stand-ins.
//
// Changed deliberately (1.5.3): a refusal is fixed words now
// (ACCOUNT_UNAVAILABLE_MESSAGE, an AccountUnavailableError). It used to be
// "Account <id> is not available", and an id spells its owner's address —
// shown in the window and written to app.log by callers that logged it.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  current: 'acct-a' as string | null,
  /** Open runtimes: account id → storage. */
  byId: new Map<string, unknown>(),
  engines: new Map<string, unknown>(),
  /** The account registry's ids. */
  registry: ['acct-a', 'acct-b'] as string[],
  registryError: null as Error | null,
  /** Every id ensureAccountRuntime was asked to OPEN (create) a database for. */
  created: [] as string[],
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
}));
vi.mock('../../../../electron/shared', () => ({
  getCurrentAccountId: () => h.current,
  requireStorage: () => {
    const active = h.current ? h.byId.get(h.current) : null;
    if (!active) throw new Error('Storage not initialized');
    return active;
  },
  getSyncEngine: () => (h.current ? h.engines.get(h.current) ?? null : null),
  getStorageFor: (id: string) => h.byId.get(id) ?? null,
  getSyncEngineFor: (id: string) => h.engines.get(id) ?? null,
  getAllAccountIds: () => [...h.byId.keys()],
  getAllAccountRuntimes: () => [...h.byId.entries()].map(([id, storage]) => [id, { storage, syncEngine: h.engines.get(id) ?? null, smtpClient: null }]),
  getMainWindow: () => null,
  sendToWindow: vi.fn(),
}));
// Deliberately PERMISSIVE (production's also checks the registry): an open
// runtime is handed back as production does, and ANY other id gets a blank
// database — so these tests prove the handlers never get that far for an
// account the registry does not list.
const openOrCreate = vi.hoisted(() => async (id: string) => {
  if (h.byId.has(id)) return { storage: h.byId.get(id), syncEngine: h.engines.get(id) ?? null, smtpClient: null };
  h.created.push(id);
  return { storage: { blankDatabaseFor: id }, syncEngine: null, smtpClient: null };
});
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn(openOrCreate) }));
vi.mock('../../../../electron/services/accounts-registry', () => {
  const readRegistryAccounts = () => {
    if (h.registryError) throw h.registryError;
    return h.registry.map((id) => ({ id, email: `${id}@x.test` }));
  };
  return {
    readRegistryAccounts, isRegisteredAccountId: (id: string) => readRegistryAccounts().some((a) => a.id === id),
    readOwnAddresses: () => new Set(readRegistryAccounts().map((a) => a.email)),
    // As the real one: '' for an account it cannot find, or a registry it cannot read.
    registryAccountEmail: (id: string) => (h.registryError ? '' : readRegistryAccounts().find((a) => a.id === id)?.email ?? ''),
  };
});
vi.mock('../../../../electron/services/reputation-service', () => ({ reportSenderVerdict: vi.fn() }));
vi.mock('../../../../electron/services/spam-reputation-service', () => ({ getSpamReputationState: vi.fn(), kickSpamReputation: vi.fn() }));
vi.mock('../../../../electron/services/attachment-cache', () => ({ seedAttachmentCache: vi.fn() }));
vi.mock('../../../../electron/services/read-model-poke', () => ({ pokeReadModel: vi.fn() }));
vi.mock('../../../../electron/services/pgp-outgoing', () => ({ encryptDraftMime: vi.fn() }));
vi.mock('../../../../electron/services/pgp-service', () => ({ getPgpKeyring: vi.fn() }));

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { deleteDraftsForThread, registerDraftHandlers } from '../../../../electron/ipc/draft-handlers';
import { registerFilterHandlers } from '../../../../electron/ipc/filter-handlers';
import { registerLabelHandlers } from '../../../../electron/ipc/label-handlers';
import { registerSpamHandlers } from '../../../../electron/ipc/spam-handlers';
import { ACCOUNT_UNAVAILABLE_MESSAGE } from '../../../../electron/services/account-target';
import { ensureAccountRuntime } from '../../../../electron/services/accounts-runtime';
import { openTestAccount, type TestAccount } from '../../../helpers/account-storage';
import { recordAgentDraft } from '../../../helpers/agent-drafts';

registerSpamHandlers();
registerLabelHandlers();
registerFilterHandlers();
registerDraftHandlers();

type Envelope = { success: boolean; data?: any; error?: string; results?: any[] };
const call = async (channel: string, ...args: unknown[]): Promise<Envelope> =>
  (await h.handlers.get(channel)!({} as never, ...args)) as Envelope;

const SENDER = 'newsletter@shared.example';
const THREAD = 'thread-shared';
const PARENT = '<parent@shared.example>';

let dir = '';
let accountA: TestAccount;
let accountB: TestAccount;
let a: TestAccount['storage'];
let b: TestAccount['storage'];

/** Account B as the registry and runtimes see it after it was removed. */
const removeB = () => { h.registry = ['acct-a']; h.byId.delete('acct-b'); h.engines.delete('acct-b'); };
/** Account B configured, but its runtime closed and unopenable (a compaction hold). */
const holdB = () => {
  h.byId.delete('acct-b');
  h.engines.delete('acct-b');
  vi.mocked(ensureAccountRuntime).mockResolvedValue(null);
};

const draftRows = (account: TestAccount['storage']) =>
  ((account as unknown as { db: { prepare: (sql: string) => { all: (...p: unknown[]) => unknown[] } } }).db
    .prepare("SELECT message_id AS messageId, subject FROM emails WHERE instr(tags, '|draft|') > 0 ORDER BY subject").all()) as Array<{ messageId: string; subject: string }>;
const saveDraft = (subject: string, accountId?: string) =>
  call('drafts:save', { subject, to: 'them@shared.example', body: subject, threadId: THREAD, inReplyTo: PARENT, accountEmail: 'me@x.test', accountId });
/** The same, written by the AI: the only drafts a delete by conversation takes. */
const saveAiDraft = async (subject: string, account: TestAccount['storage'], accountId?: string) => {
  const { messageId } = await saveDraft(subject, accountId) as unknown as { messageId: string };
  await recordAgentDraft(account, THREAD, account === a ? 'a1' : 'b1', messageId);
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'strict-account-targets-'));
  accountA = await openTestAccount(dir, 'a');
  accountB = await openTestAccount(dir, 'b');
  // The SAME conversation in both mailboxes, as header-derived ids give it.
  await accountA.add(THREAD, { id: 'a1', messageId: PARENT, fromAddress: SENDER });
  await accountB.add(THREAD, { id: 'b1', messageId: PARENT, fromAddress: SENDER });
  a = accountA.storage;
  b = accountB.storage;
  h.current = 'acct-a';
  h.byId = new Map<string, unknown>([['acct-a', a], ['acct-b', b]]);
  // Offline engines: a draft is written to the local mirror only.
  h.engines = new Map<string, unknown>([['acct-a', { isConnected: () => false }], ['acct-b', { isConnected: () => false }]]);
  h.registry = ['acct-a', 'acct-b'];
  h.registryError = null;
  h.created = [];
  vi.mocked(ensureAccountRuntime).mockReset();
  vi.mocked(ensureAccountRuntime).mockImplementation(openOrCreate as never);
});

afterEach(async () => {
  await accountA.close();
  await accountB.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('spam:trustSender / untrustSender / listTrustedSenders — the named account only (F2)', () => {
  // Breaks: "Trust this sender" on account B's message lands in another
  // mailbox, so B's filter still catches the sender (and A's stops).
  it("trusts the sender in the named account's database only", async () => {
    expect(await call('spam:trustSender', SENDER, 'acct-b')).toEqual({ success: true });
    expect((await b.getTrustedSenders()).map((t) => t.email)).toEqual([SENDER]);
    expect(await a.getTrustedSenders()).toEqual([]);
    expect((await call('spam:listTrustedSenders', 'acct-b')).data.map((t: { email: string }) => t.email)).toEqual([SENDER]);
    expect((await call('spam:listTrustedSenders', 'acct-a')).data).toEqual([]);
  });

  // Breaks: THE finding — with account B unavailable the trust was written
  // into the ACTIVE account, where that sender's authenticated mail then
  // bypassed the spam filter.
  it('refuses a removed account instead of trusting the sender in the active one', async () => {
    removeB();
    const res = await call('spam:trustSender', SENDER, 'acct-b');
    expect(res).toMatchObject({ success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE });
    expect(await a.getTrustedSenders()).toEqual([]);
    expect(h.created).toEqual([]);
  });

  // Breaks: a held (compacting) account falls back to the active one.
  it('refuses a configured account that cannot be opened, leaving the active one alone', async () => {
    holdB();
    expect(await call('spam:trustSender', SENDER, 'acct-b')).toMatchObject({ success: false });
    expect(await a.getTrustedSenders()).toEqual([]);
  });

  // Breaks: removing a trust on account B's Security page lifts the active
  // account's trust of the same sender instead (and B's stays).
  it('untrusts only in the named account, and refuses an unavailable one', async () => {
    await a.trustSender(SENDER);
    await b.trustSender(SENDER);
    expect(await call('spam:untrustSender', SENDER, 'acct-b')).toEqual({ success: true });
    expect(await b.getTrustedSenders()).toEqual([]);
    expect((await a.getTrustedSenders()).map((t) => t.email)).toEqual([SENDER]);

    await b.trustSender(SENDER);
    removeB();
    expect(await call('spam:untrustSender', SENDER, 'acct-b')).toMatchObject({ success: false });
    expect(await call('spam:listTrustedSenders', 'acct-b')).toMatchObject({ success: false });
    expect((await a.getTrustedSenders()).map((t) => t.email)).toEqual([SENDER]);
    // Refused before any runtime was opened — no blank database for the dead id.
    expect(h.created).toEqual([]);
  });

  // Breaks: the single-account path (no account named) stops working.
  it('uses the active account when no account is named', async () => {
    expect(await call('spam:trustSender', SENDER)).toEqual({ success: true });
    expect((await a.getTrustedSenders()).map((t) => t.email)).toEqual([SENDER]);
    expect(await b.getTrustedSenders()).toEqual([]);
  });

  // Breaks: an unreadable registry read as "not configured" or "configured".
  it('surfaces an unreadable registry as an error, writing nothing', async () => {
    h.byId.delete('acct-b');
    h.registryError = new Error('core DB unreadable');
    // Changed deliberately (CASA 6.2.1): this used to return the error's message.
    expect(await call('spam:trustSender', SENDER, 'acct-b')).toMatchObject({ success: false, error: 'Could not trust this sender.' });
    expect(await a.getTrustedSenders()).toEqual([]);
    expect(h.created).toEqual([]);
  });
});

describe('what a refused or failed trust writes to app.log', () => {
  // Breaks (log privacy): the failure line logged the whole error, whose
  // message names the account id (an address) and can quote what the storage
  // was given. Only the account's label and the error's class may appear.
  it('logs the account by its label and the error by its class, never the id or the message', async () => {
    const SENTINEL = 'sentinel-sender-7f3a@private.example';
    vi.spyOn(b, 'trustSender').mockRejectedValueOnce(new Error(`constraint failed for ${SENTINEL}`));
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      expect(await call('spam:trustSender', SENDER, 'acct-b')).toMatchObject({ success: false });
      removeB();
      expect(await call('spam:trustSender', SENDER, 'acct-b')).toMatchObject({ success: false });
      expect(await call('spam:setUserVerdict', 'b1', 'spam', 'acct-b')).toMatchObject({ success: false });
      expect(logs.containing(SENTINEL)).toEqual([]);
      expect(logs.containing('acct-b')).toEqual([]);
      // Changed deliberately (CASA 6.2.1): the one failure line is the shared
      // `ipcFailure` line now, "<channel> <account label> failed", so the
      // label is checked too (it used to read "<channel> failed for account").
      expect(logs.containing(`spam:trustSender ${accountLogLabel('acct-b')} failed`)).toHaveLength(2);
      expect(logs.containing(`spam:setUserVerdict ${accountLogLabel('acct-b')} failed`)).toHaveLength(1);
    } finally {
      logs.stop();
    }
  });
});

// Breaks (log privacy): an account id spells its owner's address
// (`acct-<local part>-<domain>--<host>`). A request naming an account that
// could not be resolved was answered "Account <id> is not available" — shown in
// the window, and logged whole by callers. The answer is fixed words, and the
// one log line about it names the account by its label.
describe('a named account that cannot be resolved is never named by its id', () => {
  const OWNER = 'acct-sentinelowner-private-example--imap-private-example';

  it.each([
    ['spam:trustSender', () => call('spam:trustSender', SENDER, OWNER)],
    ['spam:listJudged', () => call('spam:listJudged', 50, OWNER)],
    ['labels:create', () => call('labels:create', { name: 'Clients' }, OWNER)],
    ['drafts:save', () => saveDraft('late', OWNER)],
  ])('%s answers and logs without the id', async (_channel, run) => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const res = await run();
      expect(res).toMatchObject({ success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE });
      expect(JSON.stringify(res)).not.toContain('sentinelowner');
      expect(logs.containing('sentinelowner')).toEqual([]);
      // Still attributable: the refusal is logged with the account's label.
      expect(logs.containing('is not available (not configured, removed or held)')).toHaveLength(1);
      expect(h.created).toEqual([]);
    } finally {
      logs.stop();
    }
  });
});

describe('spam:listJudged / setUserVerdict — strict too', () => {
  // THE regression (EXT-S10): the open mail never learns that its spam tag is gone, so
  // its pictures stay blocked after "I trust this sender".
  it('answers "Not spam" with the tags the message has now', async () => {
    await b.updateEmail('b1', { tags: '|INBOX|spam|read|' });
    const answer = await call('spam:setUserVerdict', 'b1', 'ham', 'acct-b');
    expect(answer).toEqual({ success: true, data: { moved: false, tags: (await b.getEmail('b1'))!.tags } });
    expect(answer.data.tags).not.toContain('|spam|');
  });

  // Breaks: the Spam tab of an unavailable account shows the ACTIVE
  // account's judged mail under its name.
  it('refuses an unavailable named account rather than listing the active one', async () => {
    removeB();
    expect(await call('spam:listJudged', 50, 'acct-b')).toMatchObject({ success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE });
    expect(await call('spam:setUserVerdict', 'b1', 'spam', 'acct-b')).toMatchObject({ success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE });
    expect(h.created).toEqual([]);
  });
});

describe('labels:list / labels:create / emails:setLabel — the named account only (F4)', () => {
  // Breaks: a label created for account B's message (All Inboxes) is created
  // in the active account, and B has no such label.
  it('creates and lists a label in the named account only', async () => {
    expect(await call('labels:create', { name: 'Clients' }, 'acct-b')).toMatchObject({ success: true });
    expect((await b.getLabels()).map((l) => l.name)).toEqual(['Clients']);
    expect(await a.getLabels()).toEqual([]);
    expect((await call('labels:list', 'acct-b')).data.map((l: { name: string }) => l.name)).toEqual(['Clients']);
    expect((await call('labels:list', 'acct-a')).data).toEqual([]);
  });

  // Breaks: with account B unavailable, its label went into the ACTIVE
  // account (a name both can hold), and its list showed the active account's.
  it('refuses a removed or held account instead of using the active one', async () => {
    removeB();
    expect(await call('labels:create', { name: 'Clients' }, 'acct-b')).toMatchObject({ success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE });
    expect(await call('labels:list', 'acct-b')).toMatchObject({ success: false });
    expect(await a.getLabels()).toEqual([]);
    expect(h.created).toEqual([]);

    h.registry = ['acct-a', 'acct-b'];
    holdB();
    expect(await call('labels:create', { name: 'Held' }, 'acct-b')).toMatchObject({ success: false });
    expect(await a.getLabels()).toEqual([]);
  });

  // Breaks: tagging account B's message writes into the active account's DB
  // (or, unavailable, silently does nothing there instead of failing).
  it('tags the email in the named account, and refuses an unavailable one', async () => {
    expect(await call('emails:setLabel', 'b1', 'Clients', true, 'acct-b')).toEqual({ success: true });
    expect((await b.getEmail('b1'))?.tags).toContain('Clients');

    removeB();
    expect(await call('emails:setLabel', 'b1', 'Clients', true, 'acct-b')).toMatchObject({ success: false, error: expect.stringMatching(/not available/) });
    expect((await a.getEmail('a1'))?.tags ?? '').not.toContain('Clients');
  });

  // Breaks: the single-account path (no account named) stops working.
  it('uses the active account when no account is named', async () => {
    expect(await call('labels:create', { name: 'Mine' })).toMatchObject({ success: true });
    expect((await a.getLabels()).map((l) => l.name)).toEqual(['Mine']);
    expect(await b.getLabels()).toEqual([]);
  });
});

describe('filters:* — the named account only', () => {
  const matching = { matchType: 'all' as const, conditions: [{ field: 'from' as const, operator: 'contains' as const, value: SENDER }] };
  const RULE = { name: 'Newsletter', ...matching, actions: [{ type: 'markRead' as const }] };
  const unread = async (account: TestAccount['storage'], id: string) => !(await account.getEmail(id))!.tags!.includes('|read|');
  beforeEach(() => {
    accountA.run("UPDATE emails SET tags = '|INBOX|'");
    accountB.run("UPDATE emails SET tags = '|INBOX|'");
    h.engines = new Map(['acct-a', 'acct-b'].map((id) => [id, { isConnected: () => false, bulkMarkAsRead: vi.fn(async () => 'queued') }]));
  });

  // THE regression of FILTER-SAVED-IN-WRONG-ACCOUNT: "Filter messages like this" on
  // mail of account B, with A active, saved the filter in A and marked A's mail
  // read. B's went on coming in unfiltered, and nothing said so.
  it('counts, saves and applies in the named account, and leaves the active one as it was', async () => {
    await accountA.add('other', { id: 'a2', fromAddress: SENDER, tags: '|INBOX|' });
    expect(await call('filters:countMatches', matching, 'acct-b')).toEqual({ success: true, data: { count: 1 } });
    expect(await call('filters:countMatches', matching)).toEqual({ success: true, data: { count: 2 } });
    const { data: { id } } = await call('filters:create', RULE, 'acct-b');
    expect(await call('filters:applyToExisting', id, 'acct-b')).toEqual({ success: true, data: { count: 1, failed: 0 } });
    const told = (account: string) => (h.engines.get(account) as { bulkMarkAsRead: ReturnType<typeof vi.fn> }).bulkMarkAsRead.mock.calls.length;
    expect([told('acct-a'), told('acct-b')]).toEqual([0, 1]);
    expect(await unread(b, 'b1')).toBe(false);
    expect([await unread(a, 'a1'), await unread(a, 'a2')]).toEqual([true, true]);
    expect((await call('filters:list', 'acct-b')).data.map((rule: { id: string }) => rule.id)).toEqual([id]);
    expect((await call('filters:list')).data).toEqual([]);
  });

  // Breaks: switched off, sorted or deleted on another account's page, the filter
  // goes on working there, or the active account's filter of the same id goes.
  it('changes, sorts and deletes there too', async () => {
    const first = (await call('filters:create', RULE, 'acct-b')).data.id;
    const second = (await call('filters:create', { ...RULE, name: 'Second' }, 'acct-b')).data.id;
    expect(await call('filters:update', first, { enabled: false }, 'acct-b')).toMatchObject({ success: true, data: { enabled: false } });
    expect(await call('filters:reorder', [second, first], 'acct-b')).toEqual({ success: true });
    expect((await b.getFilterRules()).map((rule) => rule.id)).toEqual([second, first]);
    expect(await call('filters:update', first, { enabled: true })).toMatchObject({ success: false });
    expect(await call('filters:applyToExisting', first)).toEqual({ success: false, error: 'Filter not found' });
    await call('filters:delete', first);
    expect(await b.getFilterRules()).toHaveLength(2);
    expect(await call('filters:delete', first, 'acct-b')).toEqual({ success: true });
    expect((await b.getFilterRules()).map((rule) => rule.id)).toEqual([second]);
  });

  // Breaks: the account is removed, or held, while its filter is being written: the
  // filter lands in the active mailbox, or that one's filters are shown as its own.
  it.each([['removed', removeB], ['held', holdB]])('refuses a %s account instead of using the active one', async (_what, away) => {
    const { id } = await a.createFilterRule(RULE as never);
    away();
    for (const [channel, ...args] of [
      ['filters:list'], ['filters:countMatches', matching], ['filters:create', RULE], ['filters:update', id, { enabled: false }],
      ['filters:reorder', [id]], ['filters:applyToExisting', id], ['filters:delete', id],
    ] as [string, ...unknown[]][]) {
      expect(await call(channel, ...args, 'acct-b'), channel).toMatchObject({ success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE });
    }
    expect(await a.getFilterRules()).toEqual([expect.objectContaining({ id, enabled: true })]);
    expect(await unread(a, 'a1')).toBe(true);
    expect(h.created).toEqual([]);
  });
});

describe('drafts — thread id and Message-ID keys, the named account only (F3)', () => {
  // Breaks: a draft saved for account B's conversation is written into the
  // ACTIVE account's copy of the same thread when B is unavailable.
  it('drafts:save refuses an unavailable named account and writes nothing to the active one', async () => {
    removeB();
    const res = await saveDraft('reply from B', 'acct-b');
    expect(res).toMatchObject({ success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE });
    expect(draftRows(a)).toEqual([]);
    expect(h.created).toEqual([]);
  });

  // Breaks: the composer of account B's conversation reopens ANOTHER
  // mailbox's draft (the In-Reply-To is in both).
  it("drafts:find-for-thread finds only the named account's draft, and refuses an unavailable one", async () => {
    expect(await saveDraft('reply from A')).toMatchObject({ success: true });
    expect(await saveDraft('reply from B', 'acct-b')).toMatchObject({ success: true });
    expect((await call('drafts:find-for-thread', [PARENT], 'acct-b')).data).toMatchObject({ subject: 'reply from B' });
    expect((await call('drafts:find-for-thread', [PARENT], 'acct-a')).data).toMatchObject({ subject: 'reply from A' });

    removeB();
    const res = await call('drafts:find-for-thread', [PARENT], 'acct-b');
    expect(res).toMatchObject({ success: false });
    expect(res.data).toBeUndefined();
  });

  // Breaks: discarding account B's draft deletes the ACTIVE account's draft of
  // the same thread — the user's own unsent reply in the other mailbox.
  it("drafts:delete by thread removes only the named account's draft, and refuses an unavailable one", async () => {
    await saveAiDraft('reply from A', a);
    await saveAiDraft('reply from B', b, 'acct-b');
    expect(await call('drafts:delete', { threadId: THREAD, accountId: 'acct-b' })).toMatchObject({ success: true });
    expect(draftRows(b)).toEqual([]);
    expect(draftRows(a).map((r) => r.subject)).toEqual(['reply from A']);

    await saveAiDraft('another from B', b, 'acct-b');
    removeB();
    const res = await call('drafts:delete', { threadId: THREAD, accountId: 'acct-b' });
    expect(res).toMatchObject({ success: false, error: ACCOUNT_UNAVAILABLE_MESSAGE });
    expect(draftRows(a).map((r) => r.subject)).toEqual(['reply from A']);
  });

  // Breaks: drafts:delete used to resolve OUTSIDE its try, so a refusal would
  // reject the invoke instead of answering — the renderer saw an exception.
  it('drafts:delete answers a held account with a refusal, not a rejected promise', async () => {
    await saveAiDraft('reply from A', a);
    holdB();
    await expect(call('drafts:delete', { threadId: THREAD, accountId: 'acct-b' })).resolves.toMatchObject({ success: false });
    expect(draftRows(a).map((r) => r.subject)).toEqual(['reply from A']);
  });

  // (drafts:cleanup and its unavailable-account case are gone: nothing in the
  // app called that sweep.)

  // Breaks: after a reply sent from account B, the send path's cleanup
  // deletes the ACTIVE account's drafts of that thread when B is unavailable.
  it('deleteDraftsForThread (send path) refuses an unavailable account, deleting nothing', async () => {
    await saveAiDraft('reply from A', a);
    removeB();
    await expect(deleteDraftsForThread('acct-b', THREAD)).rejects.toThrow(ACCOUNT_UNAVAILABLE_MESSAGE);
    expect(draftRows(a).map((r) => r.subject)).toEqual(['reply from A']);

    // And with the account available, only its own drafts go.
    h.registry = ['acct-a', 'acct-b'];
    h.byId.set('acct-b', b);
    await saveAiDraft('reply from B', b, 'acct-b');
    await deleteDraftsForThread('acct-b', THREAD);
    expect(draftRows(b)).toEqual([]);
    expect(draftRows(a).map((r) => r.subject)).toEqual(['reply from A']);
  });

  // Breaks: the single-account path (no account named) stops reaching the
  // active account's drafts.
  it('uses the active account when no account is named', async () => {
    await saveAiDraft('reply from A', a);
    await saveAiDraft('reply from B', b, 'acct-b');
    expect(await call('drafts:delete', { threadId: THREAD })).toMatchObject({ success: true });
    expect(draftRows(a)).toEqual([]);
    expect(draftRows(b).map((r) => r.subject)).toEqual(['reply from B']);
  });
});
