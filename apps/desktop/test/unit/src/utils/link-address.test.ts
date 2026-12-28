import { describe, expect, it } from 'vitest';

import { linkAddressFrom } from '../../../../src/utils/link-address';

// What a link the user makes leads to. If this goes red, "example.com" makes a
// link that opens nothing, or a script address gets into a message or signature.
describe('linkAddressFrom', () => {
  it.each([
    ['https://example.com/a?b=1#c', 'https://example.com/a?b=1#c'],
    ['http://example.com', 'http://example.com/'],
    ['HTTPS://Example.com', 'https://example.com/'],
    ['  example.com/shop ', 'https://example.com/shop'],
    ['example.com:8080/x', 'https://example.com:8080/x'],
    ['http://intranet/wiki', 'http://intranet/wiki'],
    ['anna@example.com', 'mailto:anna@example.com'],
    ['mailto:anna@example.com?subject=Hi', 'mailto:anna@example.com?subject=Hi'],
  ])('takes %s', (typed, link) => { expect(linkAddressFrom(typed)).toBe(link); });

  it.each(['', '   ', 'our shop', 'shop', 'javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'tel:123', 'vbscript:x', 'https://', 'mailto:', 'mailto:anna'])(
    'refuses %j', (typed) => { expect(linkAddressFrom(typed)).toBeNull(); });
});
