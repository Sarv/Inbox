/**
 * Whether a stored body is really a message's SOURCE (its headers and its
 * encoded parts) and not something anybody wrote.
 *
 * Older builds stored the source as the body when a message had no text at all
 * (a scan, a photo, a bare invitation), so the reader showed `Received:` lines
 * and base64. Judged by the header block a source must begin with: every line up
 * to the first blank one is a header field or its continuation, and the fields
 * only a mail system writes are among them. Mail that quotes headers in its text
 * starts with words of its own, or lacks those fields; being wrong costs one
 * more download of that message, never its content.
 *
 * No library: this asks whether text IS a header block, which a parser that
 * accepts anything cannot answer.
 */
export function looksLikeMessageSource(text: string): boolean {
  // Only the beginning is ever needed, however long the message is.
  const lines = text.slice(0, HEADER_BLOCK_CHARS).split('\n');
  // A block cut off by the limit ends in half a line: leave that one out.
  if (text.length > HEADER_BLOCK_CHARS) lines.pop();
  const fields = new Set<string>();
  for (const [index, line] of lines.entries()) {
    if (line === '' || line === '\r') break;
    if (index > 0 && (line[0] === ' ' || line[0] === '\t')) continue;
    const field = /^([!-9;-~]{1,76}):/.exec(line);
    // A first line that is only a label ("Look:") is somebody's own words.
    if (!field || (index === 0 && line.slice(field[0].length).trim() === '')) return false;
    fields.add(field[1]!.toLowerCase());
  }
  const written = ['from', 'date', 'subject', 'to', 'message-id'].filter((name) => fields.has(name)).length;
  const bySystem = ['received', 'return-path', 'mime-version', 'content-type', 'dkim-signature', 'delivered-to']
    .filter((name) => fields.has(name)).length;
  return written >= 2 && bySystem >= 1;
}

/** Enough for any real header block, DKIM and ARC signatures included. */
export const HEADER_BLOCK_CHARS = 64 * 1024;
