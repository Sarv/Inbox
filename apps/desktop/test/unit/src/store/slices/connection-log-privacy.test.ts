import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../../../../../packages/core/src/test-support/log-capture';

import { loadConnectionSlice, teardownStoreEnv } from './connection-slice-harness';

// R4 follow-up (4b). The connection slice's connect, SMTP connect and the two
// account self-heals wrote raw `console.*` lines with the user's address (the
// IMAP username, a re-hydrated account's email), the whole IPC answer, and a
// caught error's message. A release forwards the renderer's console to
// app.log, which users attach to bug reports (CLAUDE.md, Logging). What breaks
// if this file fails: an address, or a server's own words, are written to
// app.log again on every connect.

/** The address: its local part alone is the user's name. */
const LOCAL = 'sentinel.person';
const ADDRESS = `${LOCAL}@private-example.org`;
/** Words a server (or main) put in an answer: never ours to log. */
const SERVER_WORDS = 'SENTINEL-server-said-hello';

const imap = { username: ADDRESS, host: 'imap.private-example.org', port: 993, secure: true, password: 'typed-pw' };
const smtp = { host: 'smtp.private-example.org', port: 465, secure: true, username: ADDRESS, password: 'typed-smtp-pw' };

const makeApi = () => ({
  imap: { connect: vi.fn(async () => ({ success: true })), removeSyncProgressListener: vi.fn(), onSyncProgress: vi.fn() },
  smtp: { connect: vi.fn(async () => ({ success: true })) },
  accounts: {
    setActive: vi.fn(async () => ({ success: true })),
    save: vi.fn(async () => ({ success: true })),
    list: vi.fn(async () => ({ success: true, data: [] })),
    getActive: vi.fn(async () => ({ success: true, data: null })),
  },
  oauth: { listAccounts: vi.fn(async () => ({ success: true, data: [] })) },
  secureCreds: { set: vi.fn(async () => ({ success: true })), get: vi.fn(async () => ({ success: true, data: null })) },
});
const stubs = () => ({ loadFolders: vi.fn(async () => {}), syncEmails: vi.fn(async () => {}), loadLabels: vi.fn(async () => {}) });

let logs: CapturedLogs;
beforeEach(() => { vi.useFakeTimers(); logs = captureLogs({ setLogSink, setLogLevel, getLogLevel }); });
afterEach(() => { logs.stop(); vi.runOnlyPendingTimers(); vi.useRealTimers(); teardownStoreEnv(); vi.restoreAllMocks(); });

/** Nothing captured names the user or quotes the server; the lines still say what happened. */
const expectPrivate = () => {
  expect(logs.containing(LOCAL)).toEqual([]);
  expect(logs.containing(SERVER_WORDS)).toEqual([]);
  expect(logs.containing('typed-pw')).toEqual([]);
  expect(logs.lines.filter((line) => line.includes('[CONSOLE.'))).toEqual([]);
};

describe('connect', () => {
  it('logs the account label and the host, never the address or the answer', async () => {
    const api = makeApi();
    api.imap.connect.mockResolvedValue({ success: true, data: { username: ADDRESS, note: SERVER_WORDS } } as never);
    const { state } = await loadConnectionSlice(stubs(), api);

    await state.connect(imap);

    expectPrivate();
    // Not vacuous: the lines are there, as labels.
    expect(logs.containing('connect acct#').length).toBeGreaterThan(0);
    expect(logs.containing('imap.private-example.org').length).toBeGreaterThan(0);
  });

  // Permanent (a refused sign-in) and transient (the IPC itself failing): the
  // failure line is its kind, never its message.
  it.each([
    ['a refusal main answered', (api: ReturnType<typeof makeApi>) => api.imap.connect.mockResolvedValue({ success: false, error: `${SERVER_WORDS} ${ADDRESS}`, code: 'AUTH_REFUSED' } as never), 'AUTH_REFUSED'],
    ['a call that threw', (api: ReturnType<typeof makeApi>) => api.imap.connect.mockRejectedValue(Object.assign(new Error(`${SERVER_WORDS} ${ADDRESS}`), { code: 'ETIMEDOUT' })), 'ETIMEDOUT'],
  ])('logs %s by its code', async (_name, arrange, code) => {
    const api = makeApi();
    arrange(api);
    const { state } = await loadConnectionSlice(stubs(), api);

    await expect(state.connect(imap)).rejects.toThrow();

    expectPrivate();
    // Of an account that is only being added, so nothing tries it again.
    expect(logs.containing(`failed: ${code}`)).toHaveLength(1);
    expect(logs.containing('will retry')).toEqual([]);
  });

  // Breaks: app.log promises another try after a refusal, where none comes, or
  // does not say that an outage is tried again.
  it.each([['AUTH_REFUSED', false], ['CERTIFICATE_UNTRUSTED', false], ['NETWORK_UNREACHABLE', true]])('of a saved account says whether %s is tried again: %s', async (code, isTriedAgain) => {
    const api = makeApi();
    api.imap.connect.mockResolvedValue({ success: false, error: SERVER_WORDS, code } as never);
    const { state } = await loadConnectionSlice({ ...stubs(), accounts: [{ id: 'acct-sentinel', email: ADDRESS, imapConfig: imap, smtpConfig: null, smtpConfigured: false }], activeAccountId: 'acct-sentinel' }, api);

    await expect(state.connect(imap, { accountId: 'acct-sentinel', automatic: true })).rejects.toThrow();

    expectPrivate();
    expect(logs.containing(`failed${isTriedAgain ? ' (reconnect will retry)' : ''}: ${code}`)).toHaveLength(1);
  });

  it('logs a background sync that fails after connecting by its kind', async () => {
    const api = makeApi();
    const { state } = await loadConnectionSlice({ ...stubs(), syncEmails: vi.fn(async () => { throw new Error(`${SERVER_WORDS} ${ADDRESS}`); }) }, api);

    await state.connect(imap);
    await vi.runOnlyPendingTimersAsync();

    expectPrivate();
    expect(logs.containing('background sync after connecting acct#')).toHaveLength(1);
  });
});

