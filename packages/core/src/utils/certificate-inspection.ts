// Fetch the certificate a mail server presents, so the user can decide whether
// to trust it. Main-process only (node:net / node:tls).
//
// This is the ONE socket in Sarv Inbox that completes a TLS handshake without
// verifying it — it has to, to show the user a certificate the system does not
// trust. It is safe because it carries nothing: no credentials, no mail. For
// implicit TLS it writes nothing at all; for STARTTLS it writes only the
// protocol's own pre-TLS upgrade request (IMAP `STARTTLS`, SMTP `EHLO` +
// `STARTTLS`). It destroys the socket as soon as the handshake finishes, and its
// result is only ever SHOWN (main's approval dialog). Every connection that logs
// in verifies (resolveTlsOptions, tls.ts) — test/unit/utils/tls-guard.test.ts
// fails if `rejectUnauthorized` is set anywhere else.
import { X509Certificate } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

import type { ConnectionSecurity } from './connection-security';
import { isTimeoutError, withTimeout } from './timeout';

/** One certificate as the approval dialog shows it and the pin stores it. */
export interface PresentedCertificate {
  /** PEM of the leaf, exactly as presented. */
  pem: string;
  /** SHA-256 of its DER, Node's `fingerprint256` form. */
  sha256: string;
  subject: string;
  issuer: string;
  /** As OpenSSL prints it, e.g. "Nov 27 10:00:00 2026 GMT". */
  validFrom: string;
  validTo: string;
  /** Epoch ms; NaN when unparseable. */
  notBefore: number;
  notAfter: number;
}

export interface CertificateInspection {
  leaf: PresentedCertificate;
  /** Whether the system trust store (and the hostname check) accepted it. */
  systemTrusted: boolean;
  /** Node's code for why not (e.g. DEPTH_ZERO_SELF_SIGNED_CERT), or null. */
  systemError: string | null;
}

export interface InspectTarget {
  host: string;
  port: number;
  security: ConnectionSecurity;
  protocol: 'imap' | 'smtp';
  /** The whole inspection, connect to handshake. Default 10 s. */
  timeoutMs?: number;
}

export type CertificateInspectionFailure = 'unreachable' | 'no-starttls' | 'no-certificate' | 'too-slow';

/** Thrown when no certificate could be fetched. Its message names no host. */
export class CertificateInspectionError extends Error {
  constructor(message: string, public readonly reason: CertificateInspectionFailure) {
    super(message);
    this.name = 'CertificateInspectionError';
  }
}

/** More than this before the upgrade is not a mail server this will read. */
const MAX_PRE_TLS_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

/** The leaf as the dialog shows it. Throws when there is none. */
export function describeCertificate(raw: Buffer | undefined): PresentedCertificate {
  if (!Buffer.isBuffer(raw) || raw.length === 0) {
    throw new CertificateInspectionError('The server presented no certificate', 'no-certificate');
  }
  const x509 = new X509Certificate(raw);
  return {
    pem: x509.toString(),
    sha256: x509.fingerprint256,
    subject: x509.subject,
    issuer: x509.issuer,
    validFrom: x509.validFrom,
    validTo: x509.validTo,
    notBefore: Date.parse(x509.validFrom),
    notAfter: Date.parse(x509.validTo),
  };
}

/** Why a certificate cannot be trusted at `now` by date alone, or null. Unreadable dates count as expired. */
export function certificateOutsideValidity(
  cert: Pick<PresentedCertificate, 'notBefore' | 'notAfter'>,
  now = Date.now(),
): 'expired' | 'not-yet-valid' | null {
  if (!Number.isFinite(cert.notAfter) || now > cert.notAfter) return 'expired';
  if (!Number.isFinite(cert.notBefore) || now < cert.notBefore) return 'not-yet-valid';
  return null;
}

/**
 * CRLF lines from a plain socket. Bounded: a server that sends more than
 * MAX_PRE_TLS_BYTES before the upgrade is refused.
 */
