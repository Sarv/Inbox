import { describe, expect, it } from 'vitest';

import { isAuthError, isConnectionError, isQuotaError, isRateLimited } from '../../../src/imap/imap-errors';
import { isAuthTokenError, isTransientSendError } from '../../../src/smtp/smtp-errors';
import {
  PLAINTEXT_NOT_ALLOWED,
  PLAINTEXT_NOT_ALLOWED_MESSAGE,
  STRICT_TRANSPORT,
  isPlaintextNotAllowedError,
  limitTransport,
  plaintextAllowedFor,
  refusesPlaintext,
  resolveConnectionSecurity,
  starttlsUnavailableMessage,
  transportOptInBeyond,
  transportOptInsOf,
} from '../../../src/utils/connection-security';

// The ONE rule for how a mail connection is secured (CASA M-5), shared by the
// IMAP client, the SMTP client and the account forms. What breaks if this file
// fails: a STARTTLS account can again be stripped to cleartext, a user's
// explicit "None" is overruled, or a config that says nothing sensible quietly
// drops encryption.

describe('resolveConnectionSecurity', () => {
  // The user's explicit choice wins over the legacy boolean, either way.
  it('uses `security` when it is one of the three modes', () => {
    expect(resolveConnectionSecurity({ security: 'ssl', secure: false })).toBe('ssl');
    expect(resolveConnectionSecurity({ security: 'starttls', secure: true })).toBe('starttls');
    expect(resolveConnectionSecurity({ security: 'none', secure: true })).toBe('none');
  });

  // Every account saved before `security` existed. Changed deliberately:
  // secure:false means STARTTLS REQUIRED now, not "upgrade if offered".
  it('derives it from the legacy `secure` boolean when absent', () => {
    expect(resolveConnectionSecurity({ secure: true })).toBe('ssl');
    expect(resolveConnectionSecurity({ secure: false })).toBe('starttls');
    expect(resolveConnectionSecurity({})).toBe('ssl');
  });

  // Breaks: a corrupt or future value silently means "no encryption".
  it('never resolves an unknown value to none', () => {
    for (const security of ['NONE', 'plain', '', null, 1, {}]) {
      expect(resolveConnectionSecurity({ security, secure: false })).toBe('starttls');
      expect(resolveConnectionSecurity({ security, secure: true })).toBe('ssl');
    }
  });

  // Breaks: an OAuth token rides an unencrypted session because a config —
  // stale, or sent by a compromised window — said 'none'.
  it('never resolves an OAuth account to none', () => {
    expect(resolveConnectionSecurity({ security: 'none', secure: false, authMethod: 'oauth2' })).toBe('starttls');
    expect(resolveConnectionSecurity({ security: 'none', secure: false, authMethod: 'password' })).toBe('none');
  });
});

describe('starttlsUnavailableMessage', () => {
  const messages = [starttlsUnavailableMessage('incoming', 'imap.x.com'), starttlsUnavailableMessage('outgoing', 'smtp.x.com')];

  // Changed deliberately (CASA 4.1.2, 1.5.3): the advice used to be "set
  // Connection security to None", which a remote server can no longer use.
  it('names the server and says what the user can change', () => {
    expect(messages[0]).toContain('The incoming mail server imap.x.com did not agree to encrypt');
    expect(messages[1]).toContain('The outgoing mail server smtp.x.com');
    for (const message of messages) {
      expect(message).toContain('stopped before sending your password');
      expect(message).toContain('Try another network, or choose SSL/TLS in the account settings if the server offers it.');
      expect(message).not.toContain('None');
    }
  });

  // The classifiers read message text. Breaks: the refusal is retried forever
  // as a network blip, or treated as a rejected password (which forgets the
  // saved account and asks the user to sign in again).
  it('does not read as a network blip, a rejected password, a quota or a rate limit', () => {
    for (const message of messages) {
      const error = new Error(message);
      expect(isConnectionError(error)).toBe(false);
      expect(isAuthError(error)).toBe(false);
      expect(isQuotaError(error)).toBe(false);
      expect(isRateLimited(error)).toBe(false);
      expect(isTransientSendError(error)).toBe(false);
      expect(isAuthTokenError(error)).toBe(false);
    }
  });
});

// A saved password only goes out over the transport the user saved it with
// (vault-credentials.ts); these decide what a config asks for and what it may
// have. Breaks: a config from the window loosens the transport main dials a
// saved password over — a 'none' it was never saved with.
//
// Changed deliberately (certificate pinning, CASA 4.1.2): these used to cover
// a second relaxation, `allowInsecureTLS` ("allow self-signed", granted as
// 'insecure-tls'). It is retired — nothing turns certificate checks off, a
// server's own certificate is trusted only by a pin main stores — so the
// transport opt-ins are encryption only, and a config's allowInsecureTLS is
// dropped rather than granted or refused.
describe('transportOptInsOf', () => {
  it('reads the plaintext relaxation off a password config, and nothing for the retired opt-in', () => {
    expect(transportOptInsOf({ allowInsecureTLS: true, security: 'none' } as never)).toEqual({ allowPlaintext: true });
    expect(transportOptInsOf({ allowInsecureTLS: true, security: 'ssl' } as never)).toEqual(STRICT_TRANSPORT);
    expect(transportOptInsOf({ security: 'starttls' })).toEqual(STRICT_TRANSPORT);
    // A legacy secure:false account is a REQUIRED STARTTLS, not plaintext.
    expect(transportOptInsOf({ secure: false }).allowPlaintext).toBe(false);
  });

  // An OAuth sign-in never asks to go unencrypted, whatever its config carries.
  it('asks for nothing for OAuth', () => {
    expect(transportOptInsOf({ authMethod: 'oauth2', security: 'none' })).toEqual(STRICT_TRANSPORT);
  });
});

