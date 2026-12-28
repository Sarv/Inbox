/**
 * When work that is done once in a while per account last finished, kept in the
 * core DB so a restart does not start it all over.
 */
import { readMeta, writeMeta } from './core-db';

export const DAY_MS = 24 * 60 * 60_000;

/**
 * Every such mark; the account id follows. All of them in this one place,
 * because removing an account has to forget them all: the same account added
 * again starts with an empty mailbox. A version in a mark is raised to do its
 * work again for everybody.
 */
export const ACCOUNT_RUN_MARKS = {
  contactRecount: 'contact-recount:v1:',
  contactServiceNames: 'contact-service-names:v1:',
  contactDamagedNames: 'contact-damaged-names:v1:',
  agentLearning: 'agent-learning:v1:',
  // Not dates but lists, both of late-spam-filing.ts: the rows that wait to be
  // filed, and the messages that are never filed again.
  spamWaiting: 'spam-waiting:v1:',
  spamSettled: 'spam-settled:v1:',
} as const;

/** Did the work under this mark finish less than `ms` ago? THROWS when the mark cannot be read: that is not "never". */
export function ranWithin(key: string, ms: number): boolean {
  const last = Date.parse(readMeta(key) ?? '');
  // A date far in the future (the clock was wrong) must not hold it back for ever.
  return Math.abs(Date.now() - last) < ms;
}

/** Record that it finished now. THROWS when that cannot be written; it then simply runs again. */
export function markRan(key: string): void {
  writeMeta(key, new Date(Date.now()).toISOString());
}

/** Forget when anything ran for this account. THROWS when that cannot be written. */
export function forgetAccountRuns(accountId: string): void {
  for (const mark of Object.values(ACCOUNT_RUN_MARKS)) writeMeta(mark + accountId, null);
}
