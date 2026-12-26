/**
 * Holding back a sign-in the mail server has refused.
 *
 * A refused password does not become right by being sent again. The window
 * checks every background account each two minutes, so an account whose password
 * was changed elsewhere sent the old one up to 720 times a day: servers answer
 * that with a brute-force lockout, which then also refuses the right password,
 * or with a ban of the user's address that takes their other accounts down too.
 *
 * So once a server refuses a sign-in, automatic attempts with that same sign-in
 * wait: 15 minutes, then an hour, four hours, twelve hours. They are not stopped
 * for good, because a server can be wrong once. A DIFFERENT sign-in (the user
 * saved a new password, or signed in again in the browser) is never held: the
 * hold is on what was refused, not on the account. Something the user started
 * themselves passes too; that is the caller's decision (it does not ask).
 *
 * Shared by every connect path, like quota-backoff.ts, and separate from it: a
 * quota pause is about the server's connection limit and passes on its own.
 *
 * Only a keyed digest of the refused sign-in is kept, with a key made for this
 * run, in memory. Nothing here is saved or logged, so a restart tries once more.
 */
import { createHmac, randomBytes } from 'crypto';

import type { IMAPConfig, OAuthProviderId } from '@sarvinbox/core';

import { getAccount } from './oauth-token-store';

export const SIGN_IN_HOLD_BASE_MS = 15 * 60 * 1000;
export const SIGN_IN_HOLD_CAP_MS = 12 * 60 * 60 * 1000;
const SIGN_IN_HOLD_GROWTH = 4;

export interface SignInHold {
  /** How long automatic attempts for this account with this sign-in still wait, in ms (0 = go ahead). */
  remainingMs(accountId: string | null | undefined, signIn: string | null | undefined, now?: number): number;
  /** The server refused this sign-in. Several refusals during one wait count once. */
  refused(accountId: string | null | undefined, signIn: string | null | undefined, now?: number): { holdMs: number; attempt: number };
  /** The account signed in. */
  clear(accountId: string | null | undefined): void;
}

export function createSignInHold(): SignInHold {
  const key = randomBytes(32);
  const digestOf = (signIn: string): string => createHmac('sha256', key).update(signIn).digest('base64');
  const holds = new Map<string, { digest: string; attempt: number; until: number }>();

  return {
    remainingMs(accountId, signIn, now = Date.now()) {
      const hold = accountId ? holds.get(accountId) : undefined;
      if (!hold || !signIn || hold.digest !== digestOf(signIn)) return 0;
      return Math.max(0, hold.until - now);
    },

    refused(accountId, signIn, now = Date.now()) {
      if (!accountId || !signIn) return { holdMs: 0, attempt: 0 };
      const digest = digestOf(signIn);
      const before = holds.get(accountId);
      const same = before?.digest === digest ? before : undefined;
      // Still waiting: the primary, the pool and a user's own try can all be
      // refused at once, and one real refusal must not climb several rungs.
      if (same && now < same.until) return { holdMs: same.until - now, attempt: same.attempt };
      const attempt = (same?.attempt ?? 0) + 1;
      const holdMs = Math.min(SIGN_IN_HOLD_BASE_MS * SIGN_IN_HOLD_GROWTH ** (attempt - 1), SIGN_IN_HOLD_CAP_MS);
      holds.set(accountId, { digest, attempt, until: now + holdMs });
      return { holdMs, attempt };
    },

    clear(accountId) {
      if (accountId) holds.delete(accountId);
    },
  };
}

/**
 * What a connect with `config` signs in with, as one value to compare: the user
 * name, server and password, or for a browser sign-in the grant it uses. The
 * access token will not do, because it changes every hour while the grant stays
 * refused; the grant's creation time changes only when the user signs in again.
 * A token store that cannot be read gives the one value "unknown", which holds
 * nothing back that was refused under a known grant.
 */
export async function signInOf(config: IMAPConfig): Promise<string> {
  const parts = (...values: Array<string | number>): string => values.join('\u0000');
  const mailbox = [config.host ?? '', config.username ?? ''].map((part) => part.trim().toLowerCase());
  if (config.authMethod !== 'oauth2') return parts('password', ...mailbox, config.password ?? '');
  let grant: number | string = 'unknown';
  try {
    grant = (await getAccount(config.oauthProvider as unknown as OAuthProviderId, config.username))?.createdAt ?? 'none';
  } catch { /* unreadable: see above */ }
  return parts('browser', ...mailbox, config.oauthProvider ?? '', grant);
}
