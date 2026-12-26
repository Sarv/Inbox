/**
 * How a mail connection is secured — the ONE resolver the IMAP client, the SMTP
 * client and the account forms share (CASA M-5).
 *
 *   'ssl'       implicit TLS from the first byte (IMAP 993, SMTP 465).
 *   'starttls'  plain connect, then the STARTTLS upgrade is REQUIRED: if the
 *               server does not offer it — or someone on the network strips it
 *               from the capability list — the client stops BEFORE sending the
 *               password or OAuth token. It used to continue in cleartext.
 *   'none'      the user's explicit opt-out: no encryption required; the client
 *               still upgrades when the server offers STARTTLS. ONLY for a
 *               server on this computer (`plaintextAllowedFor`: a local bridge
 *               such as Proton Bridge on 127.0.0.1), where nothing crosses a
 *               network. A 'none' config for any other host is refused by both
 *               clients before a socket opens (`refusesPlaintext`, CASA 4.1.2),
 *               whichever path dials it: a probe, a connect, the pool, a
 *               background sync or the outbox.
 *
 * Accounts saved before the `security` field existed carry only `secure`:
 * true → 'ssl', false → 'starttls' (now required). An unrecognised value never
 * resolves to 'none' — dropping encryption takes an explicit choice. And an
 * OAuth sign-in never resolves to 'none' (it becomes 'starttls'): every
 * provider encrypts, so a config saying otherwise — stale, or sent by a
 * compromised window — must not be able to carry a token in cleartext.
 *
 * Pure; imports only `loopback` (itself import-free): the renderer imports it
 * through the `@sarvinbox/core/connection-security` alias
 * (vite/renderer-aliases.ts).
 */
import { isLoopbackHost } from './loopback';

export type ConnectionSecurity = 'ssl' | 'starttls' | 'none';

/** The parts of an IMAP/SMTP config that decide its connection security. */
export interface SecurityResolvable {
  /** Authoritative when it is one of the three modes. */
  security?: unknown;
  /** Legacy boolean: true = implicit TLS. */
  secure?: boolean;
  /** 'oauth2' never resolves to 'none'. */
  authMethod?: string;
}

export function resolveConnectionSecurity(config: SecurityResolvable): ConnectionSecurity {
  const { security } = config;
  if (security === 'none') return config.authMethod === 'oauth2' ? 'starttls' : 'none';
  if (security === 'ssl' || security === 'starttls') return security;
  return config.secure === false ? 'starttls' : 'ssl';
}

/**
 * Whether 'none' may be used for a server at `host`: only when the host is
 * this computer (`isLoopbackHost`, matched exactly — the same rule a plain-http
 * AI endpoint has), such as a local bridge on 127.0.0.1. Every other server is
 * reached over SSL/TLS or a required STARTTLS (CASA 4.1.2).
 */
export function plaintextAllowedFor(host: unknown): boolean {
  return typeof host === 'string' && isLoopbackHost(host);
}

/** Error code of a connect refused because it asked for 'none' to a server that is not this computer. */
export const PLAINTEXT_NOT_ALLOWED = 'PLAINTEXT_NOT_ALLOWED';

/**
 * What that refusal tells the user. Worded to stay clear of the
 * transient-network and auth classifiers: a settled configuration fact, never
 * a blip to retry and never a rejected password.
 */
export const PLAINTEXT_NOT_ALLOWED_MESSAGE =
  "Sarv Inbox connects to remote mail servers only over SSL/TLS or STARTTLS. Choose one of those in the account's server settings.";

/**
 * Whether a connect must be refused before any socket opens: the config
 * resolves to 'none' and its host is not this computer. A stale saved config
 * or one a compromised window sent gets no unencrypted connection to anyone
 * else's server this way.
 */
export function refusesPlaintext(config: SecurityResolvable & { host?: unknown }): boolean {
  return resolveConnectionSecurity(config) === 'none' && !plaintextAllowedFor(config.host);
}

/** Whether `error` is that refusal (by code, so it survives bundle boundaries). */
export function isPlaintextNotAllowedError(error: unknown): boolean {
  return (error as { code?: unknown } | null | undefined)?.code === PLAINTEXT_NOT_ALLOWED;
}

