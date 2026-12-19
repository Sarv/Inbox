import { EventEmitter } from 'events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CASA M-5: an account set to STARTTLS must REQUIRE the upgrade. ImapFlow
// checks it after CAPABILITY and before authenticating, so on a refusal nothing
// secret has been sent. What breaks if this file fails: the IMAP client stops
// asking ImapFlow to require the upgrade (a network attacker strips STARTTLS
// and reads the password or OAuth token), or the refusal reaches the user as
// "Server does not support STARTTLS" with no hint of what to do, retried as a
// generic connection failure.

let lastOptions: Record<string, unknown> | null = null;
let closed = 0;
let connectImpl: () => Promise<void> = async () => {};

class FakeFlow extends EventEmitter {
  capabilities = new Map<string, boolean>();
  constructor(opts: Record<string, unknown>) {
    super();
    lastOptions = opts;
  }
  connect(): Promise<void> { return connectImpl(); }
  close(): void { closed += 1; }
  async logout(): Promise<void> { /* not reached */ }
}

vi.mock('imapflow', () => ({ ImapFlow: FakeFlow }));

const { ImapFlowClient } = await import('../../../src/imap/imapflow-client');
const { __resetConnectionBudgets } = await import('../../../src/imap/connection-budget');
const { isStartTlsUnavailableError, isSecurityRefusalError, isConnectionError, isAuthError, STARTTLS_UNAVAILABLE } = await import('../../../src/imap/imap-errors');
const { CERTIFICATE_UNTRUSTED, certificateUntrustedMessage } = await import('../../../src/utils/tls');
const { PLAINTEXT_NOT_ALLOWED, PLAINTEXT_NOT_ALLOWED_MESSAGE } = await import('../../../src/utils/connection-security');

const cfg = (over: Record<string, unknown> = {}) => ({
  host: 'mail.example.org', port: 143, secure: false,
  username: 'u@example.org', password: 'pw', authMethod: 'password' as const,
  connectionTimeout: 10000, ...over,
});

/** ImapFlow's own refusal when doSTARTTLS is true and the upgrade is missing. */
const imapFlowRefusal = () => Object.assign(new Error('Server does not support STARTTLS'), { tlsFailed: true });

beforeEach(() => { __resetConnectionBudgets(); lastOptions = null; closed = 0; connectImpl = async () => {}; });
afterEach(() => { __resetConnectionBudgets(); });

describe('ImapFlowClient — connection security options', () => {
  it.each([
    ['a STARTTLS account', { security: 'starttls' }, { secure: false, doSTARTTLS: true }],
    ['a legacy secure:false account', {}, { secure: false, doSTARTTLS: true }],
    ['an SSL account', { security: 'ssl', port: 993 }, { secure: true, doSTARTTLS: undefined }],
    // Changed deliberately (CASA 4.1.2, 1.5.3): None is for a server on this
    // computer only, so this row now names one (a remote None is refused below).
    ["the user's explicit None for a local bridge", { security: 'none', host: '127.0.0.1', port: 1143 }, { secure: false, doSTARTTLS: undefined }],
  ])('tells ImapFlow what %s needs', async (_label, over, expected) => {
    await new ImapFlowClient().connect(cfg(over) as never);
    expect(lastOptions).toMatchObject({ secure: expected.secure });
    expect(lastOptions?.doSTARTTLS).toBe(expected.doSTARTTLS);
  });
});

