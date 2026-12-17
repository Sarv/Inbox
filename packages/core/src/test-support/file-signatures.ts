/**
 * Tiny, real file headers for tests of the attachment content checks
 * (`utils/attachment-content.ts`): just enough of each format for a signature
 * reader to recognise it, built in memory so no binary fixture is checked in.
 *
 * Test-only: not exported from the package barrel.
 */

import { crc32 } from 'node:zlib';

type Part = string | number[] | Uint8Array;

/** Concatenate strings (latin1), byte lists and byte arrays. */
export function bytes(...parts: Part[]): Buffer {
  return Buffer.concat(
    parts.map((part) =>
      typeof part === 'string' ? Buffer.from(part, 'latin1') : Buffer.from(part as ArrayLike<number>)
    )
  );
}

const u16 = (value: number) => [value & 0xff, (value >> 8) & 0xff];
const u32 = (value: number) => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff];
const u32be = (value: number) => [(value >>> 24) & 0xff, (value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];

/**
 * A zip of STORED entries, in order, with a central directory and an end
 * record — a well-formed archive any reader accepts.
 */
export function zip(entries: ReadonlyArray<readonly [name: string, content: string | Uint8Array]>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = bytes(
      [0x50, 0x4b, 0x03, 0x04], u16(20), u16(0), u16(0), u16(0), u16(0),
      u32(crc), u32(data.length), u32(data.length), u16(nameBytes.length), u16(0),
      nameBytes, data
    );
    centrals.push(bytes(
      [0x50, 0x4b, 0x01, 0x02], u16(20), u16(20), u16(0), u16(0), u16(0), u16(0),
      u32(crc), u32(data.length), u32(data.length), u16(nameBytes.length), u16(0), u16(0),
      u16(0), u16(0), u32(0), u32(offset), nameBytes
    ));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(centrals);
  return bytes(
    ...locals,
    directory,
    [0x50, 0x4b, 0x05, 0x06], u16(0), u16(0), u16(entries.length), u16(entries.length),
    u32(directory.length), u32(offset), u16(0)
  );
}

const OOXML_MAIN: Record<'docx' | 'xlsx' | 'pptx', [part: string, type: string]> = {
  docx: ['/word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'],
  xlsx: ['/xl/workbook.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'],
  pptx: ['/ppt/presentation.xml', 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'],
};

/** An Office Open XML package: `[Content_Types].xml` naming its main part, then that part. */
export function ooxml(kind: 'docx' | 'xlsx' | 'pptx', { contentTypesLast = false } = {}): Buffer {
  const [part, type] = OOXML_MAIN[kind];
  const types =
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    `<Default Extension="xml" ContentType="application/xml"/><Override PartName="${part}" ContentType="${type}"/></Types>`;
  const entries: Array<[string, string]> = [['_rels/.rels', '<Relationships/>'], [part.slice(1), '<document/>']];
  return zip(contentTypesLast ? [...entries, ['[Content_Types].xml', types]] : [['[Content_Types].xml', types], ...entries]);
}

/** An OpenDocument or EPUB package: the uncompressed `mimetype` entry first. */
export function mimetypePackage(mimeType: string): Buffer {
  return zip([['mimetype', mimeType], ['content.xml', '<office:document-content/>']]);
}

/** An Apple iWork package (`Index/Document.iwa`, plus the entry that names the app). */
export function iwork(app: 'pages' | 'numbers' | 'key'): Buffer {
  const extra = app === 'numbers' ? 'Index/Tables/DataList.iwa' : app === 'key' ? 'Index/MasterSlide-1.iwa' : 'Index/Metadata.iwa';
  return zip([['Index/Document.iwa', bytes([0, 1, 2, 3])], [extra, bytes([0, 1, 2, 3])]]);
}

/** An OLE2 compound file header (.doc/.xls/.ppt, password-protected OOXML). */
export const cfb = (): Buffer => bytes([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], new Array(504).fill(0));

/** A Windows executable's DOS header (`MZ`), as a disguised program starts. */
export const windowsExecutable = (): Buffer =>
  bytes('MZ', [0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0xff, 0xff], new Array(48).fill(0), 'This program cannot be run in DOS mode.');

/** A Linux executable's ELF header. */
export const elfExecutable = (): Buffer => bytes([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00], new Array(56).fill(0));

export const pdf = (): Buffer => bytes('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');
export const rtf = (): Buffer => bytes('{\\rtf1\\ansi\\deff0 {\\fonttbl {\\f0 Times;}} Hello}');
export const html = (): Buffer => bytes('<!DOCTYPE html><html><head><title>Invoice</title></head><body><script>alert(1)</script></body></html>');

function pngChunk(type: string, data: number[]): number[] {
  const body = bytes(type, data);
  return [...u32be(data.length), ...body, ...u32be(crc32(body))];
}

/** A 1x1 PNG: signature, IHDR, IDAT, IEND. */
export const png = (): Buffer =>
  bytes(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    pngChunk('IHDR', [...u32be(1), ...u32be(1), 8, 6, 0, 0, 0]),
    pngChunk('IDAT', [0x78, 0x9c, 0x63, 0x60, 0x00, 0x02, 0x00, 0x00, 0x05, 0x00, 0x01]),
    pngChunk('IEND', [])
  );

export const jpeg = (): Buffer =>
  bytes([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10], 'JFIF', [0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9]);
export const gif = (): Buffer => bytes('GIF89a', [0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x3b]);
export const bmp = (): Buffer => bytes('BM', u32(58), [0, 0, 0, 0], u32(54), u32(40), u32(1), u32(1), u16(1), u16(24), new Array(28).fill(0));
export const tiff = (): Buffer => bytes('II', [0x2a, 0x00], u32(8), u16(0), u32(0));
export const ico = (): Buffer => bytes([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10, 0x00, 0x00, 0x01, 0x00, 0x20, 0x00], u32(0), u32(22));

function riff(form: string, chunk: string, data: number[]): Buffer {
  const body = bytes(form, chunk, u32(data.length), data);
  return bytes('RIFF', u32(body.length), body);
}
export const webp = (): Buffer => riff('WEBP', 'VP8 ', new Array(10).fill(0));
export const wav = (): Buffer => riff('WAVE', 'fmt ', [1, 0, 1, 0, 0x44, 0xac, 0, 0, 0x88, 0x58, 1, 0, 2, 0, 16, 0]);
export const avi = (): Buffer => riff('AVI ', 'LIST', new Array(12).fill(0));

/** An ISO base media file whose `ftyp` box names `brand` (mp4, M4A, qt, heic, avif…). */
export const isoMedia = (brand: string): Buffer =>
  bytes(u32be(24), 'ftyp', brand.padEnd(4, ' '), u32be(0), brand.padEnd(4, ' '), 'isom');

/** A Matroska/WebM EBML header with the given DocType. */
export function ebml(docType: 'webm' | 'matroska'): Buffer {
  const doc = bytes([0x42, 0x82, 0x80 | docType.length], docType);
  const body = bytes(
    [0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01, 0x42, 0xf2, 0x81, 0x04, 0x42, 0xf3, 0x81, 0x08],
    doc,
    [0x42, 0x87, 0x81, 0x04, 0x42, 0x85, 0x81, 0x02]
  );
  return bytes([0x1a, 0x45, 0xdf, 0xa3, 0x80 | body.length], body);
}

/** An MPEG-1 Layer III frame header, optionally behind an ID3v2 tag. */
export const mp3 = ({ id3 = false } = {}): Buffer =>
  bytes(id3 ? bytes('ID3', [0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0a], new Array(10).fill(0)) : [], [0xff, 0xfb, 0x90, 0x64], new Array(413).fill(0));
/** An AAC ADTS frame header. */
export const aac = (): Buffer => bytes([0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc], new Array(16).fill(0));
export const flac = (): Buffer => bytes('fLaC', [0x80, 0x00, 0x00, 0x22], new Array(34).fill(0));
/** An Ogg page whose first packet is a Vorbis identification header. */
export const ogg = (): Buffer =>
  bytes('OggS', [0x00, 0x02], new Array(8).fill(0), u32(1), u32(0), u32(0), [0x01, 0x1e], [0x01], 'vorbis', new Array(23).fill(0));

export const svg = (prologue = ''): Buffer =>
  bytes(`${prologue}<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>`);
