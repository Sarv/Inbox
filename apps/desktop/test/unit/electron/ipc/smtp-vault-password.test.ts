import { resolveTlsOptions } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: SMTP sending for a saved password account
// stops working now that the renderer no longer reads passwords back (main must
// inject them); or main injects a saved password for a renderer-chosen SMTP
// host, handing the user's real password to that server.
//
// The vault and binding logic are REAL (over the fake core DB); only the SMTP
// client, the account registry and the module's other edges are faked.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: any[]) => any>(),
  /** False: main's account registry cannot be read. */
  registryReadable: true,
  connect: vi.fn(async (_cfg: Record<string, unknown>) => {}),
  disconnect: vi.fn(async () => {}),
  smtpClient: null as unknown,
  /** The account whose sending slot smtp:connect fills (main's active account). */
  current: 'acct-a',
  /** Main's account registry. */
  registry: [] as Array<Record<string, unknown>>,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => h.handlers.set(name, fn) },
  dialog: {},
  app: { getPath: () => '/tmp/sarvinbox-smtp-vault-test', getName: () => 'Sarv Inbox Test', isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s: string) => Buffer.from(`${process.platform === 'linux' ? 'v11' : ''}enc(${s})`, 'utf8'),
    decryptString: (b: Buffer) => /^(?:v11)?enc\((.*)\)$/s.exec(b.toString('utf8'))![1],
  },
}));
vi.mock('@sarvinbox/core', async (orig) => ({
  ...(await orig<typeof import('@sarvinbox/core')>()),
  SMTPClient: class {
    connect = h.connect;
    disconnect = h.disconnect;
    isConnected = () => false;
  },
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => {
    if (!h.registryReadable) throw new Error('SQLITE_CANTOPEN');
    return h.registry;
  },
  registryAccountEmail: () => '',
}));
vi.mock('../../../../electron/shared', () => ({
  getStorage: vi.fn(() => null),
  getStorageFor: vi.fn(),
  getSyncEngine: vi.fn(() => null),
  getSyncEngineFor: vi.fn(),
  getSmtpClient: () => h.smtpClient,
  getSmtpClientFor: vi.fn(() => null),
  setSmtpClient: vi.fn(),
  setSmtpClientFor: vi.fn(),
  getMainWindow: vi.fn(),
  getCurrentAccountId: vi.fn(() => h.current),
}));
vi.mock('../../../../electron/services/oauth-service', () => ({
  getValidAccessToken: vi.fn(async () => 'tok'),
  getAccessTokenForMailHost: vi.fn(async () => 'oauth-token'),
}));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({ getPipelineUserName: vi.fn(() => 'Me') }));
vi.mock('../../../../electron/services/outbox-service', () => ({
  getOutboxQueue: vi.fn(),
  drainOutbox: vi.fn(async () => {}),
  getOutboxQueueForAccount: vi.fn(),
  drainOutboxForAccount: vi.fn(async () => {}),
  notifyOutboxChanged: vi.fn(),
}));
// Changed deliberately: smtp:connectFor now refuses when the account's runtime
// cannot be opened (an account the registry does not list), so the stand-in
// answers with an open runtime the way a configured account's would.
vi.mock('../../../../electron/services/accounts-runtime', () => ({
  ensureAccountRuntime: vi.fn(async () => ({ storage: {}, syncEngine: null, smtpClient: null })),
}));
vi.mock('../../../../electron/services/pgp-service', () => ({ sendTransformFor: vi.fn() }));
vi.mock('../../../../electron/ipc/follow-up-handlers', () => ({ recordFollowUpForSend: vi.fn() }));

import { connectSavedSendingAccount, registerSmtpHandlers, SEND_ACCOUNT_UNAVAILABLE_MESSAGE } from '../../../../electron/ipc/smtp-handlers';
import { resetFakeCoreDb, state as dbState } from '../../../../electron/services/__testing__/fake-core-db';
import { ensureAccountRuntime } from '../../../../electron/services/accounts-runtime';
import { getAccessTokenForMailHost } from '../../../../electron/services/oauth-service';
import { getAccountSecrets, setAccountSecrets } from '../../../../electron/services/secure-credential-store';
import { captureRegistryForLegacyBinding } from '../../../../electron/services/vault-credentials';
import { getSmtpClientFor, setSmtpClientFor } from '../../../../electron/shared';
import { FAILURE_MESSAGES } from '../../../../electron/utils/ipc-failure';

