import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { simpleParser } from 'mailparser';
import type { AddressObject } from 'mailparser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureLogs, type CapturedLogs } from '../../../src/test-support/log-capture';
import type { SMTPConfig, SendEmailOptions } from '../../../src/types/smtp';
import { getLogLevel, setLogLevel, setLogSink } from '../../../src/utils/logger';

// The SMTP client is the last hop before the wire, so these tests assert on the
// EXACT bytes/options that would have reached the server. nodemailer's transport
// is stubbed (no socket is ever opened) but MailComposer is left REAL — the
// message it builds is the message that would be transmitted, so parsing the
// captured `raw` buffer back with mailparser proves the headers, alternatives
// and attachments a recipient would actually see.
const h = vi.hoisted(() => {
  const state = {
    createdOptions: [] as any[],
    sent: [] as any[],
    closed: 0,
    verifyError: null as Error | null,
    sendError: null as Error | null,
    rejected: undefined as unknown[] | undefined,
  };
  const createTransport = vi.fn((options: any) => {
    state.createdOptions.push(options);
    return {
      verify: vi.fn(async () => {
        if (state.verifyError) throw state.verifyError;
        return true;
      }),
      sendMail: vi.fn(async (mail: any) => {
        if (state.sendError) throw state.sendError;
        state.sent.push(mail);
        return { messageId: '<assigned-by-server@smtp>', rejected: state.rejected };
      }),
      close: vi.fn(() => { state.closed++; }),
    };
  });
  return { state, createTransport };
});

vi.mock('nodemailer', () => ({
  default: { createTransport: h.createTransport },
  createTransport: h.createTransport,
}));

// Imported AFTER the mock so the client picks up the stubbed transport.
const { SMTPClient, smtpClient } = await import('../../../src/smtp/smtp-client');
const { OutgoingMimeError, isStarttlsRefusedError } = await import('../../../src/smtp/smtp-errors');
const { CERTIFICATE_UNTRUSTED, certificateUntrustedMessage } = await import('../../../src/utils/tls');
const { PLAINTEXT_NOT_ALLOWED, PLAINTEXT_NOT_ALLOWED_MESSAGE } = await import('../../../src/utils/connection-security');
const { isTransientSendError } = await import('../../../src/smtp/smtp-errors');
const { UNSENDABLE_PART_MESSAGE } = await import('../../../src/smtp/outgoing-mime');

const baseConfig = (over: Partial<SMTPConfig> = {}): SMTPConfig => ({
  host: 'smtp.sarv.com',
  port: 587,
  secure: false,
  username: 'me@sarv.com',
  password: 'pw',
  from: 'Me Myself <me@sarv.com>',
  ...over,
});

const lastTransportOptions = () => h.state.createdOptions[h.state.createdOptions.length - 1];
const lastSentMail = () => h.state.sent[h.state.sent.length - 1];
/** Parse the raw MIME the client submitted, i.e. what the recipient receives. */
const parseLastSent = () => simpleParser((lastSentMail().raw as Buffer).toString('utf-8'));

/** The same with the HTML as it was sent: the parser puts pictures back into it otherwise. */
const parseLastSentAsWritten = () => simpleParser((lastSentMail().raw as Buffer).toString('utf-8'), { skipImageLinks: true });

/** Flatten a parsed address header (single object or array) to its text form. */
const addressText = (field?: AddressObject | AddressObject[]): string =>
  (Array.isArray(field) ? field.map((a) => a.text).join(', ') : field?.text) ?? '';

const send = (over: Partial<SendEmailOptions> = {}): SendEmailOptions => ({
  to: ['to@example.com'],
  subject: 'Quarterly report',
  body: 'plain text body',
  ...over,
});

beforeEach(() => {
  h.state.createdOptions.length = 0;
  h.state.sent.length = 0;
  h.state.closed = 0;
  h.state.verifyError = null;
  h.state.sendError = null;
  h.state.rejected = undefined;
  h.createTransport.mockClear();
});

