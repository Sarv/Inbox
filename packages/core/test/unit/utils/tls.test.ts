import { describe, it, expect } from 'vitest';

import { isAuthError, isConnectionError } from '../../../src/imap/imap-errors';
import {
  CERTIFICATE_PIN_MISMATCH,
  CERTIFICATE_UNTRUSTED,
  certificateUntrustedMessage,
  isCertificateUntrustedError,
  normalizeFingerprint,
  pinnedServerIdentityCheck,
  resolveTlsOptions,
  untrustedCertificateCode,
} from '../../../src/utils/tls';
import type { TlsResolvable } from '../../../src/utils/tls';

// SECURITY BOUNDARY. This function is the ONLY place that decides how a mail
// connection verifies its certificate. `rejectUnauthorized: false` used to be
// copy-pasted across the SMTP client, both IPC handlers and several UI config
// builders — which is exactly how an insecure default spreads unnoticed — and
// later one per-account "allow self-signed" switch accepted ANY certificate.
// Since CASA 4.1.2 nothing turns verification off: a pin narrows trust to one
// certificate, and that is the only exception. Real handshakes (OpenSSL and
// BoringSSL) are in test/integration/utils/certificate-pin.integration.test.ts.

const FP = 'AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89';
const PIN = { sha256: FP, pem: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n' };

describe('resolveTlsOptions — always verifies', () => {
  it('verifies certificates for a bare config', () => {
    expect(resolveTlsOptions({})).toEqual({ rejectUnauthorized: true, minVersion: 'TLSv1.2' });
  });

  // Changed deliberately (certificate pinning, CASA 4.1.2): `allowInsecureTLS:
  // true` used to turn verification OFF for a password account ("explicit
  // opt-out" block, removed). The switch accepted any certificate at all, which
  // the assessment rejected. Breaks: an account saved with the old switch — or a
  // compromised window sending it — gets an unverified connection again.
  it('ignores the retired allowInsecureTLS opt-in, whatever its value', () => {
    for (const value of [true, 'true', 'false', 1, {}, false, undefined]) {
      const config = { allowInsecureTLS: value } as unknown as TlsResolvable;
      expect(resolveTlsOptions(config)).toEqual({ rejectUnauthorized: true, minVersion: 'TLSv1.2' });
    }
  });

  // Changed deliberately (renderer-supplied TLS relaxation, then certificate
  // pinning): no `tlsOptions` value, and no combination with the retired opt-in,
  // can turn verification off. Breaks: a compromised window sends
  // `tlsOptions: { rejectUnauthorized: false }` and main dials the user's saved
  // password to whoever answers.
  it('ignores a tlsOptions override in either direction', () => {
    const off = { tlsOptions: { rejectUnauthorized: false } } as unknown as TlsResolvable;
    expect(resolveTlsOptions(off).rejectUnauthorized).toBe(true);
    const on = { allowInsecureTLS: true, tlsOptions: { rejectUnauthorized: true } } as unknown as TlsResolvable;
    expect(resolveTlsOptions(on).rejectUnauthorized).toBe(true);
  });

  // Pinned regardless of the Node/OpenSSL runtime default, so the connection can
  // never negotiate down to SSLv3 / TLS 1.0 / 1.1 — with or without a pin.
  it('always pins minVersion to TLSv1.2', () => {
    expect(resolveTlsOptions({}).minVersion).toBe('TLSv1.2');
    expect(resolveTlsOptions({ certificatePin: PIN }).minVersion).toBe('TLSv1.2');
    expect(resolveTlsOptions({ authMethod: 'oauth2' }).minVersion).toBe('TLSv1.2');
  });

  // Callers spread the result straight into an ImapFlow/nodemailer config, so an
  // unpinned connection must carry exactly these two keys (no stray `ca` that
  // would replace the system trust store).
  it('returns only the two TLS keys it owns when there is no pin', () => {
    expect(Object.keys(resolveTlsOptions({})).sort()).toEqual(['minVersion', 'rejectUnauthorized']);
  });
});

describe('resolveTlsOptions — a pinned certificate', () => {
  // Breaks: a pin adds to the system trust store instead of replacing it (any
  // public CA's certificate would still be accepted), or BoringSSL refuses the
  // approved CA:FALSE self-signed certificate (no partial chain).
  it('makes the approved certificate the only anchor and checks the exact leaf', () => {
    const options = resolveTlsOptions({ authMethod: 'password', certificatePin: PIN });
    expect(options).toMatchObject({ rejectUnauthorized: true, minVersion: 'TLSv1.2', ca: [PIN.pem], allowPartialTrustChain: true });
    expect(options.checkServerIdentity?.('any.host', { fingerprint256: FP } as never)).toBeUndefined();
    expect(options.checkServerIdentity?.('any.host', { fingerprint256: FP.replace('AB', '00') } as never)).toMatchObject({ code: CERTIFICATE_PIN_MISMATCH });
  });

  // An OAuth token never goes over a pinned (narrowed or redirected) connection:
  // every provider has a public certificate. Breaks: a pin sent by a compromised
  // window points the user's Gmail token at the attacker's certificate.
  it('ignores a pin on an OAuth sign-in', () => {
    expect(resolveTlsOptions({ authMethod: 'oauth2', certificatePin: PIN })).toEqual({ rejectUnauthorized: true, minVersion: 'TLSv1.2' });
  });

  // Breaks: a damaged stored pin (no PEM) produces `ca: [undefined]` and a
  // connection that crashes, or trusts nothing it can explain. It falls back to
  // the system trust store, which still rejects any self-signed certificate.
  it('falls back to normal verification for a pin with no certificate', () => {
    for (const pin of [{ sha256: FP, pem: '' }, { sha256: FP }, { pem: PIN.pem }, null]) {
      expect(resolveTlsOptions({ certificatePin: pin as never })).toEqual({ rejectUnauthorized: true, minVersion: 'TLSv1.2' });
    }
  });
});

describe('pinnedServerIdentityCheck', () => {
  // Breaks: the exact-leaf check accepts a near miss, a lower-case form of the
  // pin is refused, or a malformed pin accepts everything.
  it('accepts only the pinned fingerprint, in any case, and nothing for a malformed pin', () => {
    const check = pinnedServerIdentityCheck(FP.toLowerCase());
    expect(check('h', { fingerprint256: FP } as never)).toBeUndefined();
    expect(check('h', { fingerprint256: `${FP}:00` } as never)).toBeInstanceOf(Error);
    expect(check('h', {} as never)).toBeInstanceOf(Error);
    expect(check('h', undefined as never)).toBeInstanceOf(Error);
    const broken = pinnedServerIdentityCheck('not-a-fingerprint');
    expect(broken('h', { fingerprint256: FP } as never)).toBeInstanceOf(Error);
    expect(broken('h', { fingerprint256: 'not-a-fingerprint' } as never)).toBeInstanceOf(Error);
  });
});

describe('normalizeFingerprint', () => {
  // Breaks: a stored or presented fingerprint in another case is compared as different.
  it('upper-cases a well-formed SHA-256 fingerprint', () => {
    expect(normalizeFingerprint(` ${FP.toLowerCase()} `)).toBe(FP);
  });

  // Breaks: a truncated, padded or non-hex value passes for a fingerprint.
  it('rejects anything that is not 32 hex pairs', () => {
    for (const value of ['', 'AB', `${FP}:`, FP.replace('AB', 'AG'), FP.replace('AB', 'ABC'), FP.replaceAll(':', ''), 42, null]) {
      expect(normalizeFingerprint(value)).toBeNull();
    }
  });
});

describe('untrustedCertificateCode / isCertificateUntrustedError', () => {
  // Breaks: an untrusted certificate is not recognised — on the raw TLS error,
  // nodemailer's re-coded one (originalCode), or one wrapped as a cause — so the
  // user is never offered the certificate to review.
  it('finds the verification failure on the error, its originalCode or its cause chain', () => {
    expect(untrustedCertificateCode(Object.assign(new Error('x'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }))).toBe('DEPTH_ZERO_SELF_SIGNED_CERT');
    expect(untrustedCertificateCode(Object.assign(new Error('x'), { code: 'ESOCKET', originalCode: 'SELF_SIGNED_CERT_IN_CHAIN' }))).toBe('SELF_SIGNED_CERT_IN_CHAIN');
    expect(untrustedCertificateCode(Object.assign(new Error('x'), { cause: { cause: { code: CERTIFICATE_PIN_MISMATCH } } }))).toBe(CERTIFICATE_PIN_MISMATCH);
    expect(isCertificateUntrustedError(Object.assign(new Error('x'), { code: CERTIFICATE_UNTRUSTED }))).toBe(true);
    expect(isCertificateUntrustedError(Object.assign(new Error('x'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }))).toBe(true);
  });

  // Breaks: a network blip or a rejected password opens a certificate dialog.
  it('says no to everything else', () => {
    for (const error of [new Error('self-signed certificate'), Object.assign(new Error('x'), { code: 'ECONNRESET' }), Object.assign(new Error('x'), { code: 'EAUTH' }), 'DEPTH_ZERO_SELF_SIGNED_CERT', null, undefined]) {
      expect(untrustedCertificateCode(error)).toBeNull();
      expect(isCertificateUntrustedError(error)).toBe(false);
    }
  });

  // Breaks: a cyclic cause chain (an error that is its own cause) hangs the classifier.
  it('stops on a cyclic cause chain', () => {
    const cyclic: { code: string; cause?: unknown } = { code: 'ECONNRESET' };
    cyclic.cause = cyclic;
    expect(untrustedCertificateCode(cyclic)).toBeNull();
  });
});

describe('certificateUntrustedMessage', () => {
  // Breaks: the refusal reads as a network blip (retried forever) or a rejected
  // password (forgotten, re-auth prompt) instead of a settled certificate fact.
  it('names the server and what to do, and matches neither the network nor the auth classifier', () => {
    const message = certificateUntrustedMessage('outgoing', 'smtp.office.lan', 587);
    expect(message).toContain('smtp.office.lan:587');
    expect(message).toContain('Settings → Accounts');
    const error = new Error(message);
    expect(isConnectionError(error)).toBe(false);
    expect(isAuthError(error)).toBe(false);
  });
});
