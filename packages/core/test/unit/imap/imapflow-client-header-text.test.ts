import { describe, expect, it } from 'vitest';

import { mapEnvelopeFields } from '../../../src/imap/envelope-mapper';
import { ImapFlowClient } from '../../../src/imap/imapflow-client';
import type { IMAPMessage } from '../../../src/types/imap';

/**
 * The subject and the names of a synced message come from its raw headers, not
 * from the server's ENVELOPE.
 *
 * What breaks if this file goes red: on the Sarv server, whose ENVELOPE keeps
 * one byte of every character, "Season's Greetings" with a curly apostrophe
 * reads "Seasons Greetings", an emoji reads "<" and a broken byte, and a Hindi
 * subject reads as random Latin letters — in the list, the reader, search, the
 * Security page and everything the agent says about the mail.
 */

const toMessage = (m: unknown) =>
  (new ImapFlowClient() as unknown as { toIMAPMessage: (m: unknown) => IMAPMessage }).toIMAPMessage(m);

/** What a reader sees of a fetched message: the row's fields, as ingest writes them. */
const row = (envelope: object, ...headers: string[]) =>
  mapEnvelopeFields(toMessage({ uid: 1, envelope, headers: headers.length ? Buffer.from(`${headers.join('\r\n')}\r\n`, 'utf8') : undefined }).envelope);

