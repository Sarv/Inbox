/**
 * Ending an OAuth sign-in nothing here needs any more (CASA 2.2.1): delete its
 * tokens from this device, then revoke the grant at the provider, and say what
 * happened. The one path both ends take — removing a mailbox (`accounts:remove`)
 * and removing the AI provider that ran on a Sarv sign-in (`oauth:signOut`) — so
 * they cannot drift: the same order (tokens first, awaited; then the
 * revocation), the same wait (at most REVOCATION_WAIT_MS) and the same outcomes.
 *
 * A grant is one provider + address, matched case-insensitively as the token
 * store keys it. While a configured mailbox still signs in with it, it is kept:
 * revoking it would sign that mailbox out too. Which mailboxes exist is read
 * with the THROWING registry reader — an unreadable account list is not an
 * empty one — and an unreadable list keeps the grant: never revoke on a guess.
 */
import { createLogger, failureCause, listOAuthProviders, UserFacingError, type OAuthProviderId } from '@sarvinbox/core';

import { settleRevocation, type AccountRevocation } from './account-revocation';
import { oauthIdentityOf, readRegistryAccounts } from './accounts-registry';
import { oauthSignInLogLabel } from './oauth-log-label';
import { signOutOAuthAccount } from './oauth-refresh-scheduler';

const logger = createLogger('oauth-grant-sign-out');

export interface OAuthGrant {
  provider: OAuthProviderId;
  email: string;
}

/** Why the sign-out was asked for, for its log lines. */
export type GrantSignOutReason = 'account removal' | 'AI provider removal';

export type GrantSignOut =
  /** Kept: a configured mailbox still signs in with it. */
  | { kept: 'in-use' }
  /** Kept: the account list could not be read, so a mailbox may still use it. */
  | { kept: 'unreadable' }
  /**
   * Its tokens are deleted (or could not be, which `signOut` logs). What the
   * provider said, waited for at most REVOCATION_WAIT_MS; never rejects.
   */
  | { revocation: Promise<AccountRevocation> };

const sameGrant = (a: OAuthGrant | null, b: OAuthGrant): boolean =>
  !!a && a.provider === b.provider && a.email.toLowerCase() === b.email.toLowerCase();

/**
 * Sign `grant` out unless a configured mailbox still uses it. Resolves once the
 * local token delete is done; the revocation is handed back as its own promise
 * so a caller can wait for it alongside other work. Never rejects.
 */
export async function signOutGrantUnlessInUse(grant: OAuthGrant, reason: GrantSignOutReason): Promise<GrantSignOut> {
  const label = oauthSignInLogLabel(grant.provider, grant.email);
  let inUse: boolean;
  try {
    inUse = readRegistryAccounts().some((account) => sameGrant(oauthIdentityOf(account), grant));
  } catch (error) {
    logger.warn(`[OAuth] ${label} sign-out after ${reason} SKIPPED (account list unreadable): ${failureCause(error)}`);
    return { kept: 'unreadable' };
  }
  if (inUse) {
    logger.info(`[OAuth] ${label} kept after ${reason}: a mailbox still signs in with it`);
    return { kept: 'in-use' };
  }
  try {
    const signedOut = await signOutOAuthAccount(grant.provider, grant.email);
    return { revocation: settleRevocation(grant.provider, signedOut.revocation) };
  } catch (error) {
    logger.warn(`[OAuth] ${label} sign-out after ${reason} failed: ${failureCause(error)}`);
    return { revocation: Promise.resolve('failed') };
  }
}

/** RFC 5321's longest address; anything longer is not a sign-in this app made. */
const MAX_ADDRESS_LENGTH = 320;

/**
 * `oauth:signOut`: the window removed the last AI provider that ran on this
 * sign-in. Both values come from the window, so they are checked before
 * anything is read. Answers what happened: 'skipped' when a mailbox still
 * uses the grant, 'unchecked' when the account list could not be read (the
 * grant is kept and still live, and Settings says so — the provider that was
 * its only entry there is already gone), otherwise the revocation's outcome.
 */
export async function signOutSignInNoMailboxUses(provider: unknown, email: unknown): Promise<AccountRevocation> {
  if (!listOAuthProviders().some((known) => known.id === provider)
    || typeof email !== 'string' || !email.trim() || email.length > MAX_ADDRESS_LENGTH) {
    // Fixed words for the window (oauth:signOut answers them as they are).
    throw new UserFacingError('Unknown sign-in.');
  }
  const ending = await signOutGrantUnlessInUse({ provider: provider as OAuthProviderId, email: email.trim() }, 'AI provider removal');
  if ('kept' in ending) return ending.kept === 'unreadable' ? 'unchecked' : 'skipped';
  return ending.revocation;
}
