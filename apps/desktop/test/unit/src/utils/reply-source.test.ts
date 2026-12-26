import { describe, expect, it } from 'vitest';

import { answeredIdOf, answersEncryptedConversation, inReplyToOf, toReplySource } from '../../../../src/utils/reply-source';

// What breaks if this suite goes red: an inline reply that does not thread
// (no Message-ID), drafts into the wrong account, or — for encrypted mail —
// no longer defaults to encrypted, because a call site dropped the field.
const row = {
  id: 'e1', messageId: '<m1@x.org>', threadId: 't1', accountId: 'acc-2', subject: 'Plans',
  fromAddress: 'a@x.org', fromName: 'A', toAddress: 'me@x.org', ccAddress: null, date: 1_700_000_000,
  cleanBody: 'hi', rawBody: '<p>hi</p>', pgpStatus: 'encrypted' as const,
};

describe('inReplyToOf', () => {
  // Breaks: the In-Reply-To header holds a row id, or a Message-ID without its angle
  // brackets, and the recipient's mail app does not find the conversation.
  it.each([
    ['<m1@x.org>', '<m1@x.org>'],
    ['m1@x.org', '<m1@x.org>'],
    [undefined, 'e1'],
    ['', 'e1'],
  ])('names a message with the Message-ID %s as %s', (messageId, expected) => {
    expect(inReplyToOf({ id: 'e1', messageId })).toBe(expected);
  });
});

describe('answeredIdOf', () => {
  // Breaks: a draft names the stand-in of a message sent a moment ago, and once
  // it is saved to the server nothing can tell what it answers.
  it('names the message as it is stored, or its row while it has no name yet', () => {
    expect(answeredIdOf({ id: 'e1', messageId: 'm1@x.org' })).toBe('m1@x.org');
    expect(answeredIdOf({ id: 'sent-1-a', messageId: '<pending-1@local>' })).toBe('sent-1-a');
    expect(inReplyToOf({ id: 'sent-1-a', messageId: '<pending-1@local>' })).toBe('sent-1-a');
  });
});

describe('answersEncryptedConversation', () => {
  const plain = { id: 'own', threadId: 't1' };
  const secret = { id: 'first', threadId: 't1', pgpStatus: 'encrypted' };

  // Breaks (EXT-P1): one message without the mark, as one's own sent copy was,
  // and the next answer in a private conversation goes out readable.
  it('holds for every message of a conversation with one encrypted message in it', () => {
    expect(answersEncryptedConversation(plain, [secret, plain])).toBe(true);
    expect(answersEncryptedConversation({ id: 'unlisted', threadId: 't1' }, [secret])).toBe(true);
    expect(answersEncryptedConversation({ id: 'alone', pgpStatus: 'encrypted' }, undefined)).toBe(true);
  });

  // Breaks: an ordinary answer starts encrypted, and cannot be sent to anyone without a key.
  it('does not hold for a conversation without one, or for another one that is open', () => {
    expect(answersEncryptedConversation(plain, [plain, { id: 'signed', threadId: 't1', pgpStatus: 'signed' }])).toBe(false);
    expect(answersEncryptedConversation({ id: 'x', threadId: 't9' }, [secret])).toBe(false);
    expect(answersEncryptedConversation({ id: 'x' }, [{ id: 'y', pgpStatus: 'encrypted' }])).toBe(false);
    expect(answersEncryptedConversation(plain, null)).toBe(false);
  });
});

describe('toReplySource', () => {
  // Breaks: threading, send-as and the encrypted-reply default, all at once.
  it('carries the threading, account and OpenPGP fields through', () => {
    expect(toReplySource(row)).toMatchObject({ messageId: '<m1@x.org>', threadId: 't1', accountId: 'acc-2', pgpStatus: 'encrypted' });
  });

  // Breaks: the reply box never sees the Reply-To and answers a no-reply address.
  it('carries the Reply-To addresses through', () => {
    expect(toReplySource({ ...row, replyTo: 'help@x.org, desk@x.org' }).replyTo).toBe('help@x.org, desk@x.org');
    expect(toReplySource(row).replyTo).toBeUndefined();
  });

  // Breaks: a null subject / To renders as "Re: null", and a null id reaches In-Reply-To.
  it('turns missing subject, To and ids into empty strings or undefined', () => {
    const source = toReplySource({ ...row, subject: null, toAddress: null, messageId: null, threadId: null });
    expect(source).toMatchObject({ subject: '', toAddress: '' });
    expect(source.messageId).toBeUndefined();
    expect(source.threadId).toBeUndefined();
  });

  // Breaks (W27): Reply All is written to bare addresses, the names left behind.
  it('carries the names of the people on it', () => {
    expect(toReplySource({ ...row, toNames: 'Me', ccNames: 'Lee' })).toMatchObject({ toNames: 'Me', ccNames: 'Lee' });
  });
});
