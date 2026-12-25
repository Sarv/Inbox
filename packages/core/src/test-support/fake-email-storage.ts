/**
 * FakeEmailStorage — an in-memory `IEmailStorage` for sync tests.
 *
 * Companion to `FakeImapServer`: that one models the SERVER, this one models the
 * DB. Together they let a test drive the real MessageProcessor / FolderSyncer
 * end-to-end and then assert on the resulting ROWS ("exactly one live copy with
 * the destination uid") instead of on which `vi.fn()` happened to be called.
 * Hand-rolled `vi.fn()` storages can't express the invariants that actually
 * broke in production — unlink-vs-delete, message-id dedup, uid-clearing on a
 * primary-folder repoint — because those live in the storage semantics.
 *
 * It therefore mirrors the parts of `SqliteStorage` the sync paths depend on,
 * deliberately including their subtle behaviour:
 *
 *   - `insertEmailBatch` dedups on `message_id` and LINKS the existing row to the
 *     folder instead of inserting a second copy (idempotent re-sync).
 *   - `linkEmailToFolder` adds the folder-path tag, and refreshes `uid` only when
 *     the folder is the row's PRIMARY (a secondary label must never take a
 *     foreign uid).
 *   - `updateEmail` NULLs `uid` when `folderId` changes without a new uid (a uid
 *     is only meaningful in its own folder's UID space).
 *   - `unlinkOrDeleteEmailsFromFolder` drops only this folder's membership when
 *     the row still belongs to another REAL folder (repointing the primary and
 *     clearing the uid), and hard-deletes only the last-folder case.
 *   - `invalidateFolderMembership` re-keys a whole folder through those same
 *     unlink-or-delete semantics, leaving rows with no server UID untouched.
 *   - `releaseFolderUids` forgets a folder's UIDs and keeps its rows; a uid of 0
 *     ("never on the server") stays 0 through that and through every move.
 *
 * Deliberately NOT modelled: SQL, threads/rollups, FTS, embeddings, ordering
 * beyond `date DESC`. Storage-layer SQL is covered by the storage-node tests.
 *
 * Usage:
 *
 *   const db = new FakeEmailStorage();
 *   db.addFolder('INBOX');
 *   db.seedEmail({ folderId: db.folderId('INBOX'), uid: 5, tags: '|INBOX|' });
 *   await processor.syncFlags(server, db.folder('INBOX'), db.asStorage());
 */

import type { FilterRule } from '../types/filters';
import type { EmailRecord, FolderRecord, PaginationOptions } from '../types/models';
import type { IEmailStorage, RowIdentity, RowIdentityQuery } from '../types/storage';
import { partialServerCategoryChange, providerCategorySelection, withServerImportance } from '../utils/category-authority';
import { SHARED_MESSAGE_ID_PREFIX, SYNTHESIZED_MESSAGE_ID_PREFIX } from '../utils/id';
import { addTag, FLAG_TAG_NAMES, hasTag, parseTags, removeTag } from '../utils/tags';

export interface FakeFolderSeed extends Partial<FolderRecord> {
  path?: string;
}

/**
 * A row as the DB really stores it: `uid` is NULLABLE (the column is; the
 * `EmailRecord` type says `number`). A null uid is a real state the sync logic
 * has to cope with — it's what an unlink-or-delete repoint leaves behind — so the
 * fake must be able to represent it.
 */
export type StoredEmail = Omit<EmailRecord, 'uid'> & { uid: number | null };

let seedSeq = 0;

/** Reset the row-id counter so ids are stable per test file. */
export function resetFakeStorageIds(): void {
  seedSeq = 0;
}