function lineReader(socket: net.Socket) {
  let buffered = '';
  let total = 0;
  const lines: string[] = [];
  let waiter: { accept: (line: string) => boolean; resolve: (line: string) => void; reject: (e: Error) => void } | null = null;
  let failure: Error | null = null;

  const pump = () => {
    if (failure && waiter) {
      waiter.reject(failure);
      waiter = null;
      return;
    }
    while (waiter && lines.length) {
      const line = lines.shift()!;
      if (waiter.accept(line)) {
        const w = waiter;
        waiter = null;
        w.resolve(line);
      }
    }
  };
  const fail = (error: Error) => {
    failure ??= error;
    pump();
  };
  const onData = (chunk: Buffer) => {
    total += chunk.length;
    if (total > MAX_PRE_TLS_BYTES) {
      fail(new CertificateInspectionError('The server sent too much before encrypting', 'no-starttls'));
      socket.destroy();
      return;
    }
    buffered += chunk.toString('latin1');
    for (let end = buffered.indexOf('\r\n'); end >= 0; end = buffered.indexOf('\r\n')) {
      lines.push(buffered.slice(0, end));
      buffered = buffered.slice(end + 2);
    }
    pump();
  };
  const onEnd = () => fail(new CertificateInspectionError('The server closed before encrypting', 'no-starttls'));
  socket.on('data', onData);
  socket.on('end', onEnd);
  socket.on('close', onEnd);
  return {
    /** The first line `accept` takes; lines before it are consumed. */
    next(accept: (line: string) => boolean): Promise<string> {
      return new Promise((resolve, reject) => {
        waiter = { accept, resolve, reject };
        pump();
      });
    },
    /** Stop reading so TLS can take the socket over. */
    detach() {
      socket.removeListener('data', onData);
      socket.removeListener('end', onEnd);
      socket.removeListener('close', onEnd);
      waiter = null;
    },
  };
}

/** The last line of an SMTP reply ("250 ok", not "250-PIPELINING"). */
const smtpFinal = (line: string): boolean => line.length >= 3 && line[3] !== '-';
const smtpCode = (line: string): string => line.slice(0, 3);

/** Ask for the TLS upgrade. Nothing about the account is ever written. */
async function negotiateStartTls(socket: net.Socket, protocol: 'imap' | 'smtp'): Promise<void> {
  const reader = lineReader(socket);
  try {
    if (protocol === 'imap') {
      await reader.next((line) => line.startsWith('* '));
      socket.write('A1 STARTTLS\r\n');
      const reply = await reader.next((line) => line.startsWith('A1 '));
      if (!reply.toUpperCase().startsWith('A1 OK')) throw new CertificateInspectionError('The server refused STARTTLS', 'no-starttls');
      return;
    }
    if (smtpCode(await reader.next(smtpFinal)) !== '220') throw new CertificateInspectionError('The server did not greet', 'no-starttls');
    socket.write('EHLO localhost\r\n');
    if (smtpCode(await reader.next(smtpFinal)) !== '250') throw new CertificateInspectionError('The server refused EHLO', 'no-starttls');
    socket.write('STARTTLS\r\n');
    if (smtpCode(await reader.next(smtpFinal)) !== '220') throw new CertificateInspectionError('The server refused STARTTLS', 'no-starttls');
  } finally {
    reader.detach();
  }
}

const errnoCode = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? 'error';

/**
 * Connect to a mail server, complete the TLS handshake WITHOUT trusting it, and
 * return the leaf certificate it presented, plus whether the system trust store
 * would have accepted it. Never sends credentials (see the file comment).
 */
export async function inspectServerCertificate(target: InspectTarget): Promise<CertificateInspection> {
  const servername = net.isIP(target.host) ? undefined : target.host;
  const sockets: net.Socket[] = [];

  const run = async (): Promise<CertificateInspection> => {
    let plain: net.Socket | undefined;
    if (target.security !== 'ssl') {
      const socket = net.connect({ host: target.host, port: target.port });
      // A late second error (after the one awaited below) must not become an
      // uncaught 'error' event in the main process.
      socket.on('error', () => { /* reported through the promise */ });
      sockets.push(socket);
      plain = socket;
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', () => resolve());
        socket.once('error', (e) => reject(new CertificateInspectionError(`Could not reach the server (${errnoCode(e)})`, 'unreachable')));
      });
      await negotiateStartTls(socket, target.protocol);
    }
    return new Promise<CertificateInspection>((resolve, reject) => {
      const socket = tls.connect({
        ...(plain ? { socket: plain } : { host: target.host, port: target.port }),
        servername,
        // Inspection only — see the file comment. Nothing is written on this
        // socket after the handshake, and it is destroyed right below.
        rejectUnauthorized: false,
        minVersion: 'TLSv1.2',
      });
      socket.on('error', () => { /* reported through the promise */ });
      sockets.push(socket);
      socket.once('secureConnect', () => {
        try {
          const leaf = describeCertificate(socket.getPeerCertificate(true)?.raw);
          resolve({ leaf, systemTrusted: socket.authorized, systemError: socket.authorized ? null : String(socket.authorizationError ?? 'UNTRUSTED') });
        } catch (error) {
          reject(error);
        } finally {
          socket.destroy();
        }
      });
      socket.once('error', (e) => reject(new CertificateInspectionError(`Could not complete the handshake (${errnoCode(e)})`, 'unreachable')));
    });
  };

  try {
    return await withTimeout(run(), target.timeoutMs ?? DEFAULT_TIMEOUT_MS, 'The server took too long to present its certificate');
  } catch (error) {
    if (isTimeoutError(error)) throw new CertificateInspectionError(error.message, 'too-slow');
    throw error;
  } finally {
    for (const socket of sockets) socket.destroy();
  }
}
