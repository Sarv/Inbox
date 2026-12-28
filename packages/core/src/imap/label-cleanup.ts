// "Remove labels and stop mirroring" on a server that uses FOLDERS for our
// categories: take the `Sarv Inbox/…` folders away without losing a message.
//
// IMAP's DELETE destroys the messages in a mailbox, and with "move out of the
// Inbox" chosen a category folder holds the ONLY copy of what was filed there.
// So a folder is emptied first, message by message, and nothing leaves it
// before the server has shown the same message somewhere else:
//
//   1. list what the folder holds;
//   2. look for another copy of each message by Message-ID, outside our own
//      folders and outside Trash (which empties itself);
//   3. COPY the ones with no other copy into the Inbox;
//   4. read every one of those other copies back from the server, and only
//      then remove the message from our folder;
//   5. DELETE the folder once the server says it holds 0 messages.
//
// COPY, read back, remove, rather than MOVE: a connection lost at any point
// leaves a message in two places, never in none, and the next run sees the copy
// in the Inbox and carries on from there. Any doubt (a folder that cannot be
// read, a UID space that changed, a count that does not add up) keeps the folder
// and names it in the report.
//
// Doubt must not fill the Inbox either: a message whose copy the server took and
// then did not show is not copied again when the user tries again (MadeCopies),
// the messages around it are still finished, and a folder of which no copy
// arrives at all is given up early.
import { classifyFolder, type StandardFolderType } from '../config/folder-mapping';
import { IMAPError, type IIMAPClient, type IMAPFolder, type IMAPMessage } from '../types/imap';
import { failureCause } from '../utils/error-diagnostic';
import { folderLogLabel } from '../utils/log-labels';
import { logger } from '../utils/logger';
import { messageIdKey, messageIdSearchValue } from '../utils/message-id';

import { expungeExactly } from './expunge-exactly';
import { flattenFolders } from './flatten-folders';
import { isConnectionError } from './imap-errors';
import { deleteIfEmpty, isSarvLabelPath } from './label-strategy';
import { withFolderSelected } from './with-folder';

/** What a clean-up did on one account. */
export interface LabelCleanupReport {
  /**
   * How this account carries our categories: `keyword` (our own server: a mark
   * on the message, so there is no folder to remove), `gmail` (labels),
   * `folder` (real folders), or `unavailable` (no connection that can do it).
   */
  kind: 'keyword' | 'gmail' | 'folder' | 'unavailable';
  /** Labels or folders the server deleted. */
  removed: number;
  /** Messages that existed only in one of our folders and are in the Inbox now. */
  movedToInbox: number;
  /** Paths of the folders left in place. For the user's eyes, never for a log. */
  kept: string[];
}

/** One message that has left one of our folders, and the copy that stays. */
export interface RemovedCopy {
  uid: number;
  copy: { path: string; uid: number };
}

export interface LabelCleanupHooks {
  /** True while the user still has an unfinished action in this folder: it is left alone. */
  isBusy?(path: string): Promise<boolean>;
  /** Called after the server removed messages from `path`, with the copy each one has now. */
  onRemoved?(path: string, uidValidity: number, removed: RemovedCopy[]): Promise<void>;
  /** Called after the server deleted the folder itself. */
  onFolderDeleted?(path: string): Promise<void>;
}

/** Messages listed per command. */
const LIST_BATCH = 200;
/** Messages copied, read back and removed per round: what one lost connection can leave half done. */
const REMOVE_BATCH = 50;
/** Copies in a row that the server took and did not show: after this many, no more are made in that folder. */
const MAX_UNSEEN_COPIES = 10;
/** A folder is searched message by message only when that is far cheaper than listing it whole. */
const LIST_COST_PER_SEARCH = 100;

const HEADERS_ONLY = { fetchBody: false, fetchBodyStructure: false, discoverCategories: false } as const;

/** What identifies a message for this clean-up. */
interface Listed {
  uid: number;
  /** Bracket-free, lower-cased Message-ID; '' when the message has none. */
  key: string;
  searchValue: string;
  size: number;
  /** Its Date header; null when it has none, or one that cannot be read. */
  date: number | null;
  /** When the server received it (INTERNALDATE, which a COPY keeps). */
  received: number | null;
  from: string;
  subject: string;
}

interface Copy extends Listed {
  path: string;
}

/**
 * The copy in the Inbox of each message that is still in our folder, by the
 * message's folder and UID; null when the server took the COPY and did not
 * show it. The caller keeps this from one run to the next, so that trying again
 * never puts such a message in the Inbox once more.
 */
