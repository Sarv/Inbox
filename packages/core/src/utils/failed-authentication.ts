import { authenticationFailed } from '@sarv-in/mailguard';
import { parseAuthStatus } from '@sarv-in/mailguard/security';

/**
 * Whether a stored message FAILED sender authentication, read from its
 * `auth_status` column (the JSON verdict the header stage writes).
 *
 * The rule is mailguard's `authenticationFailed`, the one the spam filter, the
 * security shield and image trust use. No verdict, an all-`unknown` one (mail
 * synced by an older version) or one that will not parse is NOT a failure:
 * nothing was asserted either way.
 */
export function failedAuthentication(authStatus: string | null | undefined): boolean {
  return authenticationFailed(parseAuthStatus(authStatus ?? null));
}

/**
 * Whether the stored verdict holds anything a mail server recorded, so that the
 * message came through one. An all-`unknown` verdict says nothing: the header
 * check writes one to every message that carries no such header, the user's own
 * sent mail included.
 */
export function hasAuthenticationVerdict(authStatus: string | null | undefined): boolean {
  const verdict = parseAuthStatus(authStatus ?? null);
  return !!verdict && [verdict.spf, verdict.dkim, verdict.dmarc].some((part) => part !== 'unknown');
}
