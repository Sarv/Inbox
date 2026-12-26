import { describe, expect, it } from 'vitest';

import { readSourceFiles } from '../../../src/imap/source-files';

/**
 * The files scanned before a message is saved whole. What breaks for the user if
 * this goes red: a program travels to their disk inside an .eml without a scan,
 * or an ordinary message can no longer be saved.
 */
const mail = (...lines: string[]): Buffer => Buffer.from(lines.join('\r\n'), 'latin1');
const mixed = (...parts: string[][]): Buffer =>
  mail('Subject: x', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=B', '', ...parts.flatMap((lines) => ['--B', ...lines]), '--B--', '');
const base64 = (text: string): string => Buffer.from(text, 'latin1').toString('base64');
const WORDS = ['Content-Type: text/plain', '', 'Hello'];

const list = async (source: Buffer) => (await readSourceFiles(source)).files.map((file) => [file.name, file.content.toString('latin1')]);

describe('readSourceFiles', () => {
  it('finds every file, however it is marked, and never the words of the message', async () => {
    const source = mixed(
      ['Content-Type: multipart/related; boundary=R', '',
        '--R', 'Content-Type: multipart/alternative; boundary=A', '',
        '--A', ...WORDS, '--A', 'Content-Type: text/html', '', '<img src="cid:logo">', '--A--',
        '--R', 'Content-Type: image/png; name="logo.png"', 'Content-Disposition: inline', 'Content-ID: <logo>', 'Content-Transfer-Encoding: base64', '', base64('PNG'),
        '--R', 'Content-Type: image/gif', 'Content-ID: <dot>', '', 'GIF', '--R--'],
      ['Content-Type: text/plain; name="update.vbs"', '', 'MsgBox 1'],
      ['Content-Type: text/html', 'Content-Disposition: inline; filename="login.html"', 'Content-Transfer-Encoding: quoted-printable', '', '<form a=3D1>'],
      ['Content-Type: text/plain', 'Content-Disposition: attachment', '', 'marked'],
      ['Content-Type: text/csv; charset=windows-1252; name="items.csv"', 'Content-Transfer-Encoding: base64', '', base64('caf\xe9')],
      ['Content-Type: application/pdf; name="same.pdf"', '', 'one'],
      ['Content-Type: application/pdf; name="same.pdf"', '', 'two'],
      ['Content-Type: message/rfc822; name="fw.eml"', 'Content-Disposition: attachment; filename="fw.eml"', '', 'Subject: in', '', 'body'],
    );
    expect(await list(source)).toEqual([
      ['logo.png', 'PNG'], ['Attachment 1.3.gif', 'GIF'], ['update.vbs', 'MsgBox 1'], ['login.html', '<form a=1>'], ['Attachment 4.txt', 'marked'],
      ['items.csv', 'caf\xe9'], ['same.pdf', 'one'], ['same.pdf', 'two'], ['fw.eml', 'Subject: in\r\n\r\nbody'],
    ]);
    expect(await readSourceFiles(source)).toMatchObject({ unreadable: false, encrypted: false });
  });

  it('looks inside a message that is shown inline', async () => {
    const inner = ['Content-Type: message/rfc822', 'Content-Disposition: inline', '',
      'Content-Type: multipart/mixed; boundary=I', '', '--I', ...WORDS, '--I', 'Content-Type: application/pdf; name="deep.pdf"', '', 'deep', '--I--'];
    expect(await list(mixed(WORDS, inner))).toEqual([['deep.pdf', 'deep']]);
  });

  it.each([
    ['plain text', mail('Subject: Hi', '', 'Hello')],
    ['a type without a subtype', mail('Content-Type: text', '', 'Hello')],
    ['words in an encoding nobody knows', mail('Content-Type: text/plain', 'Content-Transfer-Encoding: x-odd', '', 'Hello')],
    ['an empty file', mixed(WORDS, ['Content-Type: application/pdf; name="empty.pdf"', 'Content-Transfer-Encoding: base64', '', '', '', ''])],
    ['an invitation and a receipt', mixed(WORDS, ['Content-Type: text/calendar', '', 'BEGIN:VCALENDAR'], ['Content-Type: message/delivery-status', '', 'Action: failed'])],
    ['a multipart with nothing in it', mail('Content-Type: multipart/mixed; boundary=B', '', '', '')],
  ])('finds no file in %s', async (_what, source) => {
    expect(await readSourceFiles(source)).toEqual({ files: [], unreadable: false, encrypted: false });
  });

  // Breaks: a file is scanned as one thing here and opened as another elsewhere.
  it.each([
    ['an encoding nobody knows', mixed(WORDS, ['Content-Type: application/pdf; name="a.pdf"', 'Content-Transfer-Encoding: x-uuencode', '', 'begin 644 a'])],
    ['base64 that stops half way', mixed(WORDS, ['Content-Type: text/html; name="a.html"', 'Content-Transfer-Encoding: base64', '', '<p><span style="color:red">hello there</span></p>'])],
    ['base64 that says nothing', mixed(WORDS, ['Content-Type: application/pdf; name="a.pdf"', 'Content-Transfer-Encoding: base64', '', '!!!!'])],
    ['a multipart without its boundary', mail('Content-Type: multipart/mixed', '', '--B', 'Content-Type: application/pdf; name="a.pdf"', '', 'x', '--B--')],
    ['such a multipart inside another', mixed(WORDS, ['Content-Type: multipart/mixed; boundary=X', '', '--Y', 'Content-Type: application/pdf', '', 'x'])],
  ])('does not vouch for a message with %s', async (_what, source) => {
    expect((await readSourceFiles(source)).unreadable).toBe(true);
  });

  // Breaks: ciphertext gets a clean verdict that says nothing about what is in it.
  it('says that a message is encrypted', async () => {
    const source = mail('Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary=B', '',
      '--B', 'Content-Type: application/pgp-encrypted', '', 'Version: 1', '--B', 'Content-Type: application/octet-stream; name="encrypted.asc"', '', '-----BEGIN PGP MESSAGE-----', '--B--');
    expect(await readSourceFiles(source)).toMatchObject({ encrypted: true });
  });

  // Breaks: a message built to exhaust the reader counts as one without files.
  it('rejects what cannot be read at all', async () => {
    await expect(readSourceFiles('text' as unknown as Buffer)).rejects.toThrow(TypeError);
    await expect(readSourceFiles(mixed(...Array.from({ length: 1_100 }, () => WORDS)))).rejects.toThrow();
  });
});
