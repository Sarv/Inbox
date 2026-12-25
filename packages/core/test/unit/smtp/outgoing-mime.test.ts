import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';

import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { NO_EXTERNAL_CONTENT, composeMime, outgoingPartProblem, withPicturesAsParts } from '../../../src/smtp/outgoing-mime';

// What breaks if this file fails: a message part that NAMES a file or a URL is
// read or fetched by nodemailer, and what it gets back is mailed to whoever
// the message is addressed to, or appended to the server's Drafts folder. The
// parts come from the window over IPC, so a compromised window could have
// mailed out any file the user can read (CASA 3.1.4). These tests run the
// INSTALLED nodemailer for real — no stub — against a file and a local web
// server that count whether they were touched.

const SECRET = 'SENTINEL-FILE-7f3a91c2';
const REMOTE = 'SENTINEL-URL-5be04d18';

let dir: string;
let secretFile: string;
let server: Server;
let url: string;
let hits = 0;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'outgoing-mime-'));
  secretFile = join(dir, 'secret.txt');
  writeFileSync(secretFile, SECRET);
  server = createServer((_req, res) => { hits += 1; res.end(REMOTE); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x.txt`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => { hits = 0; });

/** Build with MailComposer exactly as given — no switches — for the control cases. */
const composeUnguarded = (mail: Record<string, unknown>): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    new MailComposer(mail as any).compile().build((error: Error | null, message: Buffer) => (error ? reject(error) : resolve(message)));
  });

const base = { from: 'me@example.com', to: 'you@example.com', subject: 'hi' };

describe('the threat, with the installed nodemailer and no switches', () => {
  // Control: proves the cases below would SEE a read or a fetch. If nodemailer
  // ever stops loading `{ path }` / `{ href }`, these fail and say so, rather
  // than the guards below passing for the wrong reason.
  it('reads a `{ path }` html body from disk', async () => {
    const mime = await composeUnguarded({ ...base, html: { path: secretFile } });
    expect(mime.toString('utf-8')).toContain(SECRET);
  });

  it('fetches an `{ href }` attachment', async () => {
    const mime = await composeUnguarded({ ...base, text: 'x', attachments: [{ filename: 'a.txt', href: url }] });
    expect(hits).toBe(1);
    expect(mime.toString('utf-8')).toContain(Buffer.from(REMOTE).toString('base64'));
  });
});

describe('composeMime — never a file or a URL for any part', () => {
  const file = () => ({ path: secretFile });
  const remote = () => ({ href: url });

  // Breaks: one of nodemailer's content slots is resolved without the
  // switches and the file or URL is mailed. Every slot MailComposer reads
  // content from, for both forms.
  const cases: Array<[string, () => Record<string, unknown>, 'EFILEACCESS' | 'EURLACCESS']> = [
    ['html { path }', () => ({ html: file() }), 'EFILEACCESS'],
    ['html { href }', () => ({ html: remote() }), 'EURLACCESS'],
    ['text { path }', () => ({ text: file() }), 'EFILEACCESS'],
    ['text { href }', () => ({ text: remote() }), 'EURLACCESS'],
    ['amp { path }', () => ({ text: 'x', amp: file() }), 'EFILEACCESS'],
    ['watchHtml { href }', () => ({ text: 'x', watchHtml: remote() }), 'EURLACCESS'],
    ['alternatives [{ path }]', () => ({ text: 'x', alternatives: [{ contentType: 'text/x-a', ...file() }] }), 'EFILEACCESS'],
    ['alternatives [{ href }]', () => ({ text: 'x', alternatives: [{ contentType: 'text/x-a', ...remote() }] }), 'EURLACCESS'],
    ['icalEvent { path }', () => ({ text: 'x', icalEvent: file() }), 'EFILEACCESS'],
    ['icalEvent { href }', () => ({ text: 'x', icalEvent: remote() }), 'EURLACCESS'],
    ['raw { path }', () => ({ raw: file() }), 'EFILEACCESS'],
    ['raw { href }', () => ({ raw: remote() }), 'EURLACCESS'],
    ['attachments [{ path }]', () => ({ text: 'x', attachments: [{ filename: 'a.txt', ...file() }] }), 'EFILEACCESS'],
    ['attachments [{ href }]', () => ({ text: 'x', attachments: [{ filename: 'a.txt', ...remote() }] }), 'EURLACCESS'],
    ['attachments [{ path: http URL }]', () => ({ text: 'x', attachments: [{ filename: 'a.txt', path: url }] }), 'EURLACCESS'],
    ['attachments [{ content: { path } }]', () => ({ text: 'x', attachments: [{ filename: 'a.txt', content: file() }] }), 'EFILEACCESS'],
    ['attachments [{ content: { href } }]', () => ({ text: 'x', attachments: [{ filename: 'a.txt', content: remote() }] }), 'EURLACCESS'],
    ['attachments [{ raw: { path } }]', () => ({ text: 'x', attachments: [{ raw: file() }] }), 'EFILEACCESS'],
    ['an inline cid attachment { path }', () => ({ html: '<img src="cid:logo">', attachments: [{ filename: 'l.png', cid: 'logo', ...file() }] }), 'EFILEACCESS'],
  ];

  it.each(cases)('refuses %s and touches nothing', async (_label, parts, code) => {
    await expect(composeMime({ ...base, ...parts() } as any)).rejects.toMatchObject({ code });
    expect(hits).toBe(0);
  });

  // Breaks: a caller's own `disableFileAccess: false` switches the guard back
  // off — the switches must win over whatever options they are given.
  it('cannot be switched off by the options it is given', async () => {
    await expect(composeMime({ ...base, html: file(), disableFileAccess: false, disableUrlAccess: false } as any))
      .rejects.toMatchObject({ code: 'EFILEACCESS' });
  });

  // Breaks: the guard also blocks ordinary mail. Text, html with an inline
  // image (a `cid:` reference with its image part, and a pasted `data:` URI),
  // a base64 attachment and a text calendar part all still build, unchanged.
  it('still builds a message of plain parts: html with inline images, files, a calendar part', async () => {
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const mime = await composeMime({
      ...base,
      text: 'plain',
      html: `<p>hi</p><img src="cid:logo@x"><img src="data:image/png;base64,${png.toString('base64')}">`,
      attachments: [
        { filename: 'logo.png', cid: 'logo@x', content: png },
        { filename: 'report.pdf', content: Buffer.from('%PDF-1.7').toString('base64'), encoding: 'base64', contentType: 'application/pdf' },
        { filename: 'reply.ics', content: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', contentType: 'text/calendar; charset=utf-8; method=REPLY', encoding: 'utf-8' },
      ],
    });
    const parsed = await simpleParser(mime);
    expect(parsed.text?.trim()).toBe('plain');
    expect(parsed.html).toContain('data:image/png;base64,');
    const byName = new Map(parsed.attachments.map((a) => [a.filename, a]));
    expect(byName.get('logo.png')?.cid).toBe('logo@x');
    expect(byName.get('logo.png')?.content.equals(png)).toBe(true);
    expect(byName.get('report.pdf')?.content.toString()).toBe('%PDF-1.7');
    expect(byName.get('reply.ics')?.content.toString()).toContain('BEGIN:VCALENDAR');
  });

  // Breaks: a part that is plain text but LOOKS like a path or URL is
  // treated as one. Only an object asks nodemailer to load; a string is text.
  it('keeps a body that merely spells a path or a URL as the text it is', async () => {
    const parsed = await simpleParser(await composeMime({ ...base, text: secretFile, html: `<a href="${url}">${url}</a>` }));
    expect(parsed.text?.trim()).toBe(secretFile);
    expect(hits).toBe(0);
    expect(parsed.html).not.toContain(SECRET);
  });
});

describe('composeMime — who sees the Bcc people', () => {
  const withBcc = { ...base, text: 'hi', bcc: 'secret@example.com' };

  // Breaks (compose-5): everyone who gets the message reads who else got it
  // unseen — whatever the options ask for.
  it('never writes them into a message that is sent', async () => {
    for (const options of [withBcc, { ...withBcc, keepBcc: true }]) {
      const mime = (await composeMime(options)).toString('utf-8');
      expect(mime).toContain('To: you@example.com');
      // The header and the address, not the letters "bcc": a random Message-ID can hold those.
      expect(mime).not.toMatch(/^(resent-)?bcc[ \t]*:/im);
      expect(mime.toLowerCase()).not.toContain('secret@example.com');
    }
  });

  // Breaks: a draft opened on another computer has silently lost them, and they
  // never get the mail.
  it('keeps them in the user\'s own draft copy', async () => {
    const parsed = await simpleParser(await composeMime(withBcc, 'draft'));
    expect(parsed.bcc).toMatchObject({ text: 'secret@example.com' });
  });
});

describe('NO_EXTERNAL_CONTENT on a transport', () => {
  // Breaks: the transport-level switches do not reach the messages nodemailer
  // builds from sendMail options (it forces them onto every message's data),
  // so a send handed `raw: { path }` or a `{ path }` body would be read.
  it('refuses a file or a URL in anything sendMail is given', async () => {
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, ...NO_EXTERNAL_CONTENT });
    await expect(transport.sendMail({ ...base, raw: { path: secretFile } } as any)).rejects.toMatchObject({ code: 'EFILEACCESS' });
    await expect(transport.sendMail({ ...base, html: { path: secretFile } })).rejects.toMatchObject({ code: 'EFILEACCESS' });
    await expect(transport.sendMail({ ...base, text: 'x', attachments: [{ filename: 'a.txt', href: url }] }))
      .rejects.toMatchObject({ code: 'EURLACCESS' });
    expect(hits).toBe(0);
    // Prebuilt bytes, the only thing the app hands a transport, still go.
    const sent = await transport.sendMail({ envelope: { from: 'me@example.com', to: ['you@example.com'] }, raw: Buffer.from('Subject: ok\r\n\r\nbody\r\n') });
    expect((sent.message as Buffer).toString()).toContain('Subject: ok');
  });

  // Control for the case above: the same transport without the switches reads the file.
  it('without the switches, the same transport reads the file', async () => {
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
    const sent = await transport.sendMail({ ...base, html: { path: secretFile } });
    expect((sent.message as Buffer).toString()).toContain(SECRET);
  });
});

describe('outgoingPartProblem', () => {
  const file = { filename: 'a.pdf', content: 'JVBERi0=', contentType: 'application/pdf', encoding: 'base64' };

  // Breaks: a legitimate send from the composer is refused. What the window
  // really sends: text, html, base64 files with the composer's own extra
  // fields (size, type), a calendar reply's utf-8 text part.
  it('passes what the composer and the app send', () => {
    expect(outgoingPartProblem({ body: 'b', htmlBody: '<p>b</p>', attachments: [{ ...file, size: 6, type: 'attachment' }] })).toBeNull();
    expect(outgoingPartProblem({ body: 'b' })).toBeNull();
    expect(outgoingPartProblem({ body: '', htmlBody: undefined, attachments: [] })).toBeNull();
    expect(outgoingPartProblem({ body: null, htmlBody: null, attachments: null })).toBeNull();
    expect(outgoingPartProblem({ body: 'x', attachments: [{ filename: 'reply.ics', content: 'BEGIN:VCALENDAR', encoding: 'utf-8' }] })).toBeNull();
    // An unset optional field (`path?: string` on the composer's file type) is not a request.
    expect(outgoingPartProblem({ attachments: [{ ...file, path: undefined, href: null }] })).toBeNull();
  });

  // Breaks: THE regression — a body or a file that names a path or a URL
  // reaches the builder. The answer names the field, never its value.
  it.each([
    [{ htmlBody: { path: '/etc/hosts' } }, 'htmlBody'],
    [{ body: { href: 'http://example.com/' } }, 'body'],
    [{ body: 42 }, 'body'],
    [{ attachments: [file, { ...file, path: '/etc/hosts' }] }, 'attachments[1].path'],
    [{ attachments: [{ ...file, href: 'http://example.com/' }] }, 'attachments[0].href'],
    [{ attachments: [{ raw: 'Content-Type: text/plain\r\n\r\nx' }] }, 'attachments[0].raw'],
    [{ attachments: [{ filename: 'a', content: { path: '/etc/hosts' } }] }, 'attachments[0].content'],
    [{ attachments: [{ filename: 'a', content: { pipe: 'stream' } }] }, 'attachments[0].content'],
    [{ attachments: [{ filename: { path: '/etc/hosts' }, content: 'x' }] }, 'attachments[0].filename'],
    [{ attachments: [{ filename: 'a', content: 'x', contentType: ['text/plain'] }] }, 'attachments[0].contentType'],
    [{ attachments: [{ filename: 'a', content: 'x', encoding: 7 }] }, 'attachments[0].encoding'],
    [{ attachments: [null] }, 'attachments[0]'],
    [{ attachments: ['/etc/hosts'] }, 'attachments[0]'],
    [{ attachments: [[file]] }, 'attachments[0]'],
    [{ attachments: { path: '/etc/hosts' } }, 'attachments'],
  ])('refuses %j at %s', (parts, field) => {
    expect(outgoingPartProblem(parts as any)).toBe(field);
  });

  // Breaks: a malformed request (no message object at all) throws inside a
  // handler instead of being refused.
  it('refuses a message that is not an object', () => {
    expect(outgoingPartProblem(undefined)).toBe('message');
    expect(outgoingPartProblem(null)).toBe('message');
    expect(outgoingPartProblem('body' as any)).toBe('message');
  });

  // Breaks: the window can send raw bytes (they are not the base64 string the
  // app uses, and turn into an object in the outbox), or a main-process
  // caller's Buffer attachment is refused.
  it('takes bytes only from a main-process caller', () => {
    const bytes = { attachments: [{ filename: 'a', content: Buffer.from('x') }] };
    const view = { attachments: [{ filename: 'a', content: new Uint8Array([1]) }] };
    expect(outgoingPartProblem(bytes)).toBe('attachments[0].content');
    expect(outgoingPartProblem(view)).toBe('attachments[0].content');
    expect(outgoingPartProblem(bytes, { bytes: true })).toBeNull();
    expect(outgoingPartProblem(view, { bytes: true })).toBeNull();
    expect(outgoingPartProblem({ attachments: [{ filename: 'a', content: { path: '/etc/hosts' } }] }, { bytes: true })).toBe('attachments[0].content');
  });
});

describe('withPicturesAsParts', () => {
  const PIXEL = 'iVBORw0KGgo=';
  const png = `data:image/png;base64,${PIXEL}`;

  // Breaks (W10): THE regression. The logo of a signature and every pasted or
  // forwarded picture is an empty box in Gmail and Outlook.
  it('moves every picture of the HTML into a part it names, each one once', () => {
    const { html, pictures } = withPicturesAsParts(`<p>Hi</p><img class="logo" src="${png}"><IMG alt='x' SRC='${png}'><img src="data:image/jpeg;base64,/9j/"/>`, 'mine.example');
    expect(pictures).toMatchObject([
      { filename: 'picture1.png', contentType: 'image/png', contentDisposition: 'inline', content: Buffer.from(PIXEL, 'base64') },
      { filename: 'picture2.jpg', contentType: 'image/jpeg' },
    ]);
    expect(html).toBe(`<p>Hi</p><img class="logo" src="cid:${pictures[0]!.cid}"><IMG alt='x' SRC='cid:${pictures[0]!.cid}'><img src="cid:${pictures[1]!.cid}"/>`);
    expect(pictures[0]!.cid).toMatch(/^picture1\.[a-z0-9]+@mine\.example$/);
    // Two messages never share an id: a reply quoting both would show one twice.
    expect(withPicturesAsParts(`<img src="${png}">`, 'mine.example').pictures[0]!.cid).not.toBe(pictures[0]!.cid);
  });

  it('reads a picture written as text', () => {
    const { pictures } = withPicturesAsParts('<img src="data:image/svg+xml,%3Csvg%2F%3E">', 'x');
    expect(pictures).toMatchObject([{ filename: 'picture1.svg', contentType: 'image/svg+xml', content: Buffer.from('<svg/>') }]);
  });

  // Breaks: text the user wrote about such pictures is replaced, or a message
  // with something unreadable in it cannot be sent.
  it.each([
    ['text that only looks like one', `<p>src="${png}"</p>`],
    ['another attribute', `<img data-src="${png}">`],
    ['a style', `<div style="background:url('${png}')">x</div>`],
    ['no comma', '<img src="data:image/png;base64">'],
    ['nothing in it', '<img src="data:image/png;base64,">'],
    ['broken escapes', '<img src="data:image/svg+xml,%E0%A4%A">'],
    ['no closing quote', `<img src="${png}`],
    ['no picture at all', '<p>Hi</p>'],
    ['', ''],
  ])('leaves %s as it is', (_what, html) => {
    expect(withPicturesAsParts(html, 'x')).toEqual({ html, pictures: [] });
  });

  // Breaks: a hostile quoted message freezes the send. Counted, not timed: every
  // character is copied once.
  it('stays in step with the size of the HTML', () => {
    const many = `<img src="${png}">`.repeat(20_000);
    const { html, pictures } = withPicturesAsParts(many, 'x');
    expect(pictures).toHaveLength(1);
    expect(html).toHaveLength(20_000 * `<img src="cid:${pictures[0]!.cid}">`.length);
  });
});
