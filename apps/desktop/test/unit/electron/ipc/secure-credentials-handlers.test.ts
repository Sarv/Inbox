import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: the renderer — which also renders untrusted
// email HTML, and which DevTools could reach — regains an IPC that returns
// decrypted mailbox passwords, bypassing the Touch ID gate on `reveal`
// (CASA H-1); or saved secrets lose the host they're bound to.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: any[]) => any>(),
  set: vi.fn(async () => {}),
  get: vi.fn(async () => ({ imap: { password: 'pw', host: 'imap.x.com' } })),
  requestAccess: vi.fn(async () => ({ outcome: 'authorized', status: 0, restarting: true })),
  del: vi.fn(async () => {}),
  registry: [] as Array<{ id: string; email: string; imapConfig?: { host?: string }; smtpConfig?: { host?: string } }>,
  registryThrows: false,
  verified: new Set<string>(),
  backup: vi.fn(),
  canPrompt: vi.fn(() => true),
  prompt: vi.fn(async (_reason: string) => {}),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => h.handlers.set(name, fn) },
  systemPreferences: { canPromptTouchID: h.canPrompt, promptTouchID: h.prompt },
}));
vi.mock('@sarvinbox/core', async () => ({
  // The real error helpers: a failure's answer and log line are built from them.
  ...(await import('../../../helpers/core-log-helpers')),
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  // The THROWING reader: an unreadable registry must refuse, never read as "not configured".
  readRegistryAccounts: () => {
    if (h.registryThrows) throw Object.assign(new Error('SENTINEL SQLITE_NOTADB /Users/sentinel/core.db'), { code: 'SQLITE_NOTADB' });
    return h.registry;
  },
}));
vi.mock('../../../../electron/services/core-db', () => ({ backupCoreDbSoon: h.backup }));
vi.mock('../../../../electron/services/account-add-proof', () => ({
  hasVerifiedAccount: (id: string) => h.verified.has(id),
}));
vi.mock('../../../../electron/services/secure-credential-store', () => ({
  setAccountSecrets: h.set,
  getAccountSecrets: h.get,
  deleteAccountSecrets: h.del,
  hasAccountSecrets: vi.fn(async () => true),
  isSecureStorageAvailable: () => true,
}));
vi.mock('../../../../electron/services/secure-storage-status', () => ({
  getSecureStorageStatus: () => ({
    platform: 'darwin', keyStore: 'unavailable', databaseKey: 'encrypted', databaseKeyProtection: 'encrypted', databaseReadable: false,
    stores: [{ id: 'credentials', envelope: 'unknown', protection: 'encrypted', protectedByDatabase: true, label: 'Saved passwords' }],
  }),
}));
vi.mock('../../../../electron/services/secure-storage-access', () => ({ requestSecureStorageAccess: h.requestAccess }));

import { registerSecureCredentialsHandlers, revealPromptReason } from '../../../../electron/ipc/secure-credentials-handlers';

const call = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!({}, ...args);
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const onPlatform = (value: string) => Object.defineProperty(process, 'platform', { ...platform, value });

beforeEach(() => {
  h.handlers.clear();
  h.set.mockClear();
  h.backup.mockClear();
  h.get.mockClear();
  h.del.mockClear();
  h.registry = [{ id: 'acct-a', email: 'a@x.com', imapConfig: { host: 'imap.x.com' }, smtpConfig: { host: 'smtp.x.com' } }];
  h.registryThrows = false;
  h.verified = new Set();
  h.canPrompt.mockReset().mockReturnValue(true);
  h.prompt.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(process, 'platform', platform);
  h.requestAccess.mockReset().mockResolvedValue({ outcome: 'authorized', status: 0, restarting: true });
  registerSecureCredentialsHandlers();
});
afterEach(() => { Object.defineProperty(process, 'platform', platform); });

describe('secure-credentials IPC surface', () => {
  // THE finding. Breaks: any renderer script can read every mailbox password.
  it('registers no handler that returns stored secrets', () => {
    expect(h.handlers.has('secureCreds:get')).toBe(false);
    // Changed deliberately (CASA 154 cleanup): secureCreds:has and
    // secureCreds:available had no caller in the app and are gone.
    expect([...h.handlers.keys()].sort()).toEqual([
      'secureCreds:delete',
      'secureCreds:hasPassword',
      'secureCreds:requestAccess',
      'secureCreds:reveal',
      'secureCreds:set',
      'secureCreds:status',
    ]);
  });

  it('requests native access without accepting a credential or returning secret values', async () => {
    const result = await h.handlers.get('secureCreds:requestAccess')!({});
    expect(result).toEqual({ success: true, data: { outcome: 'authorized', status: 0, restarting: true } });
    expect(h.requestAccess).toHaveBeenCalledWith();
    expect(h.get).not.toHaveBeenCalled();
  });

  it('does not expose native error details or credentials when authorization fails', async () => {
    h.requestAccess.mockRejectedValueOnce(new Error('synthetic-secret-native-error'));
    const result = await h.handlers.get('secureCreds:requestAccess')!({});
    expect(result.success).toBe(false);
    expect(result.error).toContain('macOS could not authorize');
    expect(JSON.stringify(result)).not.toContain('synthetic-secret-native-error');
  });

  it('returns protection metadata without passwords, token values or the database key', async () => {
    const res = await h.handlers.get('secureCreds:status')!({});
    expect(res.success).toBe(true);
    expect(res.data.databaseKey).toBe('encrypted');
    expect(res.data.stores[0].envelope).toBe('unknown');
    expect(h.get).not.toHaveBeenCalled();
    expect(JSON.stringify(res)).not.toContain('pw');
  });

  // Breaks: "is a password saved?" starts leaking the password itself.
  it('answers hasPassword with a boolean only', async () => {
    const res = await h.handlers.get('secureCreds:hasPassword')!({}, 'acct-a', 'imap');
    expect(res).toEqual({ success: true, data: true });
  });

  // Breaks: the host a secret is saved for never reaches the vault.
  it('passes the host through to the vault with the secret', async () => {
    await h.handlers.get('secureCreds:set')!({}, 'acct-a', { imap: { password: 'pw', host: 'imap.x.com' } });
    expect(h.set).toHaveBeenCalledWith('acct-a', { imap: { password: 'pw', host: 'imap.x.com' } });
  });
});