describe('SMTPClient.connect — transport + TLS policy', () => {
  // Regression guard for the secure-by-default policy: a STARTTLS session that
  // silently stays cleartext leaks the password and the whole message.
  it('REQUIREs STARTTLS on a non-implicit-TLS port and verifies the certificate', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig({ port: 587, secure: false }));

    const opts = lastTransportOptions();
    expect(opts.host).toBe('smtp.sarv.com');
    expect(opts.port).toBe(587);
    expect(opts.secure).toBe(false);
    expect(opts.requireTLS).toBe(true);                    // cannot fall back to cleartext
    expect(opts.tls).toEqual({ rejectUnauthorized: true, minVersion: 'TLSv1.2' });
    expect(client.isConnected()).toBe(true);
  });

  it('uses implicit TLS (no STARTTLS upgrade) when secure=true', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig({ port: 465, secure: true }));

    const opts = lastTransportOptions();
    expect(opts.secure).toBe(true);
    expect(opts.requireTLS).toBe(false);                   // meaningless on implicit TLS
    expect(opts.tls.rejectUnauthorized).toBe(true);        // still verified
  });

  // Changed deliberately (certificate pinning, CASA 4.1.2): this used to pin
  // that the explicit `allowInsecureTLS` opt-in turned verification OFF (while
  // still requiring STARTTLS, CASA M-5). The opt-in is retired: nothing turns
  // verification off. Breaks: an old "allow self-signed" account keeps sending
  // its password to whatever certificate answers.
  it('ignores the retired allowInsecureTLS opt-in: still verifies, still requires STARTTLS', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig({ port: 587, secure: false, allowInsecureTLS: true }));
    expect(lastTransportOptions().tls).toEqual({ rejectUnauthorized: true, minVersion: 'TLSv1.2' });
    expect(lastTransportOptions().requireTLS).toBe(true);
  });

  // Breaks: a pinned sending account's transport is built without its pin.
  it('hands a pinned password account exactly its approved certificate', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig({ certificatePin: { sha256: 'AB', pem: 'PEM' } }));
    expect(lastTransportOptions().tls).toMatchObject({ rejectUnauthorized: true, minVersion: 'TLSv1.2', ca: ['PEM'], allowPartialTrustChain: true });
    expect(typeof lastTransportOptions().tls.checkServerIdentity).toBe('function');
  });

  // Changed deliberately (renderer-supplied TLS relaxation): the second half of
  // the test above used to pin that `tlsOptions` overrode the opt-in; that
  // override travelled in from the renderer and is gone. In its place: an
  // OAuth token is never sent over an unverified connection. Breaks: a config
  // carrying allowInsecureTLS (stale, or from a compromised window) hands the
  // token to a man-in-the-middle.
  it('verifies the certificate for an OAuth account even when the config opts out or carries a pin', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig({ allowInsecureTLS: true, authMethod: 'oauth2', accessToken: 't', oauthProvider: 'gmail' }));
    expect(lastTransportOptions().tls).toEqual({ rejectUnauthorized: true, minVersion: 'TLSv1.2' });
    await client.connect(baseConfig({ certificatePin: { sha256: 'AB', pem: 'PEM' }, authMethod: 'oauth2', accessToken: 't', oauthProvider: 'gmail' }));
    expect(lastTransportOptions().tls).toEqual({ rejectUnauthorized: true, minVersion: 'TLSv1.2' });
  });

  // The account's connection security decides the transport (CASA M-5). Breaks:
  // 'starttls' falls back to cleartext when the upgrade is stripped; 'none'
  // fails on a server that offers but refuses STARTTLS; or a stale `secure`
  // overrides the user's choice.
  // Changed deliberately (CASA 4.1.2, 1.5.3): None is for a server on this
  // computer only, so the None row now names one (a remote None is refused,
  // see 'None for a remote server').
  it.each([
    ['ssl', 'smtp.sarv.com', { secure: true, requireTLS: false, opportunisticTLS: false }],
    ['starttls', 'smtp.sarv.com', { secure: false, requireTLS: true, opportunisticTLS: false }],
    ['none', '127.0.0.1', { secure: false, requireTLS: false, opportunisticTLS: true }],
  ] as const)('maps security %s to the transport, whatever `secure` says', async (security, host, expected) => {
    const client = new SMTPClient();
    for (const secure of [true, false]) {
      await client.connect(baseConfig({ security, secure, port: 587, host }));
      expect(lastTransportOptions()).toMatchObject(expected);
    }
  });

  /**
   * CASA 4.1.2 (1.5.3): Connection security None only for a server on this
   * computer, refused before a transport exists, so no send path (smtp:connect,
   * connectFor, the outbox) gets an unencrypted session with a remote server.
   * Breaks if a remote None builds a transport, if a refused connect leaves the
   * previous account's transport to send with, if the outbox retries it as a
   * blip, or if a local bridge stops working.
   */
  describe('None for a remote server', () => {
    it.each(['smtp.sarv.com', '10.1.2.3', 'localhost.evil.example'])('refuses None for %s before building a transport', async (host) => {
      const client = new SMTPClient();
      const before = h.state.createdOptions.length;
      const error = await client.connect(baseConfig({ host, security: 'none', secure: false })).catch((e: unknown) => e as Error & { code?: string });
      expect(error.code).toBe(PLAINTEXT_NOT_ALLOWED);
      expect(error.message).toBe(PLAINTEXT_NOT_ALLOWED_MESSAGE);
      expect(h.state.createdOptions.length).toBe(before);
      expect(client.isConnected()).toBe(false);
      expect(isTransientSendError(error)).toBe(false);
    });

    it.each(['127.0.0.1', 'localhost', '::1'])('connects a None account on %s (a local bridge)', async (host) => {
      const client = new SMTPClient();
      await client.connect(baseConfig({ host, port: 1025, security: 'none', secure: false }));
      expect(lastTransportOptions()).toMatchObject({ host, secure: false, requireTLS: false, opportunisticTLS: true });
      expect(client.isConnected()).toBe(true);
    });

    // The client is reused across accounts: a refused connect must not leave
    // the previous one's transport in place for the next send.
    it('closes the previous transport and sends nothing after a refused connect', async () => {
      const client = new SMTPClient();
      await client.connect(baseConfig());
      const closedBefore = h.state.closed;
      await expect(client.connect(baseConfig({ host: 'smtp.other.example', security: 'none' }))).rejects.toMatchObject({ code: PLAINTEXT_NOT_ALLOWED });
      expect(h.state.closed).toBe(closedBefore + 1);
      expect(client.isConnected()).toBe(false);
      const sentBefore = h.state.sent.length;
      expect(await client.sendEmail(send())).toMatchObject({ success: false });
      expect(h.state.sent.length).toBe(sentBefore);
    });
  });

  // An OAuth token never goes over an unencrypted session, whatever the config
  // says. Breaks: a config carrying security 'none' (stale, or from a
  // compromised window) sends the user's token in cleartext once STARTTLS is
  // stripped.
  it('requires STARTTLS for an OAuth account even when the config says none', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig({ security: 'none', secure: false, authMethod: 'oauth2', accessToken: 't', oauthProvider: 'microsoft' }));
    expect(lastTransportOptions()).toMatchObject({ requireTLS: true, opportunisticTLS: false });
  });

  it('pins a TLS 1.2 floor regardless of the account settings', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig({ allowInsecureTLS: true }));
    expect(lastTransportOptions().tls.minVersion).toBe('TLSv1.2');
  });
});

describe('SMTPClient.connect — the transport never reads a file or a URL (CASA 3.1.4)', () => {
  // Breaks: the transport is built without nodemailer's access switches, so a
  // message handed to it with a `{ path }` / `{ href }` part (raw, a body, an
  // attachment) would be read from disk or fetched and mailed. The client only
  // ever hands it prebuilt bytes; this is the backstop. (That the switches do
  // what they say on the installed nodemailer: outgoing-mime.test.ts.)
  it('creates every transport with disableFileAccess and disableUrlAccess', async () => {
    await new SMTPClient().connect(baseConfig());
    await new SMTPClient().connect(baseConfig({ authMethod: 'oauth2', accessToken: 'tok', port: 465, secure: true }));
    expect(h.state.createdOptions).toHaveLength(2);
    for (const options of h.state.createdOptions) {
      expect(options).toMatchObject({ disableFileAccess: true, disableUrlAccess: true });
    }
  });
});

describe('SMTPClient.connect — authentication', () => {
  it('uses plain user/pass credentials by default', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig({ password: 's3cret' }));
    expect(lastTransportOptions().auth).toEqual({ user: 'me@sarv.com', pass: 's3cret' });
  });

  // OAuth accounts must authenticate with XOAUTH2 — sending the (empty/stale)
  // password field instead is what produced the "invalid login" loop.
  it('uses XOAUTH2 with the access token when authMethod is oauth2', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig({ authMethod: 'oauth2', accessToken: 'ya29.token', password: '' }));
    expect(lastTransportOptions().auth).toEqual({
      type: 'OAuth2',
      user: 'me@sarv.com',
      accessToken: 'ya29.token',
    });
    expect(lastTransportOptions().auth.pass).toBeUndefined(); // never falls back to a password
  });

  it('refuses to connect when oauth2 is requested without an access token', async () => {
    const client = new SMTPClient();
    await expect(client.connect(baseConfig({ authMethod: 'oauth2' })))
      .rejects.toThrow(/accessToken missing/);
    expect(h.createTransport).not.toHaveBeenCalled(); // no transport built at all
  });

  // connect() is re-called on every re-auth / token refresh: the previous
  // transporter (and its socket) must be released, not abandoned.
  it('closes the previous transporter when reconnecting', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig());
    await client.connect(baseConfig());
    expect(h.state.closed).toBe(1);
    expect(h.createTransport).toHaveBeenCalledTimes(2);
  });

  it('surfaces a verification failure and leaves the client disconnected', async () => {
    h.state.verifyError = Object.assign(new Error('535 Authentication failed'), { responseCode: 535 });
    const client = new SMTPClient();
    await expect(client.connect(baseConfig())).rejects.toThrow(/Authentication failed/);
    expect(client.isConnected()).toBe(false);
    expect(client.getConfig()).toBeNull(); // no stale config for the refresh path to reuse
  });

  it('exposes the connected config so the OAuth path can reconnect with a fresh token', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig({ authMethod: 'oauth2', accessToken: 't1' }));
    expect(client.getConfig()?.accessToken).toBe('t1');
  });

  it('disconnect releases the transport and is a no-op when already disconnected', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig());
    await client.disconnect();
    expect(h.state.closed).toBe(1);
    expect(client.isConnected()).toBe(false);
    await client.disconnect();               // second call must not throw / double-close
    expect(h.state.closed).toBe(1);
  });

  it('tolerates a transporter whose close() throws while reconnecting', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig());
    // Simulate a transporter that was never fully opened: close() throws.
    (client as any).transporter.close = () => { throw new Error('already closed'); };
    await expect(client.connect(baseConfig())).resolves.toBeUndefined();
  });
});