/** The Sarv server's ENVELOPE text: the low byte of each UTF-16 unit. */
const oneByte = (text: string) => Array.from({ length: text.length }, (_, i) => String.fromCharCode(text.charCodeAt(i) & 0xff)).join('');
const encoded = (text: string) => `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;

describe('subject', () => {
  it.each([
    ['a curly apostrophe', 'Season\u2019s Greetings'],
    ['a long dash', 'ETGovernment \u2013 The Economic Times \u2014 today'],
    ['an emoji', '\u{1F389} New year, more points'],
    ['Hindi', '\u0928\u092E\u0938\u094D\u0924\u0947, \u0906\u092A\u0915\u093E \u092C\u093F\u0932'],
    ['an emoji held together by a joiner', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467} plan'],
  ])('is read from the raw header with %s', (_name, subject) => {
    expect(row({ subject: oneByte(subject) }, `Subject: ${encoded(subject)}`).subject).toBe(subject);
    // Sent as plain UTF-8 (SMTPUTF8), without encoded words, too.
    expect(row({ subject: oneByte(subject) }, `Subject: ${subject}`).subject).toBe(subject);
  });

  // A long subject is folded into several encoded words, whose line breaks and
  // the spaces between them are not part of it.
  it('joins a folded subject', () => {
    const headers = [`Subject: ${encoded('\u0928\u092E\u0938')}`, ` ${encoded('\u094D\u0924\u0947')}`, '\tand more'];
    expect(row({ subject: 'x' }, ...headers).subject).toBe('\u0928\u092E\u0938\u094D\u0924\u0947 and more');
  });

  // Without a header the ENVELOPE is all there is; without either, the row's
  // subject is empty and the app says "(No Subject)".
  it('falls back to the ENVELOPE, and to nothing', () => {
    expect(row({ subject: 'From the server' }).subject).toBe('From the server');
    expect(row({ subject: 'From the server' }, 'From: a@x.com').subject).toBe('From the server');
    expect(toMessage({ uid: 1, envelope: {}, headers: Buffer.from('From: a@x.com\r\n') }).envelope.subject).toBeNull();
  });

  // A header in an old 8-bit character set cannot be read here; a server that
  // converted it for its ENVELOPE has the better text.
  it('keeps the ENVELOPE when the raw bytes are not UTF-8 and it reads better', () => {
    const headers = Buffer.concat([Buffer.from('Subject: Gr'), Buffer.from([0xfc, 0xdf]), Buffer.from('e\r\n')]);
    expect(toMessage({ uid: 1, envelope: { subject: 'Gr\u00FC\u00DFe' }, headers }).envelope.subject).toBe('Gr\u00FC\u00DFe');
    expect(toMessage({ uid: 1, envelope: { subject: 'Gr\uFFFD\uFFFDe' }, headers }).envelope.subject).toBe('Gr\uFFFD\uFFFDe');
    expect(toMessage({ uid: 1, envelope: {}, headers }).envelope.subject).toBe('Gr\uFFFD\uFFFDe');
  });

  // A direction override shows the rest of the line backwards, so a subject or
  // a sender could spell a name that is not there.
  it('drops control characters and direction overrides, and keeps the letters', () => {
    expect(row({}, `Subject: ${encoded('Pay \u202Emoc.knab\u202C now\u0007\u0085\r\nBcc: x')}`).subject).toBe('Pay moc.knab now Bcc: x');
    expect(row({ subject: 'ETGovernment\u0013 Times' }).subject).toBe('ETGovernment Times');
    const from = row({ from: [{ name: 'x', address: 'a@x.com' }] }, `From: ${encoded('\u2067Bank\u2069\u0000')} <a@x.com>`);
    expect(from.fromName).toBe('Bank');
  });

  // The id made up for a message without a Message-ID is a hash over the
  // subject: with another subject the same mail would be stored twice.
  it('keeps the old spelling beside the new one, only where they differ', () => {
    const changed = toMessage({ uid: 1, envelope: { subject: 'Season\u0019s' }, headers: Buffer.from(`Subject: ${encoded('Season\u2019s')}\r\n`) });
    expect(changed.envelope).toMatchObject({ subject: 'Season\u2019s', serverSubject: 'Season\u0019s' });
    const undecoded = toMessage({ uid: 1, envelope: {}, headers: Buffer.from(`Subject: ${encoded('Hi')}\r\n`) });
    expect(undecoded.envelope).toMatchObject({ subject: 'Hi', serverSubject: encoded('Hi') });
    expect(toMessage({ uid: 1, envelope: { subject: 'Hi' }, headers: Buffer.from('Subject: Hi\r\n') }).envelope).not.toHaveProperty('serverSubject');
  });
});

describe('names', () => {
  it('are read from the raw From, To, Cc and Reply-To, for the address they stand next to', () => {
    const fields = row(
      {
        from: [{ name: 'Rmi', address: 'remi@x.com' }],
        to: [{ name: 'Doe, John', address: 'john@x.com' }, { name: oneByte('\u0930\u093E\u092E'), address: 'ram@x.com' }],
        cc: [{ name: '', address: 'cc@x.com' }],
        replyTo: [{ name: 'Rmi', address: 'desk@x.com' }],
      },
      `From: ${encoded('R\u00E9mi \u2013 Sales')} <remi@x.com>`,
      `To: "Doe, John" <John@X.com>, ${encoded('\u0930\u093E\u092E')} <ram@x.com>`,
      'Cc: "Team \u2019A\u2019" <cc@x.com>',
      `Reply-To: ${encoded('Desk')} <desk@x.com>`,
    );
    expect(fields).toMatchObject({
      fromName: 'R\u00E9mi \u2013 Sales',
      // Addresses stay as the server gives them.
      toAddress: 'john@x.com, ram@x.com',
      toNames: '"Doe, John", \u0930\u093E\u092E',
      ccNames: 'Team \u2019A\u2019',
      replyTo: 'desk@x.com',
    });
  });

  // THE safety rule: a header the server reads differently must never put one
  // person's name on another person's address.
  it('never lends a name to another address', () => {
    const fields = row(
      { from: [{ name: 'Real', address: 'real@x.com' }], to: [{ name: 'Me', address: 'me@x.com' }, { name: '', address: 'other@x.com' }] },
      'From: "Your Bank" <bank@evil.com>, Someone <s@x.com>',
      'To: Boss <boss@x.com>',
    );
    expect(fields).toMatchObject({ fromAddress: 'real@x.com', fromName: 'Real', toNames: 'Me, other@x.com' });
  });

  // One list naming the same address twice keeps both names, in order; an
  // address the header gives no name keeps the server's.
  it('keeps two names of one address apart, and a name only the server has', () => {
    const to = [{ name: 'a', address: 'x@x.com' }, { name: 'b', address: 'x@x.com' }, { name: 'Server says', address: 'y@x.com' }];
    expect(row({ to }, 'To: Sales <x@x.com>, Support <x@x.com>, y@x.com').toNames).toBe('Sales, Support, Server says');
  });

  // A sender with several mailboxes in From: the first one's own name.
  it('reads the name of the first of several senders', () => {
    const from = [{ name: 'An', address: 'an@x.com' }, { name: 'Bo', address: 'bo@x.com' }];
    expect(row({ from }, `From: ${encoded('\u00C4nn')} <an@x.com>, Bo <bo@x.com>`)).toMatchObject({ fromAddress: 'an@x.com', fromName: '\u00C4nn' });
  });

  // An unquoted comma still gives the whole name (see recoverFromDisplayName),
  // and a From that is not UTF-8 keeps the name the server could read.
  it('keeps the whole name with an unquoted comma, and a readable one', () => {
    const split = [{ name: 'Google Cloud Platform', address: '' }, { name: 'and APIs', address: 'c@google.com' }];
    expect(row({ from: split }, 'From: Google Cloud Platform, and APIs <c@google.com>').fromName).toBe('Google Cloud Platform, and APIs');
    const headers = Buffer.concat([Buffer.from('From: J'), Buffer.from([0xfc]), Buffer.from('rgen <j@x.com>\r\n')]);
    const message = toMessage({ uid: 1, envelope: { from: [{ name: 'J\u00FCrgen', address: 'j@x.com' }] }, headers });
    expect(mapEnvelopeFields(message.envelope).fromName).toBe('J\u00FCrgen');
  });

  // Recipients can run to thousands, and the header is the sender's to shape:
  // the work may only grow in step with its length.
  it('reads a very long recipient list', () => {
    const many = Array.from({ length: 5000 }, (_, i) => ({ name: 'n', address: `u${i}@x.com` }));
    const fields = row({ to: many }, `To: ${many.map((a, i) => `Name ${i} <${a.address}>`).join(', ')}`);
    expect(fields.toNames?.endsWith('Name 4999')).toBe(true);
  });
});

describe('date', () => {
  // Breaks if a Date header that cannot be read becomes an Invalid Date: it is
  // not equal to itself, so the message is never recognised as its own copy,
  // and it is stored as no number at all.
  it('is nothing when the header cannot be read, and the header stands in for a missing ENVELOPE date', () => {
    const received = new Date(Date.UTC(2026, 0, 5));
    const dated = (envelope: object, header: string, internalDate?: Date) =>
      toMessage({ uid: 1, envelope, internalDate, headers: Buffer.from(`Date: ${header}\r\n`) });
    const unreadable = dated({ date: 'yesterday, more or less' }, 'yesterday, more or less', received);
    expect(unreadable.envelope.date).toBeNull();
    expect(unreadable.date).toEqual(received);
    expect(Number.isNaN(dated({ date: 'yesterday' }, 'yesterday').date.getTime())).toBe(false);
    expect(dated({ date: received }, 'yesterday').envelope.date).toEqual(received);
    expect(dated({}, 'Mon, 05 Jan 2026 00:00:00 +0000').envelope.date).toEqual(received);
    expect(dated({}, '').envelope.date).toBeNull();
  });
});

describe('people named by the raw header alone', () => {
  const cc = (...headers: string[]) => {
    const { envelope } = toMessage({ uid: 1, envelope: { from: [{ address: 'a@x.example' }] }, headers: Buffer.from(`${headers.join('\r\n')}\r\n`, 'utf8') });
    return (envelope.cc ?? []).map((person) => [person.name, person.address]);
  };

  // Breaks (W-7): on a server that leaves a header out of its ENVELOPE, "Doe, Jane" is shown and
  // answered as "Jane", and "Doe" is a person of its own.
  it('keep a name with a comma, a quote or a comment in one piece', () => {
    expect(cc('Cc: "Doe, Jane" <jane@x.example>,', ' "O\\"Neil, Tom" <tom@x.example>, plain@x.example')).toEqual([
      ['Doe, Jane', 'jane@x.example'], ['O"Neil, Tom', 'tom@x.example'], [null, 'plain@x.example'],
    ]);
    expect(cc('Cc: Jane Doe <jane@x.example>, <bare@x.example>, bob@x.example (Bob)')).toEqual([
      ['Jane Doe', 'jane@x.example'], [null, 'bare@x.example'], ['Bob', 'bob@x.example'],
    ]);
  });

  // Breaks: the people of a named list are missing, or the list itself is answered as a person.
  it('are found in a group, and a list without addresses names nobody', () => {
    expect(cc('Cc: Team: "Doe, Jane" <jane@x.example>, bob@x.example;')).toEqual([['Doe, Jane', 'jane@x.example'], [null, 'bob@x.example']]);
    for (const header of ['Cc: undisclosed-recipients:;', 'Cc: nobody', 'Cc: ,', 'Subject: no Cc']) expect(cc(header)).toEqual([]);
  });
});
