// Where on the server a message is, by its Message-ID.
//
// A UID names a message in one folder only. When another device has moved the
// message, or the server has numbered the folder anew, its Message-ID is what is
// left to find it by.

import { findFolderByType } from '../config/folder-mapping';
import { IMAPError, type FetchOptions, type IIMAPClient, type IMAPMessage } from '../types/imap';
import type { FolderRecord } from '../types/models';
import type { IEmailStorage } from '../types/storage';
import { failureCause } from '../utils/error-diagnostic';
import { originalMessageId, SYNTHESIZED_MESSAGE_ID_PREFIX } from '../utils/id';
import { folderLogLabel } from '../utils/log-labels';
import { logger } from '../utils/logger';
import { messageIdKey, messageIdSearchValue } from '../utils/message-id';
import { usableUidValidity } from '../utils/uid-validity';

import { isMailboxMissing, isTransientFailure } from './imap-errors';
import { ownMailId, thoseThatCanBe, type StoredMail } from './mail-identity';
import { withFolderSelected } from './with-folder';

/** Above this many messages one listing of a folder is cheaper than a search each... */
const LIST_INSTEAD_ABOVE = 20;
/** ...as long as the folder is not larger than this. */
const LIST_UP_TO = 5_000;
/** Searches one lookup may cost. Beyond it the rest is answered as not looked for. */
const MAX_SEARCHES = 1_000;

/** Whether the server knows a message by this very id: mail without a Message-ID gets a made-up one here. */
export function isServerMessageId(messageId: string | null | undefined): messageId is string {
  return messageIdSearchValue(messageId) !== '' && !messageId!.startsWith(SYNTHESIZED_MESSAGE_ID_PREFIX);
}

/**
 * Whether a stored mail can be found on the server by the id it is stored under:
 * its Message-ID, or the one it came with that another mail here has as well.
 */
export function isFindableId(messageId: string | null | undefined): messageId is string {
  return messageIdSearchValue(originalMessageId(messageId)) !== '';
}

/** Enough of a message to know it by. */
export const ENVELOPE_ONLY: FetchOptions = { fetchBodyStructure: false, discoverCategories: false };

/**
 * The messages of the SELECTED mailbox, by the key form of their Message-ID.
 * SEARCH HEADER matches parts of a header, so a hit counts only when its own
 * envelope carries exactly that id. An id without a hit is not in the map.
 */
async function messagesByMessageId(client: IIMAPClient, messageIds: string[]): Promise<Map<string, IMAPMessage[]>> {
  const wanted = new Set<string>();
  const hits = new Set<number>();
  for (const messageId of messageIds) {
    const value = messageIdSearchValue(messageId);
    if (!value || wanted.has(messageIdKey(messageId))) continue;
    wanted.add(messageIdKey(messageId));
    for (const uid of await client.search({ header: [{ name: 'Message-ID', value }] })) hits.add(uid);
  }
  const found = new Map<string, IMAPMessage[]>();
  if (hits.size === 0) return found;
  return messagesUnderUids(client, [...hits], wanted);
}

/** The messages under these UIDs of the SELECTED mailbox that carry a Message-ID in `wanted`, by its key. */
async function messagesUnderUids(client: IIMAPClient, uids: number[], wanted: Set<string>): Promise<Map<string, IMAPMessage[]>> {
  const found = new Map<string, IMAPMessage[]>();
  for (const message of await client.fetchMessagesByUID(uids, ENVELOPE_ONLY)) {
    const key = messageIdKey(message.envelope?.messageId);
    if (!wanted.has(key) || !uids.includes(message.uid)) continue;
    found.set(key, [...(found.get(key) ?? []), message]);
  }
  return found;
}

/** The same messages' UIDs. */
export async function uidsByMessageId(client: IIMAPClient, messageIds: string[]): Promise<Map<string, number[]>> {
  const found = await messagesByMessageId(client, messageIds);
  return new Map([...found].map(([key, messages]) => [key, messages.map((message) => message.uid)]));
}

/** Messages, by the key of the Message-ID they came with, and those of them that are stored here under an id of their own. */
interface MessagesRead {
  messages: Map<string, IMAPMessage[]>;
  underOwnId: Set<IMAPMessage>;
}

/**
 * Known by the mail itself and not by its number: while a move of it waits, the
 * row of such a mail has none.
 */