describe('SMTPClient.sendEmail — recipient validation', () => {
  let client: InstanceType<typeof SMTPClient>;

  beforeEach(async () => {
    client = new SMTPClient();
    await client.connect(baseConfig());
  });

  // "Not connected" must be TRANSIENT, otherwise an offline send is
  // dead-lettered instead of waiting in the outbox for reconnect.
  it('reports a transient failure when not connected (so the outbox retries)', async () => {
    const fresh = new SMTPClient();
    const result = await fresh.sendEmail(send());
    expect(result).toEqual({ success: false, error: 'Not connected to SMTP server', transient: true, failure: 'not-connected' });
    expect(h.state.sent).toHaveLength(0);
  });

  it('rejects a send with no recipients as permanent (retrying can never help)', async () => {
    const result = await client.sendEmail(send({ to: [] }));
    expect(result.success).toBe(false);
    expect(result.transient).toBe(false);
    expect(result.error).toBe('No recipients specified');
  });

  it('rejects malformed recipients as permanent and names them', async () => {
    const result = await client.sendEmail(send({ to: ['ok@example.com'], cc: ['not-an-email'] }));
    expect(result.success).toBe(false);
    expect(result.transient).toBe(false);
    expect(result.error).toContain('not-an-email');
    expect(h.state.sent).toHaveLength(0); // nothing was transmitted
  });

  // Display names are legitimate; the old bare-email check rejected them as
  // "invalid recipient" and blocked real sends.
  it('accepts "Display Name <addr>" recipients in to/cc/bcc', async () => {
    const result = await client.sendEmail(send({
      to: ['"Doe, John" <john@example.com>'],
      cc: ['Accounts Sarv <accounts@sarv.com>'],
      bcc: ['Secret <secret@example.com>'],
    }));
    expect(result.success).toBe(true);
  });

  // A contact called "Dr. Raj Rao" or "Acme Pvt. Ltd." could not be written to:
  // the whole message was refused as "Invalid recipient address(es)". Drafts and
  // waiting messages saved by older versions still hold such names unquoted.
  it.each([
    ['J. Doe <j@example.com>', 'J. Doe'],
    ['"J. Doe" <j@example.com>', 'J. Doe'],
    ['Acme Pvt. Ltd. <j@example.com>', 'Acme Pvt. Ltd.'],
    ['Jane [Acme] <j@example.com>', 'Jane [Acme]'],
    ['"Acme: Sales" <j@example.com>', 'Acme: Sales'],
    ['Jane @ Acme <j@example.com>', 'Jane @ Acme'],
    ['"Zoë B." <j@example.com>', 'Zoë B.'],
    ['डॉ. राव <j@example.com>', 'डॉ. राव'],
  ])('sends to %j, with the name in the header and the bare address for the server', async (entry, name) => {
    const result = await client.sendEmail(send({ to: [entry], cc: [entry], bcc: [entry] }));
    expect(result.success).toBe(true);
    const mime = await parseLastSent();
    expect((mime.to as AddressObject).value).toEqual([{ address: 'j@example.com', name }]);
    expect((mime.cc as AddressObject).value).toEqual([{ address: 'j@example.com', name }]);
    expect(lastSentMail().envelope.to).toEqual(['j@example.com', 'j@example.com', 'j@example.com']);
  });

  // An unquoted colon opens a group: the name is cut there, never the person.
  it('still reaches the person when an unquoted name reads as a group', async () => {
    expect((await client.sendEmail(send({ to: ['Acme: Sales <j@example.com>'] }))).success).toBe(true);
    expect(lastSentMail().envelope.to).toEqual(['j@example.com']);
  });

  // Encryption asks for the keys of exactly these people. One dropped here would
  // get a message they cannot open, or leave the others without the warning.
  it('names everybody to the encryption, as bare addresses', async () => {
    const transform = vi.fn(async (raw: Buffer) => raw);
    await client.sendEmail(send({ to: ['bob@example.com', 'Dr. A <a@example.com>'], cc: ['Jane @ Acme <jane@example.com>'], bcc: ['X. Y <x@example.com>'] }), transform);
    const everybody = ['bob@example.com', 'a@example.com', 'jane@example.com', 'x@example.com'];
    expect(transform).toHaveBeenCalledWith(expect.any(Buffer), expect.objectContaining({ recipients: everybody }));
    expect(lastSentMail().envelope.to).toEqual(everybody);
  });

  // One entry holding two people was sent to the first and dropped the second's typo in silence.
  it('takes every address of one entry, and refuses the entry when one of them is not an address', async () => {
    await client.sendEmail(send({ to: ['a@example.com, B. C <b@example.com>'] }));
    expect(lastSentMail().envelope.to).toEqual(['a@example.com', 'b@example.com']);
    expect(await client.sendEmail(send({ to: ['a@example.com, b@example'] }))).toMatchObject({ success: false, failure: 'invalid-recipient' });
    expect(await client.sendEmail(send({ to: [''] }))).toMatchObject({ success: false, failure: 'invalid-recipient' });
  });

  // A message with Bcc alone must not show an empty "To:" line.
  it('writes no To header when there is only a Bcc', async () => {
    expect((await client.sendEmail(send({ to: [], bcc: ['hidden@example.com'] }))).success).toBe(true);
    expect((lastSentMail().raw as Buffer).toString('utf-8')).not.toMatch(/^(to|bcc):/im);
    expect(lastSentMail().envelope.to).toEqual(['hidden@example.com']);
  });
});

