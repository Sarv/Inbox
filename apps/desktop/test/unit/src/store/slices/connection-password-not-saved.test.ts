import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core/logger';
import { FAILURE_CODES } from '@sarvinbox/core/user-facing-error';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs } from '../../../../../../../packages/core/src/test-support/log-capture';

import { account, loadConnectionSlice, teardownStoreEnv } from './connection-slice-harness';

// R4 review, finding 2. Main's vault answers `{ success: false }` when it will
// not save a password: ACCOUNT_UNAVAILABLE when its registry was read and does
// not list the account (an add whose sign-in proof expired, ten minutes after
// its probe), no code when the registry could not be read or the write
// failed. What breaks if this file fails: that answer is ignored again, the
// typed password is saved nowhere (localStorage only ever gets it stripped),
// the account works for this session and then asks for its password at the
// next launch with nothing said — or an add whose proof expired is never
// completed (its registry row is refused for the same reason).

const NOT_CONFIGURED = { success: false, error: 'The password could not be saved for this account.', code: 'ACCOUNT_UNAVAILABLE' };
const UNREADABLE = { success: false, error: 'The password could not be saved.' };
const KEYCHAIN = { success: false, error: 'macOS Keychain is unavailable. Choose Allow Keychain access, then try again.', code: FAILURE_CODES.SECURE_STORAGE_UNAVAILABLE };

const typed = { username: 'new@example.com', host: 'imap.example.com', port: 993, secure: true, password: 'typed-pw' };
const typedSmtp = { host: 'smtp.example.com', port: 465, secure: true, username: 'new@example.com', password: 'typed-smtp-pw' };

const makeApi = (set: ReturnType<typeof vi.fn>, probe = vi.fn(async () => ({ success: true }))) => ({
  imap: { probeCredentials: probe, connect: vi.fn(async () => ({ success: true })), removeSyncProgressListener: vi.fn(), onSyncProgress: vi.fn() },
  smtp: { connect: vi.fn(async () => ({ success: true })) },
  accounts: { setActive: vi.fn(async () => ({ success: true })), save: vi.fn(async () => ({ success: true })) },
  secureCreds: { set, get: vi.fn(async () => ({ success: true, data: null })) },
});
const stubs = () => ({ loadFolders: vi.fn(async () => {}), syncEmails: vi.fn(async () => {}), loadLabels: vi.fn(async () => {}) });

/** Nothing that reached localStorage holds a typed password. */
const noPlaintextAtRest = () => {
  for (const key of ['sarvinbox-accounts', 'sarvinbox-credentials', 'sarvinbox-smtp-credentials']) {
    expect(localStorage.getItem(key) ?? '').not.toMatch(/typed-pw|typed-smtp-pw/);
  }
};

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.runOnlyPendingTimers(); vi.useRealTimers(); teardownStoreEnv(); vi.restoreAllMocks(); });

