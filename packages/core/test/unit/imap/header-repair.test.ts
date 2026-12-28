import { describe, expect, it } from 'vitest';

import { messageIdentity } from '../../../src/imap/envelope-mapper';
import { repairedHeader, type StoredHeader } from '../../../src/imap/header-repair';
import type { IMAPMessage } from '../../../src/types/imap';
import { synthesizedMessageId } from '../../../src/utils/id';

/**
 * What a repaired row says. A mistake here is written over mail the user has:
 * another message's subject on their mail, a name beside the wrong address, or
 * a readable subject replaced by nothing.
 */

const stored = (over: Partial<StoredHeader> = {}): StoredHeader => ({
  messageId: '<m1@x.com>', subject: 'Season\u0019s Greetings', fromAddress: 'remi@x.com', fromName: 'Rmi',
  toAddress: 'a@x.com, b@x.com', toNames: 'A, b@x.com', ccAddress: null, ccNames: null, bccAddress: null, bccNames: null,
  replyTo: 'desk@x.com', ...over,
});

const message = (envelope: object = {}, over: object = {}): IMAPMessage => ({
  uid: 7, size: 900, date: new Date('2026-12-01T10:00:00Z'),
  envelope: {
    messageId: '<m1@x.com>', subject: 'Season\u2019s Greetings', serverSubject: 'Season\u0019s Greetings',
    from: [{ name: 'R\u00E9mi', address: 'Remi@x.com' }],
    to: [{ name: '\u0930\u093E\u092E', address: 'a@x.com' }, { name: '', address: 'b@x.com' }],
    cc: [], bcc: [], replyTo: [{ name: '', address: 'desk@x.com' }, { name: '', address: 'boss@x.com' }],
    references: [], inReplyTo: null, date: null, ...envelope,
  },
  ...over,
}) as unknown as IMAPMessage;

describe('repairedHeader', () => {
  it('gives the row the subject, the names and every reply address', () => {
    expect(repairedHeader(stored(), message())).toEqual({
      subject: 'Season\u2019s Greetings', fromName: 'R\u00E9mi', toNames: '\u0930\u093E\u092E, b@x.com',
      ccNames: null, bccNames: null, replyTo: 'desk@x.com, boss@x.com',
    });
  });

  // Breaks if every right row is written again: a search index and a thread
  // rebuilt for each message of the mailbox.
  it('has nothing to write for a row that is right already', () => {
    const right = { ...stored(), ...repairedHeader(stored(), message())! };
    expect(repairedHeader(right, message())).toBeNull();
  });

  // THE danger: the folder was renumbered, and the UID is another message now.
  it('leaves the row alone when the server answers with another message', () => {
    expect(repairedHeader(stored(), message({ messageId: '<other@x.com>' }))).toBeNull();
    // Message-IDs are compared as the rest of the app compares them.
    expect(repairedHeader(stored(), message({ messageId: 'M1@X.com' }))).not.toBeNull();
  });

  it('recognises a message without a Message-ID by its made-up id, and only by it', () => {
    const headerless = message({ messageId: '' });
    const messageId = synthesizedMessageId(messageIdentity(headerless));
    expect(repairedHeader(stored({ messageId }), headerless)?.subject).toBe('Season\u2019s Greetings');
    expect(repairedHeader(stored({ messageId }), message({ messageId: '' }, { size: 901 }))).toBeNull();
    expect(repairedHeader(stored(), headerless)).toBeNull();
  });

  // A name goes only beside the address it belongs to, and the two lists of a
  // row stay as long as each other.
  it('keeps the names of a row whose addresses the server now reads differently', () => {
    const next = repairedHeader(stored(), message({
      from: [{ name: 'Someone', address: 'someone@x.com' }],
      to: [{ name: 'A', address: 'a@x.com' }],
    }));
    expect(next).toMatchObject({ fromName: 'Rmi', toNames: 'A, b@x.com' });
  });

  it('repairs Cc and Bcc names the same way', () => {
    const row = stored({ ccAddress: 'c@x.com', ccNames: '\u0019', bccAddress: 'd@x.com', bccNames: '\u0013' });
    expect(repairedHeader(row, message({ cc: [{ name: '\u2019C', address: 'c@x.com' }], bcc: [{ name: 'D \u2013', address: 'd@x.com' }] })))
      .toMatchObject({ ccNames: '\u2019C', bccNames: 'D \u2013' });
  });

  // An answer that carries less than the row has must not empty it.
  it('never replaces something with nothing', () => {
    const row = stored();
    expect(repairedHeader(row, message({ subject: null, from: [], to: [], replyTo: [] }))).toBeNull();
    expect(repairedHeader(row, message({ subject: null, from: [{ name: null, address: 'remi@x.com' }] }))).toMatchObject({ subject: row.subject, fromName: 'Rmi' });
  });
});
