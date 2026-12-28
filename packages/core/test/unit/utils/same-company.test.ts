import { expect, it } from 'vitest';

import { atSameCompany } from '../../../src/utils/same-company';

// Breaks: on a Gmail account every stranger at gmail.com counts as a colleague: ranked
// higher, called internal to the AI, an invitation taken as known, a scam not blocked.
it.each<[string, string | null, string | null, boolean]>([
  ['one company', 'Ann@Acme.test', 'me@acme.test', true], ['a subdomain of it', 'ann@mail.acme.test', 'me@acme.test', true],
  ['two people at a provider', 'stranger@gmail.com', 'me@gmail.com', false], ['two at one in another country', 'a@yahoo.co.in', 'b@yahoo.co.in', false],
  ['two companies', 'ann@evil-acme.test', 'me@acme.test', false], ['no address', null, 'me@acme.test', false], ['nothing at all', null, null, false], ['no domain', 'ann', 'ann', false],
])('%s: the same company is %s and %s', (_what, address, other, same) => {
  expect(atSameCompany(address, other)).toBe(same);
});
