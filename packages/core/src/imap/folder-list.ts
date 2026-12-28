// What the server's folder list says about the folders stored here: which of
// them have another name now, and which are gone.
//
// A list knows paths only. A folder that another mail program renamed looks like
// one that is gone and one that is new, and mail kept under the old name could be
// neither read nor filed any more.

import type { IIMAPClient, IMAPFolder } from '../types/imap';
import type { FolderRecord } from '../types/models';
import type { IEmailStorage } from '../types/storage';
import { failureCause } from '../utils/error-diagnostic';
import { yieldToEventLoop } from '../utils/event-loop';
import { refreshCountsForFolders } from '../utils/folder-counts';
import { generateExactFolderId, generateFolderId } from '../utils/id';
import { folderLogLabel } from '../utils/log-labels';
import { logger } from '../utils/logger';
import { messageIdKey } from '../utils/message-id';
import { usableUidValidity } from '../utils/uid-validity';

import { isMailboxMissing, isServerRefusal, isTransientFailure } from './imap-errors';
import { ENVELOPE_ONLY, isServerMessageId } from './message-lookup';
import { withFolderSelected } from './with-folder';

/** Lists in a row a folder has to be missing from before its mail is let go. */
const GONE_AFTER_LISTS = 2;
/** Mails compared before a new folder is taken for a renamed one. */
const MAILS_COMPARED = 10;
/** New folders opened, for each folder that is missing, to compare them. */
const FOLDERS_COMPARED = 5;
/** Rows per database step: the app stays usable while a large folder goes. */
const ROWS_PER_STEP = 500;

type Named = Pick<FolderRecord, 'id' | 'path'>;

/** The one name that is the same folder in any capitals (RFC 3501). */
const isInbox = (path: string): boolean => path.toUpperCase() === 'INBOX';
const inCapitalsOf = (path: string) => (other: { path: string }): boolean => other.path.toLowerCase() === path.toLowerCase();

/**
 * The folder id of each listed path: the one it is stored under, or a new one.
 * The usual id ignores capitals and names of folders do not, so of two that
 * differ in capitals only the second gets an id of its own.
 */
export function folderIdsFor(paths: string[], known: Named[]): Map<string, string> {
  const ids = new Map(known.map((folder) => [folder.path, folder.id]));
  const taken = new Set(ids.values());
  const inbox = known.find((folder) => isInbox(folder.path));
  for (const path of paths) {
    if (inbox && isInbox(path)) ids.set(path, inbox.id);
    if (ids.has(path)) continue;
    const usual = generateFolderId(path);
    const id = taken.has(usual) ? generateExactFolderId(path) : usual;
    ids.set(path, id);
    taken.add(id);
  }
  return ids;
}

/**
 * Some of a folder's mails, by UID, with their Message-ID key: what tells this
 * folder from another one under the same name, or finds it under a new one. The
 * first, the last and some between: a copy of the folder numbers its mail anew,
 * and differs at the end.
 */
export async function mailsToCompare(storage: Pick<IEmailStorage, 'getRowIdentities'>, folderId: string): Promise<Map<number, string>> {
  const rows = (await storage.getRowIdentities?.({ folderId }) ?? [])
    .filter((row) => (row.uid ?? 0) > 0 && isServerMessageId(row.messageId))
    .sort((a, b) => a.uid! - b.uid!);
  if (rows.length === 0) return new Map();
  return new Map(Array.from({ length: MAILS_COMPARED }, (_, i) => rows[Math.round((i * (rows.length - 1)) / (MAILS_COMPARED - 1))])
    .map((row) => [row.uid!, messageIdKey(row.messageId)]));
}

/** Follows the folders of one account from list to list. */
export class FolderListFollower {
  /** Lists in a row each folder was missing from, by folder id. */
  private readonly missedLists = new Map<string, number>();
  /** Folders whose comparison broke off once, by id. */
  private readonly brokenOff = new Set<string>();

  /** `onRenamed`: called right after a folder took its new name, for what else knows it by the old one. */
  constructor(private readonly onRenamed: (from: string, to: string) => void) {}