async function withThoseUnderOwnId(messages: Map<string, IMAPMessage[]>, storage?: Pick<IEmailStorage, 'getRowIdentities'>): Promise<MessagesRead> {
  const all = [...messages.values()].flat();
  const rows = all.length > 0 ? await storage?.getRowIdentities?.({ messageIds: all.map(ownMailId) }) : undefined;
  const storedIds = new Set(rows?.map((row) => row.messageId));
  return { messages, underOwnId: new Set(all.filter((message) => storedIds.has(ownMailId(message)))) };
}

/** The UIDs of the messages each stored id names, by the key of that id. */
function thoseStoredAs(storedIds: string[], { messages, underOwnId }: MessagesRead): Map<string, number[]> {
  return new Map(storedIds.flatMap((id) => {
    const own = (messages.get(messageIdKey(originalMessageId(id))) ?? [])
      .filter((message) => (isServerMessageId(id) ? !underOwnId.has(message) : ownMailId(message) === id));
    return own.length > 0 ? [[messageIdKey(id), own.map((message) => message.uid)] as [string, number[]]] : [];
  }));
}

/**
 * `found` (UIDs of the SELECTED mailbox by Message-ID key) without the messages
 * that are stored here as other mail: two mails can carry one Message-ID, and an
 * action must never reach the one it was not meant for. An id with none left is
 * not in the answer.
 */
export async function leaveOutOtherMail(
  client: IIMAPClient,
  storage: Pick<IEmailStorage, 'getFolderByPath' | 'getRowIdentities'>,
  path: string,
  found: Map<string, number[]>,
): Promise<Map<string, number[]>> {
  const uids = [...found.values()].flat();
  if (uids.length === 0 || typeof storage.getRowIdentities !== 'function') return found;
  const folder = await storage.getFolderByPath(path);
  const live = usableUidValidity(client.getCurrentMailboxState?.()?.uidValidity);
  // Numbered anew since: the UIDs of the rows here say nothing about these.
  if (!folder || (live !== null && usableUidValidity(folder.uidValidity) !== live)) return found;
  const storedAs = new Map((await storage.getRowIdentities({ folderId: folder.id, uids }))
    .map((row) => [row.uid, messageIdKey(row.messageId)]));
  return new Map([...found].flatMap(([key, hits]) => {
    const own = hits.filter((uid) => (storedAs.get(uid) ?? key) === key);
    return own.length > 0 ? [[key, own] as [string, number[]]] : [];
  }));
}

/**
 * The UIDs of stored mails in the SELECTED mailbox `path`, by the key form of
 * the id each is stored under. One that is stored under an id of its own is
 * found by the Message-ID it came with, and known by the mail itself.
 */
export async function uidsByStoredId(
  client: IIMAPClient,
  storage: Pick<IEmailStorage, 'getFolderByPath' | 'getRowIdentities'>,
  path: string,
  storedIds: string[],
): Promise<Map<string, number[]>> {
  const messages = await messagesByMessageId(client, storedIds.flatMap((id) => originalMessageId(id) ?? []));
  return leaveOutOtherMail(client, storage, path, thoseStoredAs(storedIds, await withThoseUnderOwnId(messages, storage)));
}

/**
 * Which of `hits`, the UIDs a search of the SELECTED mailbox `path` gave for the
 * Message-ID a stored mail came with, that mail can have: one, none, or several
 * when nothing tells them apart. `unread`: hits that did not come back as a
 * message with that Message-ID, so "none" is no proof then.
 *
 * The Message-ID alone does not say which: two mails can have the same one, and
 * a mail that took the number of the other showed its text and was acted on in
 * its place.
 */
export async function uidsOfStoredMail(
  client: IIMAPClient,
  storage: IEmailStorage,
  path: string,
  stored: StoredMail & { messageId: string },
  hits: number[],
): Promise<{ uids: number[]; unread: number }> {
  const [key, keyOnServer] = [stored.messageId, originalMessageId(stored.messageId)].map(messageIdKey);
  const messages = (await client.fetchMessagesByUID(hits, ENVELOPE_ONLY))
    .filter((message) => hits.includes(message.uid) && messageIdKey(message.envelope?.messageId) === keyOnServer);
  const unread = hits.length - messages.length;
  const own = (await leaveOutOtherMail(client, storage, path, new Map([[key, messages.map((message) => message.uid)]]))).get(key) ?? [];
  if (own.length === 0) return { uids: [], unread };
  // Mail that is stored under its own id is that one, also while its row has no number.
  const otherIds = messages.map(ownMailId).filter((id) => id !== stored.messageId);
  const others = new Set((await storage.getRowIdentities?.({ messageIds: otherIds }) ?? []).map((row) => row.messageId));
  const sentPath = findFolderByType(await storage.getFolders(), 'sent')?.path;
  const uids = thoseThatCanBe(messages.filter((message) => own.includes(message.uid) && !others.has(ownMailId(message))), stored, { path, sentPath })
    .map((message) => message.uid);
  return { uids, unread };
}

