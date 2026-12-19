/**
 * An OAuth sign-in for a log line, without its address.
 *
 * The token store keys a sign-in by provider and address, and the OAuth lines
 * (granted scopes, refreshes, re-login, sign-out) used to write both as
 * `gmail:me@example.com` — the owner's address on every refresh, in a file the
 * user attaches to bug reports (CLAUDE.md, Logging). This writes the provider
 * and the label of the account the sign-in belongs to instead
 * (`gmail:acct#1a2b3c4d`): for a mail provider the account's id is made from
 * the address and that provider's IMAP server, so the label is the same one the
 * account's connect and sync lines carry and the lines still line up. A sign-in
 * with no mailbox (Sarv, for AI) is labelled from its address alone.
 */
import { accountIdFor, accountLogLabel, oauthImapPreset } from '@sarvinbox/core';

export function oauthSignInLogLabel(provider: string, email: string): string {
  return `${provider}:${accountLogLabel(accountIdFor(email, oauthImapPreset(provider)?.host))}`;
}