describe('transportOptInBeyond', () => {
  const all = { allowPlaintext: true };
  it('names the relaxation asked for but not granted', () => {
    expect(transportOptInBeyond({ allowPlaintext: true }, STRICT_TRANSPORT)).toBe('plaintext');
  });

  // Tightening is always allowed: a stricter request is never refused.
  it('is null when everything asked for is granted, or less is asked', () => {
    expect(transportOptInBeyond(all, all)).toBeNull();
    expect(transportOptInBeyond(STRICT_TRANSPORT, all)).toBeNull();
    expect(transportOptInBeyond(STRICT_TRANSPORT, STRICT_TRANSPORT)).toBeNull();
  });
});

describe('limitTransport', () => {
  const asksNone = { host: 'h', security: 'none' as const };

  it('keeps what is both asked for and granted', () => {
    expect(limitTransport(asksNone, { allowPlaintext: true })).toEqual(asksNone);
  });

  // Breaks: a relaxation nobody granted reaches the client.
  it('drops what is asked for but not granted, turning None into a required STARTTLS', () => {
    expect(limitTransport(asksNone, STRICT_TRANSPORT)).toEqual({ host: 'h', security: 'starttls' });
  });

  // A request can tighten: granted-but-not-asked never switches a relaxation on.
  it('never adds a relaxation the config did not ask for', () => {
    const strict = { host: 'h', security: 'ssl' as const };
    expect(limitTransport(strict, { allowPlaintext: true })).toEqual(strict);
  });

  // Breaks: the retired opt-in survives into the config main dials with, where
  // anything still reading it would relax the connection again.
  it('drops a legacy allowInsecureTLS from the config', () => {
    expect(limitTransport({ host: 'h', security: 'ssl' as const, allowInsecureTLS: true } as never, { allowPlaintext: true })).toEqual({ host: 'h', security: 'ssl' });
  });
});

/**
 * CASA 4.1.2 (1.5.3): Connection security None only for a server on this
 * computer. What breaks if this block fails: a password account set to None —
 * saved before 1.5.3, or sent by a compromised window — gets an unencrypted
 * session with a remote server; or a local bridge on 127.0.0.1 can no longer
 * be used; or the refusal reads as a blip to retry or a rejected password.
 */
describe('None only for this computer', () => {
  // The same exact-match rule as a plain-http AI endpoint (isLoopbackHost).
  it.each(['127.0.0.1', 'localhost', 'LOCALHOST', '::1', '[::1]'])('allows None for %s', (host) => {
    expect(plaintextAllowedFor(host)).toBe(true);
    expect(refusesPlaintext({ host, security: 'none' })).toBe(false);
  });

  it.each([
    'mail.example.com', '127.0.0.2', '10.0.0.5', '192.168.1.10', 'localhost.evil.example', '127.0.0.1.nip.io',
    'localhost.', ' 127.0.0.1', '0.0.0.0', '::ffff:127.0.0.1', '',
  ])('refuses None for %s', (host) => {
    expect(plaintextAllowedFor(host)).toBe(false);
    expect(refusesPlaintext({ host, security: 'none' })).toBe(true);
  });

  // A config with no usable host is refused, not let through.
  it('refuses None when the host is missing or not a string', () => {
    expect(refusesPlaintext({ security: 'none' })).toBe(true);
    expect(refusesPlaintext({ security: 'none', host: 127 })).toBe(true);
    expect(plaintextAllowedFor(undefined)).toBe(false);
  });

  // Only None is refused; an OAuth "none" already resolves to STARTTLS.
  it('leaves SSL/TLS, STARTTLS, legacy configs and OAuth alone', () => {
    for (const config of [
      { host: 'mail.example.com', security: 'ssl' },
      { host: 'mail.example.com', security: 'starttls' },
      { host: 'mail.example.com', secure: false },
      { host: 'mail.example.com', secure: true },
      { host: 'mail.example.com', security: 'none', authMethod: 'oauth2' },
    ]) {
      expect(refusesPlaintext(config), JSON.stringify(config)).toBe(false);
    }
  });

  it('recognises the refusal by its code', () => {
    const error = Object.assign(new Error(PLAINTEXT_NOT_ALLOWED_MESSAGE), { code: PLAINTEXT_NOT_ALLOWED });
    expect(isPlaintextNotAllowedError(error)).toBe(true);
    expect(isPlaintextNotAllowedError({ code: PLAINTEXT_NOT_ALLOWED })).toBe(true);
    expect(isPlaintextNotAllowedError(new Error(PLAINTEXT_NOT_ALLOWED_MESSAGE))).toBe(false);
    expect(isPlaintextNotAllowedError(null)).toBe(false);
  });

  // The words the user reads, and that no classifier mistakes them for a blip
  // (retried forever) or a rejected password (saved account forgotten).
  it('tells the user what to change, in words no classifier misreads', () => {
    expect(PLAINTEXT_NOT_ALLOWED_MESSAGE).toBe(
      "Sarv Inbox connects to remote mail servers only over SSL/TLS or STARTTLS. Choose one of those in the account's server settings.",
    );
    const error = Object.assign(new Error(PLAINTEXT_NOT_ALLOWED_MESSAGE), { code: PLAINTEXT_NOT_ALLOWED });
    expect(isConnectionError(error)).toBe(false);
    expect(isAuthError(error)).toBe(false);
    expect(isQuotaError(error)).toBe(false);
    expect(isRateLimited(error)).toBe(false);
    expect(isTransientSendError(error)).toBe(false);
    expect(isAuthTokenError(error)).toBe(false);
  });
});