describe('SMTPClient.sendEmail — the message that reaches the wire', () => {
  let client: InstanceType<typeof SMTPClient>;

  beforeEach(async () => {
    client = new SMTPClient();
    await client.connect(baseConfig());
  });

  it('carries From/To/Cc, the subject, and our own Message-ID', async () => {
    const result = await client.sendEmail(send({
      to: ['a@example.com', 'b@example.com'],
      cc: ['c@example.com'],
      subject: 'Quarterly report',
    }));

    expect(result.success).toBe(true);
    const mime = await parseLastSent();
    expect(addressText(mime.from)).toContain('me@sarv.com');
    expect(addressText(mime.to)).toContain('a@example.com');
    expect(addressText(mime.to)).toContain('b@example.com');
    expect(addressText(mime.cc)).toContain('c@example.com');
    expect(mime.subject).toBe('Quarterly report');
    // The Message-ID we generated must be the one in the MIME — the Sent-copy
    // APPEND and dedupe reconcile by exactly this value.
    expect(result.messageId).toMatch(/^<\d+\.[a-z0-9]+@sarv\.com>$/);
    expect(mime.messageId).toBe(result.messageId);
    expect(result.rawMessage).toContain(`Message-ID: ${result.messageId}`);
  });

  // The Message-ID domain is derived from the From address; a From with no
  // domain must still yield a syntactically valid id (dedupe keys on it).
  it('uses a fallback Message-ID domain when the From address has none', async () => {
    const odd = new SMTPClient();
    await odd.connect(baseConfig({ from: 'no-domain-here' }));
    const result = await odd.sendEmail(send());
    expect(result.messageId).toMatch(/@sarvinbox\.local>$/);
  });

  it('falls back to the username as From when no from is configured', async () => {
    const bare = new SMTPClient();
    await bare.connect(baseConfig({ from: undefined }));
    const result = await bare.sendEmail(send());
    expect(result.success).toBe(true);
    const mime = await parseLastSent();
    expect(addressText(mime.from)).toContain('me@sarv.com');
  });

  // Bcc must never appear in the transmitted MIME (or the Sent copy built from
  // it) — but the recipients still have to receive the mail, which is why the
  // envelope is set explicitly.
  it('delivers Bcc via the SMTP envelope only, never as a header', async () => {
    const result = await client.sendEmail(send({
      to: ['a@example.com'],
      cc: ['c@example.com'],
      bcc: ['hidden@example.com'],
    }));

    expect(result.success).toBe(true);
    expect(lastSentMail().envelope).toEqual({
      from: 'me@sarv.com',                                   // bare address for MAIL FROM
      to: ['a@example.com', 'c@example.com', 'hidden@example.com'],
      size: (lastSentMail().raw as Buffer).length,           // a server refuses a too large one before the upload
    });
    const raw = (lastSentMail().raw as Buffer).toString('utf-8');
    expect(raw).not.toMatch(/^Bcc:/mi);
    expect(raw).not.toContain('hidden@example.com');
  });

  it('sends text and HTML as alternatives when both are supplied', async () => {
    await client.sendEmail(send({ body: 'plain version', htmlBody: '<p>rich <b>version</b></p>' }));
    const raw = (lastSentMail().raw as Buffer).toString('utf-8');
    expect(raw).toContain('multipart/alternative');
    const mime = await parseLastSent();
    expect(mime.text?.trim()).toBe('plain version');
    expect(mime.html).toContain('rich <b>version</b>');
  });

  it('sends an HTML-only message when there is no plain-text body', async () => {
    await client.sendEmail(send({ body: '', htmlBody: '<p>only html</p>' }));
    const mime = await parseLastSent();
    expect(mime.html).toContain('only html');
    const raw = (lastSentMail().raw as Buffer).toString('utf-8');
    expect(raw).toContain('text/html');
    expect(raw).not.toContain('multipart/alternative');
  });

  it('attaches files with their filename, content type and bytes intact', async () => {
    await client.sendEmail(send({
      attachments: [
        { filename: 'report.pdf', content: Buffer.from('%PDF-1.4 fake'), contentType: 'application/pdf' },
        { filename: 'notes.txt', content: 'hello attachment', contentType: 'text/plain' },
      ],
    }));

    const mime = await parseLastSent();
    expect(mime.attachments).toHaveLength(2);
    const pdf = mime.attachments.find(a => a.filename === 'report.pdf')!;
    expect(pdf.contentType).toBe('application/pdf');
    expect(pdf.content.toString('utf-8')).toBe('%PDF-1.4 fake');
    const txt = mime.attachments.find(a => a.filename === 'notes.txt')!;
    expect(txt.content.toString('utf-8')).toBe('hello attachment');
  });

  it('honours a base64-encoded attachment payload', async () => {
    await client.sendEmail(send({
      attachments: [{
        filename: 'logo.png',
        content: Buffer.from('binary-bytes').toString('base64'),
        contentType: 'image/png',
        encoding: 'base64',
      }],
    }));

    const mime = await parseLastSent();
    expect(mime.attachments[0].filename).toBe('logo.png');
    expect(mime.attachments[0].content.toString('utf-8')).toBe('binary-bytes'); // decoded, not double-encoded
  });

  it('does not build a multipart message when there are no attachments', async () => {
    await client.sendEmail(send({ attachments: [] }));
    const raw = (lastSentMail().raw as Buffer).toString('utf-8');
    expect(raw).not.toContain('multipart/mixed');
  });

  // Threading: a reply that loses In-Reply-To/References is shown as a new
  // thread by every client.
  it('stamps In-Reply-To and the full References chain on a reply', async () => {
    await client.sendEmail(send({
      inReplyTo: '<parent@example.com>',
      references: ['<root@example.com>', '<parent@example.com>'],
    }));

    const raw = (lastSentMail().raw as Buffer).toString('utf-8');
    expect(raw).toContain('In-Reply-To: <parent@example.com>');
    expect(raw).toMatch(/References: <root@example\.com>\s*<parent@example\.com>/);
  });

  it('falls back to In-Reply-To as the References chain when none is supplied', async () => {
    await client.sendEmail(send({ inReplyTo: '<parent@example.com>' }));
    const raw = (lastSentMail().raw as Buffer).toString('utf-8');
    expect(raw).toContain('References: <parent@example.com>');
  });

  // Breaks: an answer to a mail that shares its Message-ID with another one carries an id this app made up,
  // and the recipient's mail program shows it alone.
  it('names the mail it answers by the Message-ID that mail came with, never by one of ours', async () => {
    const own = `<missing-shared-${'0'.repeat(32)}-same@broken.example>`;
    await client.sendEmail(send({ inReplyTo: own, references: ['<root@example.com>', own] }));
    await client.sendEmail(send({ inReplyTo: '<missing-0a1b@sarvinbox.local>', references: ['<missing-0a1b@sarvinbox.local>'] }));
    const [answer, toNameless] = h.state.sent.slice(-2).map((mail) => (mail.raw as Buffer).toString('utf-8'));
    expect(answer).toContain('In-Reply-To: <same@broken.example>');
    expect(answer).toMatch(/References: <root@example\.com>\s*<same@broken\.example>/);
    expect(answer).not.toContain('<missing-');
    expect(toNameless).not.toMatch(/^(In-Reply-To|References):/mi);
  });

  it('omits threading headers entirely for a fresh (non-reply) message', async () => {
    await client.sendEmail(send());
    const raw = (lastSentMail().raw as Buffer).toString('utf-8');
    expect(raw).not.toMatch(/^In-Reply-To:/mi);
    expect(raw).not.toMatch(/^References:/mi);
  });
});