/** A fully-populated row from a tiny seed — tests only state what matters. */
function makeRecord(seed: Partial<StoredEmail> & { folderId: string }): StoredEmail {
  seedSeq += 1;
  const now = 1_700_000_000;
  return {
    id: seed.id ?? `row-${seedSeq}`,
    messageId: seed.messageId ?? `<seed-${seedSeq}@test.local>`,
    threadId: seed.threadId ?? `thread-${seedSeq}`,
    uid: seed.uid ?? null,
    tags: seed.tags ?? '||',
    subject: seed.subject ?? `Seed ${seedSeq}`,
    fromAddress: seed.fromAddress ?? 'sender@test.local',
    fromName: seed.fromName ?? null,
    toAddress: seed.toAddress ?? 'me@test.local',
    toNames: seed.toNames ?? '',
    ccAddress: seed.ccAddress ?? null,
    ccNames: seed.ccNames ?? null,
    bccAddress: seed.bccAddress ?? null,
    bccNames: seed.bccNames ?? null,
    replyTo: seed.replyTo ?? null,
    date: seed.date ?? now,
    receivedDate: seed.receivedDate ?? now,
    cleanBody: seed.cleanBody ?? '',
    rawBody: seed.rawBody ?? '',
    contentType: seed.contentType ?? 'text',
    contentHash: seed.contentHash ?? `hash-${seedSeq}`,
    inReplyTo: seed.inReplyTo ?? null,
    references: seed.references ?? '',
    priority: seed.priority ?? null,
    hasAttachments: seed.hasAttachments ?? false,
    attachmentCount: seed.attachmentCount ?? 0,
    attachmentNames: seed.attachmentNames ?? null,
    attachmentSizes: seed.attachmentSizes ?? null,
    calendarIcs: seed.calendarIcs ?? null,
    hasEmbedding: seed.hasEmbedding ?? false,
    embeddingLastGenerated: seed.embeddingLastGenerated ?? null,
    createdAt: seed.createdAt ?? now,
    updatedAt: seed.updatedAt ?? now,
    ...seed,
  } as StoredEmail;
}

export class FakeEmailStorage {
  private emails = new Map<string, StoredEmail>();
  private folders = new Map<string, FolderRecord>();
  private spammers = new Set<string>();
  private trusted = new Set<string>();
  private filterRules: FilterRule[] = [];

  /** Every mutating call, in order — lets a test assert "we never deleted". */
  readonly calls: string[] = [];

  // ── Test-side control surface ─────────────────────────────────────────

  /** Register a folder. Its id defaults to `f-<path>` so tests can predict it. */
  addFolder(path: string, seed: FakeFolderSeed = {}): FolderRecord {
    const now = 1_700_000_000;
    const record: FolderRecord = {
      id: seed.id ?? `f-${path}`,
      name: seed.name ?? path.split('/').pop() ?? path,
      path,
      parentId: null,
      uidValidity: seed.uidValidity ?? null,
      lastSyncUid: seed.lastSyncUid ?? null,
      lastSyncTime: seed.lastSyncTime ?? null,
      totalCount: seed.totalCount ?? 0,
      unreadCount: seed.unreadCount ?? 0,
      specialUse: seed.specialUse ?? null,
      subscribed: seed.subscribed ?? true,
      createdAt: now,
      updatedAt: now,
      ...seed,
    } as FolderRecord;
    this.folders.set(record.id, record);
    return record;
  }

  /** Insert a row directly, bypassing the ingest path. Returns the row. */
  seedEmail(seed: Partial<StoredEmail> & { folderId: string }): StoredEmail {
    const record = makeRecord(seed);
    this.emails.set(record.id, record);
    return record;
  }

  folderId(path: string): string {
    return this.folder(path).id;
  }

  /** The live FolderRecord (mutated by updateFolder) — pass this to syncFlags. */
  folder(path: string): FolderRecord {
    const found = [...this.folders.values()].find((f) => f.path === path);
    if (!found) throw new Error(`FakeEmailStorage: no folder "${path}"`);
    return found;
  }

  row(id: string): StoredEmail | undefined {
    return this.emails.get(id);
  }

  rowByMessageId(messageId: string): StoredEmail | undefined {
    return [...this.emails.values()].find((e) => e.messageId === messageId);
  }

  /** Every row, insertion order. */
  allRows(): StoredEmail[] {
    return [...this.emails.values()];
  }

  /** Rows carrying `path` as a folder-membership TAG (what the view renders). */
  rowsTaggedWith(path: string): StoredEmail[] {
    return this.allRows().filter((e) => parseTags(e.tags).includes(path));
  }

  /** Rows whose PRIMARY folder is `path`. */
  rowsPrimaryIn(path: string): StoredEmail[] {
    const id = this.folderId(path);
    return this.allRows().filter((e) => e.folderId === id);
  }

