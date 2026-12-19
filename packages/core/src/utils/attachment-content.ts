/**
 * Whether an attachment's BYTES are the type its NAME says (CASA 5.2.1).
 *
 * `attachment-kind.ts` decides from the file name alone what may be previewed in
 * the app or opened with the system's default app. A name is a claim the sender
 * made. This module checks the claim against the content before either happens:
 * `invoice.pdf` must start like a PDF, `photo.png` like a PNG, `notes.docx` must
 * be an Office Open XML package, `data.csv` must be text. When they disagree the
 * file is treated as download-only — saving a copy still works.
 *
 * Signatures come from `file-type` (sindresorhus, ~78M weekly downloads), which
 * reads only the bytes each format needs and is bounded against hostile input
 * (zip entry counts and sizes, ID3 skips). It also tells the Office Open XML,
 * OpenDocument, EPUB and iWork packages apart from a plain zip, by reading the
 * package's own `[Content_Types].xml` / `mimetype` entry — which is why a whole
 * in-memory file is handed to it rather than a fixed prefix: a valid `.docx`
 * whose `[Content_Types].xml` is not the first entry would read as a bare zip
 * from a prefix. (`@sarv-in/mailguard`'s own sniffer is deliberately coarse —
 * every zip is one family there — and has no media or image formats, so it
 * cannot answer this question.)
 *
 * Two kinds of file are judged more loosely than "the signature of the type
 * the name says", because a viewer reads them by their content: an image may be
 * any raster image format (a WebP saved as `.jpg`, a PNG exported as `.jpeg`;
 * the in-app viewer serves it as what it IS, see `attachmentContentType`), and a
 * PDF's `%PDF-` header may come anywhere in its first 1024 bytes, as PDF readers
 * accept it.
 *
 * Text formats (txt, csv, json, ics, …) have no signature. For them the rule is
 * the byte classes `file(1)` and git use: no NUL byte, and no C0 control byte
 * other than the ones real text uses, in the first {@link TEXT_SNIFF_BYTES}.
 * Hand-written because no library answers it for mail: `isbinaryfile` calls a
 * file binary once 10% of its first 512 bytes are outside ASCII and UTF-8, which
 * is every Windows-1251, Shift_JIS or GBK text file. Bytes 0x80–0xFF are allowed
 * for exactly that reason; a UTF-16 file is read as UTF-16, by its byte-order
 * mark or, without one, by its NULs falling on every other byte and nowhere
 * else (the zero half of each ASCII character). `file-type`'s verdict is NOT
 * used to refuse text, because it also matches short printable prefixes that
 * ordinary text begins with ("BM" is a bitmap, "GIF" a GIF: a CSV headed
 * "BMI,…" or "GIFT CARD,…" would be refused), while every binary format it
 * knows carries a control byte, or two NULs in a row (which no UTF-16 text has
 * either, so it is not read as UTF-16), in its first bytes — which the text
 * rule refuses on its own.
 *
 * SVG must also BE an SVG: text whose root element is `<svg>`, found with
 * htmlparser2 (comments, the XML declaration and a DOCTYPE skipped).
 *
 * Every result carries two short labels from fixed vocabularies — what the name
 * claims and what the bytes look like — so a caller can log a refusal without
 * logging the file name or anything in the file.
 */

import { constants as fsConstants } from 'node:fs';
import { open as openFile, type FileHandle } from 'node:fs/promises';

import { inspectAttachment, isExecutableType } from '@sarv-in/mailguard/attachments';
import { BoundedParser } from '@sarv-in/mailguard/html';
import { FileTypeParser } from 'file-type';
import { Parser } from 'htmlparser2';
import { fromBuffer, fromStream, type ITokenizer } from 'strtok3';

import { attachmentExtension } from './attachment-kind';
import { isWhitespaceChar, trimCharsStart } from './trim-chars';

/**
 * How much of a file the text rules read: git's window for telling text from
 * binary (`FIRST_FEW_BYTES` in xdiff), and enough for any real SVG's prologue.
 */
export const TEXT_SNIFF_BYTES = 8000;

