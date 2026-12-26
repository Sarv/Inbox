// Reading recipients out of typed or pasted text. If this is wrong, a pasted
// list loses people or names without a word, or mails somebody who was not on it.
import { extractEmailAddress, parseAddressList, readRecipients } from '@sarvinbox/core';
import { describe, expect, it } from 'vitest';

import { addressOfEntry, formatRecipient, readRecipientText, recipientEntries, recipientName, withStoredNames } from '../../../../src/utils/recipient-text';

const read = (text: string) => {
  const { recipients, rest } = readRecipientText(text);
  return { people: recipients.map((r) => (r.name ? `${r.name} <${r.address}>` : r.address)), rest };
};

describe('readRecipientText', () => {
  // The name beside an address is what the recipient's mail program shows; it was split into "invalid" words.
  it('keeps the name of a pasted recipient', () => {
    expect(read('Jane Doe <jane@x.com>')).toEqual({ people: ['Jane Doe <jane@x.com>'], rest: '' });
    expect(read('"Doe, Jane" <jane@x.com>')).toEqual({ people: ['Doe, Jane <jane@x.com>'], rest: '' });
    expect(read('रमेश चौधरी <r@x.com>')).toEqual({ people: ['रमेश चौधरी <r@x.com>'], rest: '' });
    expect(read('<jane@x.com>')).toEqual({ people: ['jane@x.com'], rest: '' });
  });

  // The address parser stops at a dot or an "@" in a name and once answered "Jane@Acme":
  // the mail would have gone to an address that is nowhere in the text.
  it('takes the address in the brackets when the parser cannot read the name', () => {
    expect(read('J. Doe <j@x.com>')).toEqual({ people: ['J. Doe <j@x.com>'], rest: '' });
    expect(read('Jane @ Acme <j@x.com>')).toEqual({ people: ['Jane @ Acme <j@x.com>'], rest: '' });
    expect(read('Jane [Acme] <j@x.com>')).toEqual({ people: ['Jane [Acme] <j@x.com>'], rest: '' });
  });

  // Every way people keep a list: another mail program, a sheet, a text file.
  it('reads lists separated by commas, semicolons, line breaks, tabs or spaces', () => {
    const all = ['a@x.com', 'b@x.com', 'c@x.com'];
    for (const text of ['a@x.com, b@x.com,c@x.com', 'a@x.com; b@x.com;c@x.com', 'a@x.com\r\nb@x.com\nc@x.com\n', 'a@x.com\tb@x.com\tc@x.com', 'a@x.com b@x.com  c@x.com']) {
      expect(read(text)).toEqual({ people: all, rest: '' });
    }
    expect(read('Jane <a@x.com> Raj Rao <b@x.com>')).toEqual({ people: ['Jane <a@x.com>', 'Raj Rao <b@x.com>'], rest: '' });
  });

  // Outlook writes "Last, First <address>; …": the comma is part of the name there.
  it('keeps "Last, First" together in a list separated by semicolons', () => {
    expect(read('Doe, Jane <jane@x.com>; Rao, Priya <priya@x.com>; raj@x.com, kim@x.com'))
      .toEqual({ people: ['Doe, Jane <jane@x.com>', 'Rao, Priya <priya@x.com>', 'raj@x.com', 'kim@x.com'], rest: '' });
  });

  // raj was taken for a part of the next person's name: he got nothing, and nobody was told.
  it('does not swallow an address that stands before a name', () => {
    expect(read('a@x.example; raj@example.com, J. Doe <jdoe@example.org>'))
      .toEqual({ people: ['a@x.example', 'raj@example.com', 'J. Doe <jdoe@example.org>'], rest: '' });
    expect(read('a@x.com; raj@x.com, <kim@x.com>, Doe, Jane <jane@x.com>').people)
      .toEqual(['a@x.com', 'raj@x.com', 'kim@x.com', 'Doe, Jane <jane@x.com>']);
  });

  // A dropped piece is a person who never gets the mail and nobody knows.
  it('gives back everything it could not read, word for word', () => {
    expect(read('Priya Rao')).toEqual({ people: [], rest: 'Priya Rao' });
    expect(read('raj, priya@x.com, Kim Lee')).toEqual({ people: ['priya@x.com'], rest: 'raj, Kim Lee' });
    expect(read('Write to jane@x.com today')).toEqual({ people: ['jane@x.com'], rest: 'Write to today' });
    expect(read('jane@localhost')).toEqual({ people: [], rest: 'jane@localhost' });
    expect(read('Jane <jane@localhost>')).toEqual({ people: [], rest: 'Jane <jane@localhost>' });
    expect(read('Jane <>')).toEqual({ people: [], rest: 'Jane <>' });
    expect(read('  ')).toEqual({ people: [], rest: '' });
  });

  // A copied link or a sentence brings punctuation: "mailto:…" and "x@y.com." are refused by every server.
  it('takes the punctuation around an address off', () => {
    expect(read('mailto:jane@x.com?subject=Hi')).toEqual({ people: ['jane@x.com'], rest: '' });
    expect(read('(jane@x.com), raj@x.com.')).toEqual({ people: ['jane@x.com', 'raj@x.com'], rest: '' });
  });

  // One stray quote must not hide the rest of the list behind it.
  it('reads on past an unmatched quote', () => {
    expect(read('5" pipe, jane@x.com; raj@x.com')).toEqual({ people: ['jane@x.com', 'raj@x.com'], rest: '5" pipe' });
  });
});