  tagsOf(id: string): string[] {
    return parseTags(this.emails.get(id)?.tags ?? '');
  }

  markSpammer(address: string): void {
    this.spammers.add(address.toLowerCase());
  }

  markTrusted(address: string): void {
    this.trusted.add(address.toLowerCase());
  }

  setFilterRules(rules: FilterRule[]): void {
    this.filterRules = rules;
  }

  callCount(method: string): number {
    return this.calls.filter((c) => c === method).length;
  }

  /** Hand to anything expecting the full interface (only sync paths are modelled). */
  asStorage(): IEmailStorage {
    return this as unknown as IEmailStorage;
  }

  private note(method: string): void {
    this.calls.push(method);
  }

  private folderById(id: string): FolderRecord | undefined {
    return this.folders.get(id);
  }

  /** Which OTHER real folders does this row still belong to (tag-wise)? */
  private otherFolderPaths(email: StoredEmail, excludePath: string): string[] {
    const realPaths = new Set([...this.folders.values()].map((f) => f.path));
    return parseTags(email.tags).filter((t) => t !== excludePath && realPaths.has(t));
  }

  // ── Email operations ──────────────────────────────────────────────────

  /** What left its last folder, for the moment it turns up in another one (storage-node `departed-mail.ts`). */
  private readonly departed = new Map<string, { date: number; marks: string[]; spamScore?: number | null }>();

  async insertEmailBatch(emails: EmailRecord[]): Promise<string[]> {
    this.note('insertEmailBatch');
    const movedHere: string[] = [];
    for (const email of emails) {
      // message_id dedup: link the EXISTING row to this folder instead of
      // inserting a duplicate (what makes a re-run of a sync idempotent).
      const existing = email.messageId ? this.rowByMessageId(email.messageId) : undefined;
      if (existing) {
        const folder = this.folderById(email.folderId);
        if (folder) existing.tags = addTag(existing.tags || '||', folder.path);
        continue;
      }
      const kept = this.departed.get(email.messageId);
      if (kept && Math.abs(kept.date - email.date) <= 60) {
        this.departed.delete(email.messageId);
        const tags = kept.marks.includes('spam') ? email.tags : removeTag(email.tags, 'spam');
        Object.assign(email, { tags: kept.marks.reduce(addTag, tags), spamScore: kept.spamScore });
        movedHere.push(email.id);
      }
      this.emails.set(email.id, { ...email });
    }
    return movedHere;
  }

  async insertEmail(email: EmailRecord): Promise<void> {
    await this.insertEmailBatch([email]);
  }

  async getEmail(id: string): Promise<EmailRecord | null> {
    this.note('getEmail');
    return (this.emails.get(id) ?? null) as EmailRecord | null;
  }

  async getEmailById(id: string): Promise<EmailRecord | null> {
    return this.getEmail(id);
  }

  async getEmailByMessageId(messageId: string): Promise<EmailRecord | null> {
    return (this.rowByMessageId(messageId) ?? null) as EmailRecord | null;
  }

  async getEmailsByMessageIds(messageIds: string[]): Promise<EmailRecord[]> {
    this.note('getEmailsByMessageIds');
    const wanted = new Set(messageIds);
    return this.allRows().filter((e) => wanted.has(e.messageId)) as EmailRecord[];
  }

  /** The same rows as `EmailRepository.getIncomplete` picks. */
  async getIncompleteEmails(limit: number): Promise<EmailRecord[]> {
    this.note('getIncompleteEmails');
    return this.allRows()
      .filter((e) => !e.fromAddress || !e.toAddress || !e.subject
        || (e.messageId.startsWith(SYNTHESIZED_MESSAGE_ID_PREFIX) && !e.messageId.startsWith(SHARED_MESSAGE_ID_PREFIX)))
      .sort((a, b) => b.date - a.date).slice(0, limit) as EmailRecord[];
  }

  async getRowIdentities(query: RowIdentityQuery): Promise<RowIdentity[]> {
    this.note('getRowIdentities');
    return this.allRows()
      .filter((e) => ('ids' in query ? query.ids.includes(e.id)
        : 'messageIds' in query ? query.messageIds.includes(e.messageId)
          : e.folderId === query.folderId && (query.uids === undefined || (e.uid !== null && query.uids.includes(e.uid)))))
      .map((e) => ({ id: e.id, folderId: e.folderId, uid: e.uid, messageId: e.messageId }));
  }