describe('SMTPClient.sendEmail — parts that name a file or a URL (CASA 3.1.4)', () => {
  let client: InstanceType<typeof SMTPClient>;
  let dir: string;
  let secretFile: string;
  const SECRET = 'SENTINEL-SMTP-CLIENT-d41c';

  beforeEach(async () => {
    client = new SMTPClient();
    await client.connect(baseConfig());
    dir = mkdtempSync(join(tmpdir(), 'smtp-client-parts-'));
    secretFile = join(dir, 'hosts');
    writeFileSync(secretFile, SECRET);
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  // Breaks: THE regression. A send whose html, text or file names a path or a
  // URL (a stored outbox row from a compromised window, replayed after a
  // restart) is built, the file read, and the result mailed. It must fail
  // permanently — the same message is refused on every retry — before
  // anything reaches the wire.
  const URL = 'http://127.0.0.1:9/x';
  it.each<[string, (file: string) => Record<string, unknown>]>([
    ['an html body { path }', (file) => ({ htmlBody: { path: file } })],
    ['a text body { href }', () => ({ body: { href: URL } })],
    ['an attachment with a path', (file) => ({ attachments: [{ filename: 'hosts.txt', path: file }] })],
    ['an attachment with an href', () => ({ attachments: [{ filename: 'x.txt', href: URL }] })],
    ['an attachment whose content is { path }', (file) => ({ attachments: [{ filename: 'hosts.txt', content: { path: file } }] })],
  ])('refuses %s, permanently, sending nothing', async (_label, parts) => {
    const result = await client.sendEmail(send(parts(secretFile) as Partial<SendEmailOptions>));

    expect(result).toMatchObject({ success: false, transient: false, failure: 'unsendable-part', error: UNSENDABLE_PART_MESSAGE });
    expect(h.state.sent).toHaveLength(0);
  });

  // Breaks: the guard refuses ordinary mail — an html body with an inline
  // image (cid reference and a pasted data: URI), a base64 file from the
  // composer (with its extra size/type fields), and a main-process Buffer.
  // Changed deliberately (W10): the pasted picture goes out as a part of the
  // message; as a data: URI Gmail and Outlook showed nothing for it.
  it('still sends html with inline images and files', async () => {
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const result = await client.sendEmail(send({
      htmlBody: `<p>see</p><img src="cid:logo@x"><img src="data:image/png;base64,${png.toString('base64')}">`,
      attachments: [
        { filename: 'logo.png', content: png.toString('base64'), contentType: 'image/png', encoding: 'base64', size: png.length, type: 'attachment' } as any,
        { filename: 'notes.txt', content: Buffer.from('notes'), contentType: 'text/plain' },
      ],
    }));

    expect(result.success).toBe(true);
    const mime = await parseLastSentAsWritten();
    expect(mime.html).toContain('cid:logo@x');
    expect(mime.html).not.toContain('data:image');
    expect(mime.html).toMatch(/<img src="cid:picture1\.[a-z0-9]+@sarv\.com">/);
    expect(mime.attachments.map((a) => a.filename).sort()).toEqual(['logo.png', 'notes.txt', 'picture1.png']);
    expect(mime.attachments.find((a) => a.filename === 'logo.png')!.content.equals(png)).toBe(true);
    expect(lastSentMail().raw.toString()).not.toContain(SECRET);
  });

  // Breaks: a send the outbox stored as JSON and replays after a restart (or a
  // retry) is refused. What the composer, a forward and a calendar reply put
  // there survives the round trip as plain strings.
  it('still sends a queued send replayed from the outbox', async () => {
    const stored = JSON.parse(JSON.stringify(send({
      htmlBody: '<p>hi</p>',
      attachments: [
        { filename: 'a.pdf', content: Buffer.from('%PDF').toString('base64'), contentType: 'application/pdf', encoding: 'base64' },
        { filename: 'reply.ics', content: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', contentType: 'text/calendar; charset=utf-8; method=REPLY', encoding: 'utf-8' },
      ],
    })));

    expect((await client.sendEmail(stored)).success).toBe(true);
    expect((await parseLastSent()).attachments.map((a) => a.filename)).toEqual(['a.pdf', 'reply.ics']);
  });
});

describe('SMTPClient.sendEmail — failure classification', () => {
  let client: InstanceType<typeof SMTPClient>;

  beforeEach(async () => {
    client = new SMTPClient();
    await client.connect(baseConfig());
  });

  // A 4.x.x greylist/try-later must stay in the outbox; a 5.x.x rejection must
  // dead-letter instead of being retried forever.
  it('classifies a 4xx server reply as transient', async () => {
    h.state.sendError = Object.assign(new Error('450 Try again later'), { responseCode: 450 });
    const result = await client.sendEmail(send());
    expect(result).toMatchObject({ success: false, transient: true });
    expect(result.error).toContain('450');
  });

  it('classifies a 5xx server reply as permanent', async () => {
    h.state.sendError = Object.assign(new Error('550 Mailbox not found'), { responseCode: 550 });
    const result = await client.sendEmail(send());
    expect(result).toMatchObject({ success: false, transient: false });
  });

  it('classifies a socket-level failure as transient', async () => {
    h.state.sendError = Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' });
    const result = await client.sendEmail(send());
    expect(result.transient).toBe(true);
  });

  // nodemailer opens a fresh session per send, so STARTTLS can be refused
  // here too (the network changed after verify). Breaks: the Outbox shows
  // nodemailer's jargon, or the retry class changes — 454 must stay retryable
  // and a 5xx refusal must still dead-letter.
  it('words a STARTTLS refusal at send time, keeping the retry class of the reply', async () => {
    h.state.sendError = Object.assign(new Error('Error upgrading connection with STARTTLS: 454 4.7.0 TLS not available'), {
      code: 'ETLS', command: 'STARTTLS', response: '454 4.7.0 TLS not available', responseCode: 454,
    });
    const retryable = await client.sendEmail(send());
    expect(retryable).toMatchObject({ success: false, transient: true });
    expect(retryable.error).toContain('did not agree to encrypt');
    expect(retryable.error).toContain('The server replied: "454 4.7.0 TLS not available"');
    h.state.sendError = Object.assign(new Error('Error upgrading connection with STARTTLS: 502 5.5.1 Unrecognized command'), {
      code: 'ETLS', command: 'STARTTLS', response: '502 5.5.1 Unrecognized command', responseCode: 502,
    });
    expect(await client.sendEmail(send())).toMatchObject({ success: false, transient: false });
  });
});

describe('SMTPClient.connect — a required STARTTLS the server will not do (CASA M-5)', () => {
  // Breaks: the user sees "Error upgrading connection with STARTTLS: 502 …" and
  // has no idea that choosing None (on a trusted network) is the way out — or
  // the code/responseCode the send queue classifies on is lost.
  it('says what happened and what to change, keeping nodemailer\'s code', async () => {
    h.state.verifyError = Object.assign(new Error('Error upgrading connection with STARTTLS: 502 5.5.1 Unrecognized command'), {
      code: 'ETLS', command: 'STARTTLS', response: '502 5.5.1 Unrecognized command', responseCode: 502,
    });
    const client = new SMTPClient();
    const error = await client.connect(baseConfig()).catch((e: unknown) => e as Error & Record<string, unknown>);
    expect(error.message).toContain('The outgoing mail server smtp.sarv.com did not agree to encrypt');
    // Changed deliberately (CASA 4.1.2, 1.5.3): no longer suggests None.
    expect(error.message).toContain('choose SSL/TLS in the account settings');
    expect(error).toMatchObject({ code: 'ETLS', responseCode: 502, command: 'STARTTLS', starttlsRefused: true });
    expect(client.isConnected()).toBe(false);
  });

  it('treats an EHLO rejection that HELO cannot repair as the same refusal', async () => {
    h.state.verifyError = Object.assign(new Error('EHLO failed but HELO does not support required STARTTLS. response=500 nope'), {
      code: 'ECONNECTION', command: 'EHLO',
    });
    await expect(new SMTPClient().connect(baseConfig())).rejects.toThrow('did not agree to encrypt');
  });

  // A server policy that rejects EHLO itself reaches us in the same shape.
  // Breaks: the server's real reason is dropped, and the user is left with
  // advice (None) that cannot fix a policy rejection.
  it("keeps the server's own reply in the message", async () => {
    h.state.verifyError = Object.assign(new Error('EHLO failed but HELO does not support required STARTTLS. response=550 HELO/EHLO must not be an address literal'), {
      code: 'ECONNECTION', command: 'EHLO', response: '550 HELO/EHLO must not be\r\n an address literal', responseCode: 550,
    });
    await expect(new SMTPClient().connect(baseConfig())).rejects.toThrow('The server replied: "550 HELO/EHLO must not be an address literal".');
  });

  // A bad certificate after an ACCEPTED STARTTLS is not a refusal: None would
  // not help, so the message must not suggest it.
  it('leaves a TLS handshake failure (no server reply) as it was', async () => {
    h.state.verifyError = Object.assign(new Error('Error initiating TLS - self-signed certificate'), { code: 'ETLS', command: 'STARTTLS' });
    await expect(new SMTPClient().connect(baseConfig())).rejects.toThrow('Error initiating TLS - self-signed certificate');
  });

  // CASA 4.1.2. nodemailer re-codes a socket error as ESOCKET and keeps the TLS
  // code in `originalCode`. Breaks: an untrusted certificate reaches the user as
  // a raw OpenSSL string and main never offers to review the certificate.
  it('turns an untrusted certificate into a CERTIFICATE_UNTRUSTED refusal that says what to do', async () => {
    h.state.verifyError = Object.assign(new Error('self-signed certificate'), { code: 'ESOCKET', originalCode: 'DEPTH_ZERO_SELF_SIGNED_CERT', command: 'CONN' });
    const error = await new SMTPClient().connect(baseConfig({ port: 587 })).catch((e) => e);
    expect(error).toMatchObject({ code: CERTIFICATE_UNTRUSTED, certificateFailure: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    expect(error.message).toBe(certificateUntrustedMessage('outgoing', 'smtp.sarv.com', 587));
    expect(isStarttlsRefusedError(error)).toBe(false);
  });
});

describe('SMTPClient.sendEmail — read receipt + identity', () => {
  // Requesting a read receipt must add Disposition-Notification-To pointing at
  // the sender; without it, no recipient client will ever offer to notify back.
  it('adds Disposition-Notification-To when a read receipt is requested', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig());
    await client.sendEmail(send({ requestReadReceipt: true }));
    const parsed = await parseLastSent();
    // mailparser parses this address-type header into an AddressObject.
    const dnt = parsed.headers.get('disposition-notification-to') as AddressObject | undefined;
    expect(dnt).toBeTruthy();
    expect(addressText(dnt)).toContain('me@sarv.com');
  });

  it('omits the receipt header by default', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig());
    await client.sendEmail(send());
    const parsed = await parseLastSent();
    expect(parsed.headers.get('disposition-notification-to')).toBeUndefined();
  });

  // Sending as an identity/alias changes the visible From, but the SMTP envelope
  // sender MUST stay the authenticated account or the send trips SPF / MAIL FROM
  // checks — the exact footgun this split avoids.
  it('sends as an alias in the header From while keeping the authenticated envelope sender', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig()); // authenticated as me@sarv.com
    await client.sendEmail(send({ from: 'Sales <sales@sarv.com>' }));
    const parsed = await parseLastSent();
    expect(addressText(parsed.from)).toContain('sales@sarv.com'); // header From = alias
    expect(lastSentMail().envelope.from).toBe('me@sarv.com');     // envelope = authenticated
  });
});

