import { isRoleAddress } from './role-address';

/**
 * The name mail sent from `address` shows beside it, or null for none: the name
 * the user gave the account, else their Full Name from Settings. A shared
 * mailbox (support@, info@) does not get the person's name, and an address is
 * never turned into a name (the part before the @ is not one).
 *
 * One rule for main, which writes the From header, and the window, which shows
 * the user what recipients will see. Import it in the renderer as
 * `@sarvinbox/core/sender-name`.
 */
export function senderNameFor(
  address: string,
  accountName: string | null | undefined,
  fullName: string | null | undefined,
): string | null {
  const oneLine = (name: string | null | undefined): string => (name ?? '').split(/\s+/).filter(Boolean).join(' ');
  return oneLine(accountName) || (isRoleAddress(address) ? null : oneLine(fullName)) || null;
}
