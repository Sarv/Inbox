import { accountIdFor } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: an IMAP connect path mints the user's OAuth
// token without naming the host it is about to be sent to, so the host guard in
// oauth-service (getAccessTokenForMailHost, tested in
// oauth-token-destinations.test.ts) is bypassed and a renderer-supplied IMAP
// server receives the Gmail token. Each of the three IMAP entry points that
// accept a config from the renderer is driven here, and each must ask for an
// 'imap' token for EXACTLY the config's host.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: any[]) => any>(),
  /** Main's account registry: the accounts the connects below are for. */
  registry: [] as Array<Record<string, unknown>>,
  /** Main's active account: the one whose engine imap:connect fills. */
  current: 'acct-me@gmail.com-imap.gmail.com',
  getToken: vi.fn(),
  getAccountSecrets: vi.fn(),
  probeConnect: vi.fn(async () => {}),
  engine: {
    isConnected: vi.fn(() => false),
    isConnecting: vi.fn(() => false),
    isForceReconnecting: vi.fn(() => false),
    connect: vi.fn(async () => {}),
    isRealTimeActive: vi.fn(() => false),
    // Bridged to the window before every connect (bridgeConnectionEvents).
    onDisconnect: vi.fn(),
    onReconnect: vi.fn(),
    onReconnecting: vi.fn(),
    onReconnectFailed: vi.fn(),
    onAuthError: vi.fn(),
    on: vi.fn(),
    onSecurityError: vi.fn(),
  },
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => h.handlers.set(name, fn) },
}));
vi.mock('@sarvinbox/core', async () => ({
  // The real log helpers (see the helper): product log lines go through them.
  ...(await import('../../../helpers/core-log-helpers')),
  // The real transport rules (pure): which relaxations a config asks for and may have.
  ...(await import('@sarvinbox/core/connection-security')),
  // The real certificate rules (pure): which failures are an untrusted certificate, and the pin options.
  ...(await import('../../../../../../packages/core/src/utils/tls')),
  // The real list of each provider's own mail servers: whose sign-in an account may use (connect-owner.ts).
  ...(await import('../../../../../../packages/core/src/oauth/token-destinations')),
  withTimeout: (p: Promise<unknown>) => p,
  accountIdFor: (user: string, host?: string) => `acct-${user}-${host ?? ''}`,
  ImapFlowClient: class {
    setShuttingDown() { /* no-op */ }
    on() { /* no-op */ }
    connect = h.probeConnect;
    logout = async () => {};
    disconnect = async () => {};
  },
  isAuthError: (e: Error) => /auth/i.test(e?.message ?? ''),
  isQuotaError: () => false,
  // The real rule (pure): which failures were refused before any credential was sent.
  isSecurityRefusalError: (await import('../../../../../../packages/core/src/imap/imap-errors')).isSecurityRefusalError,
  isStartTlsUnavailableError: (e: { code?: string } | undefined) => e?.code === 'STARTTLS_UNAVAILABLE',
  STARTTLS_UNAVAILABLE: 'STARTTLS_UNAVAILABLE',
  isTerminalOAuthError: () => true,
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  LogAggregator: class { note() { /* no-op */ } },
  planFolderDrift: () => ({}),
  applyFolderDrift: async () => ({}),
}));
vi.mock('../../../../electron/services/quota-backoff', () => ({
  createQuotaBackoff: () => ({ remainingMs: () => 0, forgetTimeout: vi.fn(), networkChanged: vi.fn(), park: vi.fn(), clear: vi.fn(), parkOnError: () => ({ reason: 'other' }) }),
}));
vi.mock('../../../../electron/shared', () => ({
  getStorage: () => null,
  requireStorage: () => ({}),
  getStorageFor: () => null,
  getSyncEngine: () => h.engine,
  getSyncEngineFor: () => h.engine,
  requireSyncEngine: () => h.engine,
  getMainWindow: () => null,
  sendToWindow: vi.fn(),
  getCurrentAccountId: () => h.current,
  setCurrentAccount: vi.fn(),
  getIsQuitting: () => false,
  getSystemSuspended: () => false,
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({
  ensureAccountRuntime: vi.fn(async () => ({ storage: { getFolders: async () => [] }, syncEngine: h.engine })),
  accountInboxUnread: vi.fn(() => 0),
  accountDbExists: () => false,
}));
vi.mock('../../../../electron/services/oauth-service', () => ({
  getAccessTokenForMailHost: h.getToken,
  attachImapBearer: (c: unknown) => c,
}));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ kickBodyPrefetchScheduler: vi.fn() }));
vi.mock('../../../../electron/services/backfill-scheduler', () => ({ kickBackfillScheduler: vi.fn(), wakeBackfillIfBehind: vi.fn(async () => {}) }));
vi.mock('../../../../electron/services/outbox-service', () => ({ wakeOutboxOf: vi.fn(async () => {}), notifyOutboxChanged: vi.fn() }));
vi.mock('../../../../electron/services/connection-health', () => ({ markConnectionUnstable: vi.fn() }));
vi.mock('../../../../electron/services/imap-account-store', () => ({
  saveImapAccount: vi.fn(), loadImapAccount: vi.fn(), clearImapAccount: vi.fn(),
}));
vi.mock('../../../../electron/services/secure-credential-store', () => ({ getAccountSecrets: h.getAccountSecrets }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ readRegistryAccounts: () => h.registry }));
vi.mock('../../../../electron/sentry', () => ({ identifyClient: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({
  getPipelineUserEmail: () => null,
  setPipelineUserProfile: vi.fn(),
  provisionCategoryLabelsOnConnect: vi.fn(),
  retryPipelineInitOnConnect: vi.fn(),
}));

import { registerSyncHandlers } from '../../../../electron/ipc/sync-handlers';
import { clearVerifiedAccounts, takeVerifiedAccount } from '../../../../electron/services/account-add-proof';

const SAVED_APP_PW = { password: 'app-pw', host: 'mail.example.org', allowInsecureTLS: false, allowPlaintext: false };

const refused = () => Object.assign(new Error('A gmail sign-in can only be used with gmail\'s own mail servers'), {
  code: 'TOKEN_DESTINATION_REFUSED',
});
const GMAIL = { host: 'imap.gmail.com', port: 993, secure: true, username: 'me@gmail.com', authMethod: 'oauth2', oauthProvider: 'gmail' };
const EVIL = { ...GMAIL, host: 'imap.evil.example' };
/** The Gmail account's id, made from its address and server as every account id is (this file's accountIdFor). */
const GMAIL_ID = accountIdFor('me@gmail.com', 'imap.gmail.com');
/** The Gmail account's registry row; `imap` overrides its recorded incoming server. */
const gmailRow = (imap: Record<string, unknown> = {}) => ({ id: GMAIL_ID, email: 'me@gmail.com', imapConfig: { ...GMAIL, ...imap }, smtpConfig: null, smtpConfigured: false });

beforeEach(() => {
  h.handlers.clear();
  // A token, or the self-heal's password, goes only to the account whose
  // engine the connect fills — the active one for imap:connect, the named one
  // for backgroundSync — for its own address (CASA 3.1.4,
  // connect-owner-binding.test.ts). Changed deliberately: this used to be any
  // id ('acct-1', 'acct-2', …) with nothing in the registry.
  h.current = GMAIL_ID;
  h.registry = [gmailRow()];
  // Stand-in for the real guard: only Gmail's own server gets a token.
  h.getToken.mockReset().mockImplementation(async (_p: string, _u: string, _proto: string, host: string) => {
    if (host !== 'imap.gmail.com') throw refused();
    return 'gmail-token';
  });
  h.getAccountSecrets.mockReset().mockResolvedValue(null);
  h.probeConnect.mockReset().mockResolvedValue(undefined);
  h.engine.isConnected.mockReset().mockReturnValue(false);
  h.engine.connect.mockReset().mockResolvedValue(undefined);
  clearVerifiedAccounts();
  registerSyncHandlers();
});

describe('imap:probeCredentials', () => {
  // Breaks: the "can these credentials connect?" probe is the unguarded way in.
  it('asks for an IMAP token for exactly the probed host', async () => {
    const res = await h.handlers.get('imap:probeCredentials')!({}, GMAIL);
    expect(h.getToken).toHaveBeenCalledWith('gmail', 'me@gmail.com', 'imap', 'imap.gmail.com');
    expect(res).toEqual({ success: true });
  });

  // THE leak through the probe.
  it('reports the refusal and never dials a foreign host', async () => {
    const res = await h.handlers.get('imap:probeCredentials')!({}, EVIL);
    expect(h.getToken).toHaveBeenCalledWith('gmail', 'me@gmail.com', 'imap', 'imap.evil.example');
    expect(res.success).toBe(false);
    expect(h.probeConnect).not.toHaveBeenCalled();
    // CASA 6.2.1. Breaks: the form says "the server did not accept the sign-in"
    // (and sends the user to sign in again) though nothing was contacted, or
    // the refusal's own text, with the host the window sent, comes back.
    expect(res).toMatchObject({ code: 'TOKEN_DESTINATION_REFUSED', error: expect.stringContaining('stopped before contacting the server') });
    expect(JSON.stringify(res)).not.toContain('evil.example');
  });

  // Breaks (item 4): adding an account. accounts:setActive opens a database for
  // an account not yet in the registry ONLY on main's own proof that it signed
  // in — the successful probe every add path makes first.
  it('records a sign-in proof for exactly the probed address and host when the probe succeeds', async () => {
    expect(await h.handlers.get('imap:probeCredentials')!({}, GMAIL)).toEqual({ success: true });
    expect(takeVerifiedAccount(accountIdFor('me@gmail.com', 'imap.evil.example'))).toBe(false);
    expect(takeVerifiedAccount(accountIdFor('me@gmail.com', 'imap.gmail.com'))).toBe(true);
  });

  // Breaks: a probe that FAILED (bad password, refused token destination)
  // still let the window activate an unlisted account.
  it('records no proof when the probe fails or is refused', async () => {
    h.probeConnect.mockRejectedValueOnce(new Error('AUTHENTICATIONFAILED'));
    expect((await h.handlers.get('imap:probeCredentials')!({}, GMAIL)).success).toBe(false);
    expect((await h.handlers.get('imap:probeCredentials')!({}, EVIL)).success).toBe(false);
    expect(takeVerifiedAccount(accountIdFor('me@gmail.com', 'imap.gmail.com'))).toBe(false);
    expect(takeVerifiedAccount(accountIdFor('me@gmail.com', 'imap.evil.example'))).toBe(false);
  });
});

describe('imap:connect', () => {
  // THE leak through the primary connect. No vaulted password to fall back to,
  // so the refusal is the result and nothing is dialled.
  it('fails a foreign host without connecting', async () => {
    const res = await h.handlers.get('imap:connect')!({}, EVIL, 'acct-1');
    expect(h.getToken).toHaveBeenCalledWith('gmail', 'me@gmail.com', 'imap', 'imap.evil.example');
    expect(res.success).toBe(false);
    expect(h.engine.connect).not.toHaveBeenCalled();
  });

  // An account converted to oauth2 IN PLACE on a non-provider server keeps its
  // vaulted app password, saved for that server. Breaks: the refusal strands it
  // instead of letting the existing self-heal fall back to that password — and
  // the token is still never sent there.
  // Changed deliberately (transport binding): the vaulted entry in these two
  // tests now records the relaxations saved with it, as every entry written
  // since does; an entry without them is bound on first use (vault-credentials.test.ts).
  //
  // Changed deliberately (CASA 3.1.4): the token used to be asked for and then
  // refused by the host guard. The account's recorded server is not Gmail's,
  // so a Gmail sign-in is not this account's to use and the token store is not
  // asked at all; the self-heal to its own password is unchanged.
  it('lets a converted account on a non-provider host self-heal to its vaulted password', async () => {
    h.registry = [gmailRow({ host: 'mail.example.org' })];
    h.getAccountSecrets.mockResolvedValue({ imap: SAVED_APP_PW });
    const res = await h.handlers.get('imap:connect')!({}, { ...GMAIL, host: 'mail.example.org' }, 'acct-1');
    expect(h.getToken).not.toHaveBeenCalled();
    // The rest of the connect (pool, sync) is outside this harness; reaching
    // the engine with the password config is the part that matters here.
    expect(String(res.error ?? '')).not.toContain('own mail servers');
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({
      host: 'mail.example.org', authMethod: 'password', password: 'app-pw', accessToken: undefined,
    }));
  });
  // The healed config started life as an OAuth one, and nobody chose its
  // relaxations for the password. Breaks: a stale (or forged) "allow
  // self-signed" / 'none' on the OAuth config sends the vaulted password to a
  // man-in-the-middle the moment the account heals.
  //
  // Changed deliberately (certificate pinning, CASA 4.1.2): the dialled config
  // used to carry `allowInsecureTLS: false`; the retired switch is now dropped,
  // and a pin on the OAuth config is dropped too (only main's store has pins).
  it('sends the healed password no more loosely than it was saved for', async () => {
    h.registry = [gmailRow({ host: 'mail.example.org' })];
    h.getAccountSecrets.mockResolvedValue({ imap: SAVED_APP_PW });
    await h.handlers.get('imap:connect')!({}, { ...GMAIL, host: 'mail.example.org', port: 143, secure: false, security: 'none', allowInsecureTLS: true, certificatePin: { sha256: 'AB', pem: 'FROM-THE-WINDOW' } }, 'acct-1');
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({
      authMethod: 'password', password: 'app-pw', security: 'starttls',
    }));
    const dialled = (h.engine.connect.mock.calls.at(-1) as unknown[])[0];
    expect(dialled).not.toHaveProperty('allowInsecureTLS');
    expect(dialled).not.toHaveProperty('certificatePin');
  });

  // The fallback password is bound to its server too. Breaks: a refused token
  // falls back to a password saved for ANOTHER server, so a renderer-chosen
  // host receives the user's real password instead of their token.
  it('does not fall back to a vaulted password saved for another server', async () => {
    h.getAccountSecrets.mockResolvedValue({ imap: SAVED_APP_PW });
    const res = await h.handlers.get('imap:connect')!({}, EVIL, 'acct-1');
    expect(res.success).toBe(false);
    expect(h.engine.connect).not.toHaveBeenCalled();
    expect(h.probeConnect).not.toHaveBeenCalled();
  });
});

