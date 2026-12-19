import { getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: the sender's address, or what a mail or OAuth
// server said back, reaches app.log from the SMTP paths. A release app.log keeps
// warn and error lines and the user attaches it to bug reports (CLAUDE.md,
// Logging). The lines name the sign-in or account by its label and a failure by
// its class, code and status — never by its message, which quotes the address
// (an SMTP server's 535 reply, a token endpoint's refusal) and the server's text.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...a: unknown[]) => Promise<unknown>>(),
  smtpClient: null as unknown,
  refresh: vi.fn(),
  /** What `new SMTPClient().connect` does (smtp:connectFor builds its own client). */
  newClientConnect: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => Promise<unknown>) => h.handlers.set(name, fn) },
  dialog: {},
  shell: { openExternal: async () => {} },
  app: { getPath: () => '/tmp', getName: () => 'Sarv Inbox Test', isPackaged: false },
}));
// The real core (its logger included, which captureLogs reads); only the SMTP
// client that would dial a server is a stand-in.
vi.mock('@sarvinbox/core', async (orig) => ({
  ...(await orig<typeof import('@sarvinbox/core')>()),
  SMTPClient: class {
    connect = h.newClientConnect;
    isConnected = () => false;
  },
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
  getCurrentAccountId: vi.fn(() => ME),
  getAccountIdForStorage: vi.fn(() => null),
  getSystemSuspended: () => false,
}));
vi.mock('../../../../electron/services/oauth-service', () => ({ getAccessTokenForMailHost: h.refresh }));
// Jane's Gmail account, signed in with OAuth: the connects below are hers.
vi.mock('../../../../electron/services/accounts-registry', () => ({
  readRegistryAccounts: () => [{
    id: ME, email: ADDRESS, smtpConfig: null, smtpConfigured: false,
    imapConfig: { host: 'imap.gmail.com', port: 993, username: ADDRESS, authMethod: 'oauth2', oauthProvider: 'gmail' },
  }],
  registryAccountEmail: () => '',
}));
vi.mock('../../../../electron/services/network-readiness', () => ({ waitForNetworkReady: async () => true }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({ getPipelineUserName: vi.fn(() => 'Me') }));
vi.mock('../../../../electron/services/outbox-service', () => ({
  getOutboxQueue: vi.fn(),
  drainOutbox: vi.fn(async () => {}),
  getOutboxQueueForAccount: vi.fn(),
  drainOutboxForAccount: vi.fn(async () => {}),
  notifyOutboxChanged: vi.fn(),
}));
vi.mock('../../../../electron/services/accounts-runtime', () => ({
  ensureAccountRuntime: vi.fn(async () => ({ storage: {}, syncEngine: null, smtpClient: null })),
}));
vi.mock('../../../../electron/services/pgp-service', () => ({ sendTransformFor: vi.fn(), getPgpKeyring: vi.fn() }));
vi.mock('../../../../electron/ipc/follow-up-handlers', () => ({ recordFollowUpForSend: vi.fn() }));

import { captureLogs, type CapturedLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerSmtpHandlers, sendEmailFromMain } from '../../../../electron/ipc/smtp-handlers';
import { oauthSignInLogLabel } from '../../../../electron/services/oauth-log-label';

/** The sender's address and what a server's refusal quotes: none may reach a log line. */
const ADDRESS = 'jane.sentinel@gmail.com';
const ME = 'acct-jane-sentinel-gmail-com--imap-gmail-com';
const SERVER_TEXT = 'SENTINEL-server-text';
const GMAIL = { host: 'smtp.gmail.com', port: 465, secure: true, username: ADDRESS, authMethod: 'oauth2', oauthProvider: 'gmail' };

/** A token refresh the provider refused, quoting the address — as token-layer errors can. */
const tokenRefusal = () => Object.assign(new Error(`invalid_grant for ${ADDRESS}: ${SERVER_TEXT}`), {
  name: 'OAuthTokenError',
  code: 'TOKEN_REFRESH_FAILED',
  httpStatus: 400,
  oauthError: 'invalid_grant',
});

/** An SMTP server refusing the sign-in the way nodemailer reports it: the reply quotes the user. */
const smtpRefusal = () => Object.assign(new Error(`Invalid login: 535-5.7.8 Username and Password not accepted for ${ADDRESS}`), {
  code: 'EAUTH',
  response: `535-5.7.8 ${ADDRESS} ${SERVER_TEXT}`,
  responseCode: 535,
  command: 'AUTH XOAUTH2',
});

let logs: CapturedLogs;

beforeEach(() => {
  h.handlers.clear();
  h.refresh.mockReset().mockResolvedValue('fresh-token');
  h.newClientConnect.mockReset();
  h.smtpClient = null;
  registerSmtpHandlers();
  logs = captureLogs({ getLogLevel, setLogLevel, setLogSink });
});
afterEach(() => { logs.stop(); });

function expectNoAddress(): void {
  for (const secret of [ADDRESS, 'jane.sentinel', 'SENTINEL']) expect(logs.containing(secret), secret).toEqual([]);
}

describe('the SMTP send retry after an expired OAuth token', () => {
  // Breaks: the refresh that FAILED writes the address and the raw refusal.
  it('names the sign-in by its label and the failure by its code when the refresh fails', async () => {
    const sendEmail = vi.fn(async () => ({ success: false, error: 'Invalid credentials: token expired' }));
    h.smtpClient = { isConnected: () => true, getConfig: () => GMAIL, connect: vi.fn(), sendEmail };
    h.refresh.mockRejectedValue(tokenRefusal());

    const result = await sendEmailFromMain({ to: ['bob@example.org'], subject: 'hi', body: 'b' } as never);

    // Still held for a retry, as before (an OAuth auth error is recoverable).
    expect(result).toMatchObject({ success: false, transient: true });
    expectNoAddress();
    const label = oauthSignInLogLabel('gmail', ADDRESS);
    expect(logs.containing(`auth/token error for ${label}`)).toHaveLength(1);
    const failed = logs.containing(`Token refresh/reconnect failed for ${label}`);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain('status=400');
    expect(failed[0]).toContain('error=invalid_grant');
  });

  // Breaks: the refresh that WORKED still names the sender in its first line.
  it('keeps the address out when the refresh and the retried send succeed', async () => {
    const sendEmail = vi.fn()
      .mockResolvedValueOnce({ success: false, error: 'Invalid credentials: token expired' })
      .mockResolvedValueOnce({ success: true });
    h.smtpClient = { isConnected: () => true, getConfig: () => GMAIL, connect: vi.fn(async () => {}), sendEmail };

    const result = await sendEmailFromMain({ to: ['bob@example.org'], subject: 'hi', body: 'b' } as never);

    expect(result).toMatchObject({ success: true });
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expectNoAddress();
    expect(logs.containing(oauthSignInLogLabel('gmail', ADDRESS))).toHaveLength(1);
  });
});

describe('a failed SMTP connect', () => {
  // Breaks: "SMTP connect error:" wrote the raw nodemailer error, whose message
  // and `response` are the server's 535 reply quoting the user's address.
  it('smtp:connect logs the failure\'s class and code, not the server\'s reply', async () => {
    h.smtpClient = { isConnected: () => false, connect: vi.fn(async () => { throw smtpRefusal(); }) };

    const result = await h.handlers.get('smtp:connect')!({}, GMAIL);

    // The window still gets the reason (it is not a log line).
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Invalid login') });
    expectNoAddress();
    const line = logs.containing('SMTP connect error');
    expect(line).toHaveLength(1);
    expect(line[0]).toContain('EAUTH');
  });

  // Breaks: the send-as path (another account's sending) writes the same reply.
  it('smtp:connectFor logs the failure\'s class and code, not the server\'s reply', async () => {
    h.newClientConnect.mockRejectedValue(smtpRefusal());

    const result = await h.handlers.get('smtp:connectFor')!({}, ME, GMAIL);

    expect(result).toMatchObject({ success: false });
    expectNoAddress();
    const line = logs.containing('[SMTP] connectFor error');
    expect(line).toHaveLength(1);
    expect(line[0]).toContain('EAUTH');
  });
});
