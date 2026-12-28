/**
 * Who the user is in one mailbox, for everything the AI decides about its mail: the
 * sorting prompt, "is this addressed to me", the reply gates.
 *
 * Asked per account and never remembered across accounts. One address for all of them
 * (the profile address from Settings) took "Needs response" off all mail of a second
 * account, because none of it was addressed to the first.
 */
import { resolveAccountIdentity } from './accounts-registry';

export interface MailboxIdentity {
  /** The account's own address, lowercased; '' when it is not known. */
  email: string;
  /** What the user is called in this account; '' when it is not known. */
  name: string;
  /** Every name a mail may greet them by: the account's and the profile's. */
  names: string[];
  /** The own address first, then the account's send-as aliases; empty when nothing is known. */
  addresses: string[];
  /** False when the aliases could not be read: mail that names none of `addresses` may be theirs then. */
  aliasesKnown: boolean;
}

/**
 * `profile` is what Settings says: its name counts beside the account's, and its address
 * only when the account has none (pass it only for the account it belongs to). An unknown
 * address stays '' — never a guess: callers then keep the model's answer.
 */
export function mailboxIdentity(storage: unknown, profile: { email?: string; name?: string } = {}): MailboxIdentity {
  const account = resolveAccountIdentity(storage);
  const email = (account.email || profile.email || '').trim().toLowerCase();
  const names = [account.name, profile.name].map((name) => (name ?? '').trim()).filter(Boolean);
  // This account's own aliases, never the user's other accounts: mail to those is not addressed to it.
  const aliases = (account.sendAs ?? []).map((address) => address.trim().toLowerCase());
  return {
    email, name: names[0] ?? '', names, addresses: [...new Set([email, ...aliases])].filter(Boolean), aliasesKnown: account.sendAs !== null,
  };
}