/**
 * The message for a STARTTLS account whose server would not encrypt. Worded to
 * stay clear of the transient-network and auth classifiers (no "socket",
 * "timeout", "connection closed", "login failed", …): this is a settled
 * configuration fact, not a blip to retry and not a rejected password.
 *
 * Changed deliberately (CASA 4.1.2): it used to suggest Connection security
 * None, which a remote server can no longer use.
 */
export function starttlsUnavailableMessage(server: 'incoming' | 'outgoing', host: string): string {
  return `The ${server} mail server ${host} did not agree to encrypt this session (STARTTLS), `
    + 'so Sarv Inbox stopped before sending your password. Someone on this network may be blocking encryption. '
    + 'Try another network, or choose SSL/TLS in the account settings if the server offers it.';
}

/**
 * The one way a mail connection can be weaker than verified-and-encrypted: not
 * requiring encryption at all (`security: 'none'`), a per-account choice the
 * user makes in the account form — and only for a server on this computer
 * (`plaintextAllowedFor`).
 *
 * There used to be a second one, accepting any certificate ("allow
 * self-signed", `allowInsecureTLS`). It is gone (CASA 4.1.2): every connection
 * verifies, and a server with its own certificate is trusted only for the exact
 * certificate the user approved in main (resolveTlsOptions, tls.ts). A config's
 * `allowInsecureTLS` is ignored everywhere.
 *
 * Where a SAVED password is involved the relaxation is not the config's to make:
 * the config comes from the window, which also renders untrusted email, so the
 * choice is saved WITH the password in main's vault and applied from there
 * (apps/desktop/electron/services/vault-credentials.ts).
 */
export interface TransportOptIns {
  allowPlaintext: boolean;
}

/** Encryption required. */
export const STRICT_TRANSPORT: Readonly<TransportOptIns> = Object.freeze({ allowPlaintext: false });

/** The parts of a config that ask for a weaker transport. */
export type TransportResolvable = SecurityResolvable;

/** The relaxation a config asks for. An OAuth sign-in never goes unencrypted. */
export function transportOptInsOf(config: TransportResolvable): TransportOptIns {
  return { allowPlaintext: resolveConnectionSecurity(config) === 'none' };
}

/** The relaxation `requested` asks for that `granted` does not allow, or null. */
export function transportOptInBeyond(
  requested: TransportOptIns,
  granted: TransportOptIns,
): 'plaintext' | null {
  return requested.allowPlaintext && !granted.allowPlaintext ? 'plaintext' : null;
}

/**
 * The config with its transport limited to what `granted` allows: 'none' applies
 * only when the config asks for it AND it is granted, so a config can tighten
 * what was granted but never loosen it. A 'none' that is not granted becomes a
 * required STARTTLS on the same port. A legacy `allowInsecureTLS` is dropped.
 */
export function limitTransport<C extends TransportResolvable>(config: C, granted: TransportOptIns): C {
  const { allowInsecureTLS: _ignored, ...rest } = config as C & { allowInsecureTLS?: unknown };
  const requested = transportOptInsOf(config);
  return {
    ...rest,
    ...(requested.allowPlaintext && !granted.allowPlaintext ? { security: 'starttls' } : {}),
  } as C;
}

/** The part of a mail connection's config that decides what it dials and as whom. */
export interface ConnectionSettings extends SecurityResolvable {
  host?: unknown;
  port?: unknown;
  username?: unknown;
}

const settingText = (value: unknown): string => (typeof value === 'string' ? value.trim().toLowerCase() : '');

/**
 * Whether two configs dial the same server the same way: host, port, connection
 * security, user name and how they sign in. Told apart so a change the user
 * makes can be tried out before it replaces settings that work, and dropped
 * again when it fails.
 *
 * Secrets are not compared (a saved config carries none), nor the approved
 * certificate, which is main's and may change while the settings do not.
 */
export function sameConnectionSettings(a: ConnectionSettings | null | undefined, b: ConnectionSettings | null | undefined): boolean {
  if (!a || !b) return false;
  return settingText(a.host) === settingText(b.host)
    && Number(a.port) === Number(b.port)
    && settingText(a.username) === settingText(b.username)
    && (a.authMethod === 'oauth2') === (b.authMethod === 'oauth2')
    && resolveConnectionSecurity(a) === resolveConnectionSecurity(b);
}
