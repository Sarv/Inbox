/**
 * Every file a message's source carries, byte for byte, for the scan before a
 * whole message is saved as an .eml ("Download message").
 *
 * Read from the source itself, not from the reader's list or the server's: what
 * another mail program may take out of the saved file includes parts neither of
 * them lists (a picture of the page, a named text part shown as text), and two
 * files may share one name. Only the message's own words are left out.
 */
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { finished } from 'node:stream/promises';

import { Splitter, type MimeNode, type SplitterChunk } from '@zone-eu/mailsplit';

import { madeUpPartName } from '../utils/attachment-parts';

import { base64DecodeShort } from './body-structure';

export interface SourceFile {
  name: string;
  contentType: string;
  content: Buffer;
}

export interface SourceFiles {
  /** The files that hold anything, in the order of the message. */
  files: SourceFile[];
  /**
   * A part holds bytes that this reader and another mail program could take
   * apart differently (an encoding nobody defines, broken base64, a multipart
   * without its parts): what `files` says about it cannot be relied on.
   */
  unreadable: boolean;
  /** It carries OpenPGP (PGP/MIME) ciphertext. */
  encrypted: boolean;
}

/** What a mail program shows as the message itself, when the part has no name and is not marked as a file. */
const OWN_WORDS = /^(?:text\/(?:plain|html|calendar|enriched|richtext|x-amp-html|watch-html)|message\/(?:delivery-status|disposition-notification))$/;

/** RFC 2045's transfer encodings; `''` is 7bit. */
const KNOWN_ENCODINGS: ReadonlySet<string> = new Set(['', '7bit', '8bit', 'binary', 'quoted-printable', 'base64']);

const isBlank = (bytes: Buffer): boolean => bytes.every((byte) => byte === 0x20 || (byte >= 0x09 && byte <= 0x0d));

/** A type without its subtype is no type: RFC 2045 reads it as plain text. */
const isOwnWords = (node: MimeNode): boolean =>
  !node.filename && node.disposition !== 'attachment' && (!node.contentType || !node.contentType.includes('/') || OWN_WORDS.test(node.contentType));

/** The whole walk rejects for a source that is not MIME at all (a header block without end, thousands of parts). */
export async function readSourceFiles(source: Buffer): Promise<SourceFiles> {
  if (!Buffer.isBuffer(source)) throw new TypeError('readSourceFiles: source must be a Buffer');
  const leaves = new Map<MimeNode, Buffer[]>();
  /** Containers whose first part has not come yet, with what stood in its place. */
  const childless = new Map<MimeNode, Buffer[]>();
  let encrypted = false;

  const splitter = new Splitter();
  splitter.on('data', (chunk: SplitterChunk) => {
    if (chunk.type === 'node') {
      if (chunk.parentNode) childless.delete(chunk.parentNode);
      if (chunk.contentType === 'multipart/encrypted' || chunk.contentType === 'application/pgp-encrypted') encrypted = true;
      if (chunk.multipart) childless.set(chunk, []);
      // An inline message is taken apart like the one it is in.
      else if (!chunk.messageNode) leaves.set(chunk, []);
    } else {
      (chunk.type === 'body' ? leaves : childless).get(chunk.node)?.push(chunk.value);
    }
  });
  Readable.from([source]).pipe(splitter);
  await finished(splitter);

  const files: SourceFile[] = [];
  let unreadable = [...childless.values()].some((pieces) => !isBlank(Buffer.concat(pieces)));
  for (const [node, pieces] of leaves) {
    const raw = Buffer.concat(pieces);
    if (isOwnWords(node) || isBlank(raw)) continue;
    const encoding = node.encoding || '';
    const decoder = node.getDecoder();
    decoder.end(raw);
    const content = await buffer(decoder);
    if (!KNOWN_ENCODINGS.has(encoding) || content.length === 0 || base64DecodeShort(encoding, raw.length, content.length)) unreadable = true;
    const contentType = node.contentType || 'application/octet-stream';
    const partId = (node.partNr || []).filter((item) => typeof item === 'number').join('.');
    files.push({ name: node.filename || madeUpPartName(partId, contentType), contentType, content });
  }
  return { files, unreadable, encrypted };
}