/** What one extension's content must be. */
type ContentRule =
  /** `file-type` must name one of `accept`. */
  | { kind: 'signature'; label: string; accept: ReadonlySet<string> }
  /** A PDF: `file-type` says so, or, when it names nothing, `%PDF-` is in the first {@link PDF_HEADER_WINDOW} bytes. */
  | { kind: 'pdf'; label: 'pdf' }
  /** Text, by the byte rule above. */
  | { kind: 'text'; label: 'text' }
  /** Text whose root element is `<svg>`. */
  | { kind: 'svg'; label: 'svg' };

const signature = (label: string, accept: readonly string[]): ContentRule => ({
  kind: 'signature',
  label,
  accept: new Set(accept),
});
const TEXT: ContentRule = { kind: 'text', label: 'text' };
const SVG: ContentRule = { kind: 'svg', label: 'svg' };

/**
 * Password-protected Office Open XML files (.docx/.xlsx/.pptx) are not zips at
 * all: Office wraps the encrypted package in an OLE2 compound file. Payslips and
 * bank statements arrive this way, so the OOXML rules accept `cfb` too.
 */
const OOXML = (ext: string) => signature(ext, [ext, 'cfb']);

/**
 * ISO base media files: one container, many brands. An `.m4a` recorded by a
 * phone often carries the generic `isom`/`mp42` brand (`file-type`: mp4), and a
 * QuickTime `.mov` may have no `ftyp` box at all (`mov`). Any of them is the same
 * kind of file.
 */
const ISO_MEDIA = ['mp4', 'm4v', 'm4a', 'm4b', 'm4p', 'mov', '3gp', '3g2', 'f4v', 'f4p', 'f4a', 'f4b'];

/** Ogg streams are named after their first codec (Vorbis, Opus, FLAC, Theora…). */
const OGG = ['ogg', 'oga', 'ogv', 'opus', 'spx', 'ogm', 'ogx'];

/**
 * Raster images, as `file-type` names them. An image under another image
 * format's name is still a picture: a WebP saved as `.jpg`, a phone's or a
 * messenger's PNG exported as `.jpeg`, a HEIC renamed `.jpg` — common, and
 * harmless, because image viewers and Chromium's `<img>` decode by content.
 * So every image extension accepts every one of these, and nothing else: an
 * SVG (which can carry script) or any non-image is still refused under an
 * image name. HEIC and AVIF share the HEIF container, and an older AVIF
 * encoder writes the generic `mif1` brand, which `file-type` reports as HEIC;
 * an icon and a cursor are the same ICONDIR container.
 */
const RASTER_IMAGES = ['jpg', 'png', 'apng', 'gif', 'webp', 'bmp', 'ico', 'cur', 'tif', 'heic', 'avif'];
const image = (label: string): ContentRule => signature(label, RASTER_IMAGES);

/**
 * How far into a file a PDF reader looks for its `%PDF-` header: Adobe's
 * readers, and pdf.js and PDFium after them, accept it anywhere in the first
 * 1024 bytes, so a PDF a server or a scanner prefixed with a few bytes opens
 * everywhere. `file-type` looks only at the first byte.
 */
const PDF_HEADER_WINDOW = 1024;
const PDF_HEADER = new TextEncoder().encode('%PDF-');

/**
 * Every extension on either attachment allow-list, and what its bytes must be.
 * An extension that is NOT here fails every check (fail closed); the tests walk
 * `allowlistedAttachmentExtensions()` so a new allow-list entry without a rule
 * cannot ship.
 *
 * Strict on purpose: a legitimate oddity — an `.xls` that a reporting tool wrote
 * as HTML or CSV, a `.doc` that is really RTF — is refused too. Refused means
 * download-only: the user still saves the file and opens it themselves.
 */
