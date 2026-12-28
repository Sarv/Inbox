import { describe, expect, it } from 'vitest';

import { senderNameFor } from '../../../src/utils/sender-name';

// What breaks if this file fails: the name strangers see on the user's mail. A
// wrong rule sends "ram.c" as a person's name, or puts one person's name on the
// company's support address.
describe('senderNameFor', () => {
  it('prefers the name given to the account, on any address', () => {
    expect(senderNameFor('asha@example.com', ' Asha  at Work ', 'Asha Rao')).toBe('Asha at Work');
    expect(senderNameFor('support@example.com', 'Example Support', 'Asha Rao')).toBe('Example Support');
  });

  it('falls back to Full Name on a personal address only', () => {
    expect(senderNameFor('asha@example.com', '', 'Asha Rao')).toBe('Asha Rao');
    expect(senderNameFor('support@example.com', undefined, 'Asha Rao')).toBeNull();
  });

  it('has no name rather than one made from the address', () => {
    expect(senderNameFor('asha.rao@example.com', null, undefined)).toBeNull();
    expect(senderNameFor('asha.rao@example.com', '  ', ' ')).toBeNull();
  });

  // Breaks: a line break pasted into the name reaches the message header.
  it('is always one line', () => {
    expect(senderNameFor('asha@example.com', 'Asha\r\nBcc: x@example.org', null)).toBe('Asha Bcc: x@example.org');
  });
});