describe('adding an account whose sign-in proof expired before its password was saved', () => {
  // The add's own probe, then one more to renew main's proof; the account
  // list is sent again so its registry row is written too.
  it('signs in again, saves the password, and says nothing', async () => {
    const set = vi.fn().mockResolvedValueOnce(NOT_CONFIGURED).mockResolvedValue({ success: true });
    const api = makeApi(set);
    const { state } = await loadConnectionSlice(stubs(), api);

    await state.addAccount(typed);

    const id = state.accounts[0].id;
    expect(api.imap.probeCredentials).toHaveBeenCalledTimes(2);
    expect(api.imap.probeCredentials).toHaveBeenLastCalledWith(typed, id);
    expect(set).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenLastCalledWith(id, { imap: expect.objectContaining({ password: 'typed-pw', host: 'imap.example.com' }) });
    expect(api.accounts.save).toHaveBeenCalled();
    expect(state.secretsNotSaved).toEqual([]);
    noPlaintextAtRest();
  });

  // Transient: the server blipped on the second sign-in. The user is told,
  // and "Try again" (signing in again, then saving) completes it.
  it('says so when signing in again fails, and Try again completes it', async () => {
    const set = vi.fn().mockResolvedValueOnce(NOT_CONFIGURED).mockResolvedValueOnce(NOT_CONFIGURED).mockResolvedValue({ success: true });
    const probe = vi.fn().mockResolvedValueOnce({ success: true }).mockRejectedValueOnce(new Error('ETIMEDOUT')).mockResolvedValue({ success: true });
    const api = makeApi(set, probe);
    const { state } = await loadConnectionSlice(stubs(), api);

    await state.addAccount(typed);
    const id = state.accounts[0].id;
    expect(state.secretsNotSaved).toEqual([{ accountId: id, kind: 'imap', detail: null, adding: true }]);
    noPlaintextAtRest();

    api.accounts.save.mockClear();
    await expect(state.retrySecretSaves()).resolves.toBe(true);
    expect(probe).toHaveBeenCalledTimes(3);
    // Sent again after the fresh proof, so main writes the row it refused.
    expect(api.accounts.save).toHaveBeenCalledOnce();
    expect(set).toHaveBeenLastCalledWith(id, { imap: expect.objectContaining({ password: 'typed-pw' }) });
    expect(state.secretsNotSaved).toEqual([]);

    // Idempotent re-run: nothing left to send.
    set.mockClear();
    await expect(state.retrySecretSaves()).resolves.toBe(true);
    expect(set).not.toHaveBeenCalled();
  });

  // Permanent: the password no longer signs in. Nothing is retried in a loop.
  it('signs in again once only, and keeps the notice when that is refused', async () => {
    const set = vi.fn().mockResolvedValue(NOT_CONFIGURED);
    const probe = vi.fn().mockResolvedValueOnce({ success: true }).mockResolvedValue({ success: false, error: 'The server did not accept the sign-in.' });
    const { state } = await loadConnectionSlice(stubs(), makeApi(set, probe));

    await state.addAccount(typed);

    expect(probe).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenCalledOnce();
    expect(state.secretsNotSaved).toHaveLength(1);
  });
});

describe('a password the vault refused for an account already configured', () => {
  const existing = account('acct-a', { email: 'a@example.com', imapConfig: { username: 'a@example.com', host: 'imap.example.com' } });
  const retyped = { username: 'a@example.com', host: 'imap.example.com', port: 993, secure: true, password: 'typed-pw' };

  // An unreadable registry is not "not configured": no second sign-in.
  it('records the refusal without signing in again, and keeps no plaintext', async () => {
    const api = makeApi(vi.fn().mockResolvedValue(UNREADABLE));
    const { state } = await loadConnectionSlice({ ...stubs(), accounts: [existing], activeAccountId: 'acct-a' }, api);

    await state.connect(retyped);

    expect(api.imap.probeCredentials).not.toHaveBeenCalled();
    expect(state.secretsNotSaved).toEqual([{ accountId: 'acct-a', kind: 'imap', detail: null, adding: false }]);
    // The session still works from memory.
    expect(state.connected).toBe(true);
    expect(state.imapConfig.password).toBe('typed-pw');
    noPlaintextAtRest();
  });

  // ACCOUNT_UNAVAILABLE for a listed account (removed meanwhile): signing in
  // again would file a password for an account main no longer has.
  it('does not sign in again for an account that is not being added', async () => {
    const api = makeApi(vi.fn().mockResolvedValue(NOT_CONFIGURED));
    const { state } = await loadConnectionSlice({ ...stubs(), accounts: [existing], activeAccountId: 'acct-a' }, api);
    await state.connect(retyped);
    expect(api.imap.probeCredentials).not.toHaveBeenCalled();
    expect(state.secretsNotSaved).toEqual([{ accountId: 'acct-a', kind: 'imap', detail: null, adding: false }]);
  });

  // A refusal naming its cause shows main's own (fixed) sentence.
  it('keeps the keychain sentence for the banner', async () => {
    const { state } = await loadConnectionSlice({ ...stubs(), accounts: [existing], activeAccountId: 'acct-a' }, makeApi(vi.fn().mockResolvedValue(KEYCHAIN)));
    await state.connect(retyped);
    expect(state.secretsNotSaved[0].detail).toBe(KEYCHAIN.error);
  });

  it('reads a throwing call as refused', async () => {
    const { state } = await loadConnectionSlice({ ...stubs(), accounts: [existing], activeAccountId: 'acct-a' }, makeApi(vi.fn().mockRejectedValue(new Error('IPC down'))));
    await state.connect(retyped);
    expect(state.secretsNotSaved).toHaveLength(1);
  });

  // A saved account's config is stripped: no secret, nothing sent, nothing to say.
  it('says nothing for a reconnect that carries no password', async () => {
    const set = vi.fn();
    const { state } = await loadConnectionSlice({ ...stubs(), accounts: [existing], activeAccountId: 'acct-a' }, makeApi(set));
    await state.connect(existing.imapConfig);
    expect(set).not.toHaveBeenCalled();
    expect(state.secretsNotSaved).toEqual([]);
  });

  // Breaks: the banner stays up after the password was saved.
  it('clears the entry once a later save succeeds', async () => {
    const set = vi.fn().mockResolvedValueOnce(UNREADABLE).mockResolvedValue({ success: true });
    const { state } = await loadConnectionSlice({ ...stubs(), accounts: [existing], activeAccountId: 'acct-a' }, makeApi(set));
    await state.connect(retyped);
    expect(state.secretsNotSaved).toHaveLength(1);
    await state.connect(retyped);
    expect(state.secretsNotSaved).toEqual([]);
  });

  it('never logs the password or the address', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      const { state } = await loadConnectionSlice({ ...stubs(), accounts: [existing], activeAccountId: 'acct-a' }, makeApi(vi.fn().mockResolvedValue(UNREADABLE)));
      await state.connect(retyped);
      expect(logs.containing('typed-pw')).toEqual([]);
      const line = logs.containing('was not saved');
      expect(line).toHaveLength(1);
      expect(line[0]).not.toMatch(/a@example\.com|acct-a\b/);
    } finally {
      logs.stop();
    }
  });
});

