import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { FileTypeParser } from 'file-type';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as sample from '../../../src/test-support/file-signatures';
import {
  TEXT_SNIFF_BYTES,
  checkAttachmentContent,
  checkOutgoingAttachment,
  checkAttachmentFileContent,
  hasAttachmentContentRule,
  looksLikeText,
} from '../../../src/utils/attachment-content';
import { allowlistedAttachmentExtensions } from '../../../src/utils/attachment-kind';

// CASA 5.2.1: before a received attachment is previewed in the app or opened
// with the system's default app, its bytes must be the type its name claims.
// If these break, a program, an HTML page or a script named like a document is
// handed to the viewer or to the OS again — or a legitimate file of a listed
// type stops opening.

const posixOnly = process.platform === 'win32' ? it.skip : it;

async function verdict(name: string, content: Uint8Array) {
  return checkAttachmentContent(name, content);
}

describe('checkAttachmentContent: every allow-listed type has a content rule', () => {
  // Regression: an extension added to an allow-list without a rule here would
  // be checked against nothing — this list fails closed, so it would simply
  // never open, but the test names which rule is missing.
  it('has a rule for every extension on either allow-list', () => {
    const missing = allowlistedAttachmentExtensions().filter((ext) => !hasAttachmentContentRule(`file.${ext}`));
    expect(missing).toEqual([]);
  });

  // Regression: a name with no rule must never be judged a match (fail closed).
  it('refuses a name with no rule, whatever the bytes', async () => {
    expect(await verdict('setup.exe', sample.windowsExecutable())).toEqual({ matches: false, expected: 'none', detected: 'exe' });
    expect(await verdict('README', sample.bytes('hello'))).toMatchObject({ matches: false, expected: 'none' });
    expect(hasAttachmentContentRule('archive.zip')).toBe(false);
  });
});

