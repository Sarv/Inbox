import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it } from 'vitest';

import { ImapFlowClient } from '../../../src/imap/imapflow-client';

/**
 * A server may tell of other messages' flags inside the answer to a fetch.
 * What breaks if this file fails: a new mail has no text and no preview until a
 * later try when another mail changed at that moment, or a changed flag is stored
 * as a new mail without a sender.
 */
class FakeFlow extends EventEmitter {
  usable = true;
  mailbox = { path: 'INBOX', exists: 3, uidValidity: 1 };
  capabilities = new Map([['IMAP4rev1', true]]);
  answer: unknown[] = [];
  stats() { return { sent: 0, received: 0 }; }
  close() {}
  async fetchAll() { return this.answer; }
}
const notice = (uid: number) => ({ seq: uid, uid, flags: new Set(['\\Seen']) });
const mail = (uid: number) => ({ ...notice(uid), size: 20, envelope: { messageId: `<${uid}@x>`, subject: `mail ${uid}` }, source: Buffer.from(`Subject: mail ${uid}\r\n\r\ntext`) });

let flow: FakeFlow;
let client: ImapFlowClient;
beforeEach(() => {
  flow = new FakeFlow();
  client = new ImapFlowClient();
  Object.assign(client as unknown as Record<string, unknown>, { client: flow, connectionState: 'selected', currentFolder: 'INBOX' });
});

describe('what a fetch asked for, and nothing else', () => {
  // THE regression: the first answer was another mail's flag change.
  it('leaves out other messages when it asked by number', async () => {
    flow.answer = [notice(158), mail(159)];
    const messages = await client.fetchMessagesByUID([159], { fetchBody: true });
    expect(messages.map((m) => [m.uid, m.body])).toEqual([[159, 'Subject: mail 159\r\n\r\ntext']]);
    expect((await client.fetchMessage(159, { fetchBody: true }))?.uid).toBe(159);
  });

  it('takes the message itself when its own flags changed at that moment', async () => {
    flow.answer = [notice(159), mail(159), notice(159)];
    expect((await client.fetchMessagesByUID([159], { fetchBody: true })).map((m) => m.body)).toEqual(['Subject: mail 159\r\n\r\ntext']);
  });

  // Breaks: a mail without sender and subject turns up in the list.
  it('leaves out bare flag changes when it asked for a range', async () => {
    flow.answer = [notice(3), mail(160), notice(160)];
    expect((await client.getNewMessages(159)).map((m) => m.envelope.messageId)).toEqual(['<160@x>']);
    expect((await client.fetchMessagesByUidRange(1, 200)).map((m) => m.uid)).toEqual([160]);
  });

  it('answers nothing when only another message was named', async () => {
    flow.answer = [mail(158)];
    expect(await client.fetchMessagesByUID([159])).toEqual([]);
  });
});
