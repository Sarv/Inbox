/**
 * Certificate pinning over REAL TLS (CASA 4.1.2): a connection with a pin
 * accepts exactly the approved certificate and rejects every other one, before
 * any credential is sent; without a pin, normal verification.
 *
 * Runs under plain Node (OpenSSL) in CI, and must also pass under Electron as
 * Node (BoringSSL — what the shipped app runs on), from packages/core:
 *
 *   ELECTRON_RUN_AS_NODE=1 ../../node_modules/.bin/electron ../../node_modules/vitest/vitest.mjs run test/integration/utils/certificate-pin.integration.test.ts
 *
 * The two TLS stacks disagree: BoringSSL will not verify a self-signed CA:FALSE
 * leaf against `ca: [leaf]`, where OpenSSL does. That is why resolveTlsOptions
 * sets `allowPartialTrustChain` — the "self-signed CA:FALSE" cases below are
 * what fail under Electron without it.
 */
import tls from 'node:tls';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { IMAPConnectionPool } from '../../../src/imap/connection-pool';
import { isSecurityRefusalError } from '../../../src/imap/imap-errors';
import { ImapFlowClient } from '../../../src/imap/imapflow-client';
import { SMTPClient } from '../../../src/smtp/smtp-client';
import {
  makeLeafFrom,
  makePrivateCa,
  makeSelfSigned,
  startMailServer,
  type TestCertificate,
  type TestMailServer,
} from '../../../src/test-support/tls-test-servers';
import { inspectServerCertificate } from '../../../src/utils/certificate-inspection';
import {
  CERTIFICATE_PIN_MISMATCH,
  CERTIFICATE_UNTRUSTED,
  isCertificateUntrustedError,
  resolveTlsOptions,
  type CertificatePin,
} from '../../../src/utils/tls';

const pinOf = (cert: TestCertificate): CertificatePin => ({ sha256: cert.sha256, pem: cert.pem });
const PASSWORD = 'pinning-test-password-5f2a';

/** Handshake with a bare tls.connect using exactly the options a mail client gets. */
async function handshake(chain: string, key: string, options: ReturnType<typeof resolveTlsOptions>): Promise<{ ok: true; fingerprint: string } | { ok: false; code: string }> {
  const server = tls.createServer({ cert: chain, key }, (socket) => socket.end());
  server.on('tlsClientError', () => { /* the client refused us */ });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await new Promise((resolve) => {
      const socket = tls.connect({ host: '127.0.0.1', port: (server.address() as { port: number }).port, servername: 'mail.internal', ...options });
      socket.once('secureConnect', () => {
        resolve({ ok: true, fingerprint: socket.getPeerCertificate().fingerprint256 });
        socket.destroy();
      });
      socket.once('error', (error: NodeJS.ErrnoException) => resolve({ ok: false, code: String(error.code) }));
    });
  } finally {
    server.close();
  }
}

let selfSignedLeaf: TestCertificate; // CA:FALSE — BoringSSL's hard case
let selfSignedCa: TestCertificate; // CA:TRUE — what `openssl req -x509` makes
let otherSelfSigned: TestCertificate;
let privateCa: TestCertificate;
let caLeaf: TestCertificate;
let siblingLeaf: TestCertificate;
let expired: TestCertificate;
let wrongName: TestCertificate;

beforeAll(async () => {
  selfSignedLeaf = await makeSelfSigned();
  selfSignedCa = await makeSelfSigned({ ca: true });
  otherSelfSigned = await makeSelfSigned();
  privateCa = await makePrivateCa();
  caLeaf = await makeLeafFrom(privateCa);
  siblingLeaf = await makeLeafFrom(privateCa);
  const now = Date.now();
  expired = await makeSelfSigned({ notBefore: new Date(now - 20 * 86_400_000), notAfter: new Date(now - 10 * 86_400_000) });
  wrongName = await makeSelfSigned({ commonName: 'other.example', dnsNames: ['other.example'] });
});

