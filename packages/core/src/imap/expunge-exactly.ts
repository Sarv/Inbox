// Permanently delete exactly the given messages — never anyone else's.

import { IMAPError, type IIMAPClient } from '../types/imap';
import { failureCause } from '../utils/error-diagnostic';
import { folderLogLabel } from '../utils/log-labels';
import { logger } from '../utils/logger';

/** What `expungeExactly` needs of a connection. */
export type ExpungeClient = Pick<IIMAPClient, 'deleteMessages' | 'search' | 'expunge' | 'addFlags' | 'removeFlags'>
  & Partial<Pick<IIMAPClient, 'expungeUids' | 'hasCapability'>>;

/**
 * Permanently delete exactly `uids` in the mailbox the caller has selected
 * (and holds selected — run it inside a `withFolderSelected` section).
 *
 * A plain EXPUNGE removes EVERY message marked \Deleted in the mailbox —
 * including mail another client marked deleted and kept (IMAP clients that
 * "mark for deletion" leave exactly that). With UIDPLUS, `UID EXPUNGE`
 * removes only these. Without it, the plain EXPUNGE is the only one there is,
 * so any OTHER \Deleted messages are unmarked for its duration and marked
 * again right after: the EXPUNGE can then remove only what was asked for. If
 * the connection drops in between, those messages are left unmarked — still
 * there, never removed; nothing of anyone's is lost.
 *
 * And it checks before it sends that plain EXPUNGE, instead of trusting the
 * STOREs that set it up: what is marked \Deleted must be these UIDs and
 * nothing else, and none of them that still exists may be unmarked. A STORE
 * the server refused, a mark another client set in the meantime, or a SEARCH
 * that could not be read stops it here, with the other mail marked again —
 * never a reported success for a delete that did not happen, never another
 * client's mail purged. (A mark set by someone else in the one round trip
 * between that check and the EXPUNGE cannot be seen by any client without
 * UIDPLUS.)
 *
 * Throws when the server refuses the delete; a failure to mark the others
 * again does not fail it (the user's message is gone by then).
 */
export async function expungeExactly(client: ExpungeClient, uids: number[], folderPath: string): Promise<void> {
  if (uids.length === 0) return;
  if (typeof client.expungeUids === 'function' && typeof client.hasCapability === 'function' && client.hasCapability('UIDPLUS')) {
    await client.expungeUids(uids);
    return;
  }
  await client.deleteMessages(uids);
  const mine = new Set(uids);
  const others = (await client.search({ deleted: true })).filter((uid) => !mine.has(uid));
  if (others.length > 0) {
    logger.info(`[Expunge] ${folderLogLabel(folderPath)}: no UIDPLUS; keeping ${others.length} other message(s) marked deleted out of the EXPUNGE`);
  }
  try {
    if (others.length > 0) await client.removeFlags(others, ['\\Deleted']);
    await onlyTargetsMarked(client, uids, mine, folderPath);
    await client.expunge();
  } finally {
    if (others.length > 0) {
      await client.addFlags(others, ['\\Deleted']).catch((error: unknown) => {
        logger.warn(`[Expunge] ${folderLogLabel(folderPath)}: could not mark ${others.length} other message(s) deleted again: ${failureCause(error)}`);
      });
    }
  }
}

/**
 * Throw unless the plain EXPUNGE about to run would remove exactly `uids`:
 * nothing else marked \Deleted, and every one of them that still exists
 * marked. A UID that no longer exists (an earlier run already removed it, or
 * another client did) is neither, so an idempotent re-run still passes.
 */
async function onlyTargetsMarked(client: ExpungeClient, uids: number[], mine: Set<number>, folderPath: string): Promise<void> {
  const strays = (await client.search({ deleted: true })).filter((uid) => !mine.has(uid));
  if (strays.length > 0) {
    logger.warn(`[Expunge] ${folderLogLabel(folderPath)}: ${strays.length} other message(s) still marked deleted; not expunging`);
    throw new IMAPError('Other messages in this folder are marked deleted; the delete was not sent', 'EXPUNGE_NOT_EXACT');
  }
  const unmarked = await client.search({ uid: uids, undeleted: true });
  if (unmarked.length > 0) {
    logger.warn(`[Expunge] ${folderLogLabel(folderPath)}: ${unmarked.length} of ${uids.length} message(s) were not marked deleted; not expunging`);
    throw new IMAPError('The server did not mark the messages deleted', 'DELETE_NOT_APPLIED');
  }
}