  private serverKeepsCategories: () => boolean = () => true;

  setServerKeepsCategories(keeps: () => boolean): void {
    this.serverKeepsCategories = keeps;
  }

  /** Same provider projection ownership as SQLite: pending-operation protection happens in ingestion. */
  setServerCategories(id: string, categories: string[], gmailImportant?: boolean | null): void {
    const row = this.emails.get(id);
    if (!row) return;
    const prior = row.serverCategories ?? [];
    const native = gmailImportant === undefined ? row.gmailImportant : gmailImportant;
    const selected = providerCategorySelection([...new Set(categories)], native);
    const partial = native == null
      ? partialServerCategoryChange(prior, selected, { serverKeepsCategories: this.serverKeepsCategories(), held: row.manualCategories ?? [] })
      : null;
    const ordinaryRefresh = !prior.length && !selected.length && row.manualCategories == null;
    row.serverCategories = selected;
    row.gmailImportant = native;
    if (typeof gmailImportant === 'boolean' && typeof row.manualImportant === 'boolean') row.manualImportant = gmailImportant;
    let tags = row.tags || '||';
    if (partial) {
      for (const slug of partial.removed) tags = removeTag(tags, slug);
      for (const slug of partial.added) tags = addTag(tags, slug);
      if (row.manualCategories != null) row.manualCategories = withServerImportance(row.manualCategories, partial);
    } else if (!ordinaryRefresh) {
      for (const slug of new Set([...prior, ...(row.manualCategories ?? [])])) tags = removeTag(tags, slug);
      for (const slug of selected) tags = addTag(tags, slug);
      if (row.manualCategories != null) row.manualCategories = [...selected];
    }
    if (typeof native === 'boolean') {
      const important = typeof row.manualImportant === 'boolean' ? row.manualImportant
        : native || selected.includes('important') || (ordinaryRefresh && row.importanceSource === 'ai' && hasTag(row.tags, 'important'));
      tags = important ? addTag(tags, 'important') : removeTag(tags, 'important');
      row.importanceSource = typeof row.manualImportant === 'boolean' ? 'user' : native ? 'provider' : important ? 'ai' : 'none';
    } else if (partial) {
      if (partial.removed.includes('important')) row.importanceSource = 'none';
      else if (partial.added.includes('important') && !hasTag(row.tags || '||', 'important')) row.importanceSource = row.manualCategories != null ? 'user' : 'provider';
    } else if (!ordinaryRefresh) row.importanceSource = selected.includes('important') ? 'provider' : 'none';
    row.tags = tags;
  }

  setEmailManualImportance(id: string, important: boolean): void {
    const row = this.emails.get(id);
    if (!row) return;
    row.manualImportant = important;
    row.tags = important ? addTag(row.tags, 'important') : removeTag(row.tags, 'important');
    row.importanceSource = 'user';
  }

  async updateEmail(id: string, updates: Partial<EmailRecord>): Promise<void> {
    this.note('updateEmail');
    const email = this.emails.get(id);
    if (!email) return;
    const patch: Partial<StoredEmail> = { ...updates };
    // A uid only means something inside its own folder's UID space: repointing
    // the primary folder without a new uid must CLEAR it, or the destination's
    // deletion reconcile treats the stale uid as a server-side deletion.
    // 0 ("never had one", a row that exists only here) stays 0.
    if (updates.folderId !== undefined && updates.uid == null
      && (updates.uid === null || email.folderId !== updates.folderId)) {
      patch.uid = email.uid === 0 ? 0 : null;
    }
    Object.assign(email, patch);
  }

  async deleteEmails(ids: string[]): Promise<void> {
    this.note('deleteEmails');
    for (const id of ids) this.emails.delete(id);
  }

  async deleteEmail(id: string): Promise<void> {
    await this.deleteEmails([id]);
  }

  async deleteEmailsByFolder(folderId: string): Promise<number> {
    this.note('deleteEmailsByFolder');
    const folder = this.folderById(folderId);
    if (!folder) return 0;
    const doomed = this.rowsTaggedWith(folder.path);
    for (const e of doomed) this.emails.delete(e.id);
    return doomed.length;
  }

