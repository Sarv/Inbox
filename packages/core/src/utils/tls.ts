// Single source of truth for how a mail connection verifies its TLS certificate.
// The `{ rejectUnauthorized: false }` decision used to be copy-pasted across the
// SMTP client, both IMAP/SMTP IPC handlers, and several UI config builders —
// which is exactly how an insecure default silently spreads. Then it was one
// per-account switch ("allow self-signed") that accepted ANY certificate. Now
// there is no switch at all (CASA 4.1.2): every connection verifies, and a
// server with its own certificate is trusted only for the exact certificate the
// user approved for it (a pin).
import type { PeerCertificate } from 'node:tls';

/**
 * A certificate the user approved for one server of one account. The main
 * process stores it with the account's saved credentials and sets it on the
 * connect config (apps/desktop/electron/services/certificate-trust.ts); the
 * window can neither supply nor change it.
 */
export interface CertificatePin {
  /**
   * SHA-256 of the approved LEAF certificate's DER encoding, in Node's
   * `fingerprint256` form: 32 upper-case hex pairs joined by ':'.
   */
  sha256: string;
  /** The approved leaf certificate itself, PEM — the only trust anchor. */
  pem: string;
}

/** The subset of an IMAP/SMTP config that decides TLS verification. */
export interface TlsResolvable {
  /** 'oauth2' never uses a pin: every provider has a publicly trusted certificate. */
  authMethod?: string;
  /** Set by the main process only, from the account's approved certificate. */
  certificatePin?: CertificatePin | null;
}

/** What every mail connection hands to `tls.connect`. */
export interface MailTlsOptions {
  /** Always true: no mail connection runs with verification off. */
  rejectUnauthorized: true;
  minVersion: 'TLSv1.2';
  /** With a pin: the approved certificate replaces the system trust store. */
  ca?: string[];
  /**
   * With a pin: lets the approved certificate anchor the chain even when it is
   * not a CA (a self-signed `CA:FALSE` leaf, or a leaf issued by a private CA).
   * BoringSSL, which Electron's Node is built on, will not verify a `CA:FALSE`
   * self-signed leaf against `ca: [leaf]` without it, where OpenSSL does —
   * measured in test/integration/utils/certificate-pin.integration.test.ts.
   */
  allowPartialTrustChain?: true;
  /** With a pin: accepts exactly the approved leaf and nothing else. */
  checkServerIdentity?: (hostname: string, cert: PeerCertificate) => Error | undefined;
}

/** The error code of a handshake refused because the leaf is not the approved one. */
export const CERTIFICATE_PIN_MISMATCH = 'ERR_CERTIFICATE_PIN_MISMATCH';

const HEX_DIGITS = '0123456789ABCDEF';

/**
 * A SHA-256 fingerprint in Node's `fingerprint256` form (upper-cased), or null
 * when `value` is not one: 32 hex pairs joined by ':'.
 */
export function normalizeFingerprint(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const pairs = value.trim().toUpperCase().split(':');
  if (pairs.length !== 32) return null;
  const valid = pairs.every((pair) => pair.length === 2 && HEX_DIGITS.includes(pair[0]) && HEX_DIGITS.includes(pair[1]));
  return valid ? pairs.join(':') : null;
}

/**
 * The `checkServerIdentity` of a pinned connection. Node calls it during the
 * handshake, after the chain verified against the approved certificate and
 * before 'secureConnect', so a refusal here destroys the socket before ImapFlow
 * or nodemailer can write LOGIN/AUTH on it.
 *
 * It accepts only a leaf whose SHA-256 is the pin. Only then does it skip the
 * hostname check: a self-signed server's certificate rarely names the address
 * the user connects to, and the pin is already bound to this account, server
 * and port by the store that holds it. A pin that is not a well-formed
 * fingerprint accepts nothing.
 */
