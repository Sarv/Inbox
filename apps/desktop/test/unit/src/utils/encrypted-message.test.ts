import { describe, expect, it } from 'vitest';

import { withoutEncryptedSource } from '../../../../src/utils/encrypted-message';

/**
 * What breaks if this file goes red: a mail the user sent encrypted opens in
 * the chat, prints and translates as its headers and a page of PGP text.
 */
const SOURCE = 'MIME-Version: 1.0\r\nSubject: ...\r\n\r\n-----BEGIN PGP MESSAGE-----\r\nwV4D\r\n-----END PGP MESSAGE-----';
const sent = { id: 'e1', pgpStatus: 'encrypted', rawBody: SOURCE, cleanBody: 'Encrypted message', contentType: 'text' };

describe('withoutEncryptedSource', () => {
  // Breaks: the source is shown; or the row is a new object at every render,
  // and everything drawn from it is drawn again.
  it('puts the placeholder where the source was, and answers with the same row again', () => {
    const shown = withoutEncryptedSource(sent);
    expect(shown).toEqual({ ...sent, rawBody: 'Encrypted message' });
    expect(withoutEncryptedSource(sent)).toBe(shown);
    expect(sent.rawBody).toBe(SOURCE); // main's row is left as it is
    expect(withoutEncryptedSource({ ...sent, cleanBody: null }).rawBody).toBe('Encrypted message');
  });

  // Breaks: a readable mail, or the text of an answer sent a moment ago, is
  // replaced by "Encrypted message"; or a mail not downloaded yet counts as loaded.
  it.each([
    ['a plain mail', { ...sent, pgpStatus: null }],
    ['a signed mail', { ...sent, pgpStatus: 'signed' }],
    ['one sent a moment ago', { ...sent, id: 'sent-1798050558438-abc123xyz', rawBody: '<p>What I wrote</p>' }],
    ['one that arrived encrypted', { ...sent, rawBody: 'Encrypted message' }],
    ['one not downloaded yet', { ...sent, rawBody: null }],
  ])('leaves %s as it is', (_case, message) => {
    expect(withoutEncryptedSource(message)).toBe(message);
  });
});