  async linkEmailToFolder(emailId: string, folderId: string, uid?: number, _flags?: string[]): Promise<void> {
    this.note('linkEmailToFolder');
    const folder = this.folderById(folderId);
    const email = this.emails.get(emailId);
    if (!folder || !email) return;
    email.tags = addTag(email.tags || '||', folder.path);
    // uid is refreshed ONLY for the row's own primary folder — a secondary
    // label must never adopt another folder's uid.
    if (email.folderId === folderId && typeof uid === 'number' && uid > 0) email.uid = uid;
  }

  async unlinkEmailFromFolder(emailId: string, folderId: string): Promise<void> {
    const folder = this.folderById(folderId);
    const email = this.emails.get(emailId);
    if (!folder || !email) return;
    email.tags = removeTag(email.tags, folder.path);
  }

  async unlinkOrDeleteEmailsFromFolder(
    emailIds: string[],
    folderId: string,
  ): Promise<{ unlinked: number; deleted: number }> {
    this.note('unlinkOrDeleteEmailsFromFolder');
    const result = { unlinked: 0, deleted: 0 };
    const folder = this.folderById(folderId);
    if (!folder || emailIds.length === 0) return result;

    for (const id of emailIds) {
      const email = this.emails.get(id);
      if (!email) continue;
      const others = this.otherFolderPaths(email, folder.path);
      if (others.length === 0) {
        const flags: readonly string[] = FLAG_TAG_NAMES;
        const marks = parseTags(email.tags).filter((tag) => tag !== folder.path && !flags.includes(tag));
        this.departed.set(email.messageId, { date: email.date, marks, spamScore: email.spamScore });
        this.emails.delete(id); // last folder — gone, or on its way to one not read yet
        result.deleted++;
        continue;
      }
      email.tags = removeTag(email.tags, folder.path);
      if (email.folderId === folderId) {
        // The primary pointer left with this folder: repoint to a surviving
        // folder and clear the uid so THAT folder's sync stamps the right one.
        email.folderId = this.folder(others[0]).id;
        email.uid = email.uid === 0 ? 0 : null;
      }
      result.unlinked++;
    }
    return result;
  }

  async invalidateFolderMembership(folderId: string): Promise<{ unlinked: number; deleted: number; kept: number }> {
    this.note('invalidateFolderMembership');
    const folder = this.folderById(folderId);
    if (!folder) return { unlinked: 0, deleted: 0, kept: 0 };
    // As SqliteStorage: only rows carrying a server UID are re-keyed. A row
    // with none (local draft, sent copy not yet on the server, move in flight)
    // exists only locally and is left exactly as it is.
    const tagged = this.rowsTaggedWith(folder.path);
    const ids = tagged.filter((e) => (e.uid ?? 0) > 0).map((e) => e.id);
    const kept = tagged.length - ids.length;
    if (ids.length === 0) return { unlinked: 0, deleted: 0, kept };
    return { ...(await this.unlinkOrDeleteEmailsFromFolder(ids, folderId)), kept };
  }

  /** Folders whose rows wait for the numbers of a new UIDVALIDITY. */
  private readonly rekeying = new Set<string>();

  async releaseFolderUids(folderId: string): Promise<{ released: number }> {
    this.note('releaseFolderUids');
    const filed = this.allRows().filter((e) => e.folderId === folderId);
    if (!this.rekeying.has(folderId)) {
      for (const e of filed) if (e.uid == null) e.uid = 0;
      this.rekeying.add(folderId);
    }
    const keyed = filed.filter((e) => (e.uid ?? 0) > 0);
    for (const e of keyed) e.uid = null;
    return { released: keyed.length };
  }

  async rowsAwaitingUid(folderId: string): Promise<Array<{ id: string; messageId: string }>> {
    this.note('rowsAwaitingUid');
    const waiting = this.allRows().filter((e) => e.folderId === folderId && e.uid == null);
    if (!this.rekeying.has(folderId)) {
      const others = (await this.getFolders()).filter((f) => f.id !== folderId).map((f) => `|${f.path}|`);
      return waiting.filter((e) => others.some((tag) => (e.tags || '').includes(tag))).map((e) => ({ id: e.id, messageId: e.messageId }));
    }
    if (waiting.length === 0) this.rekeying.delete(folderId);
    return waiting.map((e) => ({ id: e.id, messageId: e.messageId }));
  }

