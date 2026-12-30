import { otherAddresses, replyAddresses, senderAddressOf, type AnsweredMessage } from '@sarvinbox/core/reply-address';

import { parseAddresses, parseAddressList } from './email-address';
import { addressOfEntry, formatRecipient, recipientEntries, withStoredNames } from './recipient-text';

/** The address fields of the message being answered. */
export type ReplySource = AnsweredMessage & { fromName?: string | null; toNames?: string | null; ccNames?: string | null };

/** `addresses` as the To/Cc field keeps them, each with the name the message itself gives it. */
function named(source: ReplySource, addresses: string[]): string {
  const names = new Map<string, string>();
  const fields = [source.fromAddress, source.replyTo, withStoredNames(source.toAddress, source.toNames), withStoredNames(source.ccAddress, source.ccNames)]
    .flatMap(parseAddressList);
  for (const { name, address } of [...fields, { name: source.fromName, address: senderAddressOf(source) }]) {
    if (name && !names.has(address.toLowerCase())) names.set(address.toLowerCase(), name);
  }
  return addresses.map((address) => formatRecipient(names.get(address.toLowerCase()), address)).join(', ');
}

/**
 * Who a reply goes to. Replying to someone else's message answers its Reply-To,
 * else its sender (plus, for Reply All, everyone else on it but us). Replying to
 * a message WE sent — the "Follow up" on an unanswered reminder — must go back
 * to the people we wrote to; answering the sender would mail ourselves. The rule
 * for the first line lives in core (`replyAddresses`), shared with the AI drafts.
 * Names stay beside their addresses, as every other mail app sends them.
 */
export function replyRecipients(
  source: ReplySource,
  mode: 'reply' | 'replyAll',
  myEmail: string,
  identities: readonly string[] = [],
): { to: string; cc: string } {
  // Only this sending account's identities are self. Another configured
  // account can be an intentional recipient and must not disappear here.
  const own = [myEmail, ...identities].flatMap(parseAddresses).map(address => address.toLowerCase());
  const to = replyAddresses(source, own);
  if (mode === 'reply') return { to: named(source, to), cc: '' };
  // The sender is answered through the To line, at the address they asked for.
  const answered = [...own, ...to, senderAddressOf(source)].map(address => address.toLowerCase());
  const others = otherAddresses([...parseAddresses(source.toAddress), ...parseAddresses(source.ccAddress)], answered);
  return { to: named(source, to), cc: named(source, others) };
}

/**
 * Everybody on a message but us, one entry each: whom an "@" in the answer can
 * mean, also when it goes to the sender alone. A sender who asks for the answer at
 * another address (a mailing list) comes last, by their own.
 */
export function peopleOnMessage(source: ReplySource, myEmail: string, identities: readonly string[] = []): string[] {
  const { to, cc } = replyRecipients(source, 'replyAll', myEmail, identities);
  const people = [...recipientEntries(to), ...recipientEntries(cc)];
  const known = [...[myEmail, ...identities].flatMap(parseAddresses).map(address => address.toLowerCase()), ...people.map(addressOfEntry)];
  return [...people, ...recipientEntries(named(source, otherAddresses([senderAddressOf(source)], known)))];
}