const RULES: Readonly<Record<string, ContentRule>> = {
  // documents
  pdf: { kind: 'pdf', label: 'pdf' },
  rtf: signature('rtf', ['rtf']),
  doc: signature('cfb', ['cfb']),
  xls: signature('cfb', ['cfb']),
  ppt: signature('cfb', ['cfb']),
  docx: OOXML('docx'),
  xlsx: OOXML('xlsx'),
  pptx: OOXML('pptx'),
  odt: signature('odt', ['odt']),
  ods: signature('ods', ['ods']),
  odp: signature('odp', ['odp']),
  epub: signature('epub', ['epub']),
  // iWork packages are told apart by which entries they hold, which a small or
  // unusual document may not have; any iWork package is the right kind.
  pages: signature('iwork', ['pages', 'numbers', 'key']),
  numbers: signature('iwork', ['pages', 'numbers', 'key']),
  key: signature('iwork', ['pages', 'numbers', 'key']),
  // text
  txt: TEXT,
  text: TEXT,
  log: TEXT,
  md: TEXT,
  markdown: TEXT,
  csv: TEXT,
  tsv: TEXT,
  json: TEXT,
  xml: TEXT,
  ics: TEXT,
  vcf: TEXT,
  // images: any raster image (RASTER_IMAGES); the label is what the name says
  jpg: image('jpg'),
  jpeg: image('jpg'),
  png: image('png'),
  gif: image('gif'),
  webp: image('webp'),
  bmp: image('bmp'),
  tif: image('tif'),
  tiff: image('tif'),
  ico: image('ico'),
  heic: image('heif'),
  heif: image('heif'),
  avif: image('heif'),
  svg: SVG,
  // audio / video
  mp3: signature('mp3', ['mp3']),
  aac: signature('aac', ['aac']),
  wav: signature('wav', ['wav']),
  flac: signature('flac', ['flac']),
  ogg: signature('ogg', OGG),
  mp4: signature('iso-media', ISO_MEDIA),
  m4v: signature('iso-media', ISO_MEDIA),
  m4a: signature('iso-media', ISO_MEDIA),
  mov: signature('iso-media', ISO_MEDIA),
  // WebM is a subset of Matroska, and players treat the two alike.
  webm: signature('matroska', ['webm', 'mkv']),
  mkv: signature('matroska', ['webm', 'mkv']),
  avi: signature('avi', ['avi']),
};

/** Whether the content checks know what files with this name must contain. */
export function hasAttachmentContentRule(filename: string): boolean {
  return Object.prototype.hasOwnProperty.call(RULES, attachmentExtension(filename));
}

/** The verdict on one file. */
export interface AttachmentContentCheck {
  /** True when the bytes are the type the name says. */
  matches: boolean;
  /**
   * What the name claims: a label from the rule table (`pdf`, `cfb`, `text`,
   * `iso-media`…), or `none` for a name with no rule. Fixed vocabulary — safe
   * for a log line, unlike the name itself.
   */
  expected: string;
  /**
   * What the bytes look like: a `file-type` extension (`exe`, `zip`, `png`…),
   * or `text`, `svg`, `binary`, `empty`. Fixed vocabulary, never file content.
   */
  detected: string;
}

/**
 * The C0 control bytes text does not contain. Allowed: BEL, BS, TAB, LF, VT,
 * FF, CR (0x07–0x0D), SUB (0x1A, the DOS end-of-file mark older tools still
 * write) and ESC (0x1B, colour codes in logs) — `file(1)`'s text set, plus SUB.
 */
function isBinaryControl(unit: number): boolean {
  return unit <= 0x06 || (unit >= 0x0e && unit <= 0x19) || (unit >= 0x1c && unit <= 0x1f);
}

/** The UTF-16 byte order a byte-order mark announces, or null. */
function utf16Order(head: Uint8Array): 'le' | 'be' | null {
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) return 'le';
  if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) return 'be';
  return null;
}

/**
 * How many of a head's byte pairs must carry a NUL, on one side, for it to be
 * read as UTF-16 without a byte-order mark: one in eight. Latin text has one
 * in nearly every pair, Cyrillic or Greek prose about one in five (its spaces,
 * digits and punctuation); a byte text file with a stray NUL has a handful in
 * thousands, and stays bytes, refused.
 */
const UTF16_NUL_SHARE = 8;

/**
 * The UTF-16 byte order of a head WITHOUT a byte-order mark, read from where
 * its NUL bytes fall: UTF-16 text (Windows tools write it without a mark too)
 * holds a NUL in every ASCII character's zero half, which is the odd byte of
 * each pair in little-endian and the even one in big-endian. NULs on one side
 * only, in at least one pair in {@link UTF16_NUL_SHARE}, is that pattern;
 * NULs on both sides, or too few, is not UTF-16 this can tell (text in a
 * script with no spaces, or whose characters end in a zero byte, such as much
 * of CJK, is refused as before: a preview lost). Only an answer to "how to read
 * it": the text rule then judges every code unit.
 */
