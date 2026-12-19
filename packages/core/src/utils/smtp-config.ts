/**
 * Which sending (SMTP) settings an account uses — one rule for the window and
 * the main process.
 *
 * The window connects the active account's sending with these settings, and a
 * reply sent as another account (All Inboxes) connects that account's; the
 * main process connects another account's sending on its own when that
 * account's outbox has mail due (a send scheduled for 9:00 while a different
 * account is open). Both must reach the same server, so both read it here.
 *
 * Settings only: no password or token is ever carried. The main process fills
 * in the account's own saved password or sign-in when it connects.
 *
 * Pure (host-match only, and types), so the renderer can deep-import it
 * (`@sarvinbox/core/smtp-config`).
 */
import type { SMTPConfig } from '../types/smtp';

import { hostIsOrUnder } from './host-match';

/**
 * The SMTP host each known provider's IMAP domains send through. A host
 * matches a domain only when it IS that domain or lies under it
 * (`hostIsOrUnder`): `imap.acme.com` is not iCloud because it contains
 * `me.com`, and `imap.gmail.com.example.net` is not Gmail.
 */
const PROVIDER_SMTP_HOSTS: ReadonlyArray<readonly [smtpHost: string, imapDomains: readonly string[]]> = [
  ['smtp.gmail.com', ['gmail.com', 'googlemail.com']],
  ['smtp.office365.com', ['outlook.com', 'office365.com']],
  ['smtp.mail.yahoo.com', ['yahoo.com']],
  ['smtp.mail.me.com', ['icloud.com', 'me.com']],
];

/** The incoming-server settings a sending config is derived from. */
export interface ImapIdentityForSmtp {
  host: string;
  username: string;
  authMethod?: 'password' | 'oauth2';
  oauthProvider?: 'gmail' | 'microsoft' | 'yahoo';
}

/**
 * Best-effort SMTP defaults derived from the IMAP config — used to PREFILL the
 * SMTP setup form (the user reviews/edits + verifies before it's used), and to
 * derive an OAuth account's sending host (`effectiveSmtpConfig`). Known
 * providers map to their SMTP host; otherwise `imap.` → `smtp.`. Defaults to
 * implicit-TLS 465 (a sane secure default; the user can switch to 587/STARTTLS).
 * NOTE: the password is deliberately NOT carried over — an SMTP password can
 * differ from the IMAP one, so it must be entered explicitly.
 *
 * The provider match is by domain, never substring: a self-hosted server whose
 * name merely contained a provider's domain used to be prefilled with that
 * provider's SMTP host, and the password typed into that form went there.
 */
export const deriveSmtpFromImap = (imap: ImapIdentityForSmtp): SMTPConfig => {
  const h = imap.host || '';
  const provider = PROVIDER_SMTP_HOSTS.find(([, domains]) => domains.some((d) => hostIsOrUnder(h, d)));
  const host = provider ? provider[0] : h.replace(/^imap\./i, 'smtp.');
  return {
    host,
    port: 465,
    secure: true,
    username: imap.username,
    password: '',
    from: imap.username,
    authMethod: imap.authMethod,
    oauthProvider: imap.oauthProvider,
  };
};

/** The parts of a stored account (the window's, or main's registry row) its sending is read from. */
export interface SmtpConfigSource {
  imapConfig?: unknown;
  smtpConfig?: unknown;
  smtpConfigured?: boolean;
}

/**
 * The SMTP config to actually USE (and display) for an account.
 *
 * OAuth accounts ALWAYS send via their provider's SMTP with OAuth, DERIVED from
 * IMAP — never a stored password config. This is the single source of the fix
 * for the "Gmail account shows smtp.sarv.com" cross-contamination: two accounts
 * that share an email address (e.g. the same address via Sarv IMAP and via Gmail
 * IMAP) could get each other's stored SMTP written onto them. An OAuth account's
 * SMTP is fully determined by its IMAP provider + the OAuth token (injected in
 * the main process), so deriving it is both correct and immune to the crossing.
 *
 * Password accounts keep using their stored, verified SMTP config; one whose
 * sending was never set up has none.
 */
export const effectiveSmtpConfig = (account: SmtpConfigSource | null | undefined): SMTPConfig | null => {
  const imap = account?.imapConfig as Partial<ImapIdentityForSmtp> | null | undefined;
  if (!imap?.host || !imap.username) return null;
  if (imap.authMethod === 'oauth2') {
    return deriveSmtpFromImap({ host: imap.host, username: imap.username, authMethod: 'oauth2', oauthProvider: imap.oauthProvider });
  }
  return account?.smtpConfigured ? ((account.smtpConfig as SMTPConfig | null | undefined) ?? null) : null;
};
