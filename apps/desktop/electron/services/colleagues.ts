import { atSameCompany } from '@sarvinbox/core';

const plain = (address: string | null | undefined) => (address ?? '').trim().toLowerCase();

/**
 * Who, seen from these own addresses, is the user and who works with them: an
 * address at the company domain of one of theirs (a public mail provider's
 * domain names no company). The Inbox Agent does not hide a colleague's mail
 * unasked, and reporting a conversation as spam never blocks one.
 */
export function ownAndColleagues(ownAddresses: Iterable<string>): {
  isOwn: (address: string | null | undefined) => boolean;
  isColleague: (address: string | null | undefined) => boolean;
} {
  const own = new Set([...ownAddresses].map(plain).filter(Boolean));
  const isOwn = (address: string | null | undefined) => own.has(plain(address));
  return { isOwn, isColleague: (address) => !isOwn(address) && [...own].some((mine) => atSameCompany(address, mine)) };
}
