/** Pure: how Settings → Folders sorts an account's folders into groups. */
import {
  classifyFolder,
  folderDisplayName,
  isAiLabelFolder,
  isSarvHost,
  isSystemCategoryFolder,
  type ClassifiableFolder,
  type KnownCategoryRef,
} from '../../config/folder-mapping';

type FolderGroupId = 'system' | 'own' | 'ai';

export interface FolderGroup<F> {
  id: FolderGroupId;
  title: string;
  folders: { folder: F; label: string }[];
}

const GROUPS: readonly { id: FolderGroupId; title: string }[] = [
  { id: 'system', title: 'Mail folders' },
  { id: 'own', title: 'Your folders' },
  { id: 'ai', title: 'AI category folders' },
];

/** The order people know them in; the rest of the system folders follow by name. */
const SYSTEM_ORDER: readonly string[] = ['inbox', 'drafts', 'sent', 'archive', 'spam', 'trash'];

function groupOf(folder: ClassifiableFolder, categories: readonly KnownCategoryRef[]): FolderGroupId {
  const role = classifyFolder(folder);
  // A role first: a category can be called Spam, and the Spam folder is not one.
  if (role && SYSTEM_ORDER.includes(role)) return 'system';
  if (isAiLabelFolder(folder.path) || isSystemCategoryFolder(folder.path, categories)) return 'ai';
  return role ? 'system' : 'own';
}

/**
 * The folders in groups, empty ones left out: the mailbox's own, the ones the
 * user made, and the ones that hold AI categories. A folder is only taken for a
 * category by its bare name on Sarv's own mail server, which makes them that
 * way; anywhere else a folder called "Promotions" is the user's.
 */
export function groupFolders<F extends ClassifiableFolder & { name: string }>(
  folders: readonly F[],
  host: string | null | undefined,
  categories: readonly KnownCategoryRef[],
): FolderGroup<F>[] {
  const known = isSarvHost(host) ? categories : [];
  const shownAs = folders.map((folder) => folderDisplayName(folder));
  const rows = folders.map((folder, at) => {
    const id = groupOf(folder, known);
    // Two folders with one name ("Sent" twice, or "2025" under two others) are told apart by their path.
    const twice = shownAs.indexOf(shownAs[at]) !== shownAs.lastIndexOf(shownAs[at]);
    const name = id === 'system' ? shownAs[at] : folder.path;
    return { folder, id, label: id === 'system' && twice && folder.path !== name ? `${name} (${folder.path})` : name };
  });
  const rank = (row: (typeof rows)[number]): number => {
    const at = SYSTEM_ORDER.indexOf(classifyFolder(row.folder) ?? '');
    return row.id !== 'system' || at < 0 ? SYSTEM_ORDER.length : at;
  };
  return GROUPS.map((group) => ({
    ...group,
    folders: rows
      .filter((row) => row.id === group.id)
      .sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label))
      .map(({ folder, label }) => ({ folder, label })),
  })).filter((group) => group.folders.length > 0);
}
