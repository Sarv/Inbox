import { describe, expect, it } from 'vitest';

import { openEncryptedMessage } from '../../../../src/utils/encrypted-message';
import { isOptimisticSentId, isPendingMessageId, newOptimisticSentId, newPendingMessageId } from '../../../../src/utils/optimistic-sent';

describe('the stand-ins of a message sent a moment ago', () => {
  // Breaks: its made-up Message-ID goes out in an In-Reply-To and starts a new
  // conversation at the recipient; or its row is asked of main, which has none.
  it('are recognised', () => {
    expect(isOptimisticSentId(newOptimisticSentId())).toBe(true);
    expect(isPendingMessageId(newPendingMessageId())).toBe(true);
    expect(isPendingMessageId(newPendingMessageId().slice(1, -1))).toBe(true);
  });

  // Breaks: a real message is taken for one, and an answer to it names no parent.
  it.each([null, undefined, '', '<a@example.test>', 'sent-mail', 'account:sent-1-a', '<pending-1@localhost>', '<x-pending-1@local>'])('are not %j', (value) => {
    expect(isOptimisticSentId(value)).toBe(false);
    expect(isPendingMessageId(value)).toBe(false);
  });

  // Breaks (EXT-P2): a text message just sent encrypted is quoted as HTML, or
  // not at all: there is no main process here that could be asked for it.
  it('have their text on the row, also when it was sent encrypted', async () => {
    const id = newOptimisticSentId();
    expect(await openEncryptedMessage({ id, pgpStatus: 'encrypted', contentType: 'text', rawBody: 'a < b' }))
      .toEqual({ ok: true, contentType: 'text', body: 'a < b', files: [] });
    expect(await openEncryptedMessage({ id, pgpStatus: 'encrypted', rawBody: null })).toMatchObject({ ok: true, body: '' });
  });
});
