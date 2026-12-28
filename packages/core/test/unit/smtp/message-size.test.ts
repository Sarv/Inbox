import { describe, expect, it, vi } from 'vitest';

import { leastMessageBytes, serverSizeListener, tooLargeMessage } from '../../../src/smtp/message-size';

// What breaks if this fails (W16): a message is refused that the server would
// have taken, or one it never takes is queued and fails later; and the reply it
// is read from quotes the people the mail goes to.
describe('how large a message is', () => {
  const file = (content: string | Buffer, encoding?: 'base64') => [{ filename: 'a', content, encoding }];

  it('counts files as they travel, never more than is sent', () => {
    expect(leastMessageBytes({ body: 'abc', htmlBody: '<p>', attachments: undefined })).toBe(6);
    // 76 characters of base64 are one line with its line end.
    expect(leastMessageBytes({ body: '', attachments: file('A'.repeat(152), 'base64') })).toBe(156);
    expect(leastMessageBytes({ body: '', attachments: file(Buffer.alloc(114)) })).toBe(156);
    expect(leastMessageBytes({ body: '', attachments: file('plain') })).toBe(5);
    expect(leastMessageBytes({ body: undefined as never, attachments: [{ filename: 'a' } as never] })).toBe(0);
  });

  it('names the limit when the server named one', () => {
    expect(tooLargeMessage(26_214_400)).toContain('larger than the 25 MB your mail server accepts');
    for (const limit of [undefined, null, 1000]) expect(tooLargeMessage(limit)).toContain('larger than your mail server accepts');
  });

  it('takes the limit from the greeting alone', () => {
    const onLimit = vi.fn();
    const listener = serverSizeListener(onLimit);
    listener.debug({ tnx: 'client' }, '250-SIZE 5');
    listener.debug({ tnx: 'server' }, '250 2.1.5 <size@example.test> ok');
    listener.debug({ tnx: 'server' }, { size: 5 });
    listener.debug({ tnx: 'server' }, '250-SIZE');
    listener.info();
    expect(onLimit).not.toHaveBeenCalled();
    listener.debug({ tnx: 'server' }, '250-mx.example.test\r\n250-size 35882577\r\n250 HELP');
    expect(onLimit).toHaveBeenCalledExactlyOnceWith(35_882_577);
  });

  // Breaks: a message the server already has is sent again after a crash (nobody
  // noted the moment), or one it never got waits for the user as "may be sent".
  it('says that the message is out only when nodemailer reports exactly that', () => {
    const onHandedOver = vi.fn();
    const listener = serverSizeListener(() => {}, onHandedOver);
    listener.info();
    listener.info({ tnx: 'smtp' });
    listener.debug({ tnx: 'message' }, 'the text of the mail');
    expect(onHandedOver).not.toHaveBeenCalled();
    listener.info({ tnx: 'message' });
    expect(onHandedOver).toHaveBeenCalledOnce();
    // The connection's own check has nobody to tell.
    expect(() => serverSizeListener(() => {}).info({ tnx: 'message' })).not.toThrow();
  });
});
