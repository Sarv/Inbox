/**
 * Cap a string by cutting its middle out, keeping the head and the tail: the
 * start and the end of a long text are usually what tells it apart (a URL's
 * host and its last path segment, a message's greeting and its sign-off).
 *
 * The result is at most `maxChars` long (never below head + marker + tail of
 * one character each), with `marker` where the cut was. Whitespace hugging the
 * cut is trimmed so a prose excerpt does not show a ragged gap.
 *
 * Used by the AI excerpting (renderer, `@sarvinbox/core/truncate-middle`) and by
 * main's external-link warning, which shows a long address in a dialog.
 * Pure and import-free, so the renderer can deep-import it.
 */
export function truncateMiddle(text: string, maxChars: number, marker = ' […] '): string {
  if (text.length <= maxChars) return text;
  const keep = Math.max(maxChars - marker.length, 2);
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return text.slice(0, head).trimEnd() + marker + text.slice(text.length - tail).trimStart();
}
