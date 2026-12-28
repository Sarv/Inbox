/**
 * Which messages the reader was shown since the app started, so that work in the
 * background does not take a message away that somebody has looked at. In memory only:
 * such work decides about a message shortly after its text arrives, once.
 */

/** Nobody opens this many between two looks; it only bounds the memory. */
export const OPENED_REMEMBERED = 2_000;

const opened = new Set<string>();

/** The window asked for these messages to show them. */
export function noteMailOpened(emailIds: Iterable<string>): void {
  for (const id of emailIds) {
    opened.delete(id); // to the end: the oldest is forgotten first
    opened.add(id);
  }
  for (const id of opened) {
    if (opened.size <= OPENED_REMEMBERED) break;
    opened.delete(id);
  }
}

export const wasOpened = (emailId: string): boolean => opened.has(emailId);