export type MadeCopies = Map<string, Copy | null>;

/** A date that cannot be read is null: NaN is not even equal to itself, so the message would never be recognised as its own copy. */
function timeOf(date: Date | null | undefined): number | null {
  const time = date ? new Date(date).getTime() : Number.NaN;
  return Number.isNaN(time) ? null : time;
}

function toListed(message: IMAPMessage): Listed {
  const { envelope } = message;
  return {
    uid: message.uid,
    key: messageIdKey(envelope?.messageId),
    searchValue: messageIdSearchValue(envelope?.messageId),
    size: message.size,
    date: timeOf(envelope?.date),
    received: timeOf(message.date),
    from: (envelope?.from?.[0]?.address ?? '').toLowerCase(),
    subject: envelope?.subject ?? '',
  };
}

const sameHeaders = (a: Listed, b: Listed): boolean =>
  a.key === b.key && a.date === b.date && a.from === b.from && a.subject === b.subject;

/** A message with a Message-ID and a Date is told from every other by its headers. */
const isTellable = (message: Listed): boolean => message.key !== '' && message.date !== null;

/**
 * Are these two the same message? The Message-ID alone does not say so: broken
 * senders put one Message-ID on every mail they send, and treating two of those
 * as copies would remove the only copy of one. `exact` also asks for the same
 * size: for the Sent folder, where the copy of a mail to yourself is not the
 * mail you received. A message without a Message-ID or a readable Date (the
 * alerts of a printer or a router) looks like the next one from the same
 * sender, so there the size and the time of arrival must agree too.
 */
function sameMessage(a: Listed, b: Listed, exact = false): boolean {
  if (!sameHeaders(a, b)) return false;
  if (isTellable(a)) return !exact || a.size === b.size;
  return a.size === b.size && a.received !== null && a.received === b.received;
}

/**
 * Which of the messages that `arrived` is the copy of which of `messages`, just
 * copied. Each arrival vouches for one message only, and when fewer arrived
 * than were sent of messages that look the same, none of those is vouched for:
 * which one is missing cannot be told. The size only orders them, because some
 * servers report another size for the same message in another folder.
 */
function pairWithCopies(messages: Listed[], arrived: Listed[]): Map<number, Listed> {
  const pairs = new Map<number, Listed>();
  for (const first of messages) {
    const alike = messages.filter((message) => sameHeaders(first, message));
    const rows = arrived.filter((row) => sameHeaders(first, row));
    if (alike[0] !== first || rows.length < alike.length) continue;
    for (const sameSize of [true, false]) {
      for (const message of alike) {
        if (pairs.has(message.uid)) continue;
        const at = rows.findIndex((row) => !sameSize || row.size === message.size);
        if (at >= 0) pairs.set(message.uid, rows.splice(at, 1)[0]);
      }
    }
  }
  return pairs;
}

/** One of our folders, also on a server that keeps every folder under INBOX. */
function isOurFolder(folder: IMAPFolder): boolean {
  const prefix = `INBOX${folder.delimiter}`;
  return isSarvLabelPath(folder.path)
    || (folder.path.startsWith(prefix) && isSarvLabelPath(folder.path.slice(prefix.length)));
}

/** A view the server computes (every mail, flagged mail): it shows the messages of our own folders too. */
function isComputedView(folder: IMAPFolder, role: StandardFolderType | null): boolean {
  return role === 'starred' || role === 'important' || folder.specialUse === '\\All'
    || /(?:^|[/.\\])all mail$/i.test(folder.path) || /^virtual(?:$|[/.\\])/i.test(folder.path);
}

/**
 * The folders in which another copy of a message counts, the Inbox first. Not
 * our own folders, not Trash, not the server's computed views. On a server that
 * marks no folder as Trash, one of the folders with a name of its own may be it
 * ("Papierkorb"), so only the folders with a known role count there.
 */
function placesACopyCounts(folders: IMAPFolder[]): Array<{ path: string; exact: boolean }> {
  const withRole = folders.map((folder) => ({ folder, role: classifyFolder(folder) }));
  const trashIsKnown = withRole.some(({ role }) => role === 'trash');
  return withRole
    .filter(({ folder, role }) => folder.selectable !== false && !isOurFolder(folder)
      && role !== 'trash' && !isComputedView(folder, role) && (trashIsKnown || role !== null))
    .sort((a, b) => Number(b.role === 'inbox') - Number(a.role === 'inbox'))
    .map(({ folder, role }) => ({ path: folder.path, exact: role === 'sent' || role === 'drafts' }));
}