const SAVED = { host: 'smtp.x.com', port: 465, secure: true, username: 'a@x.com', authMethod: 'password' };
/** The registry row of an account sending with `smtp`. */
const rowOf = (id: string, smtp: Record<string, unknown> = SAVED) => ({
  id, email: smtp.username, imapConfig: { host: 'imap.x.com', port: 993, username: smtp.username }, smtpConfig: smtp, smtpConfigured: true,
});

// Changed deliberately (CASA 3.1.4, connect-owner.ts): smtp:connect used to
// take the password of whichever account the window named ('acct-a') while
// main's active account was another ('acct-1'), with nothing in the registry.
// That IS the gap: a saved password now goes only to the account whose sending
// slot the connect fills (the active one, or the one smtp:connectFor names),
// for its own user name and server as the registry records them.
beforeEach(async () => {
  resetFakeCoreDb();
  h.registryReadable = true;
  h.current = 'acct-a';
  h.registry = [rowOf('acct-a')];
  h.handlers.clear();
  h.connect.mockReset().mockResolvedValue(undefined);
  h.smtpClient = { connect: h.connect, isConnected: () => false };
  registerSmtpHandlers();
  await setAccountSecrets('acct-a', { smtp: { password: 'smtp-pw', host: 'smtp.x.com' } });
});