describe('a password and the backup of the saved data', () => {
  // Breaks: the backup has an account without the password typed after it was made, and
  // brings it back unable to send.
  it.each([
    ['one for sending, where none was saved', { smtp: { password: 'smtp-pw', host: 'smtp.x.com' } }],
    ['another one for the mailbox', { imap: { password: 'changed', host: 'imap.x.com' } }],
  ])('makes a new backup for %s', async (_what, secrets) => {
    await expect(call('secureCreds:set', 'acct-a', secrets)).resolves.toMatchObject({ success: true });
    expect(h.set.mock.invocationCallOrder[0]).toBeLessThan(h.backup.mock.invocationCallOrder[0]!);
    expect(h.backup).toHaveBeenCalledOnce();
  });
  it('makes one for the first password of an account', async () => {
    h.get.mockResolvedValueOnce(null as never);
    await call('secureCreds:set', 'acct-a', { imap: { password: 'pw', host: 'imap.x.com' } });
    expect(h.backup).toHaveBeenCalledOnce();
  });

  // Breaks: the whole file is copied and read through at every connect.
  it.each([
    ['the password it has already', { imap: { password: 'pw', host: 'imap.x.com' } }],
    ['a token, which changes every hour', { imap: { accessToken: 'token' } }],
    ['nothing', undefined],
  ])('makes none for %s', async (_what, secrets) => {
    await expect(call('secureCreds:set', 'acct-a', secrets)).resolves.toMatchObject({ success: true });
    expect(h.backup).not.toHaveBeenCalled();
  });
  it('makes none for a password that was not saved', async () => {
    h.set.mockRejectedValueOnce(new Error('locked'));
    await expect(call('secureCreds:set', 'acct-a', { smtp: { password: 'smtp-pw' } })).resolves.toMatchObject({ success: false });
    expect(h.backup).not.toHaveBeenCalled();
  });
});

describe('secureCreds:set / delete — only a configured account, or the one being added (CASA 3.1.4)', () => {
  // Breaks: the window overwrites or deletes a saved password for an id that
  // is not an account (or another account's) — the vault is keyed by id only.
  it.each(['set', 'delete'] as const)('%s refuses an id that is neither configured nor being added', async (op) => {
    const res = op === 'set' ? await call('secureCreds:set', 'acct-stranger', { imap: { password: 'pw' } }) : await call('secureCreds:delete', 'acct-stranger');
    // Coded ACCOUNT_UNAVAILABLE: the registry was read and does not list it.
    // Breaks too if the startup vault migration cannot tell this settled
    // refusal from an unreadable registry (which carries no code, below).
    expect(res).toMatchObject({ success: false, code: 'ACCOUNT_UNAVAILABLE' });
    expect(h.set).not.toHaveBeenCalled();
    expect(h.del).not.toHaveBeenCalled();
  });

  // Breaks: the add flow cannot vault the new account's password — it saves
  // it after its first connect, BEFORE the registry row exists.
  it('admits the account an add is completing (main saw it sign in)', async () => {
    h.verified.add('acct-new');
    expect(await call('secureCreds:set', 'acct-new', { imap: { password: 'pw', host: 'imap.new.com' } })).toMatchObject({ success: true });
    expect(h.set).toHaveBeenCalledWith('acct-new', { imap: { password: 'pw', host: 'imap.new.com' } });
  });

  // Breaks: a configured account cannot change or forget its password.
  it('admits a configured account', async () => {
    expect(await call('secureCreds:set', 'acct-a', { smtp: { password: 'pw' } })).toMatchObject({ success: true });
    expect(await call('secureCreds:delete', 'acct-a')).toEqual({ success: true });
    expect(h.del).toHaveBeenCalledWith('acct-a');
  });

  // Breaks: an unreadable registry reads as "configured" (a write goes
  // through for any id) or the error's text reaches the window.
  it.each(['set', 'delete'] as const)('%s refuses when the registry cannot be read, in fixed words', async (op) => {
    h.registryThrows = true;
    const res = op === 'set' ? await call('secureCreds:set', 'acct-a', { imap: { password: 'pw' } }) : await call('secureCreds:delete', 'acct-a');
    expect(res).toEqual({ success: false, error: op === 'set' ? 'The password could not be saved.' : 'The saved password could not be deleted.' });
    expect(JSON.stringify(res)).not.toContain('SENTINEL');
    expect(h.set).not.toHaveBeenCalled();
    expect(h.del).not.toHaveBeenCalled();
  });

  // Breaks (CASA 6.2.1): a keychain or file error's text reaches the window.
  it('answers a failed vault write with a fixed sentence', async () => {
    h.set.mockRejectedValueOnce(new Error('SENTINEL keychain refused /Users/sentinel'));
    expect(await call('secureCreds:set', 'acct-a', { imap: { password: 'pw' } })).toEqual({ success: false, error: 'The password could not be saved.' });
  });

  // Breaks: a malformed id reaches the vault.
  it.each([undefined, '', 7, { id: 'acct-a' }])('refuses a malformed id %j', async (id) => {
    expect(await call('secureCreds:set', id, { imap: { password: 'pw' } })).toMatchObject({ success: false });
    expect(h.set).not.toHaveBeenCalled();
  });
});

