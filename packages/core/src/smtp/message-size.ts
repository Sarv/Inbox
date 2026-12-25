import type { SendEmailOptions } from '../types/smtp';

const MEGABYTE = 1024 * 1024;

/**
 * The two things of a conversation with a mail server that nodemailer keeps to
 * itself, read from what it reports to its logger:
 *
 *   * the largest message the server takes, as it says when it is greeted
 *     (`250-SIZE 26214400`, RFC 1870);
 *   * `onHandedOver`: that the whole message is out, its closing dot included,
 *     and only the server's answer is missing. nodemailer's own stream events
 *     come before the bytes have left, so they do not say it.
 *
 * Everything else of the conversation names people and is dropped: nothing
 * given to this listener may be logged.
 */
export function serverSizeListener(onLimit: (bytes: number) => void, onHandedOver: () => void = () => {}) {
  const ignore = (): void => {};
  return {
    trace: ignore, warn: ignore, error: ignore, fatal: ignore,
    info(entry?: { tnx?: string }): void {
      if (entry?.tnx === 'message') onHandedOver();
    },
    debug(entry: { tnx?: string }, line: unknown): void {
      if (entry?.tnx !== 'server' || typeof line !== 'string') return;
      const bytes = Number(/^250[ -]SIZE[ \t]+(\d+)/im.exec(line)?.[1]);
      if (bytes > 0) onLimit(bytes);
    },
  };
}

/** Files travel as base64 text in lines of 76 characters, each with its line end. */
const asLines = (characters: number): number => characters + 2 * Math.ceil(characters / 76);

/** How large a message will at least be on its way to the server, in bytes. Counts only; the message is not built. */
export function leastMessageBytes({ body, htmlBody, attachments }: Pick<SendEmailOptions, 'body' | 'htmlBody' | 'attachments'>): number {
  const files = (attachments ?? []).reduce((total, { content, encoding }) => {
    if (typeof content === 'string' && encoding !== 'base64') return total + content.length;
    return total + asLines(typeof content === 'string' ? content.length : Math.ceil((content?.length ?? 0) / 3) * 4);
  }, 0);
  return (body?.length ?? 0) + (htmlBody?.length ?? 0) + files;
}

/** What the user reads when a message is larger than the server takes; `limit` in bytes, when the server named one. */
export const tooLargeMessage = (limit?: number | null): string =>
  `This message is larger than ${limit && limit >= MEGABYTE ? `the ${Math.floor(limit / MEGABYTE)} MB your mail server accepts` : 'your mail server accepts'}. Remove or shrink some files and send it again.`;
