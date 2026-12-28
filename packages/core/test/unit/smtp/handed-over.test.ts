import { createServer, type AddressInfo, type Server, type Socket } from 'net';

import { simpleParser } from 'mailparser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SMTPClient } from '../../../src/smtp/smtp-client';
import { heavyTestTimeout } from '../../../src/test-support/heavy-test-timeout';
import type { SendEmailOptions } from '../../../src/types/smtp';
import { setLogSink } from '../../../src/utils/logger';

// Room for a slow CI runner, never a bound on the work: see heavy-test-timeout.ts.
vi.setConfig({ testTimeout: heavyTestTimeout(900) });

// The REAL nodemailer against a real socket: whether "the server has the whole
// message" is noted at the right moment is nodemailer's behaviour, and a stub
// would only repeat what we believe about it.

/** What the server does once it has read a message up to its closing dot. */
type AfterMessage = (socket: Socket) => void;

class TinySmtpServer {
  /** Every message it read whole. */
  readonly got: string[] = [];
  afterMessage: AfterMessage = (socket) => socket.write('250 2.0.0 ok\r\n');
  /** Breaks the connection after this many bytes of a message, before its closing dot. */
  cutAfterBytes: number | null = null;
  greeting = '250-mx.example.test\r\n250 SIZE 35882577\r\n';
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();

  async start(): Promise<number> {
    this.server = createServer((socket) => this.talk(socket));
    await new Promise<void>((resolve) => { this.server!.listen(0, '127.0.0.1', resolve); });
    return (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => { this.server!.close(resolve); });
  }

  private talk(socket: Socket): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket)).on('error', () => { /* cut on purpose */ });
    let text = '';
    let inMessage = false;
    socket.write('220 mx.example.test\r\n');
    socket.on('data', (chunk) => {
      text += chunk.toString('latin1');
      for (;;) {
        if (inMessage) {
          if (this.cutAfterBytes !== null && text.length > this.cutAfterBytes) { socket.destroy(); return; }
          const end = text.indexOf('\r\n.\r\n');
          if (end < 0) return;
          this.got.push(text.slice(0, end));
          text = text.slice(end + 5);
          inMessage = false;
          this.afterMessage(socket);
          continue;
        }
        const end = text.indexOf('\r\n');
        if (end < 0) return;
        const command = text.slice(0, end).toUpperCase();
        text = text.slice(end + 2);
        if (command.startsWith('EHLO')) socket.write(this.greeting);
        else if (command === 'DATA') { inMessage = true; socket.write('354 go on\r\n'); }
        else if (command === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  }
}

const MAIL: SendEmailOptions = { to: ['bob@example.test'], subject: 'Hello', body: 'text' };

describe('a message handed over to the mail server', () => {
  let server: TinySmtpServer;
  let client: SMTPClient;
  const onHandedOver = vi.fn();

  beforeEach(async () => {
    setLogSink({ write: () => {} });
    server = new TinySmtpServer();
    const port = await server.start();
    client = new SMTPClient();
    // 'none' is allowed for a server on this computer; no sign-in, the server offers none.
    await client.connect({ host: '127.0.0.1', port, secure: false, security: 'none', username: '', password: '' });
    onHandedOver.mockReset();
  });
  afterEach(async () => {
    await client.disconnect();
    await server.stop();
    setLogSink(null);
  });

  const send = (options: Partial<SendEmailOptions> = {}) =>
    client.sendEmail({ ...MAIL, from: 'me@example.test', ...options }, undefined, null, { onHandedOver });

  // Breaks: an ordinary send is reported as unsure, or nobody notes the moment
  // from which a crash must not send it again.
  it('is noted once, before the server has answered', async () => {
    let notedBeforeTheAnswer = 0;
    server.afterMessage = (socket) => {
      notedBeforeTheAnswer = onHandedOver.mock.calls.length;
      socket.write('250 2.0.0 ok\r\n');
    };
    expect(await send()).toMatchObject({ success: true });
    expect(server.got).toHaveLength(1);
    expect(notedBeforeTheAnswer).toBe(1);
    expect(onHandedOver).toHaveBeenCalledOnce();
  });

  // Breaks (EX89-2): the server took the mail, its "OK" got lost, and the Outbox
  // sends the same mail to the recipient again and again.
  it('may have been sent when the connection breaks before the answer', async () => {
    server.afterMessage = (socket) => socket.destroy();
    const result = await send();
    expect(server.got).toHaveLength(1);
    expect(result).toMatchObject({ success: false, transient: false, maybeSent: true });
  });

  // Breaks: a mail that never reached the server whole is held back as "may have
  // been sent", and nothing sends it.
  it('was not sent when the connection breaks inside it', async () => {
    server.cutAfterBytes = 100_000;
    const result = await send({ body: 'line of text\r\n'.repeat(400_000) });
    expect(server.got).toHaveLength(0);
    expect(onHandedOver).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, transient: true });
    expect(result.maybeSent).toBeUndefined();
  });

  // Breaks: a server that says "try later" or "no" to a whole message is no longer
  // believed, so greylisted mail stops leaving and a refusal reads as unsure.
  it.each([['451 4.7.1 later', true], ['554 5.7.1 no', false]])('was not sent when the server answers %s', async (answer, transient) => {
    server.afterMessage = (socket) => socket.write(`${answer}\r\n`);
    const result = await send();
    expect(onHandedOver).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ success: false, transient });
    expect(result.maybeSent).toBeUndefined();
  });

  // Breaks: two mails leaving at the same moment are taken for one another, and
  // the one whose upload broke is held back (or the other one sent twice).
  it('is told apart from one that is going out at the same moment', async () => {
    const other = vi.fn();
    server.cutAfterBytes = 100_000;
    const [small, large] = await Promise.all([
      send(),
      client.sendEmail({ ...MAIL, from: 'me@example.test', body: 'line of text\r\n'.repeat(400_000) }, undefined, null, { onHandedOver: other }),
    ]);
    expect(small.success).toBe(true);
    expect(large).toMatchObject({ success: false, transient: true });
    expect(onHandedOver).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();
  });

  // Breaks: a full disk at the moment of the note ends the whole app from inside
  // nodemailer's stream.
  it('is sent all the same when the note fails', async () => {
    onHandedOver.mockImplementation(() => { throw new Error('disk full'); });
    expect(await send()).toMatchObject({ success: true });
    expect(await client.sendEmail({ ...MAIL, from: 'me@example.test' })).toMatchObject({ success: true });
  });

  // Breaks (AI82-1): the other side's automatic answer replies to ours, ours to
  // that one, and so on; or a read receipt is no longer asked for.
  it('says that nobody pressed Send only when the app answered by itself', async () => {
    await send({ automatic: true, requestReadReceipt: true });
    await send({ requestReadReceipt: true });
    await send();
    const [both, receipt, plain] = await Promise.all(server.got.map((source) => simpleParser(source)));
    expect(both!.headers.get('auto-submitted')).toBe('auto-replied');
    expect(both!.headers.has('disposition-notification-to')).toBe(true);
    expect(receipt!.headers.has('auto-submitted')).toBe(false);
    expect(receipt!.headers.has('disposition-notification-to')).toBe(true);
    expect(plain!.headers.has('auto-submitted')).toBe(false);
    expect(plain!.headers.has('disposition-notification-to')).toBe(false);
  });
});
