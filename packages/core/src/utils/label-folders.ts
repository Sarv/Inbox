import type { Label } from '../types/labels';
import type { IEmailStorage } from '../types/storage';

import { hasTag, sanitizeTagName } from './tags';

/**
 * Which folders of the mail server are a label's ("Show in webmail"), and which
 * mail that makes the label's. Mail filed in such a folder by another device has
 * the folder's path on it, not the label's name, and on a server that keeps every
 * folder below INBOX the two differ ("INBOX.Members"). Without the folder the mail
 * is in no list: the folder is not shown among the folders, being the label.
 *
 * One rule for the store, main and the window.
 */

interface ServerFolder { path: string }

/** How an account's server parts the names of nested folders. Its root says it; without one, any nested name does. */
function separatorOf(paths: string[]): string {
  const root = paths.find((path) => /^inbox[./\\]./i.test(path));
  return root ? root.charAt(5) : paths.some((path) => path.includes('/')) ? '/' : '.';
}

/**
 * Finds the folders of one label among an account's. Named as
 * `createServerLabel` names them (the parts of the label joined by the server's
 * separator, which stands as `-` inside a part) with or without the INBOX root
 * some servers put before every folder. One that an earlier version created with
 * the label's name as it is counts too.
 */
export function labelFolderFinder<F extends ServerFolder>(folders: readonly F[]): (labelName: string) => F[] {
  const byPath = new Map(folders.map((folder) => [folder.path.toLowerCase(), folder]));
  const separator = separatorOf([...byPath.keys()]);
  return (labelName) => {
    const name = labelName.toLowerCase();
    const written = name.split('/').map((part) => part.split(separator).join('-')).join(separator);
    return [...new Set([name, written].flatMap((path) => byPath.get(path) ?? byPath.get(`inbox${separator}${path}`) ?? []))];
  };
}

/** The paths of the folders that are these labels: listed under Labels, not once more among the folders. */
export function labelFolderPaths(folders: readonly ServerFolder[], labelNames: readonly string[]): Set<string> {
  const foldersOf = labelFolderFinder(folders);
  return new Set(labelNames.flatMap((name) => foldersOf(name).map((folder) => folder.path)));
}

/** The tags that put mail under a label: its own, and the paths of its folders on the server. */
export const tagsOfLabel = ({ name, serverFolders }: Pick<Label, 'name' | 'serverFolders'>): string[] =>
  [...new Set([sanitizeTagName(name), ...(serverFolders ?? []).map((folder) => folder.path)])];

/** Whether mail with these tags is a label's. */
export const isUnderLabel = (tags: string | null | undefined, label: Pick<Label, 'name' | 'serverFolders'>): boolean =>
  tagsOfLabel(label).some((tag) => hasTag(tags || '||', tag));

/**
 * Whether the server holds the mail in a folder of this label. Then the label
 * cannot be taken off here: the mail would be in no list at all, and still in
 * the folder there. It goes with a move to another folder.
 */
export const isFiledUnderLabel = (
  email: { folderId?: string | null; tags?: string | null }, { name, serverFolders }: Pick<Label, 'name' | 'serverFolders'>,
): boolean => {
  const ownTag = sanitizeTagName(name);
  return (serverFolders ?? []).some((folder) => folder.id === email.folderId
    || (folder.path !== ownTag && hasTag(email.tags || '||', folder.path)));
};

/**
 * Whether a folder's tag is a label's of the user as well ("Show in webmail").
 * Then mail that lies elsewhere has it too, only because the user put the label
 * on it: the tag neither says that the folder holds the mail, nor may a sync take
 * it off. Yes when the labels cannot be read: then nothing is taken off.
 */
export async function isLabelTag(storage: Pick<IEmailStorage, 'getLabels'>, folderPath: string): Promise<boolean> {
  if (typeof storage.getLabels !== 'function') return false;
  try {
    const tag = sanitizeTagName(folderPath);
    return (await storage.getLabels()).some((label) => sanitizeTagName(label.name) === tag);
  } catch {
    return true;
  }
}