// Certificate checks for IMAP come from the same resolver as SMTP. Breaks: the
// IMAP client goes back to reading its own override (which arrived from the
// renderer and switched verification off for a saved password or an OAuth
// token), or drops the TLS 1.2 floor it used to lose on the way to ImapFlow.
//
// Changed deliberately (certificate pinning, CASA 4.1.2): 'an account that
// opted out' used to expect verification OFF for `allowInsecureTLS: true`. The
// opt-in is retired — nothing turns verification off — so every row now
// verifies, and a pinned account gets the approved certificate as its only
// anchor plus the exact-leaf check.
describe('ImapFlowClient — certificate verification', () => {
  it.each([
    ['a default account', {}],
    ['an account carrying the retired opt-in', { allowInsecureTLS: true }],
    ['an OAuth account whose config opts out', { allowInsecureTLS: true, authMethod: 'oauth2', oauthProvider: 'gmail', accessToken: 't' }],
    ['a config carrying the old override', { tlsOptions: { rejectUnauthorized: false } }],
    ['an OAuth account carrying a pin', { certificatePin: { sha256: 'AB', pem: 'PEM' }, authMethod: 'oauth2', oauthProvider: 'gmail', accessToken: 't' }],
  ])('verifies against the system trust store for %s, with the TLS 1.2 floor', async (_label, over) => {
    await new ImapFlowClient().connect(cfg(over) as never);
    expect(lastOptions?.tls).toEqual({ rejectUnauthorized: true, minVersion: 'TLSv1.2' });
  });

  // Breaks: a pinned password account's connection is built without its pin,
  // so it either can't reach the approved server or trusts something else.
  it('hands a pinned password account exactly its approved certificate', async () => {
    await new ImapFlowClient().connect(cfg({ certificatePin: { sha256: 'AB', pem: 'PEM' } }) as never);
    expect(lastOptions?.tls).toMatchObject({ rejectUnauthorized: true, minVersion: 'TLSv1.2', ca: ['PEM'], allowPartialTrustChain: true });
    expect(typeof (lastOptions?.tls as { checkServerIdentity?: unknown }).checkServerIdentity).toBe('function');
  });
});

describe('ImapFlowClient — a required STARTTLS the server will not do', () => {
  it('fails with its own code and a message saying what to change, and closes the socket', async () => {
    connectImpl = async () => { throw imapFlowRefusal(); };
    const error = await new ImapFlowClient().connect(cfg() as never).catch((e: unknown) => e as Error & { code?: string; serverResponse?: string });
    expect(error.code).toBe(STARTTLS_UNAVAILABLE);
    expect(error.message).toContain('The incoming mail server mail.example.org did not agree to encrypt');
    // Changed deliberately (CASA 4.1.2, 1.5.3): no longer suggests None.
    expect(error.message).toContain('choose SSL/TLS in the account settings');
    expect(error.serverResponse).toBe('Server does not support STARTTLS');
    expect(isStartTlsUnavailableError(error)).toBe(true);
    expect(isConnectionError(error)).toBe(false);
    expect(isAuthError(error)).toBe(false);
    expect(closed).toBe(1);
  });

  // An OAuth refusal must not look like an expired token: no refresh, no
  // second dial with a fresh token over the same unencrypted session.
  it('does not refresh an OAuth token or retry', async () => {
    connectImpl = async () => { throw imapFlowRefusal(); };
    const resolveBearer = vi.fn(async () => 'token');
    await expect(new ImapFlowClient().connect(cfg({ authMethod: 'oauth2', oauthProvider: 'microsoft', resolveBearer }) as never))
      .rejects.toMatchObject({ code: STARTTLS_UNAVAILABLE });
    expect(resolveBearer).toHaveBeenCalledTimes(1);
    expect(resolveBearer).not.toHaveBeenCalledWith(true);
  });

  // A certificate failure after an accepted upgrade is a different problem:
  // None would not help, so it must not be told to switch. Changed deliberately
  // (certificate pinning, CASA 4.1.2): it used to stay a generic
  // CONNECTION_ERROR, which the reconnect ladder retried forever; it is now its
  // own settled refusal (see the next block).
  it('does not report a certificate failure as a STARTTLS refusal', async () => {
    connectImpl = async () => { throw Object.assign(new Error('self-signed certificate'), { tlsFailed: true, code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }); };
    const error = await new ImapFlowClient().connect(cfg() as never).catch((e: unknown) => e as Error & { code?: string });
    expect(error.code).not.toBe(STARTTLS_UNAVAILABLE);
    expect(error.message).not.toContain('Connection security');
  });

  // Breaks: any non-certificate TLS failure (a protocol alert) is mistaken for
  // a certificate the user could approve, and an approval dialog opens for it.
  it('leaves other TLS failures as connection errors', async () => {
    connectImpl = async () => { throw Object.assign(new Error('wrong version number'), { code: 'ERR_SSL_WRONG_VERSION_NUMBER' }); };
    const error = await new ImapFlowClient().connect(cfg() as never).catch((e: unknown) => e as Error & { code?: string });
    expect(error.code).toBe('CONNECTION_ERROR');
  });
});