describe('smtp:connect', () => {
  // Breaks: a saved account can't send after restart (stripped config, no injection).
  it('injects the saved password for its own host', async () => {
    const res = await h.handlers.get('smtp:connect')!({}, SAVED, 'acct-a');
    expect(res).toEqual({ success: true });
    expect(h.connect).toHaveBeenCalledWith(expect.objectContaining({ host: 'smtp.x.com', password: 'smtp-pw' }));
  });

  // THE leak. Breaks: main logs in to a renderer-chosen server with the real password.
  it('refuses to inject it for another host, with a re-enter message, and never dials', async () => {
    const res = await h.handlers.get('smtp:connect')!({}, { ...SAVED, host: 'smtp.evil.example' }, 'acct-a');
    expect(res.success).toBe(false);
    expect(res.error).toBe('Your saved sending password is for smtp.x.com. Re-enter your password to connect to smtp.evil.example.');
    expect(h.connect).not.toHaveBeenCalled();
  });

  // Breaks: a password the user just typed is replaced by the vaulted one.
  it('uses a password supplied with the config as-is', async () => {
    await h.handlers.get('smtp:connect')!({}, { ...SAVED, host: 'smtp.new.com', password: 'typed' }, 'acct-a');
    expect(h.connect).toHaveBeenCalledWith(expect.objectContaining({ host: 'smtp.new.com', password: 'typed' }));
  });

  // Breaks: a nodemailer "Missing credentials" stack instead of a clear message.
  it('fails clearly when nothing is saved', async () => {
    h.current = 'acct-b';
    h.registry = [rowOf('acct-a'), rowOf('acct-b', { ...SAVED, username: 'b@x.com' })];
    const res = await h.handlers.get('smtp:connect')!({}, { ...SAVED, username: 'b@x.com' }, 'acct-b');
    expect(res).toEqual({ success: false, error: 'No sending password saved for smtp.x.com — set up sending for this account.' });
    expect(h.connect).not.toHaveBeenCalled();
  });

  // Breaks the user being told what to do: "set up sending" is wrong for a password
  // that IS saved, and the app must not send it to a server nothing vouches for.
  it('asks for the password when nothing says which server a saved one is for', async () => {
    dbState.blobs.set('secure-credentials', Buffer.from(`PLAIN1:${JSON.stringify({ 'acct-orphan': { smtp: { password: 'old-pw' } } })}`));
    // An account configured after this run started: no startup record of it.
    h.registry = [];
    captureRegistryForLegacyBinding();
    h.registry = [rowOf('acct-orphan')];
    h.current = 'acct-orphan';
    const res = await h.handlers.get('smtp:connect')!({}, SAVED, 'acct-orphan');
    expect(res).toEqual({
      success: false,
      error: 'Sarv Inbox has no record of which server your saved sending password is for, so it was not sent to smtp.x.com. Re-enter your password to connect.',
    });
    expect(h.connect).not.toHaveBeenCalled();
  });

  // CASA M-5: the sending server would not encrypt a STARTTLS account. Breaks:
  // the window cannot tell this from any other failure, so startup and lazy
  // send swallow it and mail waits in the Outbox with no reason shown.
  it('tags a refused STARTTLS so the window can explain it', async () => {
    const refusal = Object.assign(new Error('The outgoing mail server smtp.x.com did not agree to encrypt this session (STARTTLS).'), { starttlsRefused: true, code: 'ETLS' });
    h.connect.mockRejectedValueOnce(refusal);
    const res = await h.handlers.get('smtp:connect')!({}, SAVED, 'acct-a');
    // Changed deliberately (CASA 6.2.1): this used to return the error's message
    // (it names the server); the code's fixed sentence now.
    expect(res).toEqual({ success: false, error: FAILURE_MESSAGES.STARTTLS_UNAVAILABLE, code: 'STARTTLS_UNAVAILABLE' });
  });

  // CASA 4.1.2 (1.5.3): None for a remote sending server, refused in core
  // before any socket opened. Breaks: mail waits in the Outbox with no reason
  // shown, because the window cannot tell this refusal from any other.
  it('tags a refused None for a remote server so the window can explain it', async () => {
    h.connect.mockRejectedValueOnce(Object.assign(new Error("Sarv Inbox connects to remote mail servers only over SSL/TLS or STARTTLS. Choose one of those in the account's server settings."), { code: 'PLAINTEXT_NOT_ALLOWED' }));
    expect(await h.handlers.get('smtp:connect')!({}, SAVED, 'acct-a')).toEqual({ success: false, error: "Sarv Inbox connects to remote mail servers only over SSL/TLS or STARTTLS. Choose one of those in the account's server settings.", code: 'PLAINTEXT_NOT_ALLOWED' });
  });

  // Breaks: a refused password reads as a security refusal (the window would
  // show the encryption banner), or as "could not connect" — the account form
  // must still say the sign-in was not accepted.
  // Changed deliberately (CASA 6.2.1): this used to return the server's reply,
  // untagged; it is the refused sign-in's fixed sentence and code now.
  it('tags a refused login as AUTH_REFUSED, never as a security refusal', async () => {
    h.connect.mockRejectedValueOnce(Object.assign(new Error('Invalid login: 535 5.7.8 SENTINEL-server-text'), { code: 'EAUTH', responseCode: 535 }));
    const res = await h.handlers.get('smtp:connect')!({}, SAVED, 'acct-a');
    expect(res).toEqual({ success: false, error: FAILURE_MESSAGES.AUTH_REFUSED, code: 'AUTH_REFUSED' });
    expect(JSON.stringify(res)).not.toContain('SENTINEL');
  });

  // Breaks: a dead network reads as a refused password (the form would tell
  // the user to re-enter a password that is fine), or quotes the resolver.
  it('tells a network failure apart from a refused login', async () => {
    h.connect.mockRejectedValueOnce(Object.assign(new Error('getaddrinfo ENOTFOUND SENTINEL-host.example'), { code: 'ENOTFOUND' }));
    const res = await h.handlers.get('smtp:connect')!({}, SAVED, 'acct-a');
    expect(res).toEqual({ success: false, error: FAILURE_MESSAGES.NETWORK_UNREACHABLE, code: 'NETWORK_UNREACHABLE' });
  });

  // Breaks: an unrecognised failure answers its own text instead of the fixed one.
  it('answers an unrecognised failure with the fixed sentence', async () => {
    h.connect.mockRejectedValueOnce(new Error('SENTINEL something odd'));
    expect(await h.handlers.get('smtp:connect')!({}, SAVED, 'acct-a')).toEqual({ success: false, error: 'Could not connect to the outgoing mail server.' });
  });
});

