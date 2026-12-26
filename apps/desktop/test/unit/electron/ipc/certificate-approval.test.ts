import { accountIdFor, getLogLevel, setLogLevel, setLogSink, type IMAPConfig } from '@sarvinbox/core';
import type { MessageBoxOptions } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CASA 4.1.2 end to end, through main's REAL connect handlers, the REAL IMAP
 * and SMTP clients and REAL TLS servers whose certificates the test controls.
 * Only the native dialog is stubbed (it answers as the user would). What breaks
 * if this file fails:
 * - a password reaches a server whose certificate the user has not approved
 *   (each refusal asserts the server never received LOGIN/AUTH);
 * - the trust question pops up for a connect the user did not start — a
 *   focus/online reconnect or a background sync — so an attacker on the
 *   network gets a one-click way to the password;
 * - an approved self-signed server still cannot be used, by the primary
 *   connection, the pool, a background account, the add-account probe or SMTP;
 * - Cancel connects anyway;
 * - an account saved with the retired "allow self-signed" switch connects
 *   without being asked from its settings;
 * - a switch of account during the question connects one account's
 *   credentials on the other's connection;
 * - an unreadable vault approves or trusts anything;
 * - the password reaches app.log on any of these paths.
 */

const h = vi.hoisted(() => {
  const on = () => vi.fn();
  const state = { connected: false, current: 'acct-active', clients: [] as Array<{ disconnect: () => Promise<void> }>, pools: [] as Array<{ close: () => Promise<void> }> };
  return {
    handlers: new Map<string, (...a: any[]) => any>(),
    state,
    smtpClient: null as unknown,
    smtpClients: new Map<string, unknown>(),
    /** Main's account registry. */
    registry: [] as Array<Record<string, unknown>>,
    engine: {
      isConnected: vi.fn(() => state.connected),
      // The engine's connect is the REAL client's: the handshake, the pin
      // check and the LOGIN all happen for real against the test server.
      connect: vi.fn(async (cfg: IMAPConfig) => {
        const { ImapFlowClient: Client } = await import('@sarvinbox/core');
        const client = new Client();
        await client.connect(cfg);
        state.clients.push(client);
        state.connected = true;
      }),
      isConnectedWith: vi.fn((cfg: unknown) => state.connected && h.engine.connect.mock.calls.at(-1)?.[0] === cfg),
      isRealTimeActive: vi.fn(() => false),
      // The pool is real too: its sockets must carry the pin.
      initializePool: vi.fn(async (cfg: IMAPConfig) => {
        const { IMAPConnectionPool: Pool } = await import('@sarvinbox/core');
        const pool = new Pool({ maxConnections: 2, connectionTimeout: 5000, idleTimeout: 60_000 });
        state.pools.push(pool);
        await pool.initialize(cfg);
      }),
      isConnecting: vi.fn(() => false),
      isForceReconnecting: vi.fn(() => false),
      isInQuotaCooldown: vi.fn(() => false),
      forceReconnect: vi.fn(async () => {}),
      disconnect: vi.fn(async () => { state.connected = false; }),
      processPendingOps: vi.fn(async () => {}),
      stopRealTime: vi.fn(async () => {}),
      startRealTime: vi.fn(async () => 'idle'),
      syncAll: vi.fn(async () => ({})),
      onDisconnect: on(), onReconnect: on(), onReconnecting: on(), onReconnectFailed: on(), onAuthError: on(), onSecurityError: on(),
      on: vi.fn(), removeListener: vi.fn(),
    },
  };
});

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: any[]) => any) => h.handlers.set(name, fn) },
  app: { getPath: () => '/tmp/sarvinbox-cert-approval-test', getName: () => 'Sarv Inbox Test', isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (s: string) => Buffer.from(`${process.platform === 'linux' ? 'v11' : ''}enc(${s})`, 'utf8'),
    decryptString: (b: Buffer) => /^(?:v11)?enc\((.*)\)$/s.exec(b.toString('utf8'))![1],
  },
  BrowserWindow: { fromWebContents: () => null },
  dialog: {},
}));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/accounts-registry', () => ({ readRegistryAccounts: () => h.registry, registryAccountEmail: () => null }));
vi.mock('../../../../electron/services/quota-backoff', () => ({
  createQuotaBackoff: () => ({ remainingMs: () => 0, forgetTimeout: vi.fn(), networkChanged: vi.fn(), park: vi.fn(), clear: vi.fn(), parkOnError: () => ({ reason: null }) }),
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
  getCurrentAccountId: () => h.state.current,
  setCurrentAccount: vi.fn(),
  getIsQuitting: () => false,
  getSystemSuspended: () => false,
  getSmtpClient: () => h.smtpClient,
  setSmtpClient: (client: unknown) => { h.smtpClient = client; },
  getSmtpClientFor: (id: string) => h.smtpClients.get(id) ?? null,
  setSmtpClientFor: (id: string, client: unknown) => { h.smtpClients.set(id, client); },
  getAccountIdForStorage: () => null,
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({
  ensureAccountRuntime: vi.fn(async () => ({ storage: { getFolders: async () => [] }, syncEngine: h.engine })),
  accountInboxUnread: vi.fn(() => 0),
  accountDbExists: () => false,
}));
vi.mock('../../../../electron/services/oauth-service', () => ({ getAccessTokenForMailHost: vi.fn(), attachImapBearer: (c: unknown) => c }));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ kickBodyPrefetchScheduler: vi.fn() }));
vi.mock('../../../../electron/services/backfill-scheduler', () => ({ kickBackfillScheduler: vi.fn(), wakeBackfillIfBehind: vi.fn(async () => {}) }));
vi.mock('../../../../electron/services/connection-health', () => ({ markConnectionUnstable: vi.fn() }));
vi.mock('../../../../electron/services/imap-account-store', () => ({
  saveImapAccount: vi.fn(async () => {}), loadImapAccount: vi.fn(), clearImapAccount: vi.fn(), forgetImapAccountFor: vi.fn(),
}));
vi.mock('../../../../electron/sentry', () => ({ identifyClient: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({
  getPipelineUserEmail: () => 'me@office.lan', setPipelineUserProfile: vi.fn(), provisionCategoryLabelsOnConnect: vi.fn(),
  retryPipelineInitOnConnect: vi.fn(), getPipelineUserName: vi.fn(() => 'Me'),
}));
vi.mock('../../../../electron/services/outbox-service', () => ({
  wakeOutboxOf: vi.fn(async () => {}),
  getOutboxQueue: vi.fn(), drainOutbox: vi.fn(async () => {}), getOutboxQueueForAccount: vi.fn(),
  drainOutboxForAccount: vi.fn(async () => {}), notifyOutboxChanged: vi.fn(),
}));
vi.mock('../../../../electron/services/pgp-service', () => ({ sendTransformFor: vi.fn() }));
vi.mock('../../../../electron/ipc/follow-up-handlers', () => ({ recordFollowUpForSend: vi.fn() }));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { makeSelfSigned, startMailServer, type TestCertificate, type TestMailServer } from '../../../../../../packages/core/src/test-support/tls-test-servers';
import { registerCertificateHandlers } from '../../../../electron/ipc/certificate-handlers';
import { registerSmtpHandlers } from '../../../../electron/ipc/smtp-handlers';
import { registerSyncHandlers } from '../../../../electron/ipc/sync-handlers';
import { resetFakeCoreDb, state as dbState } from '../../../../electron/services/__testing__/fake-core-db';
import { ACCOUNT_CHANGED_DURING_REVIEW, resetCertificateTrustForTest, REVIEW_ARM_INTERVAL_MS, setCertificateTrustDepsForTest } from '../../../../electron/services/certificate-trust';
import { getAccountSecrets, setAccountCertificatePin, setAccountSecrets } from '../../../../electron/services/secure-credential-store';

const PASSWORD = 'e2e-sentinel-password-91c4';
const USER = 'me@office.lan';
const HOST = '127.0.0.1';

let approvedCert: TestCertificate;
let otherCert: TestCertificate;
let imapServer: TestMailServer;
let imapChanged: TestMailServer;
let smtpServer: TestMailServer;
const extraServers: TestMailServer[] = [];

beforeAll(async () => {
  approvedCert = await makeSelfSigned();
  otherCert = await makeSelfSigned();
  imapServer = await startMailServer({ protocol: 'imap', mode: 'ssl', chain: approvedCert.pem, key: approvedCert.key });
  imapChanged = await startMailServer({ protocol: 'imap', mode: 'ssl', chain: otherCert.pem, key: otherCert.key });
  smtpServer = await startMailServer({ protocol: 'smtp', mode: 'starttls', chain: approvedCert.pem, key: approvedCert.key });
});
afterAll(async () => {
  await Promise.all([imapServer, imapChanged, smtpServer, ...extraServers].map((s) => s.close()));
});

const showMessageBox = vi.fn(async (_window: unknown, _options: MessageBoxOptions) => ({ response: 0 }));
const answers = (...responses: number[]) => { for (const response of responses) showMessageBox.mockResolvedValueOnce({ response }); };
const dialogDetail = (call = 0) => (showMessageBox.mock.calls[call][1] as { detail: string }).detail;
let restoreDeps: () => void;
let clock = Date.now();
/** The user pressed Test / Reconnect / Verify: the form arms main's question for this account+kind. */
const arm = async (accountId: string, kind: 'imap' | 'smtp') => {
  clock += REVIEW_ARM_INTERVAL_MS; // past the per-pair rate limit
  expect(await h.handlers.get('certificates:review')!({}, accountId, kind)).toEqual({ success: true, data: { armed: true } });
};
let logs: CapturedLogs;
let baseline: { imap: number; changed: number; smtp: number };
const logins = () => ({ imap: imapServer.credentialCommands - baseline.imap, changed: imapChanged.credentialCommands - baseline.changed, smtp: smtpServer.credentialCommands - baseline.smtp });

const imapConfig = (server: TestMailServer, extra: Record<string, unknown> = {}): IMAPConfig => ({
  host: HOST, port: server.port, secure: true, security: 'ssl', username: USER, password: PASSWORD,
  authMethod: 'password', connectionTimeout: 5000, ...extra,
} as IMAPConfig);
const smtpConfig = (extra: Record<string, unknown> = {}) => ({
  host: HOST, port: smtpServer.port, secure: false, security: 'starttls', username: USER, password: PASSWORD, authMethod: 'password', ...extra,
});
const imapId = () => accountIdFor(USER, HOST);
/** A configured account on the test servers, as main's registry records it. */
const rowOf = (id: string, user: string) => ({
  id, email: user, imapConfig: { host: HOST, port: 993, username: user }, smtpConfig: { host: HOST, port: 587, username: user }, smtpConfigured: true,
});

beforeEach(async () => {
  resetFakeCoreDb();
  resetCertificateTrustForTest();
  h.handlers.clear();
  h.state.connected = false;
  h.state.current = 'acct-active';
  h.registry = [];
  h.smtpClient = null;
  h.smtpClients.clear();
  h.engine.connect.mockClear();
  h.engine.initializePool.mockClear();
  showMessageBox.mockReset().mockResolvedValue({ response: 1 });
  restoreDeps = setCertificateTrustDepsForTest({ showMessageBox, now: () => clock });
  registerSyncHandlers();
  registerSmtpHandlers();
  registerCertificateHandlers();
  baseline = { imap: imapServer.credentialCommands, changed: imapChanged.credentialCommands, smtp: smtpServer.credentialCommands };
  logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
});
afterEach(async () => {
  logs.stop();
  restoreDeps();
  await Promise.all(h.state.clients.splice(0).map((c) => c.disconnect().catch(() => {})));
  await Promise.all(h.state.pools.splice(0).map((p) => p.close().catch(() => {})));
  // The password never reaches the log, on any path below.
  expect(logs.containing(PASSWORD)).toEqual([]);
});

describe('adding an account on a self-signed IMAP server (the probe)', () => {
  // Breaks: a new self-signed account can never be added (no question), or the
  // probe sends the password before the user approved the certificate.
  it('asks with the real certificate when the user tests, stores it on Trust, and only then logs in', async () => {
    await arm(imapId(), 'imap');
    answers(0);
    const res = await h.handlers.get('imap:probeCredentials')!({}, imapConfig(imapServer), imapId());
    expect(res).toEqual({ success: true });
    expect(showMessageBox).toHaveBeenCalledTimes(1);
    expect(dialogDetail()).toContain(approvedCert.sha256);
    expect(dialogDetail()).toContain(`${HOST}:${imapServer.port}`);
    expect(logins().imap).toBe(1); // the retry with the pin; the first attempt sent nothing
    expect((await getAccountSecrets(imapId()))?.certificates?.imap).toMatchObject({ host: HOST, port: imapServer.port, sha256: approvedCert.sha256 });
  });

  // THE review finding, on the probe. Breaks: a probe the window sends on its
  // own (or a compromised window) raises the question.
  it('refuses an unarmed probe at once, with no question and no LOGIN', async () => {
    const res = await h.handlers.get('imap:probeCredentials')!({}, imapConfig(imapServer), imapId());
    expect(res).toMatchObject({ success: false, code: 'CERTIFICATE_UNTRUSTED', error: expect.stringContaining('Settings → Accounts') });
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(logins().imap).toBe(0);
  });

  // Breaks: Cancel connects anyway, or the refusal reads as retryable; or a
  // second press of Test cannot ask again.
  it('refuses on Cancel without ever sending the password, and asks again on the next test', async () => {
    await arm(imapId(), 'imap');
    answers(1);
    const res = await h.handlers.get('imap:probeCredentials')!({}, imapConfig(imapServer), imapId());
    expect(res).toMatchObject({ success: false, retryable: false, code: 'CERTIFICATE_UNTRUSTED', error: expect.stringContaining('Settings → Accounts') });
    expect(logins().imap).toBe(0);
    await h.handlers.get('imap:probeCredentials')!({}, imapConfig(imapServer), imapId());
    expect(showMessageBox).toHaveBeenCalledTimes(1);

    await arm(imapId(), 'imap');
    answers(0);
    expect(await h.handlers.get('imap:probeCredentials')!({}, imapConfig(imapServer), imapId())).toEqual({ success: true });
    expect(showMessageBox).toHaveBeenCalledTimes(2);
  });

  // Breaks: a window arms the question as fast as it likes and keeps the
  // modal dialog up.
  it('will not arm the same account and transport twice within the rate limit', async () => {
    await arm(imapId(), 'imap');
    expect(await h.handlers.get('certificates:review')!({}, imapId(), 'imap')).toEqual({ success: true, data: { armed: false } });
  });

  // THE unreadable-store rule, end to end. Breaks: a vault that cannot be read
  // lets the self-signed server through, or the user approves into it.
  it('refuses, without a question or a LOGIN, while the vault cannot be read', async () => {
    await arm(imapId(), 'imap');
    dbState.fail.add('blob-read');
    const res = await h.handlers.get('imap:probeCredentials')!({}, imapConfig(imapServer), imapId());
    dbState.fail.delete('blob-read');
    expect(res).toMatchObject({ success: false, code: 'CERTIFICATE_UNTRUSTED', retryable: true });
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(logins().imap).toBe(0);
  });
});

// Changed deliberately (CASA 3.1.4, connect-owner.ts): these connects used to
// name 'acct-a' while main's active account was 'acct-active', with nothing in
// the registry, and acct-a's password was used because the window named it.
// A saved password now goes only to the account whose engine or sending slot
// the connect fills, for its own user name and server as the registry records
// them, so acct-a is the active, registered account (background sync names it
// while another account is active).
describe('a saved IMAP account (imap:connect, the pool, background sync)', () => {
  beforeEach(async () => {
    h.state.current = 'acct-a';
    // Its own server on record, port included: a connect with other settings is a
    // change, which is tried out on a connection of its own first (below).
    const own = rowOf('acct-a', USER);
    h.registry = [{ ...own, imapConfig: { ...own.imapConfig, port: imapServer.port, security: imapConfig(imapServer).security } }, rowOf('acct-b', 'other@office.lan')];
    await setAccountSecrets('acct-a', { imap: { password: PASSWORD, host: HOST } });
  });
  const saved = (server: TestMailServer, extra: Record<string, unknown> = {}) => {
    const { password: _typed, ...config } = imapConfig(server, extra);
    return config;
  };

  // THE review finding. Breaks: a focus/online reconnect on a hostile network
  // pops up "Trust …?" by itself; one click pins the attacker's certificate.
  it('never asks on an automatic reconnect: refuses at once, tagged, without LOGIN', async () => {
    const res = await h.handlers.get('imap:connect')!({}, saved(imapServer), 'acct-a');
    expect(res).toMatchObject({ success: false, retryable: false, code: 'CERTIFICATE_UNTRUSTED', error: expect.stringContaining('Settings → Accounts') });
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(logins().imap).toBe(0);
  });

  // Breaks: background sync raises the dialog (unprompted, and an unanswered
  // dialog would hold the cycle) — even when the user just armed that account.
  it('never asks from background sync, even with an arm waiting', async () => {
    h.state.current = 'acct-active';
    await arm('acct-a', 'imap');
    const config = saved(imapServer);
    for (let i = 0; i < 2; i++) {
      const res = await h.handlers.get('accounts:backgroundSync')!({}, { accountId: 'acct-a', config });
      expect(res).toMatchObject({ success: false, code: 'CERTIFICATE_UNTRUSTED', retryable: false });
    }
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(logins().imap).toBe(0);
  });

  // Breaks: the approved certificate does not reach the primary connection or
  // the pool's sockets (functions don't survive the config's travels; the pin
  // is data and each socket builds its own check).
  it('approves once from the settings, then the primary and the pool connect with the pin', async () => {
    await arm('acct-a', 'imap');
    answers(0);
    const res = await h.handlers.get('imap:connect')!({}, saved(imapServer), 'acct-a');
    expect(res).toMatchObject({ success: true });
    const dialled = h.engine.connect.mock.calls.at(-1)![0];
    expect(dialled.certificatePin).toEqual({ sha256: approvedCert.sha256, pem: expect.stringContaining('BEGIN CERTIFICATE') });
    expect(h.engine.initializePool).toHaveBeenCalledWith(dialled, expect.anything());
    expect(logins().imap).toBe(2); // primary + the pool's warm-up socket
    // A later automatic reconnect uses the pin and asks nothing.
    h.state.connected = false;
    expect(await h.handlers.get('imap:connect')!({}, saved(imapServer), 'acct-a')).toMatchObject({ success: true });
    expect(showMessageBox).toHaveBeenCalledTimes(1);
  });

  // Review item 3. Breaks: the user switches to account B while A's dialog is
  // open, and the retry connects A's credentials on B's engine.
  it('does not retry on another account\'s engine when the account changed during the question', async () => {
    await arm('acct-a', 'imap');
    showMessageBox.mockImplementationOnce(async () => { h.state.current = 'acct-b'; return { response: 0 }; });
    const res = await h.handlers.get('imap:connect')!({}, saved(imapServer), 'acct-a');
    expect(res).toEqual({ success: false, error: ACCOUNT_CHANGED_DURING_REVIEW, retryable: true, code: 'CERTIFICATE_UNTRUSTED' });
    expect(h.engine.connect).toHaveBeenCalledOnce();
    expect(logins().imap).toBe(0);
  });

  // The user moves the account to another port, whose certificate is not trusted
  // yet. Breaks: the question is not asked for changed settings, or they reach
  // the account's own connection before the answer; or "Cancel" loses it.
  it('asks about changed settings before they touch the account\'s connection', async () => {
    await arm('acct-a', 'imap');
    answers(1);
    expect(await h.handlers.get('imap:connect')!({}, saved(imapChanged), 'acct-a')).toMatchObject({
      success: false, code: 'CERTIFICATE_UNTRUSTED', retryable: false, settingsKept: true,
    });
    expect(h.engine.connect).not.toHaveBeenCalled();
    expect(logins().changed).toBe(0);

    resetCertificateTrustForTest();
    await arm('acct-a', 'imap');
    answers(0);
    const res = await h.handlers.get('imap:connect')!({}, saved(imapChanged), 'acct-a');
    expect(res).toMatchObject({ success: true });
    expect(res).not.toHaveProperty('settingsKept');
    expect(h.engine.connect).toHaveBeenCalledOnce();
  });

  /** The account works on its self-signed server, whose certificate the user has approved. */
  const works = async () => {
    await arm('acct-a', 'imap');
    answers(0);
    expect(await h.handlers.get('imap:connect')!({}, saved(imapServer), 'acct-a')).toMatchObject({ success: true });
  };
  const approvedImap = async () => (await getAccountSecrets('acct-a'))?.certificates?.imap;
  /** After a restart, or a drop: the app connects by itself with the settings it has. */
  const connectsByItself = async () => {
    h.state.connected = false;
    const asked = showMessageBox.mock.calls.length;
    expect(await h.handlers.get('imap:connect')!({}, saved(imapServer), 'acct-a', { automatic: true })).toMatchObject({ success: true });
    h.state.connected = false;
    expect(await h.handlers.get('accounts:backgroundSync')!({}, { accountId: 'acct-a', config: saved(imapServer) })).not.toMatchObject({ code: 'CERTIFICATE_UNTRUSTED' });
    expect(showMessageBox).toHaveBeenCalledTimes(asked);
  };

  // The user tries another port, trusts its certificate, and the settings then
  // do not work. Breaks: that approval has taken the place of the one for the
  // settings that do, which are refused from the next start on, so no mail
  // arrives until the certificate is approved again.
  it('keeps the approved certificate of the settings that work when changed ones fail', async () => {
    await works();
    const other = await startMailServer({ protocol: 'imap', mode: 'ssl', chain: otherCert.pem, key: otherCert.key });
    extraServers.push(other);
    await arm('acct-a', 'imap');
    showMessageBox.mockImplementationOnce(async () => { await other.close(); return { response: 0 }; });
    expect(await h.handlers.get('imap:connect')!({}, saved(other), 'acct-a')).toMatchObject({ success: false, code: 'CONNECTION_REFUSED', settingsKept: true });
    expect(await approvedImap()).toMatchObject({ port: imapServer.port, sha256: approvedCert.sha256 });
    expect(await approvedImap()).not.toHaveProperty('previous');
    await connectsByItself();
  });

  // Breaks: once the new settings work, the certificate of the server the
  // account has left stays trusted, although the question said "REPLACES it".
  it('replaces it once the changed settings have worked', async () => {
    await works();
    await arm('acct-a', 'imap');
    answers(0);
    expect(await h.handlers.get('imap:connect')!({}, saved(imapChanged), 'acct-a')).toMatchObject({ success: true });
    expect(dialogDetail(1)).toContain('REPLACES');
    expect(await approvedImap()).toMatchObject({ port: imapChanged.port, sha256: otherCert.sha256 });
    expect(await approvedImap()).not.toHaveProperty('previous');
  });

  // Breaks: the user opens another account while the question about the new
  // port is open. Nothing was tried, but the working approval is gone.
  it('keeps it when the account changed during the question', async () => {
    await works();
    await arm('acct-a', 'imap');
    showMessageBox.mockImplementationOnce(async () => { h.state.current = 'acct-b'; return { response: 0 }; });
    expect(await h.handlers.get('imap:connect')!({}, saved(imapChanged), 'acct-a')).toMatchObject({ error: ACCOUNT_CHANGED_DURING_REVIEW });
    expect(await approvedImap()).toMatchObject({ port: imapServer.port });
    h.state.current = 'acct-a';
    await connectsByItself();
  });

  // "Add account" for a mailbox that is there already, with another port: the
  // test works, and the user then keeps the connection they have. Breaks: the
  // test alone took away the approval that connection needs.
  it('keeps it when another port was only tested', async () => {
    await works();
    await arm('acct-a', 'imap');
    answers(0);
    expect(await h.handlers.get('imap:probeCredentials')!({}, imapConfig(imapChanged), 'acct-a')).toEqual({ success: true });
    // The account window goes on showing the certificate the account uses.
    expect(await h.handlers.get('certificates:list')!({}, 'acct-a')).toMatchObject({ data: { imap: { port: imapServer.port, sha256: approvedCert.sha256 } } });
    await connectsByItself();
    // Its own connection having worked decides it: the tested one is dropped.
    expect(await approvedImap()).toMatchObject({ port: imapServer.port, sha256: approvedCert.sha256 });
    expect(await approvedImap()).not.toHaveProperty('previous');
  });

  // THE finding, end to end. Breaks: after approval, a server presenting a
  // different certificate (renewed, or someone intercepting) is sent the
  // password — automatically without a word, or after a question that does not
  // say it changed.
  it('refuses a different certificate before LOGIN; from the settings it says it CHANGED', async () => {
    await setAccountCertificatePin('acct-a', 'imap', {
      host: HOST, port: imapChanged.port, sha256: approvedCert.sha256, pem: approvedCert.pem, approvedAt: 1,
      subject: 'CN=mail.internal', issuer: 'CN=mail.internal', validFrom: 'a', validTo: 'b',
    });
    expect(await h.handlers.get('imap:connect')!({}, saved(imapChanged), 'acct-a')).toMatchObject({ success: false, code: 'CERTIFICATE_UNTRUSTED' });
    expect(showMessageBox).not.toHaveBeenCalled();
    await arm('acct-a', 'imap');
    answers(1);
    const res = await h.handlers.get('imap:connect')!({}, saved(imapChanged), 'acct-a');
    expect(res).toMatchObject({ success: false, code: 'CERTIFICATE_UNTRUSTED', retryable: false });
    expect(dialogDetail()).toContain('CHANGED');
    expect(dialogDetail()).toContain(otherCert.sha256);
    expect(logins().changed).toBe(0);
    expect((await getAccountSecrets('acct-a'))?.certificates?.imap?.sha256).toBe(approvedCert.sha256);
  });

  // CASA 4.1.2 migration. Breaks: an account saved with "allow self-signed"
  // keeps connecting to any certificate, is asked unprompted on its first
  // automatic reconnect, or is never asked from its settings.
  it('refuses a migrated "allow self-signed" account automatically, and asks once from the settings', async () => {
    dbState.blobs.set('secure-credentials', Buffer.from(`PLAIN1:${JSON.stringify({ 'acct-a': { imap: { password: PASSWORD, host: HOST, allowInsecureTLS: true, allowPlaintext: false } } })}`));
    const automatic = await h.handlers.get('imap:connect')!({}, saved(imapServer, { allowInsecureTLS: true }), 'acct-a');
    // Changed deliberately (CASA 6.2.1): this used to return the error's own
    // message; the code's fixed sentence now, which points to the same place.
    expect(automatic).toMatchObject({ success: false, retryable: false, code: 'CERTIFICATE_UNTRUSTED', error: expect.stringContaining('open Settings → Accounts and reconnect it') });
    expect(showMessageBox).not.toHaveBeenCalled();

    await arm('acct-a', 'imap');
    answers(0);
    expect(await h.handlers.get('imap:connect')!({}, saved(imapServer), 'acct-a')).toMatchObject({ success: true });
    expect(dialogDetail()).toContain('was set to accept any certificate');
    expect((await getAccountSecrets('acct-a'))?.imap).not.toHaveProperty('allowInsecureTLS');
  });

  // Multi-account. Breaks: account B on the same server rides on account A's
  // approval (pins are per account + transport + host + port).
  it('does not apply one account\'s approval to another account on the same server', async () => {
    await arm('acct-a', 'imap');
    answers(0);
    await h.handlers.get('imap:connect')!({}, saved(imapServer), 'acct-a');
    await setAccountSecrets('acct-b', { imap: { password: PASSWORD, host: HOST } });
    h.state.connected = false;
    h.state.current = 'acct-b';
    const res = await h.handlers.get('imap:connect')!({}, { ...saved(imapServer), username: 'other@office.lan' }, 'acct-b');
    expect(res).toMatchObject({ success: false, code: 'CERTIFICATE_UNTRUSTED' });
    expect(showMessageBox).toHaveBeenCalledTimes(1);
  });

  // Breaks: removing the approval in the settings leaves it trusted, or the
  // next automatic reconnect asks about it.
  it('stops trusting a removed certificate, without asking', async () => {
    await arm('acct-a', 'imap');
    answers(0);
    await h.handlers.get('imap:connect')!({}, saved(imapServer), 'acct-a');
    expect(await h.handlers.get('certificates:remove')!({}, 'acct-a', 'imap')).toEqual({ success: true, data: { removed: true } });
    expect(h.engine.disconnect).toHaveBeenCalled();
    const before = logins().imap;
    const res = await h.handlers.get('imap:connect')!({}, saved(imapServer), 'acct-a');
    expect(res).toMatchObject({ success: false, code: 'CERTIFICATE_UNTRUSTED' });
    expect(logins().imap).toBe(before);
    expect(showMessageBox).toHaveBeenCalledTimes(1);
  });
});

describe('SMTP on a self-signed sending server (STARTTLS)', () => {
  beforeEach(async () => {
    h.state.current = 'acct-a';
    h.registry = [rowOf('acct-a', USER)];
    await setAccountSecrets('acct-a', { smtp: { password: PASSWORD, host: HOST } });
  });
  const saved = (extra: Record<string, unknown> = {}) => {
    const { password: _typed, ...config } = smtpConfig(extra);
    return config;
  };

  // Breaks: startup's or a lazy send's SMTP connect raises the question by itself.
  it('never asks on a connect the user did not start', async () => {
    const res = await h.handlers.get('smtp:connect')!({}, saved(), 'acct-a');
    expect(res).toMatchObject({ success: false, code: 'CERTIFICATE_UNTRUSTED' });
    expect(showMessageBox).not.toHaveBeenCalled();
    expect(logins().smtp).toBe(0);
  });

  // Breaks: a self-signed sending server can never be used, or AUTH is sent
  // before the certificate is approved.
  it('asks when the user verifies, stores the pin for SMTP, and authenticates only with it', async () => {
    await arm('acct-a', 'smtp');
    answers(0);
    expect(await h.handlers.get('smtp:connect')!({}, saved(), 'acct-a')).toEqual({ success: true });
    expect(logins().smtp).toBe(1);
    expect((await getAccountSecrets('acct-a'))?.certificates?.smtp).toMatchObject({ host: HOST, port: smtpServer.port, sha256: approvedCert.sha256 });
    expect((await getAccountSecrets('acct-a'))?.certificates?.imap).toBeUndefined();
    // Send-as for the same account reuses the approval, unasked.
    expect(await h.handlers.get('smtp:connectFor')!({}, 'acct-a', saved())).toEqual({ success: true });
    expect(showMessageBox).toHaveBeenCalledTimes(1);
  });

  // The same for sending. Breaks: another sending port was tried and trusted, and
  // did not work; from the next start on the account's own port is refused, and
  // its mail waits in the Outbox.
  it.each([
    ['while sending is connected', false],
    ['after a restart, before anything was sent', true],
  ])('keeps the approved certificate of the sending settings that work when changed ones fail, %s', async (_name, restarted) => {
    await arm('acct-a', 'smtp');
    answers(0);
    expect(await h.handlers.get('smtp:connect')!({}, saved(), 'acct-a')).toEqual({ success: true });
    h.smtpClient = restarted ? null : h.smtpClients.get('acct-a');
    const other = await startMailServer({ protocol: 'smtp', mode: 'starttls', chain: otherCert.pem, key: otherCert.key });
    extraServers.push(other);
    await arm('acct-a', 'smtp');
    showMessageBox.mockImplementationOnce(async () => { await other.close(); return { response: 0 }; });
    expect(await h.handlers.get('smtp:connect')!({}, saved({ port: other.port }), 'acct-a')).toMatchObject({ success: false, code: 'CONNECTION_REFUSED' });
    h.smtpClient = null; // the next start
    expect(await h.handlers.get('smtp:connect')!({}, saved(), 'acct-a')).toEqual({ success: true });
    expect(showMessageBox).toHaveBeenCalledTimes(2);
    const pin = (await getAccountSecrets('acct-a'))?.certificates?.smtp;
    expect(pin).toMatchObject({ port: smtpServer.port, sha256: approvedCert.sha256 });
    expect(pin).not.toHaveProperty('previous');
  });

  // Another sending port is tried while mail goes on leaving through the one the
  // account has, and its certificate is turned down. Breaks: the window is not told
  // that nothing changed, and says "your mail waits in the Outbox", which it does not.
  it('says that the account keeps its sending settings when changed ones are turned down', async () => {
    await arm('acct-a', 'smtp');
    answers(0);
    expect(await h.handlers.get('smtp:connect')!({}, saved(), 'acct-a')).toEqual({ success: true });
    const other = await startMailServer({ protocol: 'smtp', mode: 'starttls', chain: otherCert.pem, key: otherCert.key });
    extraServers.push(other);
    for (const answer of [async () => ({ response: 1 }), async () => { h.state.current = 'acct-b'; return { response: 0 }; }]) {
      resetCertificateTrustForTest();
      h.state.current = 'acct-a';
      h.smtpClient = h.smtpClients.get('acct-a');
      await arm('acct-a', 'smtp');
      showMessageBox.mockImplementationOnce(answer);
      expect(await h.handlers.get('smtp:connect')!({}, saved({ port: other.port }), 'acct-a')).toMatchObject({ success: false, code: 'CERTIFICATE_UNTRUSTED', settingsKept: true });
    }
    expect(other.credentialCommands).toBe(0);
    // An account with nothing that works is not told so.
    h.state.current = 'acct-a';
    h.smtpClient = null;
    resetCertificateTrustForTest();
    await arm('acct-a', 'smtp');
    answers(1);
    expect(await h.handlers.get('smtp:connect')!({}, saved({ port: other.port }), 'acct-a')).not.toHaveProperty('settingsKept');
  });

  // Review item 3. Breaks: the retry connects account A's sending password on
  // the shared SMTP client after the user switched to account B.
  it('does not retry on the shared client when the account changed during the question', async () => {
    await arm('acct-a', 'smtp');
    showMessageBox.mockImplementationOnce(async () => { h.state.current = 'acct-b'; return { response: 0 }; });
    const res = await h.handlers.get('smtp:connect')!({}, saved(), 'acct-a');
    expect(res).toMatchObject({ success: false, retryable: true, error: ACCOUNT_CHANGED_DURING_REVIEW });
    expect(logins().smtp).toBe(0);
  });

  // Breaks: Cancel still sends the sending password, or the outbox drains to it.
  it('refuses on Cancel before AUTH, tagged for the banner', async () => {
    await arm('acct-a', 'smtp');
    answers(1);
    const res = await h.handlers.get('smtp:connect')!({}, saved(), 'acct-a');
    expect(res).toMatchObject({ success: false, code: 'CERTIFICATE_UNTRUSTED', retryable: false });
    expect(logins().smtp).toBe(0);
    expect(smtpServer.plaintext).not.toContain(PASSWORD);
  });
});
