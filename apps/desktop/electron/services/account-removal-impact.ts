import { classifyFolder, classifySend, withTimeout } from '@sarvinbox/core';

import { requireAccountStorage } from './account-target';
import { listUnsentMessages } from './compose-journal';

/**
 * What removing an account deletes besides its cached mail. All of it lives only
 * on this computer, so adding the account again brings none of it back: the
 * remove dialog says the numbers first.
 */
export interface AccountRemovalImpact {
  /** In the Outbox: queued, held for the undo time, retrying, or being sent now. */
  waiting: number;
  /** Set to go out at a time the user chose. */
  scheduled: number;
  /** Given up on; in the Outbox until the user retries or discards them. */
  failed: number;
  /** Still being written, or left unsent by a crash or a quit: in the journal, and on no server. */
  unfinished: number;
  /** In the Drafts folder here and on no server: written while it could not be reached, or refused by it. */
  localDrafts: number;
  filters: number;
  labels: number;
  /** Snoozed conversations. */
  snoozes: number;
  /** Follow-up reminders still open. */
  followUps: number;
}

const COUNT_TIMEOUT_MS = 10_000;

/** Rows of the Drafts folder that no server ever had: UID 0. NULL is a draft the server has, under a number not known here. */
async function countLocalDrafts(storage: Awaited<ReturnType<typeof requireAccountStorage>>): Promise<number> {
  const folders = (await storage.getFolders()).filter((folder) => classifyFolder(folder) === 'drafts').map((folder) => folder.id);
  const { db } = storage as unknown as { db: { prepare: (sql: string) => { get: (ids: string) => unknown } } };
  return (db.prepare('SELECT COUNT(*) AS n FROM emails WHERE uid = 0 AND folder_id IN (SELECT value FROM json_each(?))').get(JSON.stringify(folders)) as { n: number }).n;
}

/**
 * Count what goes with `accountId`: exactly that account's database, and its
 * entries in the journal of messages being written. THROWS when any of it cannot
 * be read (or takes too long): a zero here would tell the user nothing is lost.
 */
export function accountRemovalImpact(accountId: string): Promise<AccountRemovalImpact> {
  const count = async (): Promise<AccountRemovalImpact> => {
    const storage = await requireAccountStorage(accountId);
    const now = Math.floor(Date.now() / 1000);
    // 'sent': the server has the message, only its copy in Sent is still owed.
    const kinds = (await storage.getAllSends()).map((send) => classifySend(send, now)).filter((kind) => kind !== 'sent');
    const scheduled = kinds.filter((kind) => kind === 'scheduled').length;
    const failed = kinds.filter((kind) => kind === 'failed').length;
    return {
      waiting: kinds.length - scheduled - failed,
      scheduled,
      failed,
      unfinished: listUnsentMessages().filter((message) => message.accountId === accountId).length,
      localDrafts: await countLocalDrafts(storage),
      filters: (await storage.getFilterRules()).length,
      labels: (await storage.getLabels()).length,
      snoozes: await storage.getSnoozedCount(),
      followUps: (await storage.listOpenFollowUps()).length,
    };
  };
  return withTimeout(count(), COUNT_TIMEOUT_MS, 'Counting what an account removal deletes took too long');
}