describe('connectSmtp', () => {
  it('logs the account label and the host, never the address', async () => {
    const api = makeApi();
    const { state } = await loadConnectionSlice({ ...stubs(), activeAccountId: 'acct-sentinel.person-private-example.org--imap.private-example.org' }, api);

    await state.connectSmtp(smtp);

    expectPrivate();
    expect(logs.containing('SMTP connect acct#')).toHaveLength(1);
    expect(logs.containing('smtp.private-example.org')).toHaveLength(1);
  });

  it('logs a refused SMTP connect by its kind, never the answer', async () => {
    const api = makeApi();
    api.smtp.connect.mockResolvedValue({ success: false, error: `${SERVER_WORDS} ${ADDRESS}`, code: 'AUTH_REFUSED' } as never);
    const { state } = await loadConnectionSlice({ ...stubs(), activeAccountId: 'acct-sentinel.person-private-example.org--imap.private-example.org' }, api);

    await expect(state.connectSmtp(smtp)).rejects.toThrow();

    expectPrivate();
    // Changed deliberately: the line named only the class ("Error"), whatever had
    // happened. It carries main's code for it now.
    expect(logs.containing('SMTP connect failed: AUTH_REFUSED')).toHaveLength(1);
  });
});

describe('the account self-heals at startup', () => {
  // Multi-account: a row re-added from main is named by its label.
  it('names a re-hydrated OAuth account by its label', async () => {
    const api = makeApi();
    api.oauth.listAccounts.mockResolvedValue({ success: true, data: [{ provider: 'gmail', email: `${LOCAL}@gmail.com` }] } as never);
    const { state } = await loadConnectionSlice(stubs(), api);

    await state.reconcileOAuthAccounts();

    expect(state.accounts).toHaveLength(1);
    expectPrivate();
    expect(logs.containing('Re-hydrated OAuth account acct#')).toHaveLength(1);
  });

  it('names an account hydrated from the registry by its label', async () => {
    const api = makeApi();
    const id = 'acct-sentinel.person-private-example.org--imap.private-example.org';
    api.accounts.list.mockResolvedValue({ success: true, data: [{ id, email: ADDRESS, imapConfig: { host: imap.host, username: ADDRESS } }] } as never);
    const { state } = await loadConnectionSlice(stubs(), api);

    await state.hydrateAccountsFromDb();

    expect(state.accounts.map((a: { id: string }) => a.id)).toEqual([id]);
    expectPrivate();
    expect(logs.containing('Hydrated account acct#')).toHaveLength(1);
  });

  // Transient: main could not be asked. The line is its kind, never its message.
  it.each(['reconcileOAuthAccounts', 'hydrateAccountsFromDb'] as const)('logs %s failing by its kind', async (method) => {
    const api = makeApi();
    const boom = Object.assign(new Error(`${SERVER_WORDS} ${ADDRESS}`), { code: 'ECONNRESET' });
    api.oauth.listAccounts.mockRejectedValue(boom);
    api.accounts.list.mockRejectedValue(boom);
    const { state } = await loadConnectionSlice(stubs(), api);

    await state[method]();

    expectPrivate();
    expect(logs.containing(`${method} failed: ECONNRESET`)).toHaveLength(1);
  });
});