describe('checkAttachmentContent: matching files still open', () => {
  // Regression: each family's real header must keep matching, or every file of
  // that type silently becomes download-only.
  const cases: Array<[string, () => Buffer]> = [
    ['report.pdf', sample.pdf],
    ['letter.rtf', sample.rtf],
    ['old.doc', sample.cfb],
    ['old.xls', sample.cfb],
    ['old.ppt', sample.cfb],
    ['q3.docx', () => sample.ooxml('docx')],
    ['q3.xlsx', () => sample.ooxml('xlsx')],
    ['q3.pptx', () => sample.ooxml('pptx')],
    ['notes.odt', () => sample.mimetypePackage('application/vnd.oasis.opendocument.text')],
    ['sheet.ods', () => sample.mimetypePackage('application/vnd.oasis.opendocument.spreadsheet')],
    ['deck.odp', () => sample.mimetypePackage('application/vnd.oasis.opendocument.presentation')],
    ['book.epub', () => sample.mimetypePackage('application/epub+zip')],
    ['doc.pages', () => sample.iwork('pages')],
    ['sheet.numbers', () => sample.iwork('numbers')],
    ['deck.key', () => sample.iwork('key')],
    ['photo.jpg', sample.jpeg],
    ['photo.JPEG', sample.jpeg],
    ['logo.png', sample.png],
    ['anim.gif', sample.gif],
    ['pic.webp', sample.webp],
    ['pic.bmp', sample.bmp],
    ['scan.tif', sample.tiff],
    ['scan.tiff', sample.tiff],
    ['favicon.ico', sample.ico],
    ['iphone.heic', () => sample.isoMedia('heic')],
    ['iphone.heif', () => sample.isoMedia('mif1')],
    ['pic.avif', () => sample.isoMedia('avif')],
    ['song.mp3', sample.mp3],
    ['tagged.mp3', () => sample.mp3({ id3: true })],
    ['clip.aac', sample.aac],
    ['take.wav', sample.wav],
    ['take.flac', sample.flac],
    ['take.ogg', sample.ogg],
    ['movie.mp4', () => sample.isoMedia('mp42')],
    ['movie.m4v', () => sample.isoMedia('M4V')],
    ['voice.m4a', () => sample.isoMedia('M4A')],
    ['camera.mov', () => sample.isoMedia('qt')],
    ['clip.webm', () => sample.ebml('webm')],
    ['clip.mkv', () => sample.ebml('matroska')],
    ['old.avi', sample.avi],
    ['logo.svg', () => sample.svg('<?xml version="1.0" encoding="UTF-8"?>\n<!-- Generator: an editor -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n')],
  ];
  it.each(cases)('%s matches its own header', async (name, make) => {
    expect((await verdict(name, make())).matches).toBe(true);
  });

  // Regression: real files the strict table must not refuse.
  it('accepts the same-container variants real mail carries', async () => {
    // A phone's .m4a with the generic mp42 brand is still an MP4 file.
    expect((await verdict('voice.m4a', sample.isoMedia('mp42'))).matches).toBe(true);
    // A password-protected .xlsx is an OLE2 compound file, not a zip.
    expect((await verdict('payslip.xlsx', sample.cfb())).matches).toBe(true);
    // [Content_Types].xml after the content entries is still OOXML.
    expect((await verdict('q3.docx', sample.ooxml('docx', { contentTypesLast: true }))).matches).toBe(true);
    // WebM content in .mkv (and back) is the same Matroska container.
    expect((await verdict('clip.mkv', sample.ebml('webm'))).matches).toBe(true);
    // An AVIF written with the generic mif1 brand reads as HEIF.
    expect((await verdict('pic.avif', sample.isoMedia('mif1'))).matches).toBe(true);
    // A .ico holding a cursor is the same ICONDIR container.
    expect((await verdict('x.ico', sample.bytes([0, 0, 2, 0, 1, 0], new Array(16).fill(0)))).matches).toBe(true);
  });

  // Changed (CASA re-validation review): an image whose extension names a
  // different image format was refused, so a WebP saved as .jpg or a phone's
  // PNG exported as .jpeg got neither a preview nor Open. Image viewers and
  // Chromium's <img> decode by content, so one raster format under another's
  // name carries no risk. Breaks if those are refused again, or if `detected`
  // stops saying what the bytes ARE (the viewer serves them as that).
  it.each([
    ['saved.jpg', sample.webp, 'webp'],
    ['export.jpeg', sample.png, 'png'],
    ['photo.png', sample.jpeg, 'jpg'],
    ['iphone.jpg', () => sample.isoMedia('heic'), 'heic'],
    ['anim.webp', sample.gif, 'gif'],
    ['scan.png', sample.tiff, 'tif'],
    ['icon.png', sample.ico, 'ico'],
    ['pic.bmp', () => sample.isoMedia('avif'), 'avif'],
    ['pic.heic', sample.jpeg, 'jpg'],
    ['scan.tif', sample.png, 'png'],
  ] as const)('accepts %s holding another raster image format', async (name, make, detected) => {
    expect(await verdict(name, make())).toMatchObject({ matches: true, detected });
  });

  // Changed (CASA re-validation review): PDF readers accept `%PDF-` anywhere in
  // the first 1024 bytes, and file-type only at the first. A PDF a server or a
  // scanner prefixed with a few bytes opened everywhere but here.
  it('accepts a PDF whose header comes within its first 1024 bytes', async () => {
    const prefixed = (junk: Buffer) => Buffer.concat([junk, sample.pdf()]);
    expect(await verdict('scan.pdf', prefixed(Buffer.from('\r\n\r\n')))).toEqual({ matches: true, expected: 'pdf', detected: 'pdf' });
    expect(await verdict('scan.pdf', prefixed(Buffer.from([0xef, 0xbb, 0xbf])))).toMatchObject({ matches: true });
    expect(await verdict('scan.pdf', prefixed(Buffer.alloc(1019, 0x20)))).toMatchObject({ matches: true });
  });

  // Breaks if the PDF header further in vouches for what is not a PDF: a
  // header past the first 1024 bytes no reader looks for, and a program or an
  // archive with `%PDF-` inside is that program.
  it('refuses a PDF header past 1024 bytes, or inside a recognised other format', async () => {
    expect(await verdict('scan.pdf', Buffer.concat([Buffer.alloc(1020, 0x20), sample.pdf()]))).toMatchObject({ matches: false, expected: 'pdf', detected: 'text' });
    expect(await verdict('scan.pdf', Buffer.concat([sample.windowsExecutable(), sample.pdf()]))).toMatchObject({ matches: false, detected: 'exe' });
    expect(await verdict('scan.pdf', sample.zip([['x.pdf', sample.pdf()]]))).toMatchObject({ matches: false, detected: 'zip' });
  });

  // Changed (CASA re-validation review): UTF-16 text without a byte-order mark
  // (Windows tools write it) was refused for its NUL bytes. Its NULs fall on
  // every other byte, on one side only; read that way, it is judged as text.
  it('accepts UTF-16 text without a byte-order mark', async () => {
    expect(await verdict('export.txt', Buffer.from('Name\tTotal\r\nAnn\t12\r\n', 'utf16le'))).toEqual({ matches: true, expected: 'text', detected: 'text' });
    expect(await verdict('export.csv', Buffer.from('a,b\r\n1,2\r\n', 'utf16le').swap16())).toMatchObject({ matches: true });
    // Cyrillic: the NULs are only its spaces and punctuation.
    expect(await verdict('ru.txt', Buffer.from('Привет, как дела? Всё хорошо.\r\n', 'utf16le'))).toMatchObject({ matches: true });
    // An SVG in BOM-less UTF-16 is read in it too.
    expect(await verdict('w.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>', 'utf16le'))).toMatchObject({ matches: true, detected: 'svg' });
  });

  // Breaks if the UTF-16 reading lets binary through: NULs on both sides of
  // the pairs are not UTF-16 text, a control in a code unit is not text, and a
  // stray NUL in a byte file does not make it UTF-16.
  it('refuses what only looks like UTF-16', async () => {
    expect((await verdict('a.txt', Buffer.from([0x41, 0x00, 0x00, 0x41, 0x42, 0x00])))).toMatchObject({ matches: false, detected: 'binary' });
    expect((await verdict('a.txt', Buffer.concat([Buffer.from('ok', 'utf16le'), Buffer.from([0x01, 0x00])])))).toMatchObject({ matches: false });
    const stray = Buffer.from(`${'plain words '.repeat(40)}\u0000${'more words '.repeat(40)}`, 'latin1');
    expect((await verdict('a.txt', stray)).matches).toBe(false);
  });

  // Regression: text has no signature; refusing it would block every CSV.
  it.each([
    ['notes.txt', 'Plain notes\r\nwith CRLF\tand a tab'],
    ['data.csv', 'BMI,Age\n22.5,40\n'], // "BM" is also a bitmap's signature
    ['gift.csv', 'GIFT CARD,10\n'], // "GIF" is also a GIF's signature
    ['app.log', '\u001b[31mERROR\u001b[0m boom\n'],
    ['data.json', '{"a":1}'],
    ['feed.xml', '<?xml version="1.0"?><feed/>'],
    ['invite.ics', 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'],
    ['card.vcf', 'BEGIN:VCARD\r\nEND:VCARD\r\n'],
    ['readme.md', '# Title\n'],
    ['table.tsv', 'a\tb\n'],
    ['old.text', 'dos file\u001a'],
    ['empty.txt', ''],
  ])('%s is text', async (name, text) => {
    expect(await verdict(name, sample.bytes(text))).toEqual({ matches: true, expected: 'text', detected: 'text' });
  });

  it('accepts legacy-encoded and UTF-16 text', async () => {
    // Windows-1251 Cyrillic: nearly every byte is above 0x7F, none is a control.
    expect((await verdict('ru.txt', sample.bytes([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x0d, 0x0a]))).matches).toBe(true);
    // Excel's "Unicode Text" export: UTF-16LE with a byte-order mark.
    expect((await verdict('export.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('a\tb\r\n', 'utf16le')]))).matches).toBe(true);
    expect((await verdict('export.csv', Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('a,b', 'utf16le').swap16()]))).matches).toBe(true);
    // A UTF-16 SVG is still an SVG.
    expect((await verdict('w.svg', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>', 'utf16le')]))).matches).toBe(true);
    // A namespace-prefixed root is still an SVG root.
    expect((await verdict('p.svg', sample.bytes('<s:svg xmlns:s="http://www.w3.org/2000/svg"/>'))).matches).toBe(true);
  });
});

describe('checkAttachmentContent: disguised files are refused', () => {
  // Regression: the four cases the security review names.
  it('refuses HTML named .pdf', async () => {
    expect(await verdict('invoice.pdf', sample.html())).toEqual({ matches: false, expected: 'pdf', detected: 'text' });
  });

  it('refuses a Windows program named .png', async () => {
    expect(await verdict('photo.png', sample.windowsExecutable())).toEqual({ matches: false, expected: 'png', detected: 'exe' });
  });

  it('refuses a zip named .txt', async () => {
    expect(await verdict('notes.txt', sample.zip([['payload.exe', sample.windowsExecutable()]]))).toEqual({ matches: false, expected: 'text', detected: 'zip' });
  });

  it('refuses text named .png', async () => {
    expect(await verdict('logo.png', sample.bytes('just some words'))).toEqual({ matches: false, expected: 'png', detected: 'text' });
  });

  // Regression: an OOXML name on anything that is not an OOXML package.
  it('refuses a .docx that is not an Office Open XML package', async () => {
    expect(await verdict('q3.docx', sample.zip([['a.txt', 'hello']]))).toEqual({ matches: false, expected: 'docx', detected: 'zip' });
    expect(await verdict('q3.docx', sample.ooxml('xlsx'))).toMatchObject({ matches: false, detected: 'xlsx' });
    expect(await verdict('q3.docx', sample.html())).toMatchObject({ matches: false, detected: 'text' });
  });

  // Regression: the legitimate oddities become download-only, by design.
  it('refuses the real-world oddities (HTML or CSV in .xls, RTF in .doc)', async () => {
    expect(await verdict('report.xls', sample.html())).toEqual({ matches: false, expected: 'cfb', detected: 'text' });
    expect(await verdict('report.xls', sample.bytes('a,b\n1,2\n'))).toMatchObject({ matches: false, detected: 'text' });
    expect(await verdict('letter.doc', sample.rtf())).toEqual({ matches: false, expected: 'cfb', detected: 'rtf' });
  });

  it('refuses programs and archives named as text, media or images', async () => {
    expect(await verdict('readme.txt', sample.windowsExecutable())).toMatchObject({ matches: false, detected: 'exe' });
    expect(await verdict('data.json', sample.elfExecutable())).toMatchObject({ matches: false, detected: 'elf' });
    expect(await verdict('song.mp3', sample.windowsExecutable())).toMatchObject({ matches: false, detected: 'exe' });
    expect(await verdict('movie.mp4', sample.zip([['a', 'b']]))).toMatchObject({ matches: false, detected: 'zip' });
    expect(await verdict('pic.jpg', sample.pdf())).toMatchObject({ matches: false, expected: 'jpg', detected: 'pdf' });
    expect(await verdict('report.pdf', sample.cfb())).toMatchObject({ matches: false, detected: 'cfb' });
  });

  // Regression: one image format under another image's name is accepted
  // (below), but nothing that is not a raster image is: an SVG can carry
  // script, and a document or a program under an image name is a disguise.
  it('refuses anything but a raster image under an image name', async () => {
    expect(await verdict('photo.png', sample.svg())).toMatchObject({ matches: false, expected: 'png', detected: 'text' });
    expect(await verdict('photo.jpg', sample.windowsExecutable())).toMatchObject({ matches: false, detected: 'exe' });
    expect(await verdict('photo.webp', sample.zip([['a', 'b']]))).toMatchObject({ matches: false, detected: 'zip' });
    expect(await verdict('photo.gif', sample.isoMedia('mp42'))).toMatchObject({ matches: false, detected: 'mp4' });
  });

  // Regression: an SVG must have an <svg> root; HTML or XML under the name is
  // a scripted page, not an image.
  it('refuses an .svg whose root is not <svg>', async () => {
    expect(await verdict('logo.svg', sample.html())).toEqual({ matches: false, expected: 'svg', detected: 'text' });
    expect(await verdict('logo.svg', sample.bytes('<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><svg/></html>'))).toEqual({ matches: false, expected: 'svg', detected: 'xml' });
    expect(await verdict('logo.svg', sample.png())).toMatchObject({ matches: false, detected: 'png' });
    expect(await verdict('logo.svg', sample.bytes(''))).toMatchObject({ matches: false, detected: 'empty' });
  });

  // Regression: no content is not a match for a typed format.
  it('refuses an empty or one-byte file named as a binary format', async () => {
    expect(await verdict('a.pdf', sample.bytes(''))).toEqual({ matches: false, expected: 'pdf', detected: 'empty' });
    expect(await verdict('a.png', sample.bytes([0x01]))).toEqual({ matches: false, expected: 'png', detected: 'binary' });
    expect(await verdict('a.png', sample.bytes([0x89]))).toEqual({ matches: false, expected: 'png', detected: 'text' });
  });

  // Regression: a binary file with no known signature is not text either.
  it('refuses unknown binary named as text', async () => {
    expect(await verdict('a.txt', sample.bytes([0x01, 0x02, 0x03, 0x04, 0x05]))).toEqual({ matches: false, expected: 'text', detected: 'binary' });
    // UTF-32 text is refused (its UTF-16 reading has a NUL unit): only a preview is lost.
    expect((await verdict('a.txt', sample.bytes([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]))).matches).toBe(false);
  });

  // Regression: the text window is bounded; a NUL past it does not change the
  // verdict, one inside it does.
  it('reads text only within the sniff window', async () => {
    const late = Buffer.concat([Buffer.alloc(TEXT_SNIFF_BYTES, 0x61), Buffer.from([0x00])]);
    expect((await verdict('big.txt', late)).matches).toBe(true);
    const early = Buffer.concat([Buffer.alloc(TEXT_SNIFF_BYTES - 1, 0x61), Buffer.from([0x00])]);
    expect((await verdict('big.txt', early)).matches).toBe(false);
  });

  // Regression: hostile bytes must produce a verdict, never a throw that a
  // caller could mistake for "no check ran".
  it('never throws on malformed signatures', async () => {
    const brokenZip = sample.bytes([0x50, 0x4b, 0x03, 0x04], new Array(10).fill(0xff));
    expect((await verdict('q3.docx', brokenZip)).matches).toBe(false);
    // An ID3 tag claiming more bytes than the file has: file-type's answer for
    // a cut-off MP3. Harmless as an .mp3 (a player gets it); it must not throw.
    const brokenId3 = sample.bytes('ID3', [0x04, 0x00, 0x00, 0x7f, 0x7f, 0x7f, 0x7f]);
    await expect(verdict('song.mp3', brokenId3)).resolves.toMatchObject({ expected: 'mp3' });
    await expect(verdict('photo.png', brokenId3)).resolves.toMatchObject({ matches: false });
  });
});

describe('a signature reader that fails', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Regression: an unexpected parser error must read as "no signature" — a
  // typed format is then refused, text is still judged by its bytes — never
  // escape as a throw a caller could mistake for "no check ran".
  it('treats a parser error as no signature', async () => {
    vi.spyOn(FileTypeParser.prototype, 'fromTokenizer').mockRejectedValue(new Error('parser bug'));
    expect(await checkAttachmentContent('report.pdf', sample.pdf())).toEqual({ matches: false, expected: 'pdf', detected: 'text' });
    expect(await checkAttachmentContent('notes.txt', sample.bytes('hello'))).toEqual({ matches: true, expected: 'text', detected: 'text' });
  });
});

describe('looksLikeText', () => {
  // Regression: the byte classes are the whole text rule.
  it('allows whitespace, ESC, SUB and high bytes and refuses other controls', () => {
    expect(looksLikeText(sample.bytes([0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1a, 0x1b, 0x20, 0x7e, 0x7f, 0x80, 0xff]))).toBe(true);
    for (const control of [0x01, 0x06, 0x0e, 0x19, 0x1c, 0x1f]) {
      expect(looksLikeText(sample.bytes([0x41, control]))).toBe(false);
    }
    // A NUL is a control too, where it is not UTF-16's zero half: NULs on both
    // sides of the pairs. (`A` then NUL alone is UTF-16 for `A`.)
    expect(looksLikeText(sample.bytes([0x41, 0x00, 0x00, 0x41]))).toBe(false);
    expect(looksLikeText(sample.bytes([0x41, 0x00]))).toBe(true);
    expect(looksLikeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('ok', 'utf16le'), Buffer.from([0x01, 0x00])]))).toBe(false);
    expect(looksLikeText(sample.bytes(''))).toBe(true);
  });
});

