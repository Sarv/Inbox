import { afterEach, describe, expect, it, vi } from 'vitest';

import { account, loadConnectionSlice, teardownStoreEnv } from './connection-slice-harness';

/**
 * Sending settings that were typed but have not worked yet (`smtpDraft`), and
 * whose account a finished sending connect writes to.
 *
 * What breaks if this file fails: a setup whose sending check failed starts with
 * empty sending settings after a restart; a password ends up on disk; settings
 * that never worked are used to send; or one account gets another's settings.
 */

afterEach(teardownStoreEnv);

const typed = { host: 'smtp.x.test', port: 10465, secure: true, security: 'ssl', username: 'a@x.test', from: 'a@x.test', password: 'typed-secret', authMethod: 'password' } as never;
const imapConfig = { host: 'imap.x.test', port: 993, secure: true, username: 'a@example.com' };

const load = (over: Record<string, unknown> = {}, smtp: Record<string, unknown> = {}) => loadConnectionSlice(
  { accounts: [account('a', { imapConfig }), account('b')], activeAccountId: 'a', imapConfig, smtpConfig: null, ...over },
  {
    smtp: { connect: vi.fn(async () => ({ success: true })), disconnect: vi.fn(async () => ({ success: true })), ...smtp },
    secureCreds: { hasPassword: vi.fn(async () => ({ success: true, data: false })), set: vi.fn(async () => ({ success: true })) },
    accounts: { save: vi.fn(async () => ({ success: true })) },
  },
);
const row = (state: any, id = 'a') => state.accounts.find((item: any) => item.id === id);
const onDisk = () => (globalThis as any).localStorage.getItem('sarvinbox-accounts') as string;

describe('sending settings that have not worked yet', () => {
  // Breaks: the typed server, port and security are gone after a restart, or
  // their password is written to disk.
  it('are kept on their account without the password, and say nothing about sending being set up', async () => {
    const { state } = await load();
    state.keepSmtpDraft('a', typed);
    expect(row(state).smtpDraft).toEqual(expect.objectContaining({ host: 'smtp.x.test', port: 10465, security: 'ssl' }));
    expect(row(state)).toMatchObject({ smtpConfig: null, smtpConfigured: false });
    expect(JSON.parse(onDisk())[0].smtpDraft.host).toBe('smtp.x.test');
    expect(onDisk()).not.toContain('typed-secret');
    // Nor in the row the window hands to main and to other screens.
    expect(JSON.stringify(row(state))).not.toContain('typed-secret');
    expect(row(state, 'b').smtpDraft).toBeUndefined();
  });

  // Breaks: a second try replaces what an account sends with now, or an account
  // that is gone comes back as a row of its own.
  it('are not kept for an account that already sends, nor for one that is gone', async () => {
    const { state } = await load({ accounts: [account('a', { smtpConfigured: true, smtpConfig: { host: 'smtp.works.test' } })] });
    state.keepSmtpDraft('a', typed);
    state.keepSmtpDraft('removed', typed);
    expect(state.accounts).toHaveLength(1);
    expect(row(state).smtpDraft).toBeUndefined();
    expect(row(state).smtpConfig.host).toBe('smtp.works.test');
  });

  // Breaks: once sending works, the old wrong settings are still kept and come
  // back in a form.
  it('are dropped once sending works', async () => {
    const { state } = await load();
    state.keepSmtpDraft('a', { ...(typed as object), port: 1 } as never);
    await state.connectSmtp(typed);
    expect(row(state).smtpDraft).toBeUndefined();
    expect(JSON.parse(onDisk())[0]).not.toHaveProperty('smtpDraft');
    expect(row(state).smtpConfig.port).toBe(10465);
  });

  // Breaks: a failed check drops them.
  it('stay after a check that failed', async () => {
    const { state } = await load({}, { connect: vi.fn(async () => ({ success: false, error: 'Nothing answered on this port. Check the port.', code: 'NETWORK_TIMEOUT' })) });
    state.keepSmtpDraft('a', typed);
    await expect(state.connectSmtp(typed)).rejects.toThrow('Nothing answered on this port');
    expect(row(state).smtpDraft.host).toBe('smtp.x.test');
  });
});

describe('connectSmtp and the account it was started for', () => {
  // Breaks: the user opens another account while the check runs, and that
  // account gets the first one's sending settings: its mail leaves through them.
  it('gives a late result to its own account only', async () => {
    let answer!: (value: unknown) => void;
    const { state } = await load({}, { connect: vi.fn(() => new Promise((resolve) => { answer = resolve; })) });
    const connecting = state.connectSmtp(typed);
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    Object.assign(state, { activeAccountId: 'b', smtpConfig: null, smtpConnected: false });
    answer({ success: true });
    await connecting;
    expect(row(state)).toMatchObject({ smtpConfig: { host: 'smtp.x.test' }, smtpConfigured: true });
    expect(row(state, 'b')).toMatchObject({ smtpConfig: null, smtpConfigured: false });
    expect(state).toMatchObject({ smtpConfig: null, smtpConnected: false });
    expect(state.smtpConfigured).not.toBe(true);
  });

  // The form is closed while the check runs. Breaks: the server that worked is
  // saved, but the account still counts as not set up: the Outbox says "Sending
  // is not set up for this account" and the form starts from a guess again.
  it('marks its account as set up, whether or not the form is still there', async () => {
    const { state } = await load();
    state.keepSmtpDraft('a', typed);
    await state.connectSmtp(typed);
    expect(state).toMatchObject({ smtpConfigured: true, smtpConnected: true, smtpConfig: { host: 'smtp.x.test' } });
    expect(row(state)).toMatchObject({ smtpConfigured: true, smtpConfig: { host: 'smtp.x.test' } });
    expect(JSON.parse(onDisk())[0]).toMatchObject({ smtpConfigured: true });
    expect((globalThis as any).localStorage.getItem('sarvinbox-smtp-configured')).toBe('true');
  });

  // The app's own connect at start-up derives a server when none is saved.
  // Breaks: that guess, which the user has never seen, counts as "set up".
  it('does not count a connect nobody typed settings for', async () => {
    const { state } = await load({}, {});
    (globalThis as any).window.electronAPI.secureCreds.hasPassword = vi.fn(async () => ({ success: true, data: true }));
    await state.connectSmtp();
    expect(state.smtpConnected).toBe(true);
    expect(state.smtpConfigured).not.toBe(true);
    expect(row(state).smtpConfigured).toBe(false);
  });

  // Breaks: an app that started before its account was named (one account, no
  // pointer yet) forgets that sending is connected.
  it('still counts for the account the settings belong to when none was named yet', async () => {
    const { accountIdFor } = await import('../../../../../src/store/helpers');
    const id = accountIdFor('a@example.com', 'imap.x.test');
    const { state } = await load({ accounts: [account(id, { imapConfig })], activeAccountId: null }, {
      connect: vi.fn(async () => { state.activeAccountId = id; return { success: true }; }),
    });
    await state.connectSmtp(typed);
    expect(state).toMatchObject({ smtpConnected: true });
    expect(row(state, id).smtpConfig.host).toBe('smtp.x.test');
  });

  // Breaks: with no saved password the user reads "No sending credentials stored
  // for" with nothing after it.
  it('says that the password is missing', async () => {
    const { state } = await load();
    await expect(state.connectSmtp({ ...(typed as object), password: '' } as never)).rejects.toThrow('No password is saved for sending from this account. Enter the password.');
  });
});