/**
 * What `folder` holds on the server under some UIDs now, for the question whether
 * a stored mail is still there (see createMailMatcher). Nothing, when the folder
 * was numbered anew since the UIDs were stored or the server refuses to say.
 * Throws when it cannot say now.
 */
export function messagesUnder(client: IIMAPClient, folder: Pick<FolderRecord, 'path' | 'uidValidity'>): (uids: number[]) => Promise<IMAPMessage[]> {
  return async (uids) => {
    try {
      return await withFolderSelected(client, folder.path, async () => {
        const live = usableUidValidity(client.getCurrentMailboxState?.()?.uidValidity);
        const known = usableUidValidity(folder.uidValidity);
        return live !== null && known !== null && live !== known ? [] : await client.fetchMessagesByUID(uids, ENVELOPE_ONLY);
      });
    } catch (error) {
      if (isTransientFailure(error)) throw error;
      logger.warn(`[Lookup] ${folderLogLabel(folder.path)} did not say what is under ${uids.length} number(s): ${failureCause(error)}`);
      return [];
    }
  };
}

export interface Lookup {
  /** The messages no folder holds, by Message-ID key: every folder was read. */
  gone: Set<string>;
  /** Not found, and not every folder could be read: nothing is known about these. */
  unknown: Set<string>;
  /** Per folder that was read: the messages it does not hold. */
  notIn: Map<string, Set<string>>;
}

export interface LookupFolder {
  path: string;
  /** It was open to us before. One that never was may be a mere container, which the server refuses to select. */
  knownToOpen: boolean;
}

/** What the server itself lists. `all: false`: mail may also be where it lists nothing. */
export interface ServerFolders {
  /** Every folder that can be opened, the likely ones first. */
  paths: string[];
  all: boolean;
}

/**
 * Look for messages in `folders`, one folder after the other, and hand each
 * folder's finds to `onFound` while that folder is still selected: their UIDs
 * mean nothing outside it. Stops as soon as all are found. What is left then is
 * looked for in the folders of `serverFolders` that were not read yet: another
 * device may have made one since the folders were last listed here.
 *
 * "Gone" is said only when every folder was read, the account holds mail at all
 * (a mailbox that is being restored answers "empty") and, where a folder was
 * searched and not listed, the server's search is shown to work: some servers
 * accept the search and find nothing, ever.
 *
 * A mail that is stored under an id of its own is found by the mail itself. When
 * a folder has one with its Message-ID that is neither it nor another stored
 * mail, that may be it all the same: it is not "gone" then.
 *
 * Throws what `onFound` throws, as it is (that is about the action, not about
 * the look-up), and a failure of the look-up that passes on its own. Given
 * `storage`, mail that is stored as another one is not found (see
 * {@link leaveOutOtherMail}).
 */
