import type { IMAPFolder } from '../types/imap';

/** Every folder of a `listFolders()` tree in one list, parents before children. */
export function flattenFolders(folders: IMAPFolder[]): IMAPFolder[] {
  return folders.flatMap((folder) => [folder, ...flattenFolders(folder.children ?? [])]);
}