/** One account's clean-up. Holds what is learned on the way from folder to folder. */
class LabelFolderCleanup {
  /** Copies already found or made, by Message-ID, for the same mail in two of our folders. */
  private readonly copies = new Map<string, Copy[]>();
  /** Whether SEARCH HEADER finds a message we know is there; null = not tried yet. */
  private headerSearchWorks: boolean | null = null;
  movedToInbox = 0;

  constructor(
    private readonly client: IIMAPClient,
    private readonly inbox: string,
    private readonly places: Array<{ path: string; exact: boolean }>,
    private readonly hooks: LabelCleanupHooks,
    private readonly made: MadeCopies,
  ) {}

  /** Empty one of our folders. Throws on any doubt, with whatever is left still in it. */
  async empty(path: string): Promise<void> {
    const { uidValidity, messages } = await this.list(path);
    if (messages.length === 0) return;
    await this.tryHeaderSearch(path, uidValidity, messages);
    await this.findCopies(messages.filter((message) => message.key !== ''));

    let left = 0;
    let unseen = 0;
    for (let start = 0; start < messages.length; start += REMOVE_BATCH) {
      const batch = messages.slice(start, start + REMOVE_BATCH);
      const copied = await this.copyToInbox(path, uidValidity, batch);
      const removed = await this.removeCopied(path, uidValidity, batch);
      left += batch.length - removed.size;
      // One message that cannot be recognised does not hold up the others, but
      // where none can be, more copies would only fill the Inbox.
      unseen = copied.some((uid) => removed.has(uid)) ? 0 : unseen + copied.length;
      if (unseen >= MAX_UNSEEN_COPIES) break;
    }
    if (left > 0) throw new IMAPError('Another copy of a message was not found again', 'LABEL_COPY_NOT_FOUND');
  }

  /** Everything in a folder, or a throw: a short list would pass for a folder that holds less. */
  private async list(path: string): Promise<{ uidValidity: number; messages: Listed[] }> {
    const { uidValidity, uids } = await withFolderSelected(this.client, path, async () => ({
      uidValidity: this.liveUidValidity(),
      uids: await this.allUids(path),
    }));
    const messages = await this.read(path, uidValidity, uids);
    if (messages.length !== uids.length) {
      throw new IMAPError('The server did not list every message in this folder', 'LABEL_FOLDER_UNREADABLE');
    }
    return { uidValidity, messages };
  }

  /** The messages at `uids` that still exist. */
  private async read(path: string, uidValidity: number, uids: number[]): Promise<Listed[]> {
    const out: Listed[] = [];
    for (let start = 0; start < uids.length; start += LIST_BATCH) {
      const batch = uids.slice(start, start + LIST_BATCH);
      const rows = await this.inFolder(path, uidValidity, () => this.client.fetchMessagesByUID(batch, HEADERS_ONLY));
      const wanted = new Set(batch);
      out.push(...rows.filter((row) => wanted.has(row.uid)).map(toListed));
    }
    return out;
  }

  /** `run` with the folder selected, refused when its UIDs now name other messages. */
  private inFolder<T>(path: string, uidValidity: number, run: () => Promise<T>): Promise<T> {
    return withFolderSelected(this.client, path, async () => {
      if (this.liveUidValidity() !== uidValidity) {
        throw new IMAPError('Mailbox UIDVALIDITY changed during the clean-up', 'UIDVALIDITY_MISMATCH');
      }
      return run();
    });
  }

  /** Every UID of the selected folder. The client throws rather than answer with a partial list. */
  private async allUids(path: string): Promise<number[]> {
    if (!this.client.fetchAllUIDs) throw new IMAPError('This connection cannot list a whole folder', 'LABEL_FOLDER_UNREADABLE');
    return this.client.fetchAllUIDs(path);
  }

  private liveUidValidity(): number {
    const uidValidity = this.client.getCurrentMailboxState?.()?.uidValidity;
    if (!uidValidity) throw new IMAPError('This mailbox has no identity', 'UIDVALIDITY_UNKNOWN');
    return uidValidity;
  }

  private remember(copy: Copy): void {
    this.copies.set(copy.key, [...(this.copies.get(copy.key) ?? []), copy]);
  }

  private copyOf(message: Listed): Copy | undefined {
    // Without a Message-ID only the copy made for this very message counts (`made`).
    if (message.key === '') return undefined;
    return this.copies.get(message.key)?.find((copy) => sameMessage(message, copy));
  }

