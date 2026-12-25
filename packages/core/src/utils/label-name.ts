import { specialUse } from 'imapflow/lib/special-use.js';

import { conversationFoldersOf, LISTING_EXCLUDED_FOLDERS } from './conversation-membership';
import { RESERVED_TAG_NAMES } from './tags';

/**
 * What a label may be called. A label is a tag on the mail, in the one list
 * that also holds the mail's flags, its folders and its AI categories: a label
 * "read" would mark mail as read, a label "Trash" would hide it, and a label
 * named like a folder would be taken off again by that folder's next sync.
 *
 * One rule for the label dialogs' handlers, a rename and the Inbox Agent.
 */

/** Tags the app itself uses: a label of that name would read as the flag or folder. */
const APP_TAGS: ReadonlySet<string> = new Set(RESERVED_TAG_NAMES);

/**
 * Names that every account's lists read as Trash, Spam, Sent or Drafts, whether
 * it has such a folder or not: mail with a label "Deleted Items" would be in no
 * list, no search and not even in the label's own view.
 */
const HIDING_NAMES: ReadonlySet<string> = new Set(LISTING_EXCLUDED_FOLDERS.map((name) => name.toLowerCase()));

/**
 * Whether a FOLDER of this name would be the account's Trash, Spam, Sent,
 * Drafts or Archive: a label can be made on the mail server too. On a server
 * that announces no roles they are told by the name, in any language, by the
 * IMAP library's own list, and "Papierkorb" there took the place of "Trash".
 * "Clients/Sent" may be a label, as that folder hides nothing.
 */
function namesSuchAFolder(name: string): boolean {
  const topLevel = name.replace(/^inbox\//i, '');
  if (!topLevel.includes('/') && specialUse(false, { name: topLevel, flags: new Set() }).flag) return true;
  const { trashPaths, spamPaths, sentPaths, draftPaths } = conversationFoldersOf([{ path: name, name }]);
  return !!trashPaths || !!spamPaths || (!name.includes('/') && sentPaths.length + draftPaths.length > 0);
}

/** Whether the app writes this exact tag itself, as a flag or a mark: it is never only a label's. */
export function isAppTag(tag: string): boolean {
  return APP_TAGS.has(tag);
}

/** Whether this is a name (or a character) no label can have on any account. */
export function isReservedLabelName(name: string): boolean {
  const lower = name.toLowerCase();
  return name.includes('|') || APP_TAGS.has(lower) || HIDING_NAMES.has(lower) || namesSuchAFolder(name);
}

/** What a category is called, for {@link labelNameProblem}: its tag, and the name on its tab. */
export const categoryNames = (categories: ReadonlyArray<{ slug: string; name?: string | null }>): string[] =>
  categories.flatMap(({ slug, name }) => (name ? [slug, name] : [slug]));

/**
 * Why a NEW label cannot have this name, or undefined: it would read as one of
 * the app's own tags, a folder, or a category (labels are tags; `categories`
 * are {@link categoryNames}). A sentence for the user. Not for an existing
 * label: one named before this rule stays, and can be renamed.
 */
export function labelNameProblem(
  name: string, folders: ReadonlyArray<{ path: string; name?: string }>, categories: readonly string[] = [],
): string | undefined {
  const lower = name.toLowerCase();
  if (isReservedLabelName(name)) return `"${name}" cannot be a label name. Choose another name.`;
  if (folders.some((folder) => folder.path.toLowerCase() === lower || folder.name?.toLowerCase() === lower) || categories.some((category) => category.toLowerCase() === lower)) {
    return `"${name}" is already a folder or category. Choose another label name.`;
  }
  return undefined;
}

/**
 * A label's name as the path it stands for: "Clients / 2026 /" is the label
 * "2026" under "Clients". Two labels with one path are one line in the sidebar.
 */
export function labelPath(name: string): string {
  return name.split('/').map((part) => part.trim()).filter(Boolean).join('/');
}

/**
 * The label's name after `from` was renamed to `to`: the label itself, or one
 * under it ("Clients/2026" follows "Clients"). Null for any other label.
 */
export function renamedLabelName(name: string, from: string, to: string): string | null {
  if (name === from) return to;
  const path = labelPath(name);
  const parent = `${labelPath(from)}/`;
  return path.startsWith(parent) ? `${to}/${path.slice(parent.length)}` : null;
}
