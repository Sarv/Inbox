import net from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import {
  CertificateInspectionError,
  certificateOutsideValidity,
  describeCertificate,
  inspectServerCertificate,
} from '../../../src/utils/certificate-inspection';

// The failure paths of fetching a certificate for the approval dialog (the
// happy paths, over real TLS, are in
// test/integration/utils/certificate-pin.integration.test.ts). What breaks if
// this fails: a server that refuses STARTTLS, never answers, floods, or is not
// there hangs main's approval flow or crashes it with an unhandled socket
// error, instead of settling to "no certificate to show".

const servers: net.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

/** A plaintext server that runs `script` on each connection. */
async function plainServer(script: (socket: net.Socket) => void): Promise<number> {
  const server = net.createServer((socket) => {
    socket.on('error', () => { /* client went away */ });
    // Keep reading, so the client's close is seen and server.close() can finish.
    socket.resume();
    script(socket);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as net.AddressInfo).port;
}

const failureOf = (promise: Promise<unknown>) => promise.then(() => null, (e: unknown) => e as CertificateInspectionError);

describe('inspectServerCertificate — when there is no certificate to show', () => {
  // Breaks: an IMAP server answering NO to STARTTLS leaves the dialog waiting.
  it('settles "no-starttls" when an IMAP server refuses the upgrade', async () => {
    const port = await plainServer((socket) => {
      socket.write('* OK ready\r\n');
      socket.on('data', () => socket.write('* BYE not now\r\nA1 NO STARTTLS unavailable\r\n'));
    });
    const error = await failureOf(inspectServerCertificate({ host: '127.0.0.1', port, security: 'starttls', protocol: 'imap' }));
    expect(error).toMatchObject({ name: 'CertificateInspectionError', reason: 'no-starttls' });
  });

  // Breaks: each refusal point of the SMTP exchange (greeting, EHLO, STARTTLS)
  // leaves the dialog waiting or is read as success.
  it.each([
    ['a refused greeting', ['554 go away\r\n']],
    ['a refused EHLO', ['220 hi\r\n', '500 no\r\n']],
    ['a refused STARTTLS', ['220-hi\r\n220 there\r\n', '250-x\r\n250 ok\r\n', '454 TLS not available\r\n']],
  ])('settles "no-starttls" for %s from an SMTP server', async (_label, replies) => {
    const port = await plainServer((socket) => {
      const queue = [...replies];
      socket.write(queue.shift()!);
      socket.on('data', () => { if (queue.length) socket.write(queue.shift()!); });
    });
    const error = await failureOf(inspectServerCertificate({ host: '127.0.0.1', port, security: 'starttls', protocol: 'smtp' }));
    expect(error).toMatchObject({ reason: 'no-starttls' });
  });

  // Breaks: a server that closes mid-exchange leaves the dialog waiting.
  it('settles "no-starttls" when the server hangs up before the upgrade', async () => {
    const port = await plainServer((socket) => { socket.end('* OK ready\r\n'); });
    const error = await failureOf(inspectServerCertificate({ host: '127.0.0.1', port, security: 'none', protocol: 'imap' }));
    expect(error).toMatchObject({ reason: 'no-starttls' });
  });

  // Breaks: a hostile server streams megabytes before the upgrade and main buffers them all.
  it('stops reading a server that floods before encrypting', async () => {
    const port = await plainServer((socket) => {
      socket.write(`* OK ${'x'.repeat(70 * 1024)}\r\n`);
    });
    const error = await failureOf(inspectServerCertificate({ host: '127.0.0.1', port, security: 'starttls', protocol: 'imap' }));
    expect(error).toMatchObject({ reason: 'no-starttls' });
  });

  // Breaks: a silent server holds the approval flow open forever.
  it('gives up on a server that never answers', async () => {
    const port = await plainServer(() => { /* silence */ });
    const error = await failureOf(inspectServerCertificate({ host: '127.0.0.1', port, security: 'starttls', protocol: 'smtp', timeoutMs: 200 }));
    expect(error).toMatchObject({ reason: 'too-slow' });
  });

  // Breaks: an unreachable server is reported as a certificate problem, or throws raw.
  it('settles "unreachable" when nothing listens, for either kind of connection', async () => {
    const port = await plainServer(() => {});
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
    for (const security of ['ssl', 'starttls'] as const) {
      const error = await failureOf(inspectServerCertificate({ host: '127.0.0.1', port, security, protocol: 'imap' }));
      expect(error).toMatchObject({ reason: 'unreachable' });
    }
  });

  // Breaks: a plain-text server on an "SSL" port is read as a certificate problem.
  it('settles "unreachable" when the "TLS" server speaks plain text', async () => {
    const port = await plainServer((socket) => { socket.end('* OK not tls at all\r\n'); });
    const error = await failureOf(inspectServerCertificate({ host: '127.0.0.1', port, security: 'ssl', protocol: 'imap' }));
    expect(error).toMatchObject({ reason: 'unreachable' });
  });
});

describe('describeCertificate', () => {
  // Breaks: a handshake with no peer certificate crashes the dialog instead of settling.
  it('refuses an empty certificate', () => {
    expect(() => describeCertificate(undefined)).toThrow(CertificateInspectionError);
    expect(() => describeCertificate(Buffer.alloc(0))).toThrow(CertificateInspectionError);
  });
});

describe('certificateOutsideValidity', () => {
  const now = Date.parse('2026-11-28T00:00:00Z');
  // Breaks: an expired or not-yet-valid certificate is offered for approval, or
  // a valid one is refused.
  it('says why a certificate cannot be trusted by date alone', () => {
    expect(certificateOutsideValidity({ notBefore: now - 1, notAfter: now + 1 }, now)).toBeNull();
    expect(certificateOutsideValidity({ notBefore: now - 10, notAfter: now - 1 }, now)).toBe('expired');
    expect(certificateOutsideValidity({ notBefore: now + 1, notAfter: now + 10 }, now)).toBe('not-yet-valid');
  });

  // Breaks: a certificate whose dates could not be read counts as valid.
  it('treats unreadable dates as not trustable', () => {
    expect(certificateOutsideValidity({ notBefore: now - 1, notAfter: Number.NaN }, now)).toBe('expired');
    expect(certificateOutsideValidity({ notBefore: Number.NaN, notAfter: now + 1 }, now)).toBe('not-yet-valid');
  });
});