// What breaks if this block fails: every message shows a bare address (the
// recipient's mail app then invents a name from it), or the name leaks into the
// envelope and servers refuse the message.
describe('SMTPClient.sendEmail — the name in From', () => {
  const sendAs = async (name: string | null | undefined, over: Partial<SendEmailOptions> = {}, config: Partial<SMTPConfig> = { from: 'me@sarv.com' }) => {
    const client = new SMTPClient();
    await client.connect(baseConfig(config));
    await client.sendEmail(send(over), undefined, name);
    return (await parseLastSent()).from!.value;
  };

  it.each(['Ramesh Choudhary', 'Choudhary, Ramesh', 'Ramesh "RC" Choudhary', 'रमेश चौधरी', 'Zoë 🚀'])('sends %j as the name, and a bare envelope', async (name) => {
    expect(await sendAs(name)).toEqual([{ address: 'me@sarv.com', name }]);
    expect(lastSentMail().envelope.from).toBe('me@sarv.com');
  });

  it('puts it on a chosen alias too, with the account in the envelope', async () => {
    expect(await sendAs('Sales Team', { from: 'sales@sarv.com' })).toEqual([{ address: 'sales@sarv.com', name: 'Sales Team' }]);
    expect(lastSentMail().envelope.from).toBe('me@sarv.com');
  });

  it('replaces a name saved with the sending settings, and leaves that one when there is none', async () => {
    const saved = { from: 'Old Name <me@sarv.com>' };
    expect(await sendAs('New Name', {}, saved)).toEqual([{ address: 'me@sarv.com', name: 'New Name' }]);
    expect(await sendAs(null, {}, saved)).toEqual([{ address: 'me@sarv.com', name: 'Old Name' }]);
    expect(await sendAs(undefined)).toEqual([{ address: 'me@sarv.com', name: '' }]);
  });

  // Breaks: a line break in a name adds a header of its own to every message.
  it('cannot add a header or a second sender', async () => {
    const from = await sendAs('Me\r\nBcc: hidden@example.com\r\nX: <other@example.com>,');
    expect(from.map((sender) => sender.address)).toEqual(['me@sarv.com']);
    const head = (lastSentMail().raw as Buffer).toString('utf-8').split('\r\n\r\n')[0]!;
    expect(head).not.toMatch(/^bcc:/im);
  });

  it('is not part of the read-receipt address', async () => {
    await sendAs('Ramesh', { requestReadReceipt: true });
    expect((lastSentMail().raw as Buffer).toString('utf-8')).toMatch(/^Disposition-Notification-To: me@sarv\.com\r$/m);
  });
});

