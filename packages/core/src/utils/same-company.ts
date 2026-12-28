import { domainOfAddress } from '@sarv-in/mailguard/identity';

import { isPublicMailDomain } from '../contact-enrichment/public-domains';

/**
 * Do these two addresses belong to one company: the same registered domain (a
 * subdomain counts), and not one anybody can have an address at? Two people at
 * gmail.com are strangers.
 */
export function atSameCompany(address: string | null | undefined, other: string | null | undefined): boolean {
  const domain = domainOfAddress(address);
  return !!domain && domain === domainOfAddress(other) && !isPublicMailDomain(domain);
}
