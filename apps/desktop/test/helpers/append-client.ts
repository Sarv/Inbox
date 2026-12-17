import { ImapFlowClient } from '@sarvinbox/core';
import { vi } from 'vitest';

/**
 * A REAL `ImapFlowClient` (from the built core) over a stand-in ImapFlow whose
 * `append` answers as the library does: an object with the new UID when the
 * APPEND went through, and `false` when it could not be sent. `lost` models
 * the commonest cause — the session ended under the command (the socket went).
 *
 * For tests of the paths that upload a message (draft save, the Sent copy):
 * what they must do with an APPEND that did not happen depends on what the
 * real client reports, so a hand-written `appendMessage` double cannot prove it.
 */
export function appendClient(answer: 'ok' | 'lost' | 'refused', uid = 77) {
  const inner = {
    usable: true,
    mailbox: { path: 'INBOX' },
    capabilities: new Map([['IMAP4rev1', true], ['UIDPLUS', true]]),
    stats: () => ({ sent: 0, received: 0 }),
    close: () => {},
    append: vi.fn(async (destination: string) => {
      if (answer === 'ok') return { destination, uid };
      if (answer === 'lost') inner.usable = false;
      return false;
    }),
  };
  const client = new ImapFlowClient();
  Object.assign(client as unknown as Record<string, unknown>, {
    client: inner,
    connectionState: 'selected',
    currentFolder: 'INBOX',
    capabilities: ['IMAP4REV1', 'UIDPLUS'],
  });
  return { client, inner };
}