describe('smtp:connectFor (multi-account send-as)', () => {
  // Breaks: sending as a non-active saved account stops working.
  it('injects the saved password for that account\'s own host', async () => {
    const res = await h.handlers.get('smtp:connectFor')!({}, 'acct-a', SAVED);
    expect(res).toEqual({ success: true });
    expect(h.connect).toHaveBeenCalledWith(expect.objectContaining({ password: 'smtp-pw' }));
  });

  // Breaks: send-as becomes the unguarded route to the password.
  it('refuses another host and never dials', async () => {
    const res = await h.handlers.get('smtp:connectFor')!({}, 'acct-a', { ...SAVED, host: 'smtp.evil.example' });
    expect(res.success).toBe(false);
    expect(h.connect).not.toHaveBeenCalled();
  });

  // Breaks (CASA 3.1.4): send-as for an account the registry does not list
  // (a removed account the renderer still names) went ahead — the runtime
  // slot was "ensured" without looking at the answer, the vault was read and
  // the server dialled for an account that no longer exists here.
  // Changed deliberately (1.5.3): the refusal is fixed words now. It used to
  // name the account by its id, which spells the owner's address, in the
  // composer and in its callers' log lines.
  it('refuses an account whose runtime cannot be opened, before reading the vault or dialling', async () => {
    vi.mocked(ensureAccountRuntime).mockResolvedValueOnce(null);
    const res = await h.handlers.get('smtp:connectFor')!({}, 'acct-gone', SAVED);
    expect(res).toEqual({ success: false, error: SEND_ACCOUNT_UNAVAILABLE_MESSAGE });
    expect(JSON.stringify(res)).not.toContain('acct-gone');
    expect(ensureAccountRuntime).toHaveBeenCalledWith('acct-gone');
    expect(h.connect).not.toHaveBeenCalled();
  });
});

// How the saved password is sent is the user's choice saved WITH it, not the
// config's: the config comes from the window, which also renders untrusted
// email. What breaks if these fail: a compromised window picks 'none' for a
// saved account and main sends the real password in cleartext; or a
// legitimately unencrypted account stops sending; or switching back to
// encryption never sticks.
//
// Changed deliberately (certificate pinning, CASA 4.1.2): these used to
// exercise the binding through "allow self-signed" (`allowInsecureTLS`), and
// pinned that a password saved with it was sent WITHOUT certificate checks.
// The switch is retired: nothing is ever sent unverified. The binding is now
// exercised through security 'none', and the retired switch is checked to
// relax nothing.
const UNENCRYPTED = { ...SAVED, port: 587, secure: false, security: 'none' };