  /**
   * Bring the stored folders (`known`) in line with `listed`, the complete list
   * of the server, before it is stored:
   *
   *  - a folder that was renamed takes its new name, with all its mail. In other
   *    capitals the name says so itself; another name is proven by the mail (the
   *    same messages under the same UIDs, and the same UIDVALIDITY where one is known);
   *  - a folder that is gone lets go of its mail. What is known to be in another
   *    folder too goes there, the rest leaves, as it does when another device
   *    deletes it. Only a folder that two lists in a row did not have, and that
   *    the server then says does not exist.
   *
   * A list without an Inbox is not a complete one and says nothing. Throws when
   * the connection breaks before a new folder could be compared: stored as a new
   * one it would never be the old one again. The second time it does.
   *
   * @returns the stored folders as they are called now.
   */
  async follow(listed: IMAPFolder[], known: FolderRecord[], storage: IEmailStorage, client?: IIMAPClient): Promise<Named[]> {
    if (!listed.some((folder) => isInbox(folder.path))) return known;
    const names = new Map(known.map((folder) => [folder.id, folder.path]));
    const asNamedNow = (): Named[] => [...names].map(([id, path]) => ({ id, path }));
    const selectable = listed.filter((folder) => folder.selectable !== false);
    const isListed = new Set(selectable.map((folder) => folder.path));
    const isKnown = new Set(known.map((folder) => folder.path));
    let missing = known.filter((folder) => !isListed.has(folder.path));
    let fresh = selectable.filter((folder) => !isKnown.has(folder.path));

    const rename = async (folder: FolderRecord, to: IMAPFolder): Promise<void> => {
      const from = folder.path;
      if (!await storage.renameFolder?.(folder.id, { path: to.path, name: to.name })) return;
      logger.info(`Folder ${folderLogLabel(from)} is called ${folderLogLabel(to.path)} on the server now`);
      names.set(folder.id, to.path);
      this.onRenamed(from, to.path);
      missing = missing.filter((other) => other !== folder);
      fresh = fresh.filter((other) => other !== to);
    };

    // The Inbox has one name in any capitals: it is neither renamed nor gone.
    missing = missing.filter((folder) => !isInbox(folder.path));
    for (const folder of missing) {
      const others = fresh.filter(inCapitalsOf(folder.path));
      if (others.length === 1 && missing.filter(inCapitalsOf(folder.path)).length === 1) await rename(folder, others[0]);
    }

    const isGone = new Set(missing.map((folder) => folder.id));
    for (const id of this.missedLists.keys()) if (!isGone.has(id)) this.missedLists.delete(id);
    if (!client) return asNamedNow();

    if (storage.renameFolder && storage.getRowIdentities) {
      const statuses = new Map<string, Promise<number | null>>();
      const numberingOf = (path: string): Promise<number | null> => {
        if (!statuses.has(path)) statuses.set(path, client.getFolderStatus(path).then((status) => usableUidValidity(status.uidValidity)));
        return statuses.get(path)!;
      };
      for (const folder of missing) {
        if (fresh.length === 0) break;
        const to = await this.nowCalled(folder, fresh, numberingOf, storage, client);
        if (to) await rename(folder, to);
      }
    }
    for (const folder of missing) await this.letGoWhenGone(folder, listed, storage, client);
    return asNamedNow();
  }