describe('formatRecipient', () => {
  // A quote or an angle bracket in a name would break the address beside it.
  it('keeps characters that would break the recipient out of the name', () => {
    expect(formatRecipient('Doe, "Pat" <x>', 'p@x.com')).toBe('"Doe, Pat x" <p@x.com>');
  });

  // What the field holds goes through three readers: the check before a send, the
  // address parser (contacts, follow-ups, invitations) and the key lookup. A dot in
  // a name once made the first refuse the whole message and the second lose people,
  // and "Singh, Neha" went out as "Singh Neha" (LT-064).
  const NAMES = ['Singh, Neha', 'Doe, Jane, Dr.', 'Rao,Priya', 'Jane Doe', 'J. Doe', 'Dr. Raj Rao', 'Acme Pvt. Ltd.', 'Jane [Acme]', 'Jane (Acme)', 'Acme: Sales', 'Jane @ Acme', 'jane@acme.com', "Pat O'Neil", 'Zoë B.', 'डॉ. राव', 'Kim 🚀 (HR)', 'A.'];
  it.each(NAMES)('writes %j so that everything reads the same person back', (name) => {
    const entry = formatRecipient(name, 'j@x.com');
    expect(readRecipients([entry])).toEqual({ recipients: [{ name, address: 'j@x.com' }], invalid: [] });
    expect(parseAddressList(`bob@x.com, ${entry}, kim@x.com`)).toEqual([
      { name: null, address: 'bob@x.com' }, { name, address: 'j@x.com' }, { name: null, address: 'kim@x.com' },
    ]);
    expect(extractEmailAddress(entry)).toBe('j@x.com');
    expect(readRecipientText(entry)).toEqual({ recipients: [{ name, address: 'j@x.com' }], rest: '' });
    expect(recipientName(entry)).toBe(name);
    // The composers cut the field into its people with this.
    expect(recipientEntries(`bob@x.com, ${entry}, kim@x.com`)).toEqual(['bob@x.com', entry, 'kim@x.com']);
  });

  // A backslash or a line break in a name (they come from other people's mail) would undo the quotes.
  it('takes out what quotes cannot hold', () => {
    expect(formatRecipient('J. Doe\\', 'j@x.com')).toBe('"J. Doe" <j@x.com>');
    expect(formatRecipient('J.\r\nBcc: x\u0000', 'j@x.com')).toBe('"J. Bcc: x" <j@x.com>');
  });

  // "a@x.com <a@x.com>" says nothing twice.
  it('writes the bare address when there is no name, or the name is the address', () => {
    expect(formatRecipient(null, 'p@x.com')).toBe('p@x.com');
    expect(formatRecipient(' ;, ', 'p@x.com')).toBe('p@x.com');
    expect(formatRecipient('P@x.com', 'p@x.com')).toBe('p@x.com');
  });
});

// A person split in two is a wrong address and a lost name.
describe('recipientEntries', () => {
  it('is one entry for each person, a quoted comma kept', () => {
    expect(recipientEntries('"Doe, Jane" <jane@x.com>, raj@x.com, ,Kim <kim@x.com>')).toEqual(['"Doe, Jane" <jane@x.com>', 'raj@x.com', 'Kim <kim@x.com>']);
    expect(recipientEntries('')).toEqual([]);
    expect(addressOfEntry('Kim <KIM@x.com>')).toBe('kim@x.com');
    expect(addressOfEntry(' Raj@x.com ')).toBe('raj@x.com');
  });
});

describe('recipientName', () => {
  // The chip shows this name; quotes in it look like a mistake.
  it('is the name without its quotes, or nothing', () => {
    expect(recipientName('"J. Doe" <j@x.com>')).toBe('J. Doe');
    expect(recipientName('Jane Doe<j@x.com> ')).toBe('Jane Doe');
    expect(recipientName('5" <j@x.com>')).toBe('5"');
    for (const none of ['j@x.com', '<j@x.com>', ' <j@x.com>', '"" <j@x.com>', 'j@x.com>', '']) expect(recipientName(none)).toBeNull();
  });
});

describe('withStoredNames', () => {
  // Breaks (W27): a reply or a reopened draft goes to a bare address where
  // the message had a name; or one person is given another's name.
  it.each([
    ['jane@example.org', 'Doe, Jane', '"Doe, Jane" <jane@example.org>'],
    ['jane@example.org', '"Doe, Jane"', '"Doe, Jane" <jane@example.org>'],
    ['a@x.test, b@x.test, c@x.test', '"Doe, Jane", Bob, "Rao, Priya"', '"Doe, Jane" <a@x.test>, Bob <b@x.test>, "Rao, Priya" <c@x.test>'],
    ['a@x.test, b@x.test', 'Ann, b@x.test', 'Ann <a@x.test>, b@x.test'],
    // Stored before names were quoted, "Doe, Jane" and "Bob" read as three names for two people: nobody gets one.
    ['a@x.test, b@x.test', 'Doe, Jane, Bob', 'a@x.test, b@x.test'],
    ['"Doe, Jane" <jane@example.org>', null, '"Doe, Jane" <jane@example.org>'],
    ['half typed, a@x.test', 'x, Ann', 'half typed, Ann <a@x.test>'],
    ['a@x.test', '"Ann"', 'Ann <a@x.test>'],
    ['a@x.test, b@x.test', null, 'a@x.test, b@x.test'],
    [null, null, ''],
    ['', 'Ann', ''],
  ])('%s with %s', (addresses, names, field) => { expect(withStoredNames(addresses, names)).toBe(field); });
});