  private madeKey(path: string, uidValidity: number, uid: number): string {
    return `${uidValidity}:${uid}:${path}`;
  }

  /**
   * Some servers answer SEARCH HEADER with "nothing" for every message. Ask for
   * one that is there: when it is not found, the search is not used, because
   * every message would look like a single copy and be put back in the Inbox.
   */
  private async tryHeaderSearch(path: string, uidValidity: number, messages: Listed[]): Promise<void> {
    const sample = messages.find((message) => message.searchValue !== '');
    if (this.headerSearchWorks !== null || !sample) return;
    try {
      const hits = await this.inFolder(path, uidValidity, () => this.search(sample));
      this.headerSearchWorks = hits.includes(sample.uid);
    } catch (error) {
      if (isConnectionError(error)) throw error;
      this.headerSearchWorks = false;
    }
  }

  private search(message: Listed): Promise<number[]> {
    return this.client.search({ header: [{ name: 'Message-ID', value: message.searchValue }] });
  }

  /** Look for another copy of each message, place by place, until none is missing. */
  private async findCopies(messages: Listed[]): Promise<void> {
    for (const place of this.places) {
      const missing = messages.filter((message) => !this.copyOf(message));
      if (missing.length === 0) return;
      try {
        await this.findCopiesIn(place, missing);
      } catch (error) {
        if (isConnectionError(error)) throw error;
        // Not readable: no copy counts there. The message goes back to the
        // Inbox, at worst a second time; it is never taken for safe elsewhere.
        logger.warn(`[LabelCleanup] could not look for copies in ${folderLogLabel(place.path)}: ${failureCause(error)}`);
      }
    }
  }

  private async findCopiesIn(place: { path: string; exact: boolean }, missing: Listed[]): Promise<void> {
    const status = await this.client.getFolderStatus(place.path);
    if (status.messages === 0) return;
    const { uidValidity, uids } = await withFolderSelected(this.client, place.path, async () => {
      const uidValidity = this.liveUidValidity();
      if (!this.headerSearchWorks || missing.length * LIST_COST_PER_SEARCH >= status.messages) {
        return { uidValidity, uids: await this.allUids(place.path) };
      }
      const hits = new Set<number>();
      for (const message of missing) for (const uid of await this.search(message)) hits.add(uid);
      return { uidValidity, uids: [...hits] };
    });
    const wanted = new Map<string, Listed[]>();
    for (const message of missing) wanted.set(message.key, [...(wanted.get(message.key) ?? []), message]);
    for (const found of await this.read(place.path, uidValidity, uids)) {
      const isCopy = wanted.get(found.key)?.some((message) => sameMessage(message, found, place.exact));
      if (isCopy) this.remember({ ...found, path: place.path });
    }
  }

  /** Give every message of the batch that has no other copy one in the Inbox. Answers with the UIDs it copied. */
  private async copyToInbox(path: string, uidValidity: number, batch: Listed[]): Promise<number[]> {
    const single: Listed[] = [];
    for (const message of batch) {
      if (this.copyOf(message) || this.made.has(this.madeKey(path, uidValidity, message.uid))) continue;
      // The same mail twice in our folder goes back once, if it can be told that it is the same.
      if (isTellable(message) && single.some((other) => sameMessage(other, message, true))) continue;
      single.push(message);
    }
    if (single.length === 0) return [];
    // Where the copies will land: everything from the Inbox's next UID on.
    const { uidNext } = await this.client.getFolderStatus(this.inbox);
    if (!uidNext) throw new IMAPError('The server did not say where new mail in the Inbox starts', 'UIDNEXT_UNKNOWN');
    await this.inFolder(path, uidValidity, () => this.client.copyMessages(single.map((message) => message.uid), this.inbox));
    const rows = await withFolderSelected(this.client, this.inbox, () =>
      this.client.getNewMessages(uidNext - 1, HEADERS_ONLY));
    // `n:*` always answers with the last message, even when it is older than n.
    const copies = pairWithCopies(single, rows.filter((row) => row.uid >= uidNext).map(toListed));
    for (const message of single) {
      const found = copies.get(message.uid);
      const copy = found ? { ...found, path: this.inbox } : null;
      this.made.set(this.madeKey(path, uidValidity, message.uid), copy);
      if (!copy) continue;
      this.remember(copy);
      this.movedToInbox++;
    }
    return single.map((message) => message.uid);
  }

