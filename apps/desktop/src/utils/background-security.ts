import type { BackgroundRefusalCode, SecurityRefusalCode } from '../store/types';

/**
 * The accounts that are not receiving mail because their server connection was
 * refused, and how to say so: the connection security refused the server before
 * any credential was sent (CASA M-5 / 4.1.2), or the server did not accept the
 * sign-in. Pure, so the account switcher, Settings → Accounts and
 * BackgroundSecurityBanner say the same thing and the rules are testable
 * without a DOM. The banner leaves out the account on screen:
 * ConnectionSecurityBanner and ReauthBanner speak for it.
 */

/** Why the account is not receiving mail, as the end of a sentence. */
export const BACKGROUND_SECURITY_REASON: Record<SecurityRefusalCode, string> = {
  STARTTLS_UNAVAILABLE: 'its mail server would not use encryption',
  CERTIFICATE_UNTRUSTED: "its mail server's certificate is not trusted",
  PLAINTEXT_NOT_ALLOWED: 'it is set to connect without encryption',
};

/** The server refused the saved password. */
export const PASSWORD_REJECTED = 'Password rejected';
/** The same for an account that signs in through the browser: it has no password to type here. */
export const SIGN_IN_AGAIN = 'Sign in again';

/** The parts of an account these rules read. */
interface AccountRow {
  id: string;
  email: string;
  imapConfig?: { authMethod?: string; oauthProvider?: string } | null;
}

export interface RefusedBackgroundAccount {
  id: string;
  email: string;
  code: BackgroundRefusalCode;
  /** The browser sign-in the account uses, if it does: never offer it a password form. */
  provider?: string;
}

/** The browser sign-in an account uses, or undefined for a password account. */
export function browserSignInOf(account: { imapConfig?: { authMethod?: string; oauthProvider?: string } | null } | null | undefined): string | undefined {
  return account?.imapConfig?.authMethod === 'oauth2' ? account.imapConfig.oauthProvider : undefined;
}

const refusedAccount = (account: AccountRow, code: BackgroundRefusalCode): RefusedBackgroundAccount => {
  const provider = browserSignInOf(account);
  return { id: account.id, email: account.email, code, ...(provider ? { provider } : {}) };
};

/**
 * The marked accounts that still exist and are not on screen, in the
 * account list's order. A mark for a removed account is never shown.
 */
export function refusedBackgroundAccounts(
  accounts: readonly AccountRow[],
  activeAccountId: string | null,
  marks: Readonly<Record<string, BackgroundRefusalCode>> | undefined,
): RefusedBackgroundAccount[] {
  if (!marks) return [];
  return accounts.flatMap((account) => {
    const code = account.id !== activeAccountId ? marks[account.id] : undefined;
    return code ? [refusedAccount(account, code)] : [];
  });
}

/**
 * Every account to mark in a list of accounts: the background ones, and the one
 * on screen while its own sign-in stands refused (`activeRefused`).
 */
export function refusedAccounts(
  accounts: readonly AccountRow[],
  activeAccountId: string | null,
  marks: Readonly<Record<string, BackgroundRefusalCode>> | undefined,
  activeRefused: boolean,
): Map<string, RefusedBackgroundAccount> {
  const refused = new Map(refusedBackgroundAccounts(accounts, activeAccountId, marks).map((account) => [account.id, account]));
  const active = activeRefused ? accounts.find((account) => account.id === activeAccountId) : undefined;
  if (active) refused.set(active.id, refusedAccount(active, 'AUTH_REFUSED'));
  return refused;
}

/** Two or three words for a list row: what is wrong with this account's sign-in, or null when that is not it. */
export function signInRefusalLabel(account: Pick<RefusedBackgroundAccount, 'code' | 'provider'> | null | undefined): string | null {
  if (account?.code !== 'AUTH_REFUSED') return null;
  return account.provider ? SIGN_IN_AGAIN : PASSWORD_REJECTED;
}

/** The tooltip on one account's mark in the switcher. */
export function backgroundSecurityTooltip(code: BackgroundRefusalCode, provider?: string): string {
  if (code !== 'AUTH_REFUSED') return `Not receiving mail: ${BACKGROUND_SECURITY_REASON[code]}. Open Settings → Accounts to change how it connects.`;
  return provider
    ? 'Not receiving mail: the server did not accept its sign-in. Open this account and sign in again.'
    : 'Not receiving mail: the server rejected its saved password. Open this account to enter the current one.';
}

/** The tooltip on the closed switcher, for all the marked accounts together. */
export function refusedAccountsSummary(refused: readonly RefusedBackgroundAccount[]): string {
  if (refused.every((account) => account.code !== 'AUTH_REFUSED')) return "An account can't connect securely and isn't receiving mail";
  if (refused.length > 1) return `${refused.length} accounts aren't receiving mail`;
  return `${signInRefusalLabel(refused[0])}: an account isn't receiving mail`;
}

/** Why one account of several is refused, in a few words. */
const shortReason = (account: RefusedBackgroundAccount): string =>
  (signInRefusalLabel(account) ?? "Can't connect securely").toLowerCase();

/** The banner's sentence: the account by address and why, or the addresses of several. */
export function describeRefusedBackgroundAccounts(refused: readonly RefusedBackgroundAccount[]): string {
  const [first] = refused;
  if (refused.length === 1 && first) {
    if (first.code !== 'AUTH_REFUSED') return `${first.email} isn't receiving mail: ${BACKGROUND_SECURITY_REASON[first.code]}.`;
    return first.provider
      ? `Sign in again to ${first.email}: the server did not accept its sign-in, so it isn't receiving mail.`
      : `Password rejected for ${first.email}: it isn't receiving mail until you enter the current password.`;
  }
  if (refused.every((account) => account.code !== 'AUTH_REFUSED')) {
    return `${refused.length} accounts aren't receiving mail because they can't connect securely: ${refused.map((a) => a.email).join(', ')}.`;
  }
  return `${refused.length} accounts aren't receiving mail: ${refused.map((a) => `${a.email} (${shortReason(a)})`).join(', ')}.`;
}
