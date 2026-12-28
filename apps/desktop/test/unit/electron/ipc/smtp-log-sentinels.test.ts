import { getLogLevel, SEND_NOT_SENT_MESSAGE, setLogLevel, setLogSink } from '@sarvinbox/core';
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
  /** What `new SMTPClient().connect` does (smtp:connect and smtp:connectFor build their own client). */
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
import { UserFacingError } from '../../../../../../packages/core/src/utils/user-facing-error';
import { registerSmtpHandlers, SEND_TIMED_OUT_MESSAGE, sendEmailFromMain } from '../../../../electron/ipc/smtp-handlers';
import { oauthSignInLogLabel } from '../../../../electron/services/oauth-log-label';
import { FAILURE_MESSAGES } from '../../../../electron/utils/ipc-failure';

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

  // The first send failed EAUTH because the cached token expired; the forced
  // refresh then failed for a network reason. Breaks: the Outbox row is worded
  // from the FIRST attempt's EAUTH and tells an OAuth user "the server did not
  // accept the sign-in, check the password" after a Wi-Fi blip — the send is
  // retried either way, only the words were wrong.
  it.each([
    ['the token endpoint being unreachable', () => Object.assign(
      new Error('Cannot reach OAuth server [ENOTFOUND] at https://oauth2.googleapis.com/token: getaddrinfo ENOTFOUND oauth2.googleapis.com'),
      { code: 'TOKEN_REFRESH_NETWORK_ERROR' },
    ), FAILURE_MESSAGES.NETWORK_UNREACHABLE, 'TOKEN_REFRESH_NETWORK_ERROR'],
    ['the token request timing out', () => Object.assign(
      new Error('OAuth token request to https://oauth2.googleapis.com/token timed out after 8000ms'),
      { code: 'TOKEN_REFRESH_TIMEOUT' },
    // Changed on purpose (W29): the Outbox says when it tries again, so its row does not tell the user to.
    ), SEND_TIMED_OUT_MESSAGE, 'TOKEN_REFRESH_TIMEOUT'],
  ])('words the row from a forced refresh that failed transiently (%s), not from the expired token', async (_label, make, sentence, failure) => {
    const sendEmail = vi.fn(async () => ({ success: false, error: smtpRefusal().message, transient: false, failure: 'EAUTH', cause: smtpRefusal() }));
    h.smtpClient = { isConnected: () => true, getConfig: () => GMAIL, connect: vi.fn(), sendEmail };
    h.refresh.mockRejectedValue(make());

    const result = await sendEmailFromMain({ to: ['bob@example.org'], subject: 'hi', body: 'b' } as never);

    expect(result).toMatchObject({ success: false, transient: true, error: sentence, failure });
    expect(result.error).not.toBe(FAILURE_MESSAGES.AUTH_REFUSED);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expectNoAddress();
  });

  // The other half: a refresh the provider REFUSED (the grant is gone) is a
  // sign-in problem. Breaks: it stops reading "sign in again", so the user is
  // never told why the mail keeps waiting in the Outbox.
  it('still words a forced refresh the provider refused as a refused sign-in', async () => {
    const sendEmail = vi.fn(async () => ({ success: false, error: smtpRefusal().message, transient: false, failure: 'EAUTH', cause: smtpRefusal() }));
    h.smtpClient = { isConnected: () => true, getConfig: () => GMAIL, connect: vi.fn(), sendEmail };
    h.refresh.mockRejectedValue(Object.assign(new Error('needs an interactive sign-in'), { code: 'REAUTH_REQUIRED' }));

    const result = await sendEmailFromMain({ to: ['bob@example.org'], subject: 'hi', body: 'b' } as never);

    expect(result).toMatchObject({ success: false, transient: true, error: FAILURE_MESSAGES.AUTH_REFUSED, failure: 'REAUTH_REQUIRED' });
  });

  // A refresh that worked but whose retried send failed is worded from the
  // RETRY. Breaks: the refresh path's cause overwrites a later, real reply.
  it('words the row from the retried send when the refresh itself worked', async () => {
    const reply = `550 5.1.1 <${ADDRESS}>: ${SERVER_TEXT}`;
    const sendEmail = vi.fn()
      .mockResolvedValueOnce({ success: false, error: smtpRefusal().message, transient: false, failure: 'EAUTH', cause: smtpRefusal() })
      .mockResolvedValueOnce({ success: false, error: reply, transient: false, failure: 'EENVELOPE', cause: Object.assign(new Error(reply), { code: 'EENVELOPE', responseCode: 550 }) });
    h.smtpClient = { isConnected: () => true, getConfig: () => GMAIL, connect: vi.fn(async () => {}), sendEmail };

    const result = await sendEmailFromMain({ to: ['bob@example.org'], subject: 'hi', body: 'b' } as never);

    expect(result).toMatchObject({ success: false, transient: true, error: 'The server did not accept this message (reply code 550).', failure: 'EENVELOPE' });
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
    // Changed deliberately: the connect runs on a client of its own now, so a
    // failed change of the settings leaves the one that works alone.
    h.newClientConnect.mockRejectedValue(smtpRefusal());

    const result = await h.handlers.get('smtp:connect')!({}, GMAIL);

    // The window still gets the reason (it is not a log line).
    // Changed deliberately (CASA 6.2.1): this used to return the error's message
    // (the server's reply, address and all); the refused sign-in's fixed
    // sentence and code now. The log line is the shared failure line.
    expect(result).toEqual({ success: false, error: FAILURE_MESSAGES.AUTH_REFUSED, code: 'AUTH_REFUSED' });
    expect(JSON.stringify(result)).not.toContain(ADDRESS);
    expectNoAddress();
    const line = logs.containing('smtp:connect failed (AUTH_REFUSED)');
    expect(line).toHaveLength(1);
    expect(line[0]).toContain('EAUTH');
  });

  // Breaks: the send-as path (another account's sending) writes the same reply.
  it('smtp:connectFor logs the failure\'s class and code, not the server\'s reply', async () => {
    h.newClientConnect.mockRejectedValue(smtpRefusal());

    const result = await h.handlers.get('smtp:connectFor')!({}, ME, GMAIL);

    // Changed deliberately (CASA 6.2.1), as above.
    expect(result).toEqual({ success: false, error: FAILURE_MESSAGES.AUTH_REFUSED, code: 'AUTH_REFUSED' });
    expectNoAddress();
    const line = logs.containing('failed (AUTH_REFUSED)');
    expect(line).toHaveLength(1);
    expect(line[0]).toContain('EAUTH');
  });
});