function utf16OrderByNuls(head: Uint8Array): 'le' | 'be' | null {
  let even = 0;
  let odd = 0;
  const pairs = Math.floor(head.length / 2);
  for (let i = 0; i + 1 < head.length; i += 2) {
    if (head[i] === 0) even += 1;
    if (head[i + 1] === 0) odd += 1;
    if (even > 0 && odd > 0) return null;
  }
  const nuls = even + odd;
  if (nuls === 0 || nuls * UTF16_NUL_SHARE < pairs) return null;
  return odd > 0 ? 'le' : 'be';
}

/**
 * How a sniffed head is encoded as text: UTF-16 by its byte-order mark (whose
 * two bytes are skipped), UTF-16 by its NULs, or bytes.
 */
function textEncoding(head: Uint8Array): { order: 'le' | 'be'; from: number } | null {
  const marked = utf16Order(head);
  if (marked) return { order: marked, from: 2 };
  const order = utf16OrderByNuls(head);
  return order ? { order, from: 0 } : null;
}

/** Whether every UTF-16 code unit of `head`, from `from`, is one text uses. */
function utf16UnitsAreText(head: Uint8Array, order: 'le' | 'be', from: number): boolean {
  for (let i = from; i + 1 < head.length; i += 2) {
    const unit = order === 'le' ? head[i]! | (head[i + 1]! << 8) : (head[i]! << 8) | head[i + 1]!;
    if (isBinaryControl(unit)) return false;
  }
  return true;
}

/**
 * Whether the first bytes of a file are text, by the rule in the header. A
 * UTF-16 file (Excel's "Unicode Text" export), with a byte-order mark or
 * without one, is judged on its code units, so its zero high bytes are not
 * mistaken for NULs; UTF-32 is refused (read as UTF-16, it has NUL units),
 * which costs only a preview.
 */
export function looksLikeText(head: Uint8Array): boolean {
  const encoding = textEncoding(head);
  if (encoding) return utf16UnitsAreText(head, encoding.order, encoding.from);
  for (const byte of head) if (isBinaryControl(byte)) return false;
  return true;
}

/** The text of a sniffed head, in the encoding {@link looksLikeText} read it in. */
function decodeHead(head: Uint8Array): string {
  const encoding = textEncoding(head);
  return new TextDecoder(encoding ? `utf-16${encoding.order}` : 'utf-8').decode(head);
}

/** Whether `%PDF-` begins within the first {@link PDF_HEADER_WINDOW} bytes of `head`. */
function hasLatePdfHeader(head: Uint8Array): boolean {
  const last = Math.min(head.length, PDF_HEADER_WINDOW) - PDF_HEADER.length;
  for (let at = 0; at <= last; at += 1) {
    let found = true;
    for (let k = 0; k < PDF_HEADER.length && found; k += 1) found = head[at + k] === PDF_HEADER[k];
    if (found) return true;
  }
  return false;
}

/**
 * Whether the document's root element is `<svg>` (or a prefixed `<x:svg>`),
 * read with htmlparser2 in XML mode so a comment, a processing instruction or a
 * DOCTYPE in front of it is skipped as markup rather than matched as text.
 */
function rootIsSvg(head: Uint8Array): boolean {
  let root: string | undefined;
  const parser = new Parser(
    {
      onopentagname(name) {
        if (root === undefined) {
          root = name;
          parser.pause();
        }
      },
    },
    { xmlMode: true }
  );
  parser.end(decodeHead(head));
  return root === 'svg' || (root?.endsWith(':svg') ?? false);
}

/**
 * What `file-type` says the content is (`ext`, undefined when it recognises
 * nothing), and whether it failed to read it at all. A failure is no answer:
 * no signature, and not "nothing recognised" either.
 */
async function detectSignature(tokenizer: ITokenizer): Promise<{ ext: string | undefined; failed: boolean }> {
  try {
    // fromTokenizer closes the tokenizer (and with it a file's handle).
    return { ext: (await new FileTypeParser().fromTokenizer(tokenizer))?.ext, failed: false };
  } catch {
    return { ext: undefined, failed: true };
  }
}

/**
 * Judge one tokenized file against the rule for its name. Closes the tokenizer
 * once read; if a read fails, the caller's own cleanup closes what it opened.
 */