describe('a sending password the vault refused', () => {
  const sender = account('acct-a', { email: 'new@example.com', imapConfig: { username: 'new@example.com', host: 'imap.example.com' } });

  it('records it, keeps no plaintext, and Try again saves it from memory', async () => {
    const set = vi.fn().mockResolvedValueOnce(UNREADABLE).mockResolvedValue({ success: true });
    const api = makeApi(set);
    const { state } = await loadConnectionSlice({ accounts: [sender], activeAccountId: 'acct-a' }, api);

    await state.connectSmtp(typedSmtp);

    expect(state.secretsNotSaved).toEqual([{ accountId: 'acct-a', kind: 'smtp', detail: null, adding: false }]);
    expect(api.imap.probeCredentials).not.toHaveBeenCalled();
    noPlaintextAtRest();

    await expect(state.retrySecretSaves()).resolves.toBe(true);
    expect(set).toHaveBeenLastCalledWith('acct-a', { smtp: expect.objectContaining({ password: 'typed-smtp-pw', host: 'smtp.example.com' }) });
    expect(state.secretsNotSaved).toEqual([]);
  });
});

describe('Try again across accounts', () => {
  const a = account('acct-a', { imapConfig: { username: 'a@example.com', host: 'imap.a.com', password: 'typed-pw' } });
  const b = account('acct-b', { imapConfig: { username: 'b@example.com', host: 'imap.b.com', password: 'typed-pw-b' } });

  // Multi-account: each entry is retried on its own; one still refused stays.
  it('saves what it can and keeps the rest', async () => {
    const set = vi.fn(async (id: string) => (id === 'acct-b' ? UNREADABLE : { success: true }));
    const { state } = await loadConnectionSlice({
      accounts: [a, b], activeAccountId: 'acct-a',
      secretsNotSaved: [
        { accountId: 'acct-a', kind: 'imap', detail: null, adding: false },
        { accountId: 'acct-b', kind: 'imap', detail: null, adding: false },
      ],
    }, makeApi(set));

    await expect(state.retrySecretSaves()).resolves.toBe(false);

    expect(set).toHaveBeenCalledTimes(2);
    expect(state.secretsNotSaved).toEqual([{ accountId: 'acct-b', kind: 'imap', detail: null, adding: false }]);
  });

  it('drops an entry for an account that is gone, and one with no password left in memory stays', async () => {
    const stripped = account('acct-c', { imapConfig: { username: 'c@example.com', host: 'imap.c.com' } });
    const set = vi.fn();
    const { state } = await loadConnectionSlice({
      accounts: [stripped], activeAccountId: 'acct-other',
      secretsNotSaved: [
        { accountId: 'acct-gone', kind: 'imap', detail: null, adding: false },
        { accountId: 'acct-c', kind: 'imap', detail: null, adding: false },
      ],
    }, makeApi(set));

    await expect(state.retrySecretSaves()).resolves.toBe(false);

    expect(set).not.toHaveBeenCalled();
    expect(state.secretsNotSaved.map((entry: { accountId: string }) => entry.accountId)).toEqual(['acct-c']);
  });

  it('dismiss forgets every entry', async () => {
    const { state } = await loadConnectionSlice({
      accounts: [a], secretsNotSaved: [{ accountId: 'acct-a', kind: 'imap', detail: null, adding: false }],
    }, makeApi(vi.fn()));
    state.dismissSecretsNotSaved();
    expect(state.secretsNotSaved).toEqual([]);
  });
});