describe('SMTPClient.sendEmail — outgoing MIME transform', () => {
  const OUTGOING = Buffer.from('From: me@sarv.com\r\nSubject: rewritten\r\n\r\nopaque\r\n');

  // Breaks: an encrypted send would transmit the plaintext, or the Sent copy
  // would differ from what the recipient got.
  it('submits the transformed bytes and returns them as the Sent copy', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig());
    const seen: { raw: string; context: unknown }[] = [];
    const result = await client.sendEmail(
      send({ cc: ['cc@example.com'], bcc: ['hidden@example.com'], from: 'Sales <sales@sarv.com>' }),
      async (raw, context) => {
        seen.push({ raw: raw.toString(), context });
        return OUTGOING;
      },
    );
    expect(result).toMatchObject({ success: true, rawMessage: OUTGOING.toString() });
    expect(lastSentMail().raw).toBe(OUTGOING);
    expect(seen[0].raw).toContain('plain text body');
    // Bcc must reach the transform (an encrypted Bcc needs its key) but never the MIME.
    expect(seen[0].raw).not.toContain('hidden@example.com');
    expect(seen[0].context).toEqual({
      fromHeader: 'Sales <sales@sarv.com>',
      recipients: ['to@example.com', 'cc@example.com', 'hidden@example.com'],
      // Named apart, so an encryption can keep them from the others.
      hiddenRecipients: ['hidden@example.com'],
    });
    expect(lastSentMail().envelope.to).toEqual(['to@example.com', 'cc@example.com', 'hidden@example.com']);
  });

  // Breaks: "recipient has no key" retried forever in the outbox, or a key
  // lookup timeout dead-lettered a message that would have gone through later.
  it('fails the send with the retry class the transform chose, transmitting nothing', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig());
    const permanent = await client.sendEmail(send(), async () => {
      throw new OutgoingMimeError('No key for to@example.com', false);
    });
    // Changed deliberately (CASA 6.2.1): the thrown error rides along as `cause`
    // (in this process only), for the caller to word for the user.
    expect(permanent).toEqual({ success: false, error: 'No key for to@example.com', transient: false, failure: 'OutgoingMimeError', cause: expect.any(OutgoingMimeError) });
    const transient = await client.sendEmail(send(), async () => {
      throw new OutgoingMimeError('Key lookup timed out', true);
    });
    expect(transient).toMatchObject({ success: false, transient: true });
    expect(h.state.sent).toHaveLength(0);
  });
});

describe('smtpClient singleton', () => {
  // The main process wires one shared instance; it must be usable as-is.
  it('is a ready SMTPClient instance that starts disconnected', () => {
    expect(smtpClient).toBeInstanceOf(SMTPClient);
    expect(smtpClient.isConnected()).toBe(false);
  });
});

// Release redaction removes addresses from app.log, but the display name in
// "Jane Doe <jane@x>" survives it and names the people the user writes to. The
// send line logs how many recipients there were, never who.
describe('SMTPClient.sendEmail — what reaches the log', () => {
  const NAME = 'Jane SENTINEL-Payroll';
  let client: InstanceType<typeof SMTPClient>;
  let logs: CapturedLogs;

  beforeEach(async () => {
    client = new SMTPClient();
    await client.connect(baseConfig());
    logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
  });
  afterEach(() => { logs.stop(); });

  const recipients = () => send({
    to: [`${NAME} <jane@example.com>`, 'bob@example.com'],
    cc: [`"${NAME} (HR)" <hr@example.com>`],
    bcc: [`${NAME} Bcc <b@example.com>`],
  });

  // Breaks: "Sending email to: Jane … <jane@…>" writes the recipients' names.
  it('logs recipient counts, not names, on a successful send', async () => {
    const result = await client.sendEmail(recipients());

    expect(result.success).toBe(true);
    expect(logs.containing(NAME)).toEqual([]);
    expect(logs.containing('Sending email: to=2 cc=1 bcc=1 recipient(s)')).toHaveLength(1);
  });

  // Breaks: the line for every mail sent names the user's mail domain, which is
  // in both Message-IDs (ours and the transport's).
  it('names a sent message without the domain', async () => {
    const result = await client.sendEmail({ ...recipients(), from: 'me@sentinel-domain.example' });
    expect(result.messageId).toContain('@');
    const sent = logs.containing('Email sent, messageId:');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(result.messageId!.slice(1).split('@')[0]);
    expect(sent[0]).not.toMatch(/@|sentinel/);
  });

  // Breaks: a refused sign-in writes the server's reply, which quotes the
  // address, and a stack trace.
  it('logs a failed connect by class and code, not the reply', async () => {
    h.state.verifyError = Object.assign(new Error('Invalid login: 535 5.7.8 sentinel-me@example.org not accepted'), {
      code: 'EAUTH', responseCode: 535, response: '535 5.7.8 sentinel-me@example.org',
    });
    await expect(new SMTPClient().connect(baseConfig())).rejects.toThrow(/Invalid login/); // the caller still gets the reason
    const failed = logs.containing('Connection failed:');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain('EAUTH');
    expect(logs.containing('sentinel-me')).toEqual([]);
    expect(logs.containing('    at ')).toEqual([]);
  });

  // Breaks: a failed (transient) send writes the names on its way to the outbox
  // retry; the retry must be as quiet as the first try.
  it('logs no names on a transient failure or its retry', async () => {
    h.state.sendError = Object.assign(new Error('451 Try again later'), { responseCode: 451 });
    const failed = await client.sendEmail(recipients());
    h.state.sendError = null;
    const retried = await client.sendEmail(recipients());

    expect(failed).toMatchObject({ success: false, transient: true });
    expect(retried.success).toBe(true);
    expect(logs.containing(NAME)).toEqual([]);
    expect(logs.containing('Sending email: to=2 cc=1 bcc=1 recipient(s)')).toHaveLength(2);
  });

  const ADDRESS = 'sentinel-rcpt@example.org';

  // Breaks: "Failed to send email: OutgoingMimeError: No encryption key for
  // <recipients>" — our own refusal lists the recipients that have no key,
  // and the failure line logged the whole error. The user still gets the
  // text (in `error`); the log gets its kind.
  it('logs the kind of a PGP refusal, not the recipients it names', async () => {
    const result = await client.sendEmail(recipients(), async () => {
      throw new OutgoingMimeError(`No encryption key for ${ADDRESS}, ${NAME} — import their key or send unencrypted`, false);
    });

    expect(result).toMatchObject({ success: false, transient: false, failure: 'OutgoingMimeError' });
    expect(result.error).toContain(ADDRESS);
    expect(logs.containing(ADDRESS)).toEqual([]);
    expect(logs.containing(NAME)).toEqual([]);
    expect(logs.containing('Failed to send email (OutgoingMimeError, reply code none, transient=false)')).toHaveLength(1);
  });

  // Breaks: a send refused for a key locked this session reaches the outbox as
  // an anonymous OutgoingMimeError, so nothing downstream (log, outbox row) can
  // tell the one cause the user can act on — unlock, then retry.
  it('carries a transform refusal\'s code as the failure kind', async () => {
    const result = await client.sendEmail(recipients(), async () => {
      throw new OutgoingMimeError('Unlock your key in Settings → Encryption, then retry.', false, 'locked');
    });
    expect(result).toMatchObject({ success: false, transient: false, failure: 'locked', error: 'Unlock your key in Settings → Encryption, then retry.' });
  });

  // Breaks: a server's 5xx recipient rejection (nodemailer's message and its
  // `response` quote the reply, which names the recipient) is logged whole.
  it('logs the code of a server rejection, not the reply that names the recipient', async () => {
    h.state.sendError = Object.assign(new Error(`Can't send mail - all recipients were rejected: 550 5.1.1 <${ADDRESS}>: Recipient address rejected`), {
      code: 'EENVELOPE', responseCode: 550, response: `550 5.1.1 <${ADDRESS}>: Recipient address rejected`, rejected: [ADDRESS],
    });
    const result = await client.sendEmail(recipients());
    h.state.sendError = null;

    expect(result).toMatchObject({ success: false, transient: false, failure: 'EENVELOPE' });
    expect(logs.containing(ADDRESS)).toEqual([]);
    expect(logs.containing('Failed to send email (EENVELOPE, reply code 550, transient=false)')).toHaveLength(1);
  });

  // Breaks: the send queue and the agent's auto-send can only log `error` (the
  // recipients' text) because the result carries no kind for the cases that
  // fail before the wire.
  it('gives every failure before the wire a fixed kind', async () => {
    expect(await client.sendEmail(send({ to: [] }))).toMatchObject({ failure: 'no-recipients' });
    expect(await client.sendEmail(send({ to: [`${NAME} <not-an-address>`] }))).toMatchObject({ failure: 'invalid-recipient', transient: false });
    expect(await new SMTPClient().sendEmail(recipients())).toMatchObject({ failure: 'not-connected', transient: true });
    // The part refusal's line names the field, never the value it held.
    expect(await client.sendEmail({ ...recipients(), htmlBody: { path: `/home/${NAME}/secret` } as any })).toMatchObject({ failure: 'unsendable-part', transient: false });
    expect(logs.containing('Refused a send: its htmlBody is not text')).toHaveLength(1);
    expect(logs.containing(NAME)).toEqual([]);
  });
});

