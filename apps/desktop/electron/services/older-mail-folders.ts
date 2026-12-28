import { isSpamFolder, isTrashFolder, type FolderRecord } from '@sarvinbox/core';

type ArchiveFolder = Pick<FolderRecord, 'path' | 'name' | 'specialUse'>;

/**
 * Folders the historical ARCHIVE skips: Trash/Spam hold deleted/junk mail, so
 * there is no point paging their back catalogue in for search.
 *
 * This is NOT the drain's rule. Archiving history and repairing holes are
 * different questions: see `drainableFolders` in backfill-scheduler.ts, which
 * keeps Trash.
 */
export function isArchiveExcludedFolder(folder: ArchiveFolder): boolean {
  return isTrashFolder(folder) || isSpamFolder(folder);
}

/**
 * Whether the app pages a folder's older mail in at all. Only then does "not
 * complete yet" mean that more is coming: the backfill never marks the others
 * complete, so a note about them would stay for ever.
 */
export function getsOlderMail(folder: ArchiveFolder & Pick<FolderRecord, 'subscribed' | 'syncEnabled'>): boolean {
  return folder.subscribed !== false && folder.syncEnabled !== false && !isArchiveExcludedFolder(folder);
}
