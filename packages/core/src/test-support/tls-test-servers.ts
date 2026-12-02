/**
 * Throwaway certificates and minimal TLS mail servers for tests (TEST SUPPORT
 * ONLY). Lets the certificate-pinning tests run the REAL handshake — under plain
 * Node (OpenSSL) and under Electron-as-Node (BoringSSL), which disagree about
 * what verifies — against servers whose certificates the test controls, and
 * check what the client wrote before and after the handshake.
 *
 *   const cert = await makeSelfSigned();
 *   const server = await startMailServer({ protocol: 'imap', mode: 'ssl', chain: cert.pem, key: cert.key });
 *   // … connect to 127.0.0.1:server.port …
 *   expect(server.credentialCommands).toBe(0);
 *   await server.close();
 *
 * The keys exist only in memory. Certificates are generated with
 * @peculiar/x509 over WebCrypto (both runtimes provide it).
 */
import { webcrypto, X509Certificate } from 'node:crypto';
import { createRequire } from 'node:module';
import net from 'node:net';
import tls from 'node:tls';

type KeyPair = webcrypto.CryptoKeyPair;

const require = createRequire(import.meta.url);
require('reflect-metadata'); // must precede @peculiar/x509 (its DI needs the polyfill)
// eslint-disable-next-line @typescript-eslint/no-require-imports
const x509 = require('@peculiar/x509') as typeof import('@peculiar/x509');
x509.cryptoProvider.set(webcrypto as never);

const KEY_ALG = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIGN_ALG = { name: 'ECDSA', hash: 'SHA-256' } as const;
const DAY_MS = 86_400_000;

export interface TestCertificate {
  /** PEM, newline-terminated (concatenates into a chain). */
  pem: string;
  /** PKCS#8 private key, PEM. */
  key: string;
  /** Node's fingerprint256 of the certificate. */
  sha256: string;
  /** For issuing (CA) and same-key renewals. */
  keys: KeyPair;
  cert: import('@peculiar/x509').X509Certificate;
}

let serial = 1;
const nextSerial = (): string => (serial++).toString(16).padStart(4, '0');

async function keyPem(key: webcrypto.CryptoKey): Promise<string> {
  const der = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', key));
  const lines = der.toString('base64').match(/.{1,64}/g) ?? [];
  return `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----\n`;
}

async function finish(cert: import('@peculiar/x509').X509Certificate, keys: KeyPair): Promise<TestCertificate> {
  const pem = `${cert.toString('pem')}\n`;
  return { pem, key: await keyPem(keys.privateKey), sha256: new X509Certificate(pem).fingerprint256, keys, cert };
}

const newKeys = async (): Promise<KeyPair> => (await webcrypto.subtle.generateKey(KEY_ALG, true, ['sign', 'verify'])) as KeyPair;

export interface SelfSignedOptions {
  commonName?: string;
  /** DNS names; default ['mail.internal']. */
  dnsNames?: string[];
  /** basicConstraints CA flag. Default false — the shape BoringSSL refuses as its own anchor without a partial chain. */
  ca?: boolean;
  notBefore?: Date;
  notAfter?: Date;
  /** Reuse a key pair (a "renewed" certificate with the same key). */
  keys?: KeyPair;
}

/** A self-signed server certificate. */
export async function makeSelfSigned(options: SelfSignedOptions = {}): Promise<TestCertificate> {
  const keys = options.keys ?? await newKeys();
  const now = Date.now();
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: nextSerial(),
    name: `CN=${options.commonName ?? 'mail.internal'}`,
    notBefore: options.notBefore ?? new Date(now - DAY_MS),
    notAfter: options.notAfter ?? new Date(now + 365 * DAY_MS),
    signingAlgorithm: SIGN_ALG,
    keys,
    extensions: [
      new x509.BasicConstraintsExtension(options.ca ?? false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature | (options.ca ? x509.KeyUsageFlags.keyCertSign : 0), true),
      new x509.SubjectAlternativeNameExtension((options.dnsNames ?? ['mail.internal']).map((value) => ({ type: 'dns' as const, value }))),
    ],
  });
  return finish(cert, keys);
}

/** A private (internal) certificate authority. */
export async function makePrivateCa(commonName = 'Office Root CA'): Promise<TestCertificate> {
  const keys = await newKeys();
  const now = Date.now();
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: nextSerial(),
    name: `CN=${commonName}`,
    notBefore: new Date(now - DAY_MS),
    notAfter: new Date(now + 3650 * DAY_MS),
    signingAlgorithm: SIGN_ALG,
    keys,
    extensions: [
      new x509.BasicConstraintsExtension(true, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
    ],
  });
  return finish(cert, keys);
}

/** A server certificate issued by `ca`. */
export async function makeLeafFrom(ca: TestCertificate, options: { dnsNames?: string[] } = {}): Promise<TestCertificate> {
  const keys = await newKeys();
  const now = Date.now();
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: nextSerial(),
    subject: 'CN=mail.internal',
    issuer: ca.cert.subject,
    notBefore: new Date(now - DAY_MS),
    notAfter: new Date(now + 365 * DAY_MS),
    signingAlgorithm: SIGN_ALG,
    publicKey: keys.publicKey,
    signingKey: ca.keys.privateKey,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension(['1.3.6.1.5.5.7.3.1']),
      new x509.SubjectAlternativeNameExtension((options.dnsNames ?? ['mail.internal']).map((value) => ({ type: 'dns' as const, value }))),
    ],
  });
  return finish(cert, keys);
}

export interface MailServerOptions {
  protocol: 'imap' | 'smtp';
  /** 'ssl' = TLS from the first byte; 'starttls' = plain greeting, then the upgrade. */
  mode: 'ssl' | 'starttls';
  /** The chain the server presents, PEM (leaf first). */
  chain: string;
  key: string;
}

