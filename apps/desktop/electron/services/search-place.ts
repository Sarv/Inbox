import {
  categoryNameSlug,
  classifyFolder,
  findFolderByType,
  matchKnownCategory,
  SARV_LABEL_PARENT,
  tagsOfLabel,
  type FolderRecord,
  type ParsedSearchQuery,
  type SearchQuery,
  type SearchRange,
  type StandardFolderType,
} from '@sarvinbox/core';
import type { SQLiteStorage } from '@sarvinbox/storage-node';

import { readOwnAddresses, resolveAccountEmail } from './accounts-registry';

/**
 * Where a search looks, worked out from what was typed: `in:` and `label:`
 * name a folder (by role, then by name), a label or a category, and `me` in
 * `from:` / `to:` is the user. Main does this because only main has every
 * account's folders, labels and addresses.
 */

/** The fields of a search that say where to look. They cross IPC, so none is trusted to have its type. */
export interface SearchPlaceQuery {
  /** Names typed after `in:` and `label:`. */
  labels?: unknown;
  tags?: unknown;
  from?: unknown;
  to?: unknown;
  /** What the user chose beside the search box: stay in the open folder, or search all mail. */
  range?: unknown;
}

type PlaceFilter = Pick<SearchQuery, 'folderPath' | 'scope' | 'tags' | 'tagGroups' | 'from' | 'fromAddresses' | 'to' | 'toAddresses'>;

export interface SearchPlace {
  /** The storage filter, or null when a name is no folder and no label: such a search matches nothing. */
  filter: PlaceFilter | null;
  range: SearchRange;
}

/** The words people use for the folders every mailbox has. */
const ROLE_WORDS: Readonly<Record<string, StandardFolderType>> = {
  inbox: 'inbox', sent: 'sent', draft: 'drafts', drafts: 'drafts',
  trash: 'trash', bin: 'trash', deleted: 'trash', spam: 'spam', junk: 'spam', archive: 'archive',
};
const EVERYWHERE = new Set(['all', 'anywhere', 'all mail', 'all-mail']);

type PlaceStorage = Pick<SQLiteStorage, 'getFolders' | 'getLabels' | 'getCategoryDefinitions' | 'searchEmails'>;

const typedNames = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string' && name.trim() !== '').map((name) => name.trim()) : [];
const isMe = (value: unknown): boolean => typeof value === 'string' && value.trim().toLowerCase() === 'me';
/** One form for a name however it was typed: case, spaces, dashes and underscores aside. */
const sameName = (left: string, right: string): boolean => categoryNameSlug(left) === categoryNameSlug(right);

/** The server copies of AI categories carry the category's name; the category itself is on more mail than its copy. */
const ownFolders = (folders: FolderRecord[]): FolderRecord[] => folders.filter((folder) => !folder.path.startsWith(SARV_LABEL_PARENT));

/** The one folder a typed name means: its exact path, then its role, then its path however it is written. */
function folderCalled(folders: FolderRecord[], name: string): FolderRecord | null {
  const exact = folders.find((folder) => folder.path === name);
  if (exact) return exact;
  const role = ROLE_WORDS[name.toLowerCase()];
  if (role) return findFolderByType(folders, role);
  return ownFolders(folders).find((folder) => sameName(folder.path, name)) ?? null;
}

interface CalledPlace {
  folder?: FolderRecord;
  /** An email in the place carries any one of these. None, and no folder: there is no such name. */
  tags: string[];
  /** The tags are those of folders, so the name says where to look, as one folder does. */
  inFolders?: boolean;
}

/**
 * What a typed name means. Several folders or labels can end in the same name
 * ("Januar" of "Rechnungen/Januar" and of "Berichte/Januar"), and the sidebar
 * shows only that: it means all of them. After them come a category and a tag
 * some email carries (an extension's).
 */
async function placeCalled(storage: PlaceStorage, folders: FolderRecord[], name: string): Promise<CalledPlace> {
  const folder = folderCalled(folders, name);
  if (folder) return { folder, tags: [] };
  const inside = ownFolders(folders).filter((candidate) => sameName(candidate.name, name));
  const labels = (await storage.getLabels()).filter((label) => sameName(label.name, name) || sameName(label.name.split('/').at(-1)!, name));
  const category = inside.length > 0 ? null : matchKnownCategory(name, storage.getCategoryDefinitions());
  // A label can be a folder on the server too, and the mail there has the folder's path on it.
  const tags = [...new Set([...inside.map((candidate) => candidate.path), ...labels.flatMap(tagsOfLabel), ...(category ? [category] : [])])];
  if (inside.length === 1 && tags.length === 1) return { folder: inside[0], tags: [] };
  if (tags.length > 0) return { tags, inFolders: inside.length > 0 };
  const tagged = await storage.searchEmails({ query: '', scope: 'mailbox', tags: [name], limit: 1, headersOnly: true });
  return { tags: tagged.length > 0 ? [name] : [] };
}

const describeFolder = ({ id, path, name, specialUse }: FolderRecord) => ({ id, path, name, specialUse });

/**
 * Resolve where `query` looks. `openFolder` is the folder on screen, or null
 * when the view has none.
 *
 *   - A folder named in the query replaces the open one, and so do several of
 *     that name.
 *   - A label, or mail from the user, is looked for in all mail, Sent included,
 *     unless the user chose the open folder.
 *   - Otherwise the user's choice holds; with none made it is the open folder.
 *
 * Throws when the account list cannot be read: "could not find out who you are"
 * is not "you sent nothing".
 */