describe('smtp:connect — the transport saved with the password', () => {
  /** What the client was asked to check the certificate with. */
  const tls = () => resolveTlsOptions(h.connect.mock.calls[0][0] as never);

  // Breaks: an old config's switch refuses the saved password or relaxes checks.
  it('ignores the retired allowInsecureTLS switch: sends it verified', async () => {
    expect(await h.handlers.get('smtp:connect')!({}, { ...SAVED, allowInsecureTLS: true }, 'acct-a')).toEqual({ success: true });
    expect(h.connect).toHaveBeenCalledWith(expect.objectContaining({ password: 'smtp-pw' }));
    expect(tls()).toEqual({ rejectUnauthorized: true, minVersion: 'TLSv1.2' });
  });

  // Breaks: a password saved with the retired switch, by an older build, is
  // still sent without certificate checks.
  it('sends a password saved with the retired switch verified', async () => {
    dbState.blobs.set('secure-credentials', Buffer.from(`PLAIN1:${JSON.stringify({ 'acct-a': { smtp: { password: 'smtp-pw', host: 'smtp.x.com', allowInsecureTLS: true, allowPlaintext: false } } })}`));
    expect(await h.handlers.get('smtp:connect')!({}, { ...SAVED, allowInsecureTLS: true }, 'acct-a')).toEqual({ success: true });
    expect(tls().rejectUnauthorized).toBe(true);
  });

  it('refuses to send it unencrypted when it was not saved for that, and never dials', async () => {
    const res = await h.handlers.get('smtp:connect')!({}, UNENCRYPTED, 'acct-a');
    expect(res.error).toBe('Your saved sending password was saved for an encrypted connection to smtp.x.com. Re-enter your password to connect without encryption.');
    expect(h.connect).not.toHaveBeenCalled();
  });

  // The old override is not a way round it either.
  it('checks the certificate whatever tlsOptions the config carries', async () => {
    await h.handlers.get('smtp:connect')!({}, { ...SAVED, tlsOptions: { rejectUnauthorized: false } }, 'acct-a');
    expect(tls().rejectUnauthorized).toBe(true);
  });

  it('sends it unencrypted when it was saved that way', async () => {
    await setAccountSecrets('acct-a', { smtp: { password: 'smtp-pw', host: 'smtp.x.com', allowPlaintext: true } });
    expect(await h.handlers.get('smtp:connect')!({}, UNENCRYPTED, 'acct-a')).toEqual({ success: true });
    expect(h.connect).toHaveBeenCalledWith(expect.objectContaining({ password: 'smtp-pw', security: 'none' }));
  });

  // A password saved by an older build records no transport. With no record
  // of the account in the registry main captured at startup, it is bound
  // strict — never to what a connect asks for. Breaks: the first connect for
  // such a password (possibly a compromised window's, for an account the app
  // had not used yet) decides how it is sent.
  it('binds a legacy entry with no registry record strict, refusing a looser connect', async () => {
    h.registry = [];
    captureRegistryForLegacyBinding();
    h.registry = [rowOf('acct-a')];
    dbState.blobs.set('secure-credentials', Buffer.from(`PLAIN1:${JSON.stringify({ 'acct-a': { smtp: { password: 'smtp-pw', host: 'smtp.x.com' } } })}`));
    const res = await h.handlers.get('smtp:connect')!({}, UNENCRYPTED, 'acct-a');
    expect(res).toMatchObject({ success: false, error: expect.stringContaining('Re-enter your password') });
    expect(h.connect).not.toHaveBeenCalled();
    expect((await getAccountSecrets('acct-a'))?.smtp).toEqual({ password: 'smtp-pw', host: 'smtp.x.com', allowPlaintext: false });
  });

  // Typing the password IS the choice: the window already holds that secret —
  // but it still never turns certificate checks off.
  it('lets a typed password be sent however the config asks, always verified', async () => {
    await h.handlers.get('smtp:connect')!({}, { ...UNENCRYPTED, password: 'typed', allowInsecureTLS: true }, 'acct-a');
    expect(h.connect).toHaveBeenCalledWith(expect.objectContaining({ password: 'typed', security: 'none' }));
    expect(tls().rejectUnauthorized).toBe(true);
  });

  it('switches the relaxation off for good once a stricter connection works', async () => {
    await setAccountSecrets('acct-a', { smtp: { password: 'smtp-pw', host: 'smtp.x.com', allowPlaintext: true } });
    expect(await h.handlers.get('smtp:connect')!({}, SAVED, 'acct-a')).toEqual({ success: true });
    expect((await getAccountSecrets('acct-a'))?.smtp?.allowPlaintext).toBe(false);
  });

  // A failed strict connect proves nothing. Breaks: one connect from a config
  // that forgot the choice costs an unencrypted account its saved choice.
  it('keeps the relaxation when the stricter connection fails', async () => {
    await setAccountSecrets('acct-a', { smtp: { password: 'smtp-pw', host: 'smtp.x.com', allowPlaintext: true } });
    h.connect.mockRejectedValue(new Error('read ECONNRESET'));
    expect((await h.handlers.get('smtp:connect')!({}, SAVED, 'acct-a')).success).toBe(false);
    expect((await getAccountSecrets('acct-a'))?.smtp?.allowPlaintext).toBe(true);
  });
});

describe('smtp:connectFor — the transport saved with the password', () => {
  // Breaks: send-as becomes the unguarded route to a loosened connection.
  it('refuses a relaxation the password was not saved with, and never dials', async () => {
    const res = await h.handlers.get('smtp:connectFor')!({}, 'acct-a', UNENCRYPTED);
    expect(res).toMatchObject({ success: false, error: expect.stringContaining('Re-enter your password') });
    expect(h.connect).not.toHaveBeenCalled();
  });

  it('switches an unused relaxation off once the connection works', async () => {
    await setAccountSecrets('acct-a', { smtp: { password: 'smtp-pw', host: 'smtp.x.com', allowPlaintext: true } });
    expect(await h.handlers.get('smtp:connectFor')!({}, 'acct-a', SAVED)).toEqual({ success: true });
    expect((await getAccountSecrets('acct-a'))?.smtp?.allowPlaintext).toBe(false);
  });
});