describe('a failed SMTP disconnect', () => {
  // CASA 6.2.1. Changed deliberately: the answer was the error's message (the
  // server's reply to QUIT). Breaks: that text reaches the window again.
  it('answers a fixed sentence and logs one line without the reply', async () => {
    // Changed deliberately (CASA 6.2.1): a reply to QUIT, not the 535 login
    // refusal this test borrowed — the shared classifier now reads that one as
    // AUTH_REFUSED for every handler (it knows nodemailer's EAUTH / 535).
    const quitReply = Object.assign(new Error(`421 ${ADDRESS} ${SERVER_TEXT}`), {
      response: `421 ${ADDRESS} ${SERVER_TEXT}`,
      responseCode: 421,
      command: 'QUIT',
    });
    h.smtpClient = { isConnected: () => true, disconnect: vi.fn(async () => { throw quitReply; }) };

    const result = await h.handlers.get('smtp:disconnect')!({});

    expect(result).toEqual({ success: false, error: 'Could not disconnect from the outgoing mail server.' });
    expect(JSON.stringify(result)).not.toContain(ADDRESS);
    expectNoAddress();
    expect(logs.containing('smtp:disconnect failed')).toHaveLength(1);
  });
});

describe('what a failed send leaves on its Outbox row', () => {
  const PASSWORD_ACCOUNT = { host: 'smtp.example.org', port: 465, secure: true, username: ADDRESS, authMethod: 'password' };
  const failingWith = (result: Record<string, unknown>) => {
    h.smtpClient = { isConnected: () => true, getConfig: () => PASSWORD_ACCOUNT, connect: vi.fn(), sendEmail: vi.fn(async () => ({ success: false, ...result })) };
  };

  // CASA 6.2.1. Breaks: the server's reply (it names the rejected recipient and
  // says whatever the server chose) is stored on the row and shown in the Outbox.
  it('says the server did not accept it, with the reply code, never the reply', async () => {
    const reply = `Can't send mail - all recipients were rejected: 550 5.1.1 <${ADDRESS}>: ${SERVER_TEXT}`;
    failingWith({ error: reply, transient: false, failure: 'EENVELOPE', cause: Object.assign(new Error(reply), { code: 'EENVELOPE', responseCode: 550 }) });

    const result = await sendEmailFromMain({ to: ['bob@example.org'], subject: 'hi', body: 'b' } as never);

    expect(result).toMatchObject({ success: false, transient: false, error: 'The server did not accept this message (reply code 550).' });
    expect(JSON.stringify(result)).not.toContain(SERVER_TEXT);
  });

  // Breaks: a refused password on the sending server reads as an unexplained
  // failure instead of the sign-in sentence, or quotes the 535 reply.
  it('words a refused sign-in as one', async () => {
    failingWith({ error: smtpRefusal().message, transient: false, failure: 'EAUTH', cause: smtpRefusal() });

    const result = await sendEmailFromMain({ to: ['bob@example.org'], subject: 'hi', body: 'b' } as never);

    expect(result.error).toBe(FAILURE_MESSAGES.AUTH_REFUSED);
  });

  // Breaks: a sentence our code wrote for the user (an OpenPGP refusal, which
  // says what to do) is replaced by a generic one.
  it('keeps a sentence written for the user, and the client\'s own refusals', async () => {
    const sentence = 'Unlock your key in Settings → Encryption, then retry.';
    failingWith({ error: sentence, transient: false, failure: 'locked', cause: new UserFacingError(sentence, { code: 'locked' }) });
    expect((await sendEmailFromMain({ to: ['bob@example.org'], subject: 'hi', body: 'b' } as never)).error).toBe(sentence);

    failingWith({ error: 'Invalid recipient address(es): not-an-address', transient: false, failure: 'invalid-recipient' });
    expect((await sendEmailFromMain({ to: ['bob@example.org'], subject: 'hi', body: 'b' } as never)).error).toBe('Invalid recipient address(es): not-an-address');
  });

  // Breaks (W29): a sending server that fell silent reads "This message could
  // not be sent." with no reason, while the app is about to try again.
  it('says that the server took too long', async () => {
    failingWith({ error: 'Greeting never received', transient: true, failure: 'ETIMEDOUT', cause: Object.assign(new Error('Greeting never received'), { code: 'ETIMEDOUT' }) });
    expect((await sendEmailFromMain({ to: ['bob@example.org'], subject: 'hi', body: 'b' } as never)).error).toBe('The server took too long to answer.');
  });

  // Breaks (W16): a message over the server's size limit says "reply code 552",
  // and the user cannot know that smaller files would do; or it quotes the reply.
  it('says that the message is too large', async () => {
    const reply = `552 5.3.4 ${SERVER_TEXT} message size exceeds fixed limit`;
    failingWith({ error: reply, transient: false, failure: 'EMESSAGE', cause: Object.assign(new Error(reply), { code: 'EMESSAGE', responseCode: 552, response: reply }) });
    const result = await sendEmailFromMain({ to: ['bob@example.org'], subject: 'hi', body: 'b' } as never);
    expect(result.error).toBe('This message is larger than your mail server accepts. Remove or shrink some files and send it again.');
  });

  // Breaks (W1): whom the server refused is lost between the mail client and
  // the outbox; or the copy sent to them later is filed in Sent a second time.
  it('passes on whom the server refused, and files a late copy for them only once', async () => {
    const sendEmail = vi.fn(async () => ({ success: true, messageId: '<m@x>', rawMessage: Buffer.from('raw'), refused: ['gone@example.org'] }));
    h.smtpClient = { isConnected: () => true, getConfig: () => PASSWORD_ACCOUNT, connect: vi.fn(), sendEmail };
    const message = { to: ['bob@example.org', 'gone@example.org'], subject: 'hi', body: 'b' };
    expect(await sendEmailFromMain(message as never)).toMatchObject({ success: true, refused: ['gone@example.org'], needsSentAppend: true });
    const late = { ...message, queued: { messageId: '<m@x>', at: 1, onlyTo: ['gone@example.org'] } };
    expect(await sendEmailFromMain(late as never)).toMatchObject({ success: true, needsSentAppend: false });
  });

  // Breaks: a failure with no reply code and no known kind quotes its message.
  it('falls back to a fixed sentence', async () => {
    failingWith({ error: SERVER_TEXT, transient: false, failure: 'Error', cause: new Error(SERVER_TEXT) });

    expect((await sendEmailFromMain({ to: ['bob@example.org'], subject: 'hi', body: 'b' } as never)).error).toBe(SEND_NOT_SENT_MESSAGE);
  });
});