  async getEmailByFolderAndUid(folderId: string, uid: number): Promise<EmailRecord | null> {
    this.note('getEmailByFolderAndUid');
    return (this.allRows().find((e) => e.folderId === folderId && e.uid === uid) ?? null) as EmailRecord | null;
  }

  async getEmailIdsByFolderAndUids(folderId: string, uids: number[]): Promise<Array<{ id: string; uid: number }>> {
    this.note('getEmailIdsByFolderAndUids');
    const wanted = new Set(uids);
    return this.allRows()
      .filter((e) => e.folderId === folderId && e.uid != null && wanted.has(e.uid))
      .map((e) => ({ id: e.id, uid: e.uid as number }));
  }

  async getEmailUidsInFolder(folderId: string): Promise<Array<{ id: string; uid: number }>> {
    this.note('getEmailUidsInFolder');
    // As SqliteStorage (`scanFolderByUid`): only rows with a server UID.
    return this.allRows()
      .filter((e) => e.folderId === folderId && (e.uid ?? 0) > 0)
      .map((e) => ({ id: e.id, uid: e.uid as number }));
  }

  async getEmailTagsInFolder(folderId: string): Promise<Array<{ id: string; uid: number | null; tags: string; serverCategories?: string[] | null; gmailCategoriesPending?: boolean; manualCategories?: string[] | null; gmailImportant?: boolean | null; manualImportant?: boolean | null }>> {
    this.note('getEmailTagsInFolder');
    return this.allRows()
      .filter((e) => e.folderId === folderId && (e.uid ?? 0) > 0)
      .map((e) => ({ id: e.id, uid: e.uid ?? null, tags: e.tags, serverCategories: e.serverCategories, manualCategories: e.manualCategories, gmailCategoriesPending: e.gmailCategoriesPending, gmailImportant: e.gmailImportant, manualImportant: e.manualImportant }));
  }

  async getOldestUidInFolder(folderId: string): Promise<number | null> {
    this.note('getOldestUidInFolder');
    const uids = this.allRows()
      .filter((e) => e.folderId === folderId && (e.uid ?? 0) > 0)
      .map((e) => e.uid as number);
    return uids.length ? Math.min(...uids) : null;
  }

  async countEmailsWithFolderTag(folderPath: string): Promise<number> {
    this.note('countEmailsWithFolderTag');
    return this.rowsTaggedWith(folderPath).length;
  }

  /** Rows FILED here (primary folderId) — NOT the ones merely tagged with it. */
  async countEmailsFiledIn(folderId: string): Promise<number> {
    this.note('countEmailsFiledIn');
    return this.allRows().filter((email) => email.folderId === folderId).length;
  }

  /** Move rows that exist only here (no server uid) between folders. */
  async refileLocalRows(fromFolderId: string, toFolderId: string): Promise<number> {
    this.note('refileLocalRows');
    const from = this.folderById(fromFolderId);
    const to = this.folderById(toFolderId);
    if (!from || !to || fromFolderId === toFolderId) return 0;
    const moving = this.allRows().filter((e) => e.folderId === fromFolderId && !e.uid);
    for (const email of moving) {
      email.folderId = toFolderId;
      email.tags = addTag(removeTag(email.tags, from.path), to.path);
    }
    return moving.length;
  }

  async getFolderMembersOutsideUidSpace(
    folderId: string,
    folderPath: string,
  ): Promise<Array<{ id: string; messageId: string; folderId: string; uid: number | null }>> {
    this.note('getFolderMembersOutsideUidSpace');
    return this.rowsTaggedWith(folderPath)
      .filter((e) => e.folderId !== folderId)
      .map((e) => ({ id: e.id, messageId: e.messageId, folderId: e.folderId, uid: e.uid ?? null }));
  }

  async bulkUpdateTags(updates: Array<{ id: string; tags: string }>): Promise<void> {
    this.note('bulkUpdateTags');
    for (const u of updates) {
      const email = this.emails.get(u.id);
      if (email) email.tags = u.tags;
    }
  }