export async function findMessages(
  client: IIMAPClient,
  messageIds: string[],
  folders: LookupFolder[],
  onFound: (path: string, found: Map<string, number[]>, notIn: Lookup['notIn']) => Promise<void>,
  serverFolders?: () => Promise<ServerFolders>,
  storage?: Pick<IEmailStorage, 'getFolderByPath' | 'getRowIdentities'>,
): Promise<Lookup> {
  const idByKey = new Map(messageIds.filter(isFindableId).map((id) => [messageIdKey(id), id]));
  const left = new Set(idByKey.keys());
  const perhapsSeen = new Set<string>();
  const notIn = new Map<string, Set<string>>();
  const unreadable = new Set<string>();
  let complete = true;
  // Two proofs, kept apart: a listing says what is in its own folder and nothing
  // of whether the search of the next, larger one can be believed.
  let hasListedMail = false;
  let searchWorks = false;
  let hasSearched = false;
  let searches = 0;

  const lookIn = async ({ path, knownToOpen }: LookupFolder): Promise<void> => {
    if (left.size === 0) return;
    if (searches + left.size > MAX_SEARCHES) { complete = false; return; }
    const alreadyOpen = client.getCurrentFolder?.() === path;
    let isRead = false;
    try {
      await withFolderSelected(client, path, async () => {
        // A mailbox that has been open for a while may not have been told of new mail yet.
        if (alreadyOpen) await client.noop?.();
        const size = client.getCurrentMailboxState?.()?.exists;
        const wanted = [...left].map((key) => idByKey.get(key)!);
        const keyOnServer = (id: string) => messageIdKey(originalMessageId(id));
        let found = new Map<string, number[]>();
        let messages = new Map<string, IMAPMessage[]>();
        if (left.size > LIST_INSTEAD_ABOVE && size !== undefined && size <= LIST_UP_TO && client.fetchMessageIdToUidsMap) {
          const listed = await client.fetchMessageIdToUidsMap(path);
          if (listed.size > 0) hasListedMail = true;
          // The list says which ids are there and not which mails: where two can have one id, they are looked at.
          const toLookAt = new Set<string>();
          for (const id of wanted) {
            const uids = listed.get(keyOnServer(id)) ?? [];
            if (uids.length === 1 && isServerMessageId(id)) found.set(messageIdKey(id), uids);
            else if (uids.length > 0) toLookAt.add(keyOnServer(id));
          }
          if (toLookAt.size > 0) messages = await messagesUnderUids(client, [...toLookAt].flatMap((key) => listed.get(key)!), toLookAt);
        } else {
          if (size !== 0) hasSearched = true;
          searches += left.size;
          messages = await messagesByMessageId(client, wanted.flatMap((id) => originalMessageId(id) ?? []));
          if (messages.size > 0) searchWorks = true;
          else if (!searchWorks && size !== 0) searchWorks = await searchFindsKnownMail(client);
        }
        const read = await withThoseUnderOwnId(messages, storage);
        found = new Map([...found, ...thoseStoredAs(wanted, read)]);
        if (storage) found = await leaveOutOtherMail(client, storage, path, found);
        // Another mail with its Message-ID, or itself with a time or size this server tells differently here?
        const alike = new Map(wanted.filter((id) => !isServerMessageId(id) && !found.has(messageIdKey(id))).flatMap((id) => {
          const others = (messages.get(keyOnServer(id)) ?? []).filter((message) => !read.underOwnId.has(message));
          return others.length > 0 ? [[messageIdKey(id), others.map((message) => message.uid)] as [string, number[]]] : [];
        }));
        for (const key of (storage ? await leaveOutOtherMail(client, storage, path, alike) : alike).keys()) perhapsSeen.add(key);
        isRead = true;
        notIn.set(path, new Set([...left].filter((key) => !found.has(key))));
        if (found.size > 0) await onFound(path, found, notIn);
        for (const key of found.keys()) left.delete(key);
      });
    } catch (error) {
      if (isRead || isTransientFailure(error)) throw error;
      unreadable.add(path);
      // A folder the server does not have holds none of them.
      if (isMailboxMissing(error)) notIn.set(path, new Set(left));
      else if (knownToOpen) complete = false;
      logger.info(`[Lookup] ${folderLogLabel(path)} could not be read: ${failureCause(error)}`);
    }
  };

  for (const folder of folders) await lookIn(folder);
  if (left.size > 0 && serverFolders) {
    const { paths, all } = await serverFolders();
    if (!all || paths.some((path) => unreadable.has(path))) complete = false;
    for (const path of paths) if (!notIn.has(path) && !unreadable.has(path)) await lookIn({ path, knownToOpen: true });
  }
  const certain = complete && (hasSearched ? searchWorks : hasListedMail);
  const gone = new Set([...left].filter((key) => certain && !perhapsSeen.has(key)));
  return { gone, unknown: new Set([...left].filter((key) => !gone.has(key))), notIn };
}

/** Whether a search by Message-ID finds the newest message of the selected mailbox, which is certainly there. */
async function searchFindsKnownMail(client: IIMAPClient): Promise<boolean> {
  const newest = (await client.fetchMessages('*', ENVELOPE_ONLY))
    .find((message) => isServerMessageId(message.envelope?.messageId));
  if (!newest) return false;
  return (await client.search({ header: [{ name: 'Message-ID', value: messageIdSearchValue(newest.envelope.messageId) }] })).includes(newest.uid);
}

/** What the user reads of an action whose message could not be found (the Outbox shows it as it is). */
export const ACTION_NOT_PLACED_MESSAGE = 'The message could not be found on the mail server, so this change was not made there.';

/**
 * An action whose messages are nowhere to be found and not proven gone either:
 * the server was not told, and the user has to know. `uids` are the ones it was
 * queued under; the rest of its batch is done.
 */
export class ActionNotPlacedError extends IMAPError {
  constructor(readonly uids: number[]) {
    super(ACTION_NOT_PLACED_MESSAGE, 'MESSAGE_NOT_FOUND');
    this.name = 'ActionNotPlacedError';
  }
}