async function checkTokenizer(
  filename: string,
  tokenizer: ITokenizer,
  size: number
): Promise<AttachmentContentCheck> {
  const rule = RULES[attachmentExtension(filename)];
  const window = new Uint8Array(Math.min(size, TEXT_SNIFF_BYTES));
  const head = window.subarray(0, window.length ? await tokenizer.peekBuffer(window, { mayBeLess: true }) : 0);
  let detected: string | undefined;
  let unread = false;
  if (size > 1) ({ ext: detected, failed: unread } = await detectSignature(tokenizer));
  else await tokenizer.close();
  const text = looksLikeText(head);
  const seen = detected ?? (size === 0 ? 'empty' : text ? 'text' : 'binary');

  if (!rule) return { matches: false, expected: 'none', detected: seen };
  if (rule.kind === 'signature') {
    return { matches: detected !== undefined && rule.accept.has(detected), expected: rule.label, detected: seen };
  }
  if (rule.kind === 'pdf') {
    // A header further in counts only when `file-type` read the file and
    // recognised nothing: a program or an archive with `%PDF-` inside is still
    // that program, and a file it failed to read is not vouched for.
    const pdf = detected === 'pdf' || (detected === undefined && !unread && hasLatePdfHeader(head));
    return { matches: pdf, expected: rule.label, detected: pdf ? 'pdf' : seen };
  }
  if (!text) return { matches: false, expected: rule.label, detected: detected ?? 'binary' };
  if (rule.kind === 'text') return { matches: true, expected: rule.label, detected: 'text' };
  const svg = rootIsSvg(head);
  return { matches: svg, expected: rule.label, detected: svg ? 'svg' : seen };
}

/**
 * Whether in-memory attachment content is the type its file name says.
 *
 * Reads only what each check needs from `content` (no copy). Never throws on
 * hostile content: a file `file-type` cannot parse simply has no signature.
 */
export async function checkAttachmentContent(
  filename: string,
  content: Uint8Array
): Promise<AttachmentContentCheck> {
  return checkTokenizer(filename, fromBuffer(content), content.length);
}

/** Identity of the file a check read, for a caller that must know it was the expected one. */
export interface CheckedFileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

/**
 * Opened read-only, refusing a link where the OS can (`O_NOFOLLOW`) and without
 * waiting on a FIFO (`O_NONBLOCK`) — as `regular-file.ts` opens. Windows has
 * neither flag; the caller compares the returned identity with what it expects.
 */
const OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);

/**
 * The same check for a file on disk (a copy the user saved), reading only the
 * bytes detection needs rather than the whole file. Throws when the path is not
 * a plain file; returns the identity of the file it read so the caller can
 * confirm it is the one it meant (same device, inode, size and time).
 */
export async function checkAttachmentFileContent(
  filename: string,
  filePath: string
): Promise<AttachmentContentCheck & { file: CheckedFileIdentity }> {
  const handle: FileHandle = await openFile(filePath, OPEN_FLAGS);
  // A stream over the handle this function opened, read only as far as the
  // checks need. (strtok3's own `fromFile` opens by path again, following a
  // link, and its handle-wrapping class is not part of its typed entry.)
  const stream = handle.createReadStream({ autoClose: false, start: 0 });
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('Not a regular file');
    const file = { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
    // strtok3's Node entry (what runs here) returns this as a promise; its
    // typed browser entry returns it directly. Awaiting covers both.
    const tokenizer = await Promise.resolve(fromStream(stream, { fileInfo: { size: stat.size } }));
    return { ...(await checkTokenizer(filename, tokenizer, file.size)), file };
  } finally {
    stream.destroy();
    await handle.close();
  }
}

/**
 * Elements an HTML document (or the HTML a reporting tool saves under another
 * name) begins with. Only for words to the user: which kind of markup it is.
 */
const HTML_START_ELEMENTS = new Set([
  'html', 'head', 'body', 'title', 'meta', 'link', 'style', 'script', 'base',
  'table', 'div', 'p', 'span', 'font', 'center', 'form', 'pre', 'br', 'hr',
  'b', 'i', 'u', 'a', 'img', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
]);

