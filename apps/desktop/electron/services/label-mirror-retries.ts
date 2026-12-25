/**
 * When a category label that has not reached the mail server is asked for again:
 * after 1, 2, 4 ... minutes, at most an hour. The poll asked every 30 seconds for as
 * long as the app ran, and wrote a line each time.
 *
 * For this run of the app only, and for each account by its storage: the label itself
 * stays recorded as waiting, so a restart tries it at once.
 */
const FIRST_WAIT_MS = 60_000;
const LONGEST_WAIT_MS = 60 * 60_000;

interface Wait { tries: number; until: number }
const waits = new WeakMap<object, Map<string, Wait>>();

/** This email's label did not reach the server, or is only queued: leave it alone for a while. */
export function waitWithLabel(storage: object, emailId: string, now = Date.now()): void {
  const own = waits.get(storage) ?? new Map<string, Wait>();
  waits.set(storage, own);
  const tries = (own.get(emailId)?.tries ?? 0) + 1;
  own.set(emailId, { tries, until: now + Math.min(FIRST_WAIT_MS * 2 ** (tries - 1), LONGEST_WAIT_MS) });
}

/** Done with this email's label: set, or never to be set. */
export function labelSettled(storage: object, emailId: string): void {
  waits.get(storage)?.delete(emailId);
}

/**
 * The next `limit` emails to label. `read` lists the waiting ones, newest first; it is
 * asked for more than `limit`, or a few that keep failing would hide all the others.
 */
export function labelsDue<T extends { id: string }>(storage: object, limit: number, read: (limit: number) => T[], now = Date.now()): T[] {
  const own = waits.get(storage);
  if (!own?.size) return read(limit);
  const rows = read(limit + own.size);
  const listed = new Set(rows.map((row) => row.id));
  for (const id of own.keys()) if (!listed.has(id)) own.delete(id); // deleted, or in Spam or Trash now
  return rows.filter((row) => (own.get(row.id)?.until ?? 0) <= now).slice(0, limit);
}