// Breaks: THE regression (1.5.3 review). A send held, scheduled or retrying in
// an account that is NOT the active one never left: nothing connected that
// account's sending (only the cross-account composer did, and after a restart
// nothing at all). The outbox now connects it from MAIN's records — the
// settings the account sends with, and that account's OWN saved password or
// sign-in, never another account's (CASA 3.1.4).
describe('connectSavedSendingAccount — the outbox connects another account\'s sending', () => {
  const B = { ...SAVED, username: 'b@x.com' };
  beforeEach(async () => {
    h.registry = [rowOf('acct-a'), rowOf('acct-b', B)];
    await setAccountSecrets('acct-b', { smtp: { password: 'b-pw', host: 'smtp.x.com' } });
  });

  it('connects acct-b with its own saved settings and password, into acct-b\'s slot', async () => {
    expect(await connectSavedSendingAccount('acct-b')).toBe(true);
    expect(h.connect).toHaveBeenCalledTimes(1);
    expect(h.connect).toHaveBeenCalledWith(expect.objectContaining({ host: 'smtp.x.com', username: 'b@x.com', password: 'b-pw' }));
    expect(setSmtpClientFor).toHaveBeenCalledWith('acct-b', expect.anything());
  });

  // Breaks (CASA 3.1.4): with nothing saved for acct-b, the active account's
  // saved password is used for acct-b's sending.
  it('never uses another account\'s saved password', async () => {
    // acct-c sends with acct-a's own user name and server, and has nothing saved.
    h.registry = [rowOf('acct-a'), rowOf('acct-c')];
    await expect(connectSavedSendingAccount('acct-c')).rejects.toThrow(/No sending password saved/);
    expect(h.connect).not.toHaveBeenCalled();
    expect(setSmtpClientFor).not.toHaveBeenCalled();
  });

  // An OAuth account sends through its provider, with its own sign-in.
  it('connects an OAuth account to its provider\'s sending server with its own sign-in', async () => {
    const { accountIdFor } = await import('@sarvinbox/core');
    const id = accountIdFor('b@gmail.com', 'imap.gmail.com');
    h.registry = [rowOf('acct-a'), {
      id, email: 'b@gmail.com', smtpConfig: null, smtpConfigured: false,
      imapConfig: { host: 'imap.gmail.com', port: 993, username: 'b@gmail.com', authMethod: 'oauth2', oauthProvider: 'gmail' },
    }];

    expect(await connectSavedSendingAccount(id)).toBe(true);
    expect(getAccessTokenForMailHost).toHaveBeenCalledWith('gmail', 'b@gmail.com', 'smtp', 'smtp.gmail.com');
    expect(h.connect).toHaveBeenCalledWith(expect.objectContaining({ host: 'smtp.gmail.com', username: 'b@gmail.com', accessToken: 'oauth-token' }));
  });

  it.each([
    ['is not configured', () => { h.registry = [rowOf('acct-a')]; }],
    ['never set up sending', () => { h.registry = [rowOf('acct-a'), { ...rowOf('acct-b', B), smtpConfigured: false }]; }],
    ['cannot be opened', () => { vi.mocked(ensureAccountRuntime).mockResolvedValueOnce(null); }],
  ])('answers false, and dials nothing, for an account that %s', async (_label, arrange) => {
    arrange();
    expect(await connectSavedSendingAccount('acct-b')).toBe(false);
    expect(h.connect).not.toHaveBeenCalled();
  });

  // An unreadable registry is not "no account": it throws, and nothing is dialled.
  it('throws when the account registry cannot be read', async () => {
    h.registryReadable = false;
    await expect(connectSavedSendingAccount('acct-b')).rejects.toThrow();
    expect(h.connect).not.toHaveBeenCalled();
  });

  // Idempotent: an account whose sending is already up is left as it is.
  it('leaves an account that is already connected alone', async () => {
    vi.mocked(getSmtpClientFor).mockReturnValueOnce({ isConnected: () => true } as never);
    expect(await connectSavedSendingAccount('acct-b')).toBe(true);
    expect(h.connect).not.toHaveBeenCalled();
  });

  // Breaks: a new password saved in Settings while the outbox still tried the old one is replaced by the old one again.
  it('steps back for a connection the user made meanwhile', async () => {
    h.connect.mockImplementationOnce(async () => { vi.mocked(getSmtpClientFor).mockReturnValueOnce({ isConnected: () => true } as never); });
    expect(await connectSavedSendingAccount('acct-b')).toBe(true);
    expect(setSmtpClientFor).not.toHaveBeenCalled();
    expect(h.disconnect).toHaveBeenCalledTimes(1);
  });

  // Transient: the server is unreachable. Thrown (the outbox waits and tries
  // again), and acct-b's slot is not filled with a dead client.
  it('throws when the server cannot be reached, leaving the slot empty', async () => {
    h.connect.mockRejectedValueOnce(new Error('connect ETIMEDOUT'));
    await expect(connectSavedSendingAccount('acct-b')).rejects.toThrow(/ETIMEDOUT/);
    expect(setSmtpClientFor).not.toHaveBeenCalled();
  });
});
