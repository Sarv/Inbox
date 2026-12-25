import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { SMTPClient } from '../../../src/smtp/smtp-client';
import { NO_CONNECTION_FAILURE, isTooLargeError, neverReachedServer } from '../../../src/smtp/smtp-errors';
import type { SMTPConfig } from '../../../src/types/smtp';

/**
 * Which failed sends say that no connection was made, asked of the REAL
 * nodemailer against a server on this computer.
 *
 * What breaks if this fails: the outbox repeats a send with no limit when, and
 * only when, a try never reached the server. nodemailer marks a connection lost
 * AFTER the message was handed over with the same command ('CONN') as one that
 * was never made, so a wrong reading here sends a message again and again to
 * people who already have it, or gives up on mail after minutes offline.
 */

type Stage = 'greeting' | 'data' | 'body';

/** A mail server that hangs up at one stage of a session, or never. */
class TinySmtpServer {
  hangUpAt: Stage | null = null;
  /** What it says of itself after EHLO, beside AUTH. */
  extensions: string[] = [];
  /** Mailboxes it does not have, as they reach it. */
  unknown: string[] = [];
  /** Whole messages it took in, answered or not. */
  received = 0;
  private sockets = new Set<Socket>();
  private server: Server = createServer((socket) => this.serve(socket));

  async start(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    if (!this.server.listening) return;
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private serve(socket: Socket): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => { /* the client hung up */ });
    const say = (line: string) => socket.write(`${line}\r\n`);
    if (this.hangUpAt === 'greeting') { socket.destroy(); return; }
    say('220 localhost ESMTP');
    let inBody = false;
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      if (inBody) {
        if (!buffer.endsWith('\r\n.\r\n')) return;
        inBody = false;
        buffer = '';
        this.received++;
        // The message is in; the client never hears so.
        if (this.hangUpAt === 'body') { socket.destroy(); return; }
        say('250 2.0.0 queued');
        return;
      }
      if (!buffer.endsWith('\r\n')) return;
      const line = buffer.trim();
      const command = line.split(' ')[0]!.toUpperCase();
      buffer = '';
      if (command === 'EHLO') say(['250-localhost', ...this.extensions.map((line) => `250-${line}`), '250 AUTH PLAIN'].join('\r\n'));
      else if (command === 'AUTH') say('235 2.7.0 ok');
      else if (command === 'DATA') {
        if (this.hangUpAt === 'data') { socket.destroy(); return; }
        inBody = true;
        say('354 go ahead');
      } else if (command === 'RCPT' && this.unknown.some((address) => line.includes(`<${address}>`))) say('550 5.1.1 no such mailbox');
      else if (command === 'QUIT') { say('221 bye'); socket.end(); } else say('250 ok');
    });
  }
}

const MESSAGE = { to: ['reader@example.test'], subject: 'hi', body: 'x' };

describe('a failed send and the connection it did or did not have', () => {
  let server: TinySmtpServer;
  afterEach(() => server.stop());

  /** A client that connected once, as the app's does, before anything went wrong. */
  const connected = async (extensions: string[] = []): Promise<SMTPClient> => {
    server = new TinySmtpServer();
    server.extensions = extensions;
    const port = await server.start();
    const client = new SMTPClient();
    await client.connect({
      host: '127.0.0.1', port, secure: false, security: 'none', username: 'me@example.test', password: 'test-only',
    } as SMTPConfig);
    return client;
  };

  // Breaks: a server that is down for ten minutes uses up all five retries.
  it('a refused connection is one that was never made', async () => {
    const client = await connected();
    await server.stop();
    expect(await client.sendEmail(MESSAGE)).toMatchObject({ success: false, transient: true, failure: NO_CONNECTION_FAILURE });
  });

  // Breaks: a host name that does not resolve (no network) uses up the retries.
  it('a name that cannot be looked up is a connection that was never made', async () => {
    const client = await connected();
    // A label longer than a name may have: the resolver refuses it on this
    // computer, so no query leaves the machine.
    const { transportOptions } = client as unknown as { transportOptions: { host: string } };
    transportOptions.host = `${'x'.repeat(70)}.invalid`;
    expect(await client.sendEmail(MESSAGE)).toMatchObject({ success: false, transient: true, failure: NO_CONNECTION_FAILURE });
  });

  // Breaks: a message the server took, with its answer lost, is sent again and
  // again for three days: the recipient gets hundreds of copies.
  it.each<[Stage, number]>([['greeting', 0], ['data', 0], ['body', 1]])(
    'a connection lost at the %s stage still counts as a try', async (stage, received) => {
      const client = await connected();
      server.hangUpAt = stage;
      const result = await client.sendEmail(MESSAGE);
      expect(result.success).toBe(false);
      expect(neverReachedServer(result.failure)).toBe(false);
      expect(server.received).toBe(received);
    });

  // Breaks (W16): the size a mail server takes is never learned (nodemailer
  // reads it and keeps it to itself), so a film goes to the Outbox and fails there.
  it('knows how large a message the server takes, once it was reached', async () => {
    expect(new SMTPClient().maxMessageBytes()).toBeNull();
    const client = await connected(['PIPELINING', 'SIZE 2048']);
    expect(client.maxMessageBytes()).toBe(2048);
    // And a message over it is a failure for good, by the reason it has.
    const result = await client.sendEmail({ ...MESSAGE, body: 'x'.repeat(4000) });
    expect(result).toMatchObject({ success: false, transient: false });
    expect(isTooLargeError(result.cause)).toBe(true);
    expect(server.received).toBe(0);
  });

  // Breaks: a server without a limit (SIZE alone, or 0) takes no message at all.
  it.each([[[]], [['SIZE']], [['SIZE 0']]])('takes no limit from a server that names none: %j', async (extensions) => {
    const client = await connected(extensions);
    expect(client.maxMessageBytes()).toBeNull();
    expect(await client.sendEmail(MESSAGE)).toMatchObject({ success: true });
  });

  // Breaks (W1): the mail library changes how it spells a refused address, and
  // somebody who did not get the message is dropped without a word again.
  it('names the people the server refused as the user wrote them', async () => {
    const client = await connected();
    server.unknown = ['Bounce@example.test', 'gone@example.test'];
    const to = ['reader@example.test', 'Bounce Office <Bounce@Example.TEST>', 'gone@example.test'];
    expect(await client.sendEmail({ ...MESSAGE, to })).toMatchObject({ success: true, refused: ['Bounce@Example.TEST', 'gone@example.test'] });
    expect(server.received).toBe(1);
  });
});