describe('secureCreds:reveal — a configured account, named in the prompt', () => {
  // Breaks: Touch ID is asked for an id main does not know, or the vault is
  // read for it (a removed account's leftover entry, a crafted id).
  it('refuses an unconfigured account before any prompt', async () => {
    onPlatform('darwin');
    const res = await call('secureCreds:reveal', 'acct-stranger', 'imap');
    expect(res).toEqual({ success: false, error: 'account-unavailable', code: 'ACCOUNT_UNAVAILABLE' });
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.get).not.toHaveBeenCalled();
  });

  // Breaks: the user approves Touch ID without being told whose password
  // (and which server's) is being revealed.
  it('names the account and server in the Touch ID prompt, then reveals', async () => {
    onPlatform('darwin');
    const res = await call('secureCreds:reveal', 'acct-a', 'imap');
    expect(h.prompt).toHaveBeenCalledExactlyOnceWith('reveal the saved mailbox password for a@x.com on imap.x.com');
    expect(res).toEqual({ success: true, data: { password: 'pw' } });
  });

  // Breaks: the sending password's prompt names the wrong server, or the
  // prompt claims a server the account does not have.
  it('words the sending password\'s prompt, and leaves out a missing host', () => {
    expect(revealPromptReason({ id: 'acct-a', email: 'a@x.com', smtpConfig: { host: 'smtp.x.com' } } as never, 'smtp'))
      .toBe('reveal the saved sending password for a@x.com on smtp.x.com');
    expect(revealPromptReason({ id: 'acct-a', email: 'a@x.com' } as never, 'imap')).toBe('reveal the saved mailbox password for a@x.com');
  });

  // Breaks: the form's fixed tokens change, so VaultPasswordField shows the
  // wrong words (it branches on them).
  it('keeps its fixed answers for no biometric, a cancelled prompt and no password', async () => {
    onPlatform('linux');
    expect(await call('secureCreds:reveal', 'acct-a', 'imap')).toEqual({ success: false, error: 'biometric-unavailable' });
    onPlatform('darwin');
    h.prompt.mockRejectedValueOnce(new Error('SENTINEL LAErrorUserCancel'));
    expect(await call('secureCreds:reveal', 'acct-a', 'imap')).toEqual({ success: false, error: 'auth-cancelled' });
    h.get.mockResolvedValueOnce({ imap: { password: '', host: 'imap.x.com' } } as never);
    expect(await call('secureCreds:reveal', 'acct-a', 'imap')).toEqual({ success: false, error: 'no-stored-password' });
    expect(await call('secureCreds:reveal', 'acct-a', 'pop3')).toEqual({ success: false, error: 'no-stored-password' });
  });

  // Breaks: an unreadable registry reveals (or prompts) anyway, or its text
  // reaches the window.
  it('reveals nothing when the registry cannot be read', async () => {
    onPlatform('darwin');
    h.registryThrows = true;
    const res = await call('secureCreds:reveal', 'acct-a', 'imap');
    expect(res).toEqual({ success: false, error: 'Could not reveal the saved password.' });
    expect(h.prompt).not.toHaveBeenCalled();
  });
});

describe('secureCreds:hasPassword', () => {
  // Breaks (CASA 6.2.1): an unreadable vault's error text reaches the form.
  it('answers a failed read with a fixed sentence', async () => {
    h.get.mockRejectedValueOnce(new Error('SENTINEL vault at /Users/sentinel'));
    expect(await call('secureCreds:hasPassword', 'acct-a', 'imap')).toEqual({ success: false, error: 'Could not check for a saved password.' });
  });

  // Breaks: an unknown kind is read as one of the two.
  it('answers false for an unknown kind', async () => {
    expect(await call('secureCreds:hasPassword', 'acct-a', 'pop3')).toEqual({ success: true, data: false });
  });
});