// R4 follow-up (4d). An older build left account A's password and sending
// password in the legacy single-account keys, and this session's vault write
// of them was refused (keychain locked): those keys are the ONLY copy. Adding
// a brand-new account and switching to one with no sending set up both
// cleared the legacy sending key. Breaks: A's sending password is gone, with
// nothing said, and the next launch has nothing to migrate.
describe('an older build\'s legacy keys whose vault write was refused', () => {
  const legacyImap = { host: 'imap.a.example', username: 'a@a.example', password: 'legacy-pw' };
  const legacySmtp = { host: 'smtp.a.example', port: 465, secure: true, username: 'a@a.example', password: 'legacy-smtp' };
  const seed = () => {
    localStorage.setItem('sarvinbox-credentials', JSON.stringify(legacyImap));
    localStorage.setItem('sarvinbox-smtp-credentials', JSON.stringify(legacySmtp));
  };
  /** The vault refuses the legacy secrets and takes everything else. */
  const vaultRefusingLegacy = () => vi.fn(async (_id: string, secrets: { imap?: { password?: string } }) =>
    (secrets?.imap?.password === 'legacy-pw' ? { success: false } : { success: true }));
  const expectLegacyKept = () => {
    expect(localStorage.getItem('sarvinbox-credentials')).toContain('legacy-pw');
    expect(localStorage.getItem('sarvinbox-smtp-credentials')).toContain('legacy-smtp');
  };

  it('keeps them when a brand-new account is added', async () => {
    const api = makeApi(vaultRefusingLegacy());
    const { state } = await loadConnectionSlice(stubs(), api, { seed });
    // The same module instance the slice imported (the harness reset the registry).
    const helpers = await import('../../../../../src/store/helpers');
    await helpers.migrateCredentialsToVault([]);

    await state.addAccount(typed);

    expect(state.accounts.map((a: { email: string }) => a.email)).toEqual(['new@example.com']);
    expectLegacyKept();
  });

  it('keeps them when switching to an account with no sending set up', async () => {
    const api = {
      ...makeApi(vaultRefusingLegacy()),
      imap: { isConnected: vi.fn(async () => ({ success: true, data: true })) },
    };
    const b = account('acct-b', { imapConfig: { host: 'imap.b.example', username: 'b@b.example', authMethod: 'password' } });
    const { state } = await loadConnectionSlice({
      ...stubs(), accounts: [account('acct-a'), b], activeAccountId: 'acct-a', startIdle: vi.fn(async () => {}), syncSingleFolder: vi.fn(async () => {}),
    }, api, { seed });
    const helpers = await import('../../../../../src/store/helpers');
    await helpers.migrateCredentialsToVault([]);

    await expect(state.selectAccount('acct-b')).resolves.toBe(true);

    expect(state.activeAccountId).toBe('acct-b');
    expect(state.smtpConfigured).toBe(false);
    expectLegacyKept();
  });

  // Removing sending for the account the copy belongs to is a deletion of it.
  it('lets Remove sending delete the copy of that account\'s own sending login', async () => {
    const a = account('acct-a', { imapConfig: legacyImap, smtpConfig: { ...legacySmtp, password: undefined }, smtpConfigured: true });
    const api = { ...makeApi(vaultRefusingLegacy()), smtp: { disconnect: vi.fn(async () => ({ success: true })) } };
    const { state } = await loadConnectionSlice({ ...stubs(), accounts: [a], activeAccountId: 'acct-a' }, api, { seed });
    const helpers = await import('../../../../../src/store/helpers');
    await helpers.migrateCredentialsToVault([]);

    await state.removeSmtp();

    expect(localStorage.getItem('sarvinbox-smtp-credentials')).toBeNull();
    expect(localStorage.getItem('sarvinbox-credentials')).toContain('legacy-pw');
  });
});