// CASA 4.1.2. Breaks: a certificate refusal is retried by the reconnect ladder
// as a network blip, forgotten as a bad password, or shown with no way forward.
describe('ImapFlowClient — a certificate the account does not trust', () => {
  it.each(['DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'ERR_CERTIFICATE_PIN_MISMATCH'])(
    'turns %s into a CERTIFICATE_UNTRUSTED refusal that says what to do, and closes the socket',
    async (code) => {
      connectImpl = async () => { throw Object.assign(new Error('certificate problem'), { code }); };
      const error = await new ImapFlowClient().connect(cfg() as never).catch((e: unknown) => e as Error & { code?: string; serverResponse?: string });
      expect(error.code).toBe(CERTIFICATE_UNTRUSTED);
      expect(error.serverResponse).toBe(code);
      expect(error.message).toBe(certificateUntrustedMessage('incoming', 'mail.example.org', 143));
      expect(isSecurityRefusalError(error)).toBe(true);
      expect(isConnectionError(error)).toBe(false);
      expect(isAuthError(error)).toBe(false);
      expect(closed).toBe(1);
    },
  );
});

/**
 * CASA 4.1.2 (1.5.3): Connection security None only for a server on this
 * computer, refused in the client every path dials through (probe, connect,
 * pool, background sync) before a bearer is minted or a socket opens. Breaks
 * if a remote None reaches ImapFlow (an unencrypted session that may carry the
 * password), if the refusal is retried as a blip or forgotten as a bad
 * password instead of latched, or if a local bridge stops working.
 */
describe('ImapFlowClient — None for a remote server', () => {
  it.each(['mail.example.org', '192.168.1.20', 'localhost.evil.example'])('refuses None for %s before any socket opens', async (host) => {
    const resolveBearer = vi.fn(async () => 'token');
    const error = await new ImapFlowClient().connect(cfg({ host, security: 'none', resolveBearer }) as never)
      .catch((e: unknown) => e as Error & { code?: string });
    expect(error.code).toBe(PLAINTEXT_NOT_ALLOWED);
    expect(error.message).toBe(PLAINTEXT_NOT_ALLOWED_MESSAGE);
    expect(lastOptions).toBeNull();
    expect(resolveBearer).not.toHaveBeenCalled();
    // Latched like a STARTTLS refusal: not a blip, not a rejected password.
    expect(isSecurityRefusalError(error)).toBe(true);
    expect(isConnectionError(error)).toBe(false);
    expect(isAuthError(error)).toBe(false);
  });

  it.each(['127.0.0.1', 'localhost', '::1'])('connects a None account on %s (a local bridge)', async (host) => {
    await new ImapFlowClient().connect(cfg({ host, port: 1143, security: 'none' }) as never);
    expect(lastOptions).toMatchObject({ host, secure: false });
    expect(lastOptions?.doSTARTTLS).toBeUndefined();
  });

  // An OAuth config saying None already resolves to a required STARTTLS.
  it('does not refuse an OAuth config that says None, which requires STARTTLS instead', async () => {
    await new ImapFlowClient().connect(cfg({ security: 'none', authMethod: 'oauth2', oauthProvider: 'microsoft', accessToken: 't' }) as never);
    expect(lastOptions).toMatchObject({ secure: false, doSTARTTLS: true });
  });

  // An idempotent re-run: every attempt is refused the same way, none dials.
  it('refuses every retry the same way', async () => {
    const client = new ImapFlowClient();
    for (let i = 0; i < 3; i++) {
      await expect(client.connect(cfg({ security: 'none' }) as never)).rejects.toMatchObject({ code: PLAINTEXT_NOT_ALLOWED });
    }
    expect(lastOptions).toBeNull();
  });
});
