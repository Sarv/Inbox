import { afterEach, describe, expect, it, vi } from 'vitest';

import { account, loadConnectionSlice, teardownStoreEnv } from './connection-slice-harness';

/**
 * Whether the open account can send, as Settings → Accounts shows it.
 *
 * What breaks if this file goes red: "Connected" for sending that was refused, a
 * reason that belongs to another account, or a server's raw answer on the page.
 */
const SMTP = { host: 'smtp.example.org', port: 465, username: 'a@example.com' };
const apiWith = (connect: () => Promise<unknown>, saved = true) => ({
  smtp: { connect: vi.fn(connect) },
  accounts: { save: vi.fn(async () => ({ success: true })), setActive: vi.fn(async () => ({ success: true })) },
  secureCreds: { hasPassword: vi.fn(async () => ({ success: true, data: saved })), set: vi.fn(async () => ({ success: true, data: { stored: true } })) },
  imap: { connect: vi.fn(async () => ({ success: true })), removeSyncProgressListener: vi.fn(), onSyncProgress: vi.fn() },
});
const load = (connect: () => Promise<unknown>, over: Record<string, unknown> = {}, saved = true) => loadConnectionSlice({
  accounts: [account('a', { smtpConfig: SMTP, smtpConfigured: true }), account('b')], activeAccountId: 'a', smtpConfig: SMTP, smtpConfigured: true, smtpConnected: false, ...over,
}, apiWith(connect, saved));
const tried = (state: any, config?: unknown) => state.connectSmtp(config).then(() => 'worked', () => 'failed');

afterEach(() => { teardownStoreEnv(); vi.restoreAllMocks(); });

describe('a check of the saved sending settings', () => {
  it('has said nothing until it ends, and nothing once it passed', async () => {
    const { state } = await load(async () => ({ success: true }));
    expect(state).toMatchObject({ smtpConnected: false, smtpError: null });
    expect(await tried(state)).toBe('worked');
    expect(state).toMatchObject({ smtpConnected: true, smtpError: null });
  });

  // Breaks: sending that worked this morning and is refused now still reads "Connected",
  // and the next message is not even tried again first.
  it('keeps main’s sentence and is no longer connected when it is refused, until one passes', async () => {
    let answer: unknown = { success: false, error: 'The outgoing server did not accept the password.' };
    const { state } = await load(async () => answer, { smtpConnected: true });
    expect(await tried(state)).toBe('failed');
    expect(state).toMatchObject({ smtpConnected: false, smtpError: 'The outgoing server did not accept the password.' });
    answer = { success: true };
    await tried(state);
    expect(state).toMatchObject({ smtpConnected: true, smtpError: null });
  });

  // Breaks: "Error invoking remote method 'smtp:connect': …" on the page.
  it('says that it could not be checked when main gave no reason', async () => {
    for (const connect of [async () => ({ success: false }), async () => { throw new Error("Error invoking remote method 'smtp:connect'"); }]) {
      const { state } = await load(connect);
      await tried(state);
      expect(state.smtpError).toBe('Sending could not be checked just now. Try again in a moment.');
      teardownStoreEnv();
    }
  });

  // Breaks: an account without a sending password says "Not checked yet" after every check.
  it('says that no password is saved, without asking the server', async () => {
    const { state } = await load(async () => ({ success: true }), {}, false);
    expect(await tried(state)).toBe('failed');
    expect(state.smtpError).toBe('No password for sending is saved on this device. Enter it under “Edit sending”.');
    expect((window as any).electronAPI.smtp.connect).not.toHaveBeenCalled();
  });

  // Breaks: a typing mistake in the setup form marks the saved, working settings as broken.
  it('leaves the reason alone for settings that are only tried in a form', async () => {
    const { state } = await load(async () => ({ success: false, error: 'Refused.' }));
    expect(await tried(state, { ...SMTP, password: 'wrong' })).toBe('failed');
    expect(state.smtpError).toBeNull();
    const { state: noPassword } = await load(async () => ({ success: true }), {}, false);
    expect(await tried(noPassword, SMTP)).toBe('failed');
    expect(noPassword.smtpError).toBeNull();
  });
});

describe('several accounts', () => {
  // Breaks: account A's answer, arriving after the user went to B, says that B can
  // (or cannot) send, or writes A's sending server into B.
  it.each([
    ['passed', { success: true }],
    ['failed', { success: false, error: 'Refused.' }],
  ])('keeps a check that %s late away from the account on screen', async (_how, answer) => {
    let answerNow!: () => void;
    const { state } = await load(() => new Promise((resolve) => { answerNow = () => resolve(answer); }));
    const check = tried(state);
    await vi.waitFor(() => expect(answerNow).toBeDefined());
    Object.assign(state, { activeAccountId: 'b', smtpConfig: null, smtpConnected: false, smtpError: null });
    answerNow();
    await check;
    expect(state).toMatchObject({ smtpConnected: false, smtpError: null, smtpConfig: null });
    expect(state.accounts.find((a: any) => a.id === 'b').smtpConfig).toBeNull();
    expect(state.accounts.find((a: any) => a.id === 'a').smtpConfig).toMatchObject({ host: SMTP.host });
  });

  // Breaks: main got through by itself, the mail left, and the account's page still says "Cannot send"; or the page of
  // the account on screen says "Connected" for another one.
  it('shows that main has connected sending, for the account on screen only', async () => {
    const refused = { smtpError: 'Refused.', smtpSecurityIssue: 'The server would not encrypt.' };
    const { state } = await load(async () => ({ success: true }), refused);
    state.noteSendingConnected('b');
    expect(state).toMatchObject({ smtpConnected: false, ...refused });
    state.noteSendingConnected('a');
    expect(state).toMatchObject({ smtpConnected: true, smtpError: null, smtpSecurityIssue: null });
  });

  // Breaks: the reason of the account before stands under the one opened now.
  it('forgets the reason on a switch', async () => {
    const { state } = await load(async () => ({ success: true }), { smtpError: 'Refused.', loadFolders: vi.fn(async () => undefined), syncEmails: vi.fn(async () => undefined), setSyncStatus: vi.fn() });
    const { followActiveAccount } = await import('../../../../../src/store/slices/connection-slice');
    const wrapped = followActiveAccount((patch: any) => { Object.assign(state, typeof patch === 'function' ? patch(state) : patch); }, () => state);
    wrapped({ activeAccountId: 'b' } as never);
    expect(state.smtpError).toBeNull();
  });
});