describe('SMTPClient.sendEmail — recipients the server refuses while it takes the message', () => {
  const connected = async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig());
    return client;
  };

  // Breaks (W1): THE regression. The message is shown as sent, one of the three
  // people never got it, and nothing anywhere says so.
  it('names them with the success', async () => {
    h.state.rejected = ['gone@example.com', { address: 'also-gone@example.com' }, 'someone-else@example.com'];
    const result = await (await connected()).sendEmail(send({ cc: ['gone@example.com'], bcc: ['also-gone@example.com'] }));
    expect(result).toMatchObject({ success: true, refused: ['gone@example.com', 'also-gone@example.com'] });
  });

  // Breaks: a refused address typed as "Bounce@Example.ORG" is dropped without
  // a word, because nodemailer names it back with its domain in lower case; or
  // one that stands in To and Cc is named twice, and gets the Retry twice.
  it('names them as they were written, once each, whatever the case of the domain', async () => {
    h.state.rejected = ['Bounce@example.org'];
    const result = await (await connected()).sendEmail(send({ to: ['good@example.org', 'Bounce@Example.ORG'], cc: ['Bounce@example.org'] }));
    expect(result).toMatchObject({ success: true, refused: ['Bounce@Example.ORG'] });
  });

  // Breaks: every ordinary message looks refused by somebody.
  it.each([[undefined], [[]]])('names nobody when the server answered %j', async (rejected) => {
    h.state.rejected = rejected;
    expect(await (await connected()).sendEmail(send())).not.toHaveProperty('refused');
  });

  // Breaks: Retry of the copy for these people is refused again, and the Outbox
  // no longer says that everyone else has the message.
  it('names them as well when the server takes nobody', async () => {
    h.state.sendError = Object.assign(new Error('all recipients were rejected'), { code: 'EENVELOPE', responseCode: 550, rejected: ['gone@example.com'] });
    expect(await (await connected()).sendEmail(send({ to: ['gone@example.com'] }))).toMatchObject({ success: false, transient: false, refused: ['gone@example.com'] });
    // The sender was refused, or the line is gone: that says nothing about a recipient.
    for (const rejected of [undefined, []]) {
      h.state.sendError = Object.assign(new Error('Mail command failed'), { code: 'EENVELOPE', responseCode: 550, ...(rejected ? { rejected } : {}) });
      expect(await (await connected()).sendEmail(send())).not.toHaveProperty('refused');
    }
    h.state.sendError = null;
  });

  // Breaks: Retry sends the message a second time to the people who have it; or
  // the late copy is another message to them, or shows them who was in Bcc.
  it('sends the kept copy to them only, as the same message', async () => {
    const dateMs = Date.parse('2026-12-24T08:00:00Z');
    const result = await (await connected()).sendEmail(send({
      cc: ['gone@example.com'], bcc: ['also-gone@example.com'],
      queued: { messageId: '<first@sarv.com>', at: 1, dateMs, onlyTo: ['gone@example.com', 'also-gone@example.com', 'not-on-it@example.com'] },
    }));
    expect(lastSentMail().envelope.to).toEqual(['gone@example.com', 'also-gone@example.com']);
    const mime = await parseLastSent();
    expect(mime).toMatchObject({ messageId: '<first@sarv.com>', date: new Date(dateMs) });
    expect(addressText(mime.to)).toBe('to@example.com');
    expect(lastSentMail().raw.toString()).not.toContain('also-gone');
    expect(result.messageId).toBe('<first@sarv.com>');
  });
});

describe('SMTPClient.sendEmail — the name of a message', () => {
  // Breaks (W8): a message that went out just before a crash arrives a second
  // time as another message, and no mail app can tell they are one.
  it('is the one the Outbox gave it, for every attempt', async () => {
    const client = new SMTPClient();
    await client.connect(baseConfig());
    const queued = { messageId: '<named@sarv.com>', at: 1 };
    await client.sendEmail(send({ queued }));
    await client.sendEmail(send({ queued }));
    const ids = await Promise.all(h.state.sent.map(async (mail) => (await simpleParser(mail.raw)).messageId));
    expect(ids).toEqual(['<named@sarv.com>', '<named@sarv.com>']);
  });
});