export function pinnedServerIdentityCheck(pinSha256: string): (hostname: string, cert: PeerCertificate) => Error | undefined {
  const expected = normalizeFingerprint(pinSha256);
  return (_hostname, cert) => {
    const presented = normalizeFingerprint(cert?.fingerprint256);
    if (expected !== null && presented === expected) return undefined;
    return Object.assign(
      new Error('The server presented a certificate other than the one approved for this account'),
      { code: CERTIFICATE_PIN_MISMATCH },
    );
  };
}

/**
 * Resolve the TLS options for a mail connection.
 *
 *   - Verification is always on (`rejectUnauthorized: true`), with a TLS 1.2
 *     floor so the connection can never negotiate down to SSLv3 / TLS 1.0 / 1.1.
 *   - No pin: the system (Node) trust store and the normal hostname check.
 *   - A pin (password accounts only): the approved certificate is the ONLY
 *     trust anchor (`ca`), and `checkServerIdentity` accepts only that exact
 *     leaf. Every other certificate — another self-signed one, one a public CA
 *     issued, a renewed one — fails the handshake.
 *
 * An OAuth sign-in ignores any pin: every provider has a publicly trusted
 * certificate, so a config saying otherwise — stale, or sent by a compromised
 * window — must not narrow or redirect what the user's token is sent to.
 *
 * The old `allowInsecureTLS` opt-in and `tlsOptions.rejectUnauthorized`
 * override are not read at all: nothing in a config can turn verification off.
 */
export function resolveTlsOptions(config: TlsResolvable): MailTlsOptions {
  const pin = config.authMethod === 'oauth2' ? null : config.certificatePin;
  if (!pin || typeof pin.pem !== 'string' || !pin.pem || typeof pin.sha256 !== 'string') {
    return { rejectUnauthorized: true, minVersion: 'TLSv1.2' };
  }
  return {
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    ca: [pin.pem],
    allowPartialTrustChain: true,
    checkServerIdentity: pinnedServerIdentityCheck(pin.sha256),
  };
}

/** Error code of a connect refused because the server's certificate is not trusted. */
export const CERTIFICATE_UNTRUSTED = 'CERTIFICATE_UNTRUSTED';

/**
 * The handshake failures a user could resolve by approving the certificate the
 * server presented (or that say it cannot be approved: expired, not yet valid).
 * Node reports OpenSSL's and BoringSSL's verify results under these codes.
 */
const UNTRUSTED_CERTIFICATE_CODES: ReadonlySet<string> = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
  'CERT_SIGNATURE_FAILURE',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'INVALID_CA',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  CERTIFICATE_PIN_MISMATCH,
]);

type CodedError = { code?: unknown; originalCode?: unknown; cause?: unknown };

/**
 * The certificate verification failure behind `error`, as its code, or null.
 * Looks at the error's `code`, nodemailer's `originalCode` (it re-codes socket
 * errors as ESOCKET) and the `cause` chain, a few levels deep.
 */
export function untrustedCertificateCode(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    const e = current as CodedError;
    for (const code of [e.code, e.originalCode]) {
      if (typeof code === 'string' && UNTRUSTED_CERTIFICATE_CODES.has(code)) return code;
    }
    current = e.cause;
  }
  return null;
}

/**
 * True when a connect failed because the server's certificate is not trusted:
 * either a client's re-worded refusal (code CERTIFICATE_UNTRUSTED) or the raw
 * handshake error. Settled until the user approves a certificate, so it is
 * neither a blip to retry nor a rejected password.
 */
export function isCertificateUntrustedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ((error as CodedError).code === CERTIFICATE_UNTRUSTED) return true;
  return untrustedCertificateCode(error) !== null;
}

/**
 * The message for a connect refused over its certificate. Worded to stay clear
 * of the transient-network and auth classifiers (no "socket", "timeout",
 * "connection closed", "login failed", …): a settled fact, not a blip to retry
 * and not a rejected password.
 */
export function certificateUntrustedMessage(server: 'incoming' | 'outgoing', host: string, port: number): string {
  return `The ${server} mail server ${host}:${port} presented a certificate Sarv Inbox does not trust, `
    + 'so it stopped before sending your password. To review that certificate, open Settings → Accounts and reconnect the account.';
}