  /** The new folder that holds the mail of `folder`, or null. */
  private async nowCalled(
    folder: FolderRecord,
    fresh: IMAPFolder[],
    numberingOf: (path: string) => Promise<number | null>,
    storage: IEmailStorage,
    client: IIMAPClient,
  ): Promise<IMAPFolder | null> {
    // Null for a folder whose mail came in through the background download alone.
    const numbering = usableUidValidity(folder.uidValidity);
    const mails = await mailsToCompare(storage, folder.id);
    if (mails.size === 0) return null;
    // Its parent was renamed, most likely: then its own name is the same.
    const likelyFirst = [...fresh].sort((a, b) => Number(b.name === folder.name) - Number(a.name === folder.name));
    let compared = 0;
    for (const candidate of likelyFirst) {
      try {
        if (numbering !== null && await numberingOf(candidate.path) !== numbering) continue;
        if (++compared > FOLDERS_COMPARED) return null;
        const there = await withFolderSelected(client, candidate.path, () =>
          client.fetchMessagesByUID([...mails.keys()], ENVELOPE_ONLY));
        const ours = there.filter((message) => mails.has(message.uid));
        // One that is not there may have been deleted since; another mail under its UID says "not this folder".
        const isEnough = numbering === null ? ours.length === mails.size : ours.length > 0;
        if (isEnough && ours.every((message) => messageIdKey(message.envelope?.messageId) === mails.get(message.uid))) {
          this.brokenOff.delete(folder.id);
          return candidate;
        }
      } catch (error) {
        logger.warn(`Could not compare ${folderLogLabel(candidate.path)} with ${folderLogLabel(folder.path)}, which the server does not list any more: ${failureCause(error)}`);
        if (!isTransientFailure(error)) continue;
        if (this.brokenOff.delete(folder.id)) return null;
        this.brokenOff.add(folder.id);
        throw error;
      }
    }
    return null;
  }

  /** Let the mail of a folder go once it is proven gone. A failure leaves it all as it is, for the next list. */
  private async letGoWhenGone(folder: FolderRecord, listed: IMAPFolder[], storage: IEmailStorage, client: IIMAPClient): Promise<void> {
    const missed = (this.missedLists.get(folder.id) ?? 0) + 1;
    this.missedLists.set(folder.id, missed);
    if (missed < GONE_AFTER_LISTS || !storage.getRowIdentities) return;
    try {
      const rows = await storage.getRowIdentities({ folderId: folder.id });
      if (rows.length === 0) return; // nothing in it: the list takes it away
      try {
        await withFolderSelected(client, folder.path, async () => undefined);
        this.missedLists.delete(folder.id); // not listed, and there all the same
        return;
      } catch (error) {
        // Listed as a mere container of other folders, a refusal is what says it holds no mail.
        const isContainer = listed.some((other) => other.path === folder.path);
        if (!isMailboxMissing(error) && !(isContainer && isServerRefusal(error))) throw error;
      }
      await letGo(folder, rows, storage);
    } catch (error) {
      logger.warn(`Could not tell whether ${folderLogLabel(folder.path)} is gone from the server: ${failureCause(error)}`);
    }
  }
}

/** Take the mail out of a folder that is gone. */
async function letGo(
  folder: FolderRecord,
  rows: Array<{ id: string; uid: number | null; messageId: string }>,
  storage: IEmailStorage,
): Promise<void> {
  const waiting = new Set((await storage.getPendingOperationMessageIds?.() ?? []).map(messageIdKey));
  // Uid 0: on this computer alone, so nothing would bring it back. No UID yet and
  // an action waiting: on its way into this folder, the server has it elsewhere.
  const leaving = rows
    .filter((row) => (row.uid === null ? !waiting.has(messageIdKey(row.messageId)) : row.uid > 0))
    .map((row) => row.id);
  let deleted = 0;
  const into = new Set<string>();
  for (let at = 0; at < leaving.length; at += ROWS_PER_STEP) {
    const step = leaving.slice(at, at + ROWS_PER_STEP);
    deleted += (await storage.unlinkOrDeleteEmailsFromFolder(step, folder.id)).deleted;
    for (const row of await storage.getRowIdentities!({ ids: step })) into.add(row.folderId);
    await yieldToEventLoop();
  }
  logger.info(`Folder ${folderLogLabel(folder.path)} is gone from the server: ${deleted} of its messages left, ${leaving.length - deleted} are in ${into.size} other folder(s), ${rows.length - leaving.length} stay`);
  // Read these again though nothing arrived: their new mail has no number here yet.
  for (const id of into) await storage.updateFolder(id, { lastKnownUidnext: null } as Partial<FolderRecord>);
  const paths = (await storage.getFolders()).filter((other) => into.has(other.id) || other.id === folder.id).map((other) => other.path);
  await refreshCountsForFolders(storage, new Set(paths), 'a folder that is gone from the server');
}