export async function resolveSearchPlace(
  storage: PlaceStorage,
  query: SearchPlaceQuery,
  openFolder: FolderRecord | null,
): Promise<SearchPlace> {
  const names = typedNames(query.labels);
  const folders = names.length > 0 ? await storage.getFolders() : [];
  const named: FolderRecord[] = [];
  const labels: string[] = [];
  const tagGroups: string[][] = [];
  const unknown: string[] = [];
  const places: string[] = [];
  let everywhere = query.range === 'all';
  for (const name of names) {
    if (EVERYWHERE.has(name.toLowerCase()) && !folders.some((candidate) => candidate.path === name)) { everywhere = true; places.push(name); continue; }
    const { folder, tags: found, inFolders } = await placeCalled(storage, folders, name);
    if (folder) { named.push(folder); places.push(name); continue; }
    if (inFolders) { everywhere = true; places.push(name); }
    if (found.length > 1) tagGroups.push(found);
    else if (found.length === 1) labels.push(found[0]);
    else unknown.push(name);
  }

  const fromMe = isMe(query.from);
  const widens = query.range !== 'folder' && (labels.length > 0 || tagGroups.length > 0 || fromMe);
  const folder = named[0] ?? (everywhere || widens ? null : openFolder);
  const kind = folder ? 'folder' : everywhere || widens ? 'mailbox' : 'view';
  const range: SearchRange = {
    kind,
    ...(folder ? { folder: describeFolder(folder) } : {}),
    ...(places.length > 0 ? { named: places } : {}),
    ...(unknown.length > 0 ? { unknown } : {}),
  };
  if (unknown.length > 0) return { filter: null, range };

  const own = fromMe || isMe(query.to) ? [...readOwnAddresses()] : [];
  // Every folder an email is in is a tag on it, so a second folder narrows as one.
  const tags = [...typedNames(query.tags), ...labels, ...named.slice(1).map((other) => other.path)];
  return {
    range,
    filter: {
      folderPath: folder?.path,
      scope: kind === 'view' ? 'all' : kind,
      tags: tags.length > 0 ? tags : undefined,
      ...(tagGroups.length > 0 ? { tagGroups } : {}),
      ...(fromMe ? { fromAddresses: own } : { from: query.from as string | undefined }),
      ...(isMe(query.to) ? { toAddresses: own } : { to: query.to as string | undefined }),
    },
  };
}

/** One range for a search that ran in several accounts, each in its own folder of the same kind. */
export function sharedSearchRange(ranges: readonly SearchRange[]): SearchRange | undefined {
  // A name one account does not know may be a folder of another: that is an answer.
  const range = ranges.find((candidate) => !candidate.unknown) ?? ranges[0];
  if (!range?.folder) return range;
  const { id: _oneAccountsId, ...folder } = range.folder;
  return { ...range, folder };
}

/** Folders "all mail" leaves out here too, and the ones that only show the mail of other folders again. */
const NOT_ALL_MAIL: ReadonlySet<string | null> = new Set(['drafts', 'spam', 'trash', 'starred', 'important']);

/** A name that only holds other folders: they were synced, and it never had a mailbox of its own. */
const isContainer = (folder: FolderRecord, folders: readonly FolderRecord[]): boolean =>
  folder.syncEnabled !== false && !folder.lastSyncTime && !folder.uidValidity && !folder.totalCount
  && folders.some((other) => !!other.lastSyncTime && ['/', '.'].some((separator) => other.path.startsWith(`${folder.path}${separator}`)));

/** Mail of it can be on the server alone: it is not synced, still being read, or holds more there. */
const isPartlyHere = (folder: FolderRecord): boolean =>
  folder.syncEnabled === false || folder.backfillComplete !== true || (folder.serverMessageCount ?? 0) > folder.totalCount;

/**
 * The folders a search of the mail server covers for this query, in the order to
 * ask it. A server searches one folder at a time: the one searched here, or for
 * all mail the Inbox (Sent, for mail the user wrote) and then every other folder,
 * first those whose mail is not all on this computer. Gmail's All Mail holds
 * them all, so there it is the only other one.
 */
export async function serverSearchFolders(
  storage: PlaceStorage, query: SearchPlaceQuery, range: SearchRange,
): Promise<NonNullable<SearchRange['servers']>> {
  if (range.folder) return [range.folder];
  const folders = await storage.getFolders();
  const first = (isMe(query.from) ? findFolderByType(folders, 'sent') : null) ?? findFolderByType(folders, 'inbox');
  const everything = folders.find((folder) => folder.specialUse === '\\All');
  const others = everything ? [everything] : ownFolders(folders).filter((folder) => {
    const role = classifyFolder(folder);
    return folder.id !== first?.id && !NOT_ALL_MAIL.has(role) && !(range.kind === 'view' && role === 'sent') && !isContainer(folder, folders);
  });
  return [
    ...(first ? [first] : []), ...others.filter(isPartlyHere), ...others.filter((folder) => !isPartlyHere(folder)),
  ].map(describeFolder);
}

/** The query a mail server is asked: `me` as this account's own address, which is all the server can look for. */
export function serverSearchWords(query: ParsedSearchQuery, storage: unknown): ParsedSearchQuery {
  const own = isMe(query.from) || isMe(query.to) ? resolveAccountEmail(storage) || undefined : undefined;
  return { ...query, ...(isMe(query.from) ? { from: own } : {}), ...(isMe(query.to) ? { to: own } : {}) };
}
