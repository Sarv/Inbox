/**
 * The text of a file whose encoding nobody told us. The attachment bytes come
 * without the charset the mail may have named. UTF-8 is checked strictly, since
 * text in another encoding is almost never valid UTF-8 by accident; what is not
 * UTF-8 is read as windows-1252, which has no invalid byte and is what older
 * programs on a Western system wrote. A UTF-16 file says so in its first two bytes.
 *
 * `cut`: the bytes end where a size limit cut them, maybe inside a character.
 */
export function decodeTextFile(buffer: ArrayBuffer, cut = false): string {
  const [first, second] = new Uint8Array(buffer, 0, Math.min(2, buffer.byteLength));
  if (first === 0xff && second === 0xfe) return new TextDecoder('utf-16le').decode(buffer);
  if (first === 0xfe && second === 0xff) return new TextDecoder('utf-16be').decode(buffer);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer, { stream: cut });
  } catch {
    return new TextDecoder('windows-1252').decode(buffer);
  }
}