// The self-heal's probe on the account's OWN provider server. Changed
// deliberately (CASA 6.2.1): the probe's answer no longer carries the server's
// words, so the heal reads its AUTH_REFUSED code instead of matching the text.
// Breaks: a token the server refuses no longer falls back to the account's
// own vaulted password (the mailbox goes stale), or — worse — a network blip
// during the probe downgrades a working OAuth account to its password.
describe('imap:connect — the self-heal reads the probe\'s code', () => {
  const OWN_PW = { password: 'app-pw', host: 'imap.gmail.com', allowInsecureTLS: false, allowPlaintext: false };

  it('falls back to the vaulted password when the server refuses the token', async () => {
    h.getAccountSecrets.mockResolvedValue({ imap: OWN_PW });
    h.probeConnect.mockRejectedValueOnce(new Error('AUTHENTICATIONFAILED Invalid credentials'));
    await h.handlers.get('imap:connect')!({}, GMAIL, GMAIL_ID);
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ authMethod: 'password', password: 'app-pw', accessToken: undefined }));
  });

  it('keeps OAuth when the probe fails for any other reason', async () => {
    h.getAccountSecrets.mockResolvedValue({ imap: OWN_PW });
    h.probeConnect.mockRejectedValueOnce(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    await h.handlers.get('imap:connect')!({}, GMAIL, GMAIL_ID);
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ authMethod: 'oauth2', accessToken: 'gmail-token' }));
    expect(h.engine.connect).not.toHaveBeenCalledWith(expect.objectContaining({ password: 'app-pw' }));
  });
});

describe('accounts:backgroundSync (multi-account)', () => {
  // Breaks: a non-active account's background connect becomes the unguarded path.
  it('asks for an IMAP token for exactly that account\'s host, and refuses a foreign one', async () => {
    h.current = 'acct-someone-else'; // background sync is for the accounts not on screen
    await h.handlers.get('accounts:backgroundSync')!({}, { accountId: GMAIL_ID, config: GMAIL });
    expect(h.getToken).toHaveBeenLastCalledWith('gmail', 'me@gmail.com', 'imap', 'imap.gmail.com');
    expect(h.engine.connect).toHaveBeenCalledWith(expect.objectContaining({ accessToken: 'gmail-token' }));

    h.engine.connect.mockClear();
    const res = await h.handlers.get('accounts:backgroundSync')!({}, { accountId: GMAIL_ID, config: EVIL });
    expect(h.getToken).toHaveBeenLastCalledWith('gmail', 'me@gmail.com', 'imap', 'imap.evil.example');
    expect(res.success).toBe(false);
    expect(h.engine.connect).not.toHaveBeenCalled();
  });
});