/**
 * Which kind of text the head of a file is, for telling the user what a file
 * looks like (`it looks like HTML, not an Excel file`): `html` when it starts
 * with markup that is a web page (an HTML DOCTYPE, or a first element HTML
 * pages begin with), `xml` when it starts with other markup, else `text`.
 * Read with `BoundedParser`, stopping at the first element.
 */
function textKind(head: Uint8Array): 'html' | 'xml' | 'text' {
  const text = decodeHead(head);
  if (!trimCharsStart(text, isWhitespaceChar).startsWith('<')) return 'text';
  let doctypeHtml = false;
  let declaration = false;
  let first: string | undefined;
  const parser = new BoundedParser({
    onprocessinginstruction(name, data) {
      if (name === '!doctype') doctypeHtml = /^!doctype\s+html\b/i.test(data);
      if (name === '?xml') declaration = true;
    },
    onopentagname(name) {
      first = name;
      parser.pause();
    },
  });
  parser.end(text);
  if (doctypeHtml || (first !== undefined && HTML_START_ELEMENTS.has(first))) return 'html';
  return first !== undefined || declaration ? 'xml' : 'text';
}

/** Why a file's bytes are not the type its name says, in the fixed labels of {@link AttachmentContentCheck}. */
export interface OutgoingMismatch {
  /** What the name claims (`pdf`, `cfb`, `zip`…). */
  expected: string;
  /** What the bytes look like (`exe`, `png`, `html`, `xml`, `text`, `binary`, `empty`…). */
  detected: string;
}

/** What to do with a file the user is about to send. */
export type OutgoingAttachmentVerdict =
  /** Nothing against it. */
  | { kind: 'ok' }
  /** Its bytes are not the type its name says (and it is no program): ask first. */
  | ({ kind: 'mismatch' } & OutgoingMismatch)
  /**
   * It can run programs on the recipient's computer, by its name or its bytes:
   * ask first. `mismatch` when its bytes are not its type either — a program
   * named `.pdf` — which is still, first of all, a program.
   */
  | { kind: 'executable'; by: 'name' | 'content'; mismatch?: OutgoingMismatch };

/**
 * The checks for a file on its way OUT (attached in the composer, forwarded,
 * sent): the same content rule as for received files, and whether it is a
 * program. Neither refuses: both are the user's call, asked in main (a
 * received report that is really HTML under an `.xls` name is forwarded every
 * day). A program under another type's name is reported as a program, with
 * the mismatch attached, so the question says what it really is.
 *
 * Types with no rule here (archives, design files, …) are checked against
 * `@sarv-in/mailguard`'s coarser table, which knows what a `.zip`, `.7z`,
 * `.rar`, `.gz`, `.exe` or `.msi` must start with; a type neither knows is
 * judged only on being a program. "A program" is mailguard's one list
 * (`EXECUTABLE_EXTENSIONS`: exe, msi, bat, cmd, com, scr, ps1, vbs, js, jar,
 * app, dmg, pkg, sh, …) or bytes that are one (Windows, ELF or Mach-O binary,
 * a `#!` script, Java class).
 *
 * Text that is not its type is told apart as `html`, `xml` or plain `text`
 * (from its first {@link TEXT_SNIFF_BYTES}), for the words the question uses.
 */
export async function checkOutgoingAttachment(
  filename: string,
  content: Uint8Array
): Promise<OutgoingAttachmentVerdict> {
  const facts = inspectAttachment({ filename, content });
  let mismatch: OutgoingMismatch | undefined;
  if (hasAttachmentContentRule(filename)) {
    const check = await checkAttachmentContent(filename, content);
    if (!check.matches) {
      // Text (or what `file-type` calls XML from its declaration alone, XHTML
      // included) is told apart further, for the question's words.
      const markup = check.detected === 'text' || check.detected === 'xml';
      mismatch = { expected: check.expected, detected: markup ? textKind(content.subarray(0, TEXT_SNIFF_BYTES)) : check.detected };
    }
  } else if (facts.mismatch) {
    mismatch = { expected: trimCharsStart(facts.mismatch.claimed, '.'), detected: facts.mismatch.actual };
  }
  if (facts.executable) {
    return { kind: 'executable', by: isExecutableType(facts.sniffed) ? 'content' : 'name', ...(mismatch ? { mismatch } : {}) };
  }
  return mismatch ? { kind: 'mismatch', ...mismatch } : { kind: 'ok' };
}