describe('the TLS layer — what a pinned connection accepts', () => {
  // Breaks: the approved self-signed server cannot be reached at all (the
  // CA:FALSE case is the one BoringSSL refuses without allowPartialTrustChain).
  it('accepts the pinned self-signed certificate, CA:FALSE or CA:TRUE', async () => {
    for (const cert of [selfSignedLeaf, selfSignedCa]) {
      await expect(handshake(cert.pem, cert.key, resolveTlsOptions({ certificatePin: pinOf(cert) })))
        .resolves.toEqual({ ok: true, fingerprint: cert.sha256 });
    }
  });

  // THE finding. Breaks: a pin trusts more than the one certificate — any
  // self-signed certificate an attacker presents would be accepted.
  it('rejects every other self-signed certificate', async () => {
    const result = await handshake(otherSelfSigned.pem, otherSelfSigned.key, resolveTlsOptions({ certificatePin: pinOf(selfSignedLeaf) }));
    expect(result.ok).toBe(false);
  });

  // Breaks: an internal server whose certificate comes from a private CA can't
  // be pinned (the leaf is not self-signed), with or without the CA in the chain.
  it('accepts a pinned leaf issued by a private CA, whether or not the server sends the CA', async () => {
    const options = resolveTlsOptions({ certificatePin: pinOf(caLeaf) });
    await expect(handshake(caLeaf.pem, caLeaf.key, options)).resolves.toEqual({ ok: true, fingerprint: caLeaf.sha256 });
    await expect(handshake(caLeaf.pem + privateCa.pem, caLeaf.key, options)).resolves.toEqual({ ok: true, fingerprint: caLeaf.sha256 });
  });

  // Breaks: pinning a leaf silently trusts everything its issuer signs.
  it('rejects another certificate from the same private CA', async () => {
    const result = await handshake(siblingLeaf.pem + privateCa.pem, siblingLeaf.key, resolveTlsOptions({ certificatePin: pinOf(caLeaf) }));
    expect(result.ok).toBe(false);
  });

  // Breaks: a pin adds to the trust store instead of replacing it, so a
  // certificate any trusted authority issued (or a mis-issued one) still works.
  // The control proves the CA-issued certificate verifies when its CA is trusted.
  it('rejects a CA-issued certificate when the account has a pin', async () => {
    const trustingTheCa = { ...resolveTlsOptions({}), ca: [privateCa.pem] };
    await expect(handshake(caLeaf.pem + privateCa.pem, caLeaf.key, trustingTheCa)).resolves.toMatchObject({ ok: true });
    const pinned = await handshake(caLeaf.pem + privateCa.pem, caLeaf.key, resolveTlsOptions({ certificatePin: pinOf(selfSignedLeaf) }));
    expect(pinned.ok).toBe(false);
  });

  // Breaks: a renewed certificate — new key, or the same key re-signed — is
  // accepted without the user seeing it. Same key + same name is the case only
  // the exact-fingerprint check catches.
  it('rejects a renewed certificate, with a new key or the same one', async () => {
    const pin = resolveTlsOptions({ certificatePin: pinOf(selfSignedCa) });
    const newKey = await makeSelfSigned({ ca: true });
    const sameKey = await makeSelfSigned({ ca: true, keys: selfSignedCa.keys, notAfter: new Date(Date.now() + 400 * 86_400_000) });
    expect(sameKey.sha256).not.toBe(selfSignedCa.sha256);
    expect((await handshake(newKey.pem, newKey.key, pin)).ok).toBe(false);
    expect((await handshake(sameKey.pem, sameKey.key, pin)).ok).toBe(false);
  });

  // Breaks: the fingerprint check runs only when the chain check passes —
  // proven here on its own: with the chain check satisfied, a leaf that is not
  // the pin is still refused with our code.
  it('refuses a leaf that is not the pin even when the chain verifies', async () => {
    const chainOk = { ...resolveTlsOptions({ certificatePin: pinOf(selfSignedLeaf) }), ca: [otherSelfSigned.pem] };
    await expect(handshake(otherSelfSigned.pem, otherSelfSigned.key, chainOk)).resolves.toEqual({ ok: false, code: CERTIFICATE_PIN_MISMATCH });
  });

  // Breaks: an approved certificate that has since expired keeps working.
  it('rejects a pinned certificate once it has expired', async () => {
    await expect(handshake(expired.pem, expired.key, resolveTlsOptions({ certificatePin: pinOf(expired) })))
      .resolves.toEqual({ ok: false, code: 'CERT_HAS_EXPIRED' });
  });

  // Breaks: a self-signed server whose certificate names another host (common:
  // it was made for the machine name, the user types an IP) can't be pinned.
  // The pin is bound to this host and port by the store that holds it.
  it('ignores the certificate name for the pinned certificate only', async () => {
    await expect(handshake(wrongName.pem, wrongName.key, resolveTlsOptions({ certificatePin: pinOf(wrongName) })))
      .resolves.toMatchObject({ ok: true });
    await expect(handshake(wrongName.pem, wrongName.key, { ...resolveTlsOptions({}), ca: [wrongName.pem], allowPartialTrustChain: true }))
      .resolves.toEqual({ ok: false, code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  });

  // Breaks: an unpinned connection accepts a self-signed certificate.
  it('rejects a self-signed certificate with no pin', async () => {
    expect((await handshake(selfSignedLeaf.pem, selfSignedLeaf.key, resolveTlsOptions({}))).ok).toBe(false);
  });

  // Breaks: an OAuth token goes to a server the user pinned (or a pin sent by a
  // compromised window narrows an OAuth connection onto an attacker's cert).
  it('ignores a pin on an OAuth connection', async () => {
    const result = await handshake(selfSignedLeaf.pem, selfSignedLeaf.key, resolveTlsOptions({ authMethod: 'oauth2', certificatePin: pinOf(selfSignedLeaf) }));
    expect(result.ok).toBe(false);
  });
});

const imapConfig = (port: number, extra: Record<string, unknown> = {}) => ({
  host: '127.0.0.1',
  port,
  secure: true,
  security: 'ssl' as const,
  username: 'pin-user@mail.internal',
  password: PASSWORD,
  authMethod: 'password' as const,
  connectionTimeout: 5000,
  ...extra,
});

describe('IMAP (ImapFlow) — the pin reaches the socket, refusals come before LOGIN', () => {
  const servers: TestMailServer[] = [];
  const serve = async (mode: 'ssl' | 'starttls', cert: TestCertificate) => {
    const server = await startMailServer({ protocol: 'imap', mode, chain: cert.pem, key: cert.key });
    servers.push(server);
    return server;
  };
  afterAll(async () => { await Promise.all(servers.map((s) => s.close())); });

  for (const mode of ['ssl', 'starttls'] as const) {
    // Breaks: the approved server cannot be used for mail.
    it(`connects to the pinned server and logs in (${mode})`, async () => {
      const server = await serve(mode, selfSignedLeaf);
      const client = new ImapFlowClient();
      await client.connect(imapConfig(server.port, { security: mode, secure: mode === 'ssl', certificatePin: pinOf(selfSignedLeaf) }));
      expect(server.credentialCommands).toBe(1);
      await client.disconnect();
    });

    // THE finding, end to end. Breaks: the password goes to a server presenting
    // a certificate other than the approved one.
    it(`refuses another certificate before sending LOGIN (${mode})`, async () => {
      const server = await serve(mode, otherSelfSigned);
      const client = new ImapFlowClient();
      const error = await client.connect(imapConfig(server.port, { security: mode, secure: mode === 'ssl', certificatePin: pinOf(selfSignedLeaf) })).catch((e) => e);
      expect(error).toMatchObject({ code: CERTIFICATE_UNTRUSTED });
      expect(isSecurityRefusalError(error)).toBe(true);
      expect(server.credentialCommands).toBe(0);
      expect(server.plaintext + server.decrypted).not.toContain(PASSWORD);
      if (mode === 'starttls') expect(server.plaintext.split('\n').filter(Boolean).map((l) => l.split(' ')[1])).toEqual(['STARTTLS']);
    });

    // Breaks: a self-signed server with no approval is logged in to.
    it(`refuses an unpinned self-signed certificate before LOGIN (${mode})`, async () => {
      const server = await serve(mode, selfSignedLeaf);
      const client = new ImapFlowClient();
      const error = await client.connect(imapConfig(server.port, { security: mode, secure: mode === 'ssl' })).catch((e) => e);
      expect(isCertificateUntrustedError(error)).toBe(true);
      expect(server.credentialCommands).toBe(0);
    });
  }

  // Breaks: an old "allow self-signed" account keeps connecting to anything —
  // the opt-in must be inert now (CASA 4.1.2 migration).
  it('ignores the retired allowInsecureTLS opt-in', async () => {
    const server = await serve('ssl', selfSignedLeaf);
    const error = await new ImapFlowClient().connect(imapConfig(server.port, { allowInsecureTLS: true })).catch((e) => e);
    expect(isCertificateUntrustedError(error)).toBe(true);
    expect(server.credentialCommands).toBe(0);
  });

  // Breaks: pooled (background-role) connections dial without the pin, so
  // sync/backfill either fails against the approved server or — worse — runs
  // with weaker checks than the primary. Functions don't survive cloning, so
  // the pin travels as data and each socket builds its own check.
  it('carries the pin into every pooled connection', async () => {
    const server = await serve('ssl', selfSignedLeaf);
    const pool = new IMAPConnectionPool({ maxConnections: 2, connectionTimeout: 5000, idleTimeout: 60_000 });
    const config = imapConfig(server.port, { certificatePin: pinOf(selfSignedLeaf) });
    await pool.initialize(config);
    const first = await pool.acquire();
    const second = await pool.acquire();
    expect(server.credentialCommands).toBe(2);
    first.release();
    second.release();
    await pool.close();
  });

  // Breaks: a pool keeps dialling (one refused connect per queued item) against
  // a server whose certificate changed, instead of latching the refusal.
  it('latches a pooled certificate refusal and reports it once', async () => {
    const server = await serve('ssl', otherSelfSigned);
    const refusals: Error[] = [];
    const pool = new IMAPConnectionPool({ maxConnections: 2, connectionTimeout: 5000, idleTimeout: 60_000, onSecurityError: (e) => refusals.push(e) });
    // A permanent refusal surfaces from the warm-up (as a bad password does)…
    await expect(pool.initialize(imapConfig(server.port, { certificatePin: pinOf(selfSignedLeaf) })))
      .rejects.toMatchObject({ code: CERTIFICATE_UNTRUSTED });
    // …and later acquires get the latched refusal without dialling again.
    await expect(pool.acquire()).rejects.toMatchObject({ code: CERTIFICATE_UNTRUSTED });
    await expect(pool.acquire()).rejects.toMatchObject({ code: CERTIFICATE_UNTRUSTED });
    expect(refusals).toHaveLength(1);
    expect(server.credentialCommands).toBe(0);
    await pool.close();
  });
});

const smtpConfig = (port: number, extra: Record<string, unknown> = {}) => ({
  host: '127.0.0.1',
  port,
  secure: true,
  security: 'ssl' as const,
  username: 'pin-user@mail.internal',
  password: PASSWORD,
  authMethod: 'password' as const,
  ...extra,
});

describe('SMTP (nodemailer) — the pin reaches the socket, refusals come before AUTH', () => {
  const servers: TestMailServer[] = [];
  const serve = async (mode: 'ssl' | 'starttls', cert: TestCertificate) => {
    const server = await startMailServer({ protocol: 'smtp', mode, chain: cert.pem, key: cert.key });
    servers.push(server);
    return server;
  };
  afterAll(async () => { await Promise.all(servers.map((s) => s.close())); });

  for (const mode of ['ssl', 'starttls'] as const) {
    // Breaks: mail to a self-signed sending server the user approved can't be sent.
    it(`connects to the pinned server and authenticates (${mode})`, async () => {
      const server = await serve(mode, selfSignedLeaf);
      const client = new SMTPClient();
      await client.connect(smtpConfig(server.port, { security: mode, secure: mode === 'ssl', certificatePin: pinOf(selfSignedLeaf) }));
      expect(server.credentialCommands).toBe(1);
      await client.disconnect();
    });

    // Breaks: the sending password goes to a server presenting another certificate.
    it(`refuses another certificate before AUTH (${mode})`, async () => {
      const server = await serve(mode, otherSelfSigned);
      const error = await new SMTPClient().connect(smtpConfig(server.port, { security: mode, secure: mode === 'ssl', certificatePin: pinOf(selfSignedLeaf) })).catch((e) => e);
      expect(error).toMatchObject({ code: CERTIFICATE_UNTRUSTED });
      expect(server.credentialCommands).toBe(0);
      expect(server.plaintext + server.decrypted).not.toContain(PASSWORD);
      if (mode === 'starttls') expect(server.plaintext.split('\n').filter(Boolean).map((l) => l.split(' ')[0])).toEqual(['EHLO', 'STARTTLS']);
    });
  }

  // Breaks: an unpinned self-signed sending server is sent the password, or the
  // retired opt-in still turns verification off.
  it('refuses an unpinned self-signed certificate, opt-in or not', async () => {
    const server = await serve('ssl', selfSignedLeaf);
    for (const extra of [{}, { allowInsecureTLS: true }]) {
      const error = await new SMTPClient().connect(smtpConfig(server.port, extra)).catch((e) => e);
      expect(error).toMatchObject({ code: CERTIFICATE_UNTRUSTED });
    }
    expect(server.credentialCommands).toBe(0);
  });
});

describe('inspectServerCertificate — fetching what the user is asked to approve', () => {
  const servers: TestMailServer[] = [];
  afterAll(async () => { await Promise.all(servers.map((s) => s.close())); });

  for (const protocol of ['imap', 'smtp'] as const) {
    for (const mode of ['ssl', 'starttls'] as const) {
      // Breaks: the approval dialog can't show (or shows the wrong) certificate,
      // or the inspection itself sends something about the account.
      it(`returns the presented leaf and sends no credentials (${protocol}, ${mode})`, async () => {
        const server = await startMailServer({ protocol, mode, chain: caLeaf.pem + privateCa.pem, key: caLeaf.key });
        servers.push(server);
        const inspection = await inspectServerCertificate({ host: '127.0.0.1', port: server.port, security: mode, protocol });
        expect(inspection.leaf.sha256).toBe(caLeaf.sha256);
        expect(inspection.leaf.pem.trim()).toBe(caLeaf.pem.trim());
        expect(inspection.leaf.subject).toContain('CN=mail.internal');
        expect(inspection.leaf.issuer).toContain('CN=Office Root CA');
        expect(inspection.systemTrusted).toBe(false);
        expect(inspection.systemError).toBeTruthy();
        expect(server.credentialCommands).toBe(0);
        expect(server.decrypted).toBe('');
      });
    }
  }

  // Breaks: what was inspected and what is then pinned differ — the pin made
  // from an inspection must open the very same server.
  it('yields a pin that the real client accepts', async () => {
    const server = await startMailServer({ protocol: 'imap', mode: 'ssl', chain: selfSignedLeaf.pem, key: selfSignedLeaf.key });
    servers.push(server);
    const { leaf } = await inspectServerCertificate({ host: '127.0.0.1', port: server.port, security: 'ssl', protocol: 'imap' });
    const client = new ImapFlowClient();
    await client.connect(imapConfig(server.port, { certificatePin: { sha256: leaf.sha256, pem: leaf.pem } }));
    expect(server.credentialCommands).toBe(1);
    await client.disconnect();
  });
});
