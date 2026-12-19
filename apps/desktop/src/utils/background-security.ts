import type { SecurityRefusalCode } from '../store/types';

/**
 * The background accounts (not the one on screen) that cannot connect because
 * their connection security refused the server before any credential was sent
 * (CASA M-5 / 4.1.2), and how to say so. Pure, so the account switcher and
 * BackgroundSecurityBanner say the same thing and the rules are testable
 * without a DOM. The account on screen is left out: ConnectionSecurityBanner
 * speaks for it.
 */

/** Why the account is not receiving mail, as the end of a sentence. */
export const BACKGROUND_SECURITY_REASON: Record<SecurityRefusalCode, string> = {
  STARTTLS_UNAVAILABLE: 'its mail server would not use encryption',
  CERTIFICATE_UNTRUSTED: "its mail server's certificate is not trusted",
  PLAINTEXT_NOT_ALLOWED: 'it is set to connect without encryption',
};

export interface RefusedBackgroundAccount {
  id: string;
  email: string;
  code: SecurityRefusalCode;
}

/**
 * The marked accounts that still exist and are not on screen, in the
 * account list's order. A mark for a removed account is never shown.
 */
export function refusedBackgroundAccounts(
  accounts: ReadonlyArray<{ id: string; email: string }>,
  activeAccountId: string | null,
  marks: Readonly<Record<string, SecurityRefusalCode>> | undefined,
): RefusedBackgroundAccount[] {
  if (!marks) return [];
  return accounts.flatMap((account) => {
    const code = account.id !== activeAccountId ? marks[account.id] : undefined;
    return code ? [{ id: account.id, email: account.email, code }] : [];
  });
}

/** The tooltip on one account's mark in the switcher. */
export function backgroundSecurityTooltip(code: SecurityRefusalCode): string {
  return `Not receiving mail: ${BACKGROUND_SECURITY_REASON[code]}. Open Settings → Accounts to change how it connects.`;
}

/** The banner's sentence: the account by address and why, or the addresses of several. */
export function describeRefusedBackgroundAccounts(refused: readonly RefusedBackgroundAccount[]): string {
  if (refused.length === 1) return `${refused[0]!.email} isn't receiving mail: ${BACKGROUND_SECURITY_REASON[refused[0]!.code]}.`;
  return `${refused.length} accounts aren't receiving mail because they can't connect securely: ${refused.map((a) => a.email).join(', ')}.`;
}