export interface TestMailServer {
  port: number;
  /** How many LOGIN / AUTHENTICATE / AUTH commands arrived, before or after TLS. */
  readonly credentialCommands: number;
  /** Everything clients wrote in plaintext (before any TLS), and inside TLS. */
  readonly plaintext: string;
  readonly decrypted: string;
  /** Handshakes that completed. */
  readonly handshakes: number;
  close(): Promise<void>;
}

/** The command verb of an IMAP ("A1 LOGIN …") or SMTP ("AUTH PLAIN …") line. */
const verbOf = (protocol: 'imap' | 'smtp', line: string): string => (line.split(' ')[protocol === 'imap' ? 1 : 0] ?? '').toUpperCase();
const CREDENTIAL_VERBS = new Set(['LOGIN', 'AUTHENTICATE', 'AUTH']);

/**
 * A mail server just real enough for ImapFlow's and nodemailer's connect: it
 * greets, answers CAPABILITY / EHLO / STARTTLS, accepts any LOGIN or AUTH, and
 * says OK to everything else. It records every line, so a test can prove what
 * a client sent — in particular that no credential command arrived when the
 * handshake should have been refused.
 */
export async function startMailServer(options: MailServerOptions): Promise<TestMailServer> {
  const secureContext = tls.createSecureContext({ cert: options.chain, key: options.key });
  const state = { credentialCommands: 0, plaintext: '', decrypted: '', handshakes: 0 };
  const sockets = new Set<net.Socket>();

  const serve = (socket: net.Socket, encrypted: boolean): void => {
    let buffered = '';
    /** The tag (IMAP) or '' (SMTP) of an AUTH waiting for its SASL response line. */
    let authContinuation: string | null = null;
    const send = (text: string) => { if (!socket.destroyed) socket.write(text); };
    const upgrade = () => {
      socket.removeAllListeners('data');
      const secured = new tls.TLSSocket(socket, { isServer: true, secureContext });
      sockets.add(secured);
      secured.on('error', () => { /* client refused our certificate */ });
      secured.on('secure', () => { state.handshakes++; });
      serve(secured, true);
    };
    const onLine = (line: string) => {
      if (encrypted) state.decrypted += `${line}\n`; else state.plaintext += `${line}\n`;
      if (authContinuation !== null) {
        const tag = authContinuation;
        authContinuation = null;
        send(options.protocol === 'imap' ? `${tag} OK authenticated\r\n` : '235 2.7.0 Authentication successful\r\n');
        return;
      }
      const command = verbOf(options.protocol, line);
      if (CREDENTIAL_VERBS.has(command)) state.credentialCommands++;
      if (options.protocol === 'imap') {
        const tag = line.split(' ')[0] || '*';
        if (command === 'CAPABILITY') {
          send(`* CAPABILITY IMAP4rev1 AUTH=PLAIN${encrypted ? '' : ' STARTTLS'}\r\n${tag} OK done\r\n`);
        } else if (command === 'STARTTLS' && !encrypted) {
          send(`${tag} OK begin TLS\r\n`);
          upgrade();
        } else if (command === 'AUTHENTICATE' && line.split(' ').length < 4) {
          authContinuation = tag;
          send('+ \r\n');
        } else if (command === 'LIST') {
          send(`* LIST (\\Noselect) "/" ""\r\n${tag} OK done\r\n`);
        } else if (command === 'LOGOUT') {
          send(`* BYE bye\r\n${tag} OK done\r\n`);
          socket.end();
        } else {
          send(`${tag} OK done\r\n`);
        }
        return;
      }
      if (command === 'EHLO') {
        send(`250-mail.internal\r\n250-AUTH PLAIN LOGIN\r\n${encrypted ? '' : '250-STARTTLS\r\n'}250 OK\r\n`);
      } else if (command === 'HELO') {
        send('250 mail.internal\r\n');
      } else if (command === 'STARTTLS' && !encrypted) {
        send('220 2.0.0 Ready to start TLS\r\n');
        upgrade();
      } else if (command === 'AUTH') {
        if (line.split(' ').length < 3) {
          authContinuation = '';
          send('334 \r\n');
        } else {
          send('235 2.7.0 Authentication successful\r\n');
        }
      } else if (command === 'QUIT') {
        send('221 bye\r\n');
        socket.end();
      } else {
        send('250 OK\r\n');
      }
    };
    socket.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('latin1');
      for (let end = buffered.indexOf('\r\n'); end >= 0; end = buffered.indexOf('\r\n')) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        onLine(line);
        if (socket.listenerCount('data') === 0) return; // upgraded: TLS owns the rest
      }
    });
    socket.on('error', () => { /* client went away */ });
    const greeting = options.protocol === 'imap'
      ? `* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN${encrypted || options.mode === 'ssl' ? '' : ' STARTTLS'}] ready\r\n`
      : '220 mail.internal ESMTP ready\r\n';
    if (!encrypted || options.mode === 'ssl') send(greeting);
  };

  const server = options.mode === 'ssl'
    ? tls.createServer({ cert: options.chain, key: options.key }, (socket) => {
      state.handshakes++;
      sockets.add(socket);
      serve(socket, true);
    })
    : net.createServer((socket) => {
      sockets.add(socket);
      serve(socket, false);
    });
  // A client that rejects our certificate aborts the handshake; that is the point.
  server.on('tlsClientError', () => { /* expected in refusal tests */ });
  server.on('error', () => { /* listener errors surface in the test */ });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    get credentialCommands() { return state.credentialCommands; },
    get plaintext() { return state.plaintext; },
    get decrypted() { return state.decrypted; },
    get handshakes() { return state.handshakes; },
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