describe('checkAttachmentFileContent', () => {
  // Regression: a copy the user saved is opened by the OS by ITS extension, so
  // "Open file" must judge the file on disk the same way, reading only what
  // detection needs, and only a plain file.
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sarv-content-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('matches a saved file of the right type and reports its identity', async () => {
    const file = join(dir, 'q3.docx');
    const content = sample.ooxml('docx');
    writeFileSync(file, content);
    const result = await checkAttachmentFileContent('q3.docx', file);
    expect(result).toMatchObject({ matches: true, expected: 'docx', detected: 'docx' });
    expect(result.file.size).toBe(content.length);
    expect(typeof result.file.ino).toBe('number');
  });

  it('refuses a saved file whose bytes disagree with its name', async () => {
    const file = join(dir, 'photo.png');
    writeFileSync(file, sample.windowsExecutable());
    expect(await checkAttachmentFileContent('photo.png', file)).toMatchObject({ matches: false, expected: 'png', detected: 'exe' });
  });

  it('judges text and empty files on disk', async () => {
    writeFileSync(join(dir, 'a.txt'), 'hello');
    expect(await checkAttachmentFileContent('a.txt', join(dir, 'a.txt'))).toMatchObject({ matches: true, detected: 'text' });
    writeFileSync(join(dir, 'b.pdf'), '');
    expect(await checkAttachmentFileContent('b.pdf', join(dir, 'b.pdf'))).toMatchObject({ matches: false, detected: 'empty' });
  });

  it('reads a large file only as far as detection needs', async () => {
    const file = join(dir, 'movie.mp4');
    writeFileSync(file, Buffer.concat([sample.isoMedia('mp42'), Buffer.alloc(8 * 1024 * 1024)]));
    expect((await checkAttachmentFileContent('movie.mp4', file)).matches).toBe(true);
  });

  it('refuses a folder', async () => {
    mkdirSync(join(dir, 'folder.pdf'));
    await expect(checkAttachmentFileContent('folder.pdf', join(dir, 'folder.pdf'))).rejects.toThrow();
  });

  posixOnly('refuses a link instead of following it', async () => {
    writeFileSync(join(dir, 'real.pdf'), sample.pdf());
    symlinkSync(join(dir, 'real.pdf'), join(dir, 'link.pdf'));
    await expect(checkAttachmentFileContent('link.pdf', join(dir, 'link.pdf'))).rejects.toThrow();
  });

  it('throws for a missing file', async () => {
    await expect(checkAttachmentFileContent('gone.pdf', join(dir, 'gone.pdf'))).rejects.toThrow();
  });
});