  /**
   * The folder VIEW: rows carrying this folder's path as a TAG — which, like the
   * real `instr(tags, '|path|')` query, includes rows whose PRIMARY folder is
   * elsewhere (a reply in both Inbox and Sent). Those carry a FOREIGN uid, which
   * is why the flag/deletion reconcile has to re-check `folderId` itself.
   */
  async getEmailsByFolder(folderId: string, options: PaginationOptions): Promise<EmailRecord[]> {
    this.note('getEmailsByFolder');
    const folder = this.folderById(folderId);
    const rows = (folder ? this.rowsTaggedWith(folder.path) : [])
      .sort((a, b) => b.date - a.date);
    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? rows.length;
    return rows.slice(offset, offset + limit) as EmailRecord[];
  }

  async isSpammer(email: string): Promise<boolean> {
    return this.spammers.has((email || '').toLowerCase());
  }

  async isTrustedSender(email: string): Promise<boolean> {
    return this.trusted.has((email || '').toLowerCase());
  }

  async getEnabledFilterRules(): Promise<FilterRule[]> {
    return this.filterRules;
  }

  // ── Folder operations ─────────────────────────────────────────────────

  async syncFolders(folders: FolderRecord[]): Promise<void> {
    this.note('syncFolders');
    for (const incoming of folders) {
      const existing = this.folders.get(incoming.id);
      if (!existing) {
        this.folders.set(incoming.id, incoming);
        continue;
      }
      // Upsert, the way the real one does it (folder-repository.sync): the LIST
      // refreshes only what LIST knows, and every other column on the existing
      // row survives untouched. Written as "keep the row, overwrite these few"
      // rather than the reverse — spreading `incoming` silently dropped any
      // field the folder-list record does not carry (it has no
      // serverMessageCount), so the fake reset sync state the real store keeps.
      this.folders.set(incoming.id, {
        ...existing,
        name: incoming.name,
        parentId: incoming.parentId,
        specialUse: incoming.specialUse,
        subscribed: incoming.subscribed,
        uidValidity: incoming.uidValidity ?? existing.uidValidity,
        lastSyncUid: incoming.lastSyncUid ?? existing.lastSyncUid,
        lastSyncTime: incoming.lastSyncTime ?? existing.lastSyncTime,
        highestModseq: incoming.highestModseq ?? existing.highestModseq,
      });
    }
  }

  async getFolders(): Promise<FolderRecord[]> {
    return [...this.folders.values()];
  }

  async getFolder(id: string): Promise<FolderRecord | null> {
    return this.folders.get(id) ?? null;
  }

  async getFolderByPath(path: string): Promise<FolderRecord | null> {
    return [...this.folders.values()].find((f) => f.path === path) ?? null;
  }

  async updateFolder(id: string, updates: Partial<FolderRecord>): Promise<void> {
    this.note('updateFolder');
    const folder = this.folders.get(id);
    if (folder) Object.assign(folder, updates);
  }

  async renameFolder(id: string, to: { path: string; name: string }): Promise<boolean> {
    this.note('renameFolder');
    const folder = this.folders.get(id);
    if (!folder || [...this.folders.values()].some((other) => other.id !== id && other.path === to.path)) return false;
    for (const email of this.rowsTaggedWith(folder.path)) email.tags = addTag(removeTag(email.tags, folder.path), to.path);
    Object.assign(folder, to);
    return true;
  }

  async deleteFolder(id: string): Promise<void> {
    this.folders.delete(id);
  }

  /** No projection to rebuild in the fake — recorded so a test can prove a
   *  caller that wrote raw asked for the catch-up its badge depends on. */
  scheduleReadModelDrain(): void {
    this.note('scheduleReadModelDrain');
  }

  async recalculateFolderCounts(folderPaths?: string[]): Promise<void> {
    this.note('recalculateFolderCounts');
    for (const folder of this.folders.values()) {
      if (folderPaths && !folderPaths.includes(folder.path)) continue;
      const rows = this.rowsTaggedWith(folder.path);
      folder.totalCount = rows.length;
      folder.unreadCount = rows.filter((e) => !parseTags(e.tags).includes('read')).length;
    }
  }
}
