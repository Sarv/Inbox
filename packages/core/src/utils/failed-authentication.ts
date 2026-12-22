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