describe('checkOutgoingAttachment', () => {
  // Changed (2026-12, the user's decision): a program named as a document was
  // reported as a mismatch so that it was REFUSED. Nothing outgoing is refused
  // without a question now, so it is reported as what it is — a program —
  // with the mismatch attached, and the question says so. Breaks if a
  // disguised program is reported as a mere type mix-up, or loses the
  // mismatch the question names.
  it('reports a program named as a listed document type as a program, with its mismatch', async () => {
    expect(await checkOutgoingAttachment('payslip.pdf', sample.windowsExecutable())).toEqual({ kind: 'executable', by: 'content', mismatch: { expected: 'pdf', detected: 'exe' } });
    expect(await checkOutgoingAttachment('page.docx', sample.html())).toEqual({ kind: 'mismatch', expected: 'docx', detected: 'html' });
  });

  // Regression: types outside the preview list are still checked where
  // mailguard knows their bytes (archives, installers). Changed (2026-12) as above.
  it('reports a program named as an archive as a program, by mailguard\'s table', async () => {
    expect(await checkOutgoingAttachment('photos.zip', sample.windowsExecutable())).toEqual({ kind: 'executable', by: 'content', mismatch: { expected: 'zip', detected: 'windows-pe' } });
  });

  // Breaks: a file named as a program but holding something else is let
  // through, or asked about as a harmless mismatch — the OS runs it by its name.
  it('reports a file named as a program as a program, whatever its bytes', async () => {
    expect(await checkOutgoingAttachment('readme.exe', sample.pdf())).toEqual({ kind: 'executable', by: 'name', mismatch: { expected: 'exe', detected: 'pdf' } });
  });

  // Breaks: the question about a received report saved as HTML (or XML, or
  // CSV) under an Excel name cannot say what it looks like.
  it('tells HTML, XML and plain text apart when text is not its type', async () => {
    const mismatch = async (name: string, text: string) => checkOutgoingAttachment(name, Buffer.from(text));
    expect(await mismatch('report.xls', '<html xmlns:o="urn:schemas-microsoft-com:office:office"><body><table>')).toMatchObject({ detected: 'html' });
    expect(await mismatch('report.xls', '<table border=1><tr><td>Q3</td></tr></table>')).toMatchObject({ detected: 'html' });
    expect(await mismatch('report.xls', '\uFEFF \r\n<!-- export --><!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN"><x-report>')).toMatchObject({ detected: 'html' });
    expect(await mismatch('report.xls', '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml">')).toMatchObject({ detected: 'html' });
    expect(await mismatch('report.xls', '<?xml version="1.0"?>\n<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet">')).toMatchObject({ detected: 'xml' });
    expect(await mismatch('report.xls', '<?xml version="1.0"?>')).toMatchObject({ detected: 'xml' });
    expect(await mismatch('report.xls', 'region,total\nnorth,<b>12</b>\n')).toMatchObject({ detected: 'text' });
    expect(await mismatch('report.xls', '< 12 and > 3')).toMatchObject({ detected: 'text' });
    // Only a text verdict is refined: binary content keeps its label.
    expect(await checkOutgoingAttachment('logo.png', sample.pdf())).toEqual({ kind: 'mismatch', expected: 'png', detected: 'pdf' });
  });

  // Regression: a program goes out with no question asked.
  it('flags programs by name and by content', async () => {
    expect(await checkOutgoingAttachment('setup.exe', sample.windowsExecutable())).toEqual({ kind: 'executable', by: 'content' });
    expect(await checkOutgoingAttachment('macro.vbs', Buffer.from('MsgBox "hi"'))).toEqual({ kind: 'executable', by: 'name' });
    expect(await checkOutgoingAttachment('tool.bin', sample.elfExecutable())).toEqual({ kind: 'executable', by: 'content' });
    expect(await checkOutgoingAttachment('notes.txt', Buffer.from('#!/bin/sh\necho hi\n'))).toEqual({ kind: 'executable', by: 'content' });
  });

  // Regression: ordinary attachments are refused or questioned.
  it('lets ordinary files through', async () => {
    for (const [name, bytes] of [
      ['report.pdf', sample.pdf()],
      ['q3.xlsx', sample.ooxml('xlsx')],
      ['photo.jpg', sample.jpeg()],
      ['archive.zip', sample.zip([['a.txt', 'b']])],
      ['design.psd', Buffer.from('8BPS\u0000\u0001')],
      ['data.csv', Buffer.from('a,b\n')],
    ] as const) {
      expect(await checkOutgoingAttachment(name, bytes), name).toEqual({ kind: 'ok' });
    }
  });

  // Breaks if the composer asks about a file the reader would open without a
  // word: the same rule both ways, so a WebP saved as .jpg, a PDF with bytes
  // before its header and BOM-less UTF-16 text go out unasked.
  it('agrees with the received-file rule on images, late PDF headers and UTF-16', async () => {
    expect(await checkOutgoingAttachment('photo.jpg', sample.webp())).toEqual({ kind: 'ok' });
    expect(await checkOutgoingAttachment('scan.pdf', Buffer.concat([Buffer.from('\r\n'), sample.pdf()]))).toEqual({ kind: 'ok' });
    expect(await checkOutgoingAttachment('export.txt', Buffer.from('a\tb\r\n', 'utf16le'))).toEqual({ kind: 'ok' });
    expect(await checkOutgoingAttachment('photo.jpg', sample.pdf())).toEqual({ kind: 'mismatch', expected: 'jpg', detected: 'pdf' });
  });
});