  /** Remove the messages of the batch whose other copy the server still shows, right now. Answers with their UIDs. */
  private async removeCopied(path: string, uidValidity: number, batch: Listed[]): Promise<Set<number>> {
    const pairs = batch.flatMap((message) => {
      const copy = this.made.get(this.madeKey(path, uidValidity, message.uid)) ?? this.copyOf(message);
      return copy ? [{ message, copy }] : [];
    });
    const removable: RemovedCopy[] = [];
    for (const place of new Set(pairs.map(({ copy }) => copy.path))) {
      const here = pairs.filter(({ copy }) => copy.path === place);
      const present = await withFolderSelected(this.client, place, () =>
        this.client.fetchMessagesByUID([...new Set(here.map(({ copy }) => copy.uid))], HEADERS_ONLY));
      const byUid = new Map(present.map((row) => [row.uid, toListed(row)]));
      for (const { message, copy } of here) {
        const live = byUid.get(copy.uid);
        if (live && sameHeaders(message, live)) removable.push({ uid: message.uid, copy: { path: copy.path, uid: copy.uid } });
        // That copy is gone, so the next run may make another.
        else this.made.delete(this.madeKey(path, uidValidity, message.uid));
      }
    }
    if (removable.length > 0) {
      await this.inFolder(path, uidValidity, () =>
        expungeExactly(this.client, removable.map(({ uid }) => uid), path));
      for (const { uid } of removable) this.made.delete(this.madeKey(path, uidValidity, uid));
      await this.hooks.onRemoved?.(path, uidValidity, removable);
    }
    return new Set(removable.map(({ uid }) => uid));
  }
}

/** A name that cannot be opened (\\Noselect) holds no mail, so there is no count to ask for. */
async function removeEmptyFolder(client: IIMAPClient, folder: IMAPFolder): Promise<boolean> {
  if (folder.selectable !== false) return deleteIfEmpty(client, folder.path);
  if (!client.deleteMailbox) return false;
  await client.deleteMailbox(folder.path);
  return true;
}

/**
 * Remove our category folders from a server that uses folders. Never throws for
 * one folder's sake: what could not be finished is named in `kept`, and running
 * it again, with the same `made`, continues from there.
 */
export async function cleanUpLabelFolders(
  client: IIMAPClient,
  hooks: LabelCleanupHooks = {},
  made: MadeCopies = new Map(),
): Promise<Omit<LabelCleanupReport, 'kind'>> {
  const folders = flattenFolders(await client.listFolders());
  // Deepest first: a parent can only go after its children.
  const ours = folders.filter((folder) => isOurFolder(folder)).sort((a, b) => b.path.length - a.path.length);
  const inbox = folders.find((folder) => classifyFolder(folder) === 'inbox')?.path;
  const left = new Set(ours.map((folder) => folder.path));
  const report = { removed: 0, movedToInbox: 0, kept: [] as string[] };
  if (ours.length === 0) return report;
  if (!inbox) return { ...report, kept: [...left] };

  const cleanup = new LabelFolderCleanup(client, inbox, placesACopyCounts(folders), hooks, made);
  for (const folder of ours) {
    try {
      if (await hooks.isBusy?.(folder.path)) throw new IMAPError('An action in this folder is still waiting', 'LABEL_FOLDER_BUSY');
      if (folder.selectable !== false) await cleanup.empty(folder.path);
      // Asked again now: some servers delete a folder together with everything
      // under it, so a child that was kept (or is new) keeps its parent.
      const below = `${folder.path}${folder.delimiter}`;
      const hasChildren = (await client.listMailboxPaths?.() ?? [...left]).some((path) => path.startsWith(below));
      // The Inbox is selected for it: a folder still open on this connection may
      // not be deleted, and the live-update watch expects the Inbox afterwards.
      if (!hasChildren && await withFolderSelected(client, inbox, () => removeEmptyFolder(client, folder))) {
        left.delete(folder.path);
        report.removed++;
        await hooks.onFolderDeleted?.(folder.path);
      } else if (!hasChildren) {
        report.kept.push(folder.path);
      }
    } catch (error) {
      report.kept.push(folder.path);
      logger.warn(`[LabelCleanup] kept ${folderLogLabel(folder.path)}: ${failureCause(error)}`);
      if (isConnectionError(error) || !client.isConnected()) {
        // Nothing more can be checked, so nothing more is touched.
        report.kept = [...left];
        break;
      }
    }
  }
  report.movedToInbox = cleanup.movedToInbox;
  logger.info(`[LabelCleanup] ${report.removed} folder(s) removed, ${report.movedToInbox} message(s) moved to the Inbox, ${report.kept.length} folder(s) kept`);
  return report;
}
