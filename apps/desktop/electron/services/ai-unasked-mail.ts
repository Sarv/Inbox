/**
 * Mail that was closed without the AI ever being asked, because AI Assist was off.
 * Opened again when it is switched on, and by "Process More": without this it stayed
 * unsorted for good, and the button said nothing.
 */
import type { SQLiteStorage } from '@sarvinbox/storage-node';

import { storedAiVerdicts } from './filter-ai-skip';

/** This many answers of the filters between two breaks for the rest of the app. */
const FILTER_CHUNK = 50;

/**
 * Among the newest `recent` emails of one account. Not the mail a filter keeps from the
 * AI: it was closed the same way. THROWS when the filters or the mailbox cannot be read:
 * nothing is opened then, and the next "Process More" asks again. Returns how many were.
 */
export async function queueUnaskedMail(storage: SQLiteStorage, recent: number): Promise<number> {
  const { agent } = storage.getRepositories();
  const closed = agent.listClosedUnasked(recent);
  if (closed.length === 0) return 0;
  const verdictOf = await storedAiVerdicts(storage);
  const open: string[] = [];
  for (const [index, id] of closed.entries()) {
    if (index > 0 && index % FILTER_CHUNK === 0) await new Promise((resolve) => { setImmediate(resolve); });
    if (verdictOf(id) === 'run') open.push(id);
  }
  return agent.queueClosedUnasked(open);
}
