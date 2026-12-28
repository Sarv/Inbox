// Folder Repository - All folder-related database operations

import type { FolderRecord } from '@sarvinbox/core';
import {
  addTag, removeTag, parseTags, buildTags, tagsToImapFlags, imapFlagsToTags, FLAG_TAG_NAMES, createLogger, folderLogLabel,
  isSnoozedCopy, listingExcludedPaths, snoozeHidesIn,
} from '@sarvinbox/core';
import type { Statement } from 'better-sqlite3';

import { enqueueThreadsInFolder } from '../read-model-dirty';

import { BaseRepository, type DatabaseAccessor } from './base-repository';
import { forgetLongDeparted, rememberDeparted } from './departed-mail';
import { renameFolder } from './rename-folder';
import { EMAIL_TAGS_TABLE, labelTagsIn } from './tag-membership';
import {
  conversationFoldersIn,
  isShadowedInFolder,
  READ_MODEL_UNREAD_COUNT_CORRELATED_SQL,
  READ_MODEL_UNREAD_COUNT_SQL,
  readModelComplete,
  unreadByTagParams,
  unreadByTagSql,
  unreadInFolderPredicate,
} from './thread-sql';

const logger = createLogger('FolderRepository');

/**
 * The ONLY fields {@link FolderRepository.update} may write — the keys become
 * SQL column names (CASA 3.1.4; see `buildUpdateClauses`). Every FolderRecord
 * field that IS a column, minus `id`, plus the two server-count watermarks the
 * folder syncer and the poller write through an `as any` (they are columns but
 * not FolderRecord fields). `serverMessageCount` and `ownedCount` are absent on
 * purpose: they are read-side names (`last_known_message_count`, a recount)
 * with no column of their own.
 */
export const FOLDER_UPDATE_FIELDS: ReadonlySet<string> = new Set<
  keyof FolderRecord | 'lastKnownMessageCount' | 'lastKnownUidnext'
>([
  'name', 'path', 'parentId',
  'uidValidity', 'lastSyncUid', 'lastSyncTime', 'highestModseq', 'rekeyedAt',
  'totalCount', 'unreadCount',
  'backfillOldestUid', 'backfillComplete',
  'specialUse', 'subscribed', 'syncEnabled', 'syncMode', 'keepDays',
  'createdAt', 'updatedAt',
  'lastKnownMessageCount', 'lastKnownUidnext',
]);

/**
 * What a row's UID becomes when its primary folder changes and the new folder's
 * number is not known: NULL ("the server has it, number unknown") for mail that
 * was on the server, 0 for a row that never was (a local draft, a sent copy
 * mirrored before IMAP had it), which must stay recognisable as such.
 */
export const UID_AFTER_MOVE_SQL = 'CASE WHEN uid = 0 THEN 0 ELSE NULL END';

/** Set while a folder's rows wait for the numbers of a new UIDVALIDITY. */
const folderRekeyKey = (folderId: string): string => `folder_rekey:${folderId}`;

/**
 * Repository for folder operations
 */
export class FolderRepository extends BaseRepository {
  constructor(getDb: DatabaseAccessor) {
    super(getDb);
  }

  /**
   * Sync folders (insert or update). The folder-list sync passes null
   * sync-state fields — COALESCE keeps the existing uid_validity /
   * last_sync_uid / last_sync_time so incremental sync isn't reset.
   *
   * Returns how many conversations have to be derived again, because a folder
   * of theirs became (or stopped being) Trash, Spam or Drafts: that decides
   * which lists their mail is in, and writes no `emails` row by itself.
   */
  async sync(folders: FolderRecord[]): Promise<number> {
    const upsert = this.db.transaction((folders: FolderRecord[]): number => {
      const hidingBefore = listingExcludedPaths(conversationFoldersIn(this.db));
      const stmt = this.db.prepare(`
        INSERT INTO folders (
          id, name, path, parent_id,
          uid_validity, last_sync_uid, last_sync_time, highest_modseq,
          total_count, unread_count,
          special_use, subscribed
        ) VALUES (
          @id, @name, @path, @parentId,
          @uidValidity, @lastSyncUid, @lastSyncTime, @highestModseq,
          @totalCount, @unreadCount,
          @specialUse, @subscribed
        )
        ON CONFLICT(id) DO UPDATE SET
          name = @name,
          parent_id = @parentId,
          uid_validity = COALESCE(@uidValidity, uid_validity),
          last_sync_uid = COALESCE(@lastSyncUid, last_sync_uid),
          last_sync_time = COALESCE(@lastSyncTime, last_sync_time),
          highest_modseq = COALESCE(@highestModseq, highest_modseq),
          special_use = @specialUse,
          subscribed = @subscribed
      `);

      for (const folder of folders) {
        stmt.run({
          id: folder.id,
          name: folder.name,
          path: folder.path,
          parentId: folder.parentId,
          uidValidity: folder.uidValidity,
          lastSyncUid: folder.lastSyncUid,
          lastSyncTime: folder.lastSyncTime,
          highestModseq: folder.highestModseq ?? null,
          totalCount: folder.totalCount,
          unreadCount: folder.unreadCount,
          specialUse: folder.specialUse,
          subscribed: folder.subscribed ? 1 : 0,
        });
      }

      // Reconcile deletions. The folder-list sync always passes the COMPLETE
      // server list (client.list()), so any LOCAL folder whose id isn't in it
      // has been removed server-side — e.g. an AI category label we migrated
      // from a flat top-level folder to the nested "Sarv Inbox" tree, or a
      // folder the user deleted in webmail. Prune those so they stop lingering
      // in the sidebar.
      //
      // SAFETY: only prune folders that hold NO emails. `emails.folder_id` has
      // ON DELETE CASCADE, so deleting a folder that still has local mail would
      // silently delete that mail — never acceptable as a side effect of a
      // folder LIST. A vanished folder that still has mail is left untouched for
      // the separate email-deletion reconcile to handle. Guarded on a non-empty
      // list so a transient empty LIST can't wipe the sidebar.
      if (folders.length > 0) {
        const ids = folders.map((f) => f.id);
        const placeholders = ids.map(() => '?').join(',');
        const prune = this.db.prepare(
          `DELETE FROM folders
             WHERE id NOT IN (${placeholders})
               AND NOT EXISTS (SELECT 1 FROM emails e WHERE e.folder_id = folders.id)`,
        );
        const info = prune.run(...ids);
        if (info.changes > 0) {
          logger.info(`Pruned ${info.changes} folder(s) deleted server-side (empty — no mail affected)`);
        }
      }

      const hidingNow = listingExcludedPaths(conversationFoldersIn(this.db));
      const changed = [
        ...hidingNow.filter((path) => !hidingBefore.includes(path)),
        ...hidingBefore.filter((path) => !hidingNow.includes(path)),
      ];
      return changed.reduce((queued, path) => queued + enqueueThreadsInFolder(this.db, path), 0);
    });

    return upsert(folders);
  }

  /**
   * Get all folders
   */
  async getAll(): Promise<FolderRecord[]> {
    const rows = this.db
      .prepare('SELECT * FROM folders ORDER BY path ASC')
      .all() as any[];

    return rows.map(row => this.rowToRecord(row));
  }

  /**
   * Get folder by ID
   */
  async get(id: string): Promise<FolderRecord | null> {
    const row = this.db
      .prepare('SELECT * FROM folders WHERE id = ?')
      .get(id) as any;

    return row ? this.rowToRecord(row) : null;
  }

  /**
   * Get folder by path
   */
  async getByPath(path: string): Promise<FolderRecord | null> {
    const row = this.db
      .prepare('SELECT * FROM folders WHERE path = ?')
      .get(path) as any;

    return row ? this.rowToRecord(row) : null;
  }

  /** The highest server UID among the mail filed in a folder, read from the end of its (folder_id, uid) index. */
  highestUid(folderId: string): number | null {
    return (this.db.prepare('SELECT MAX(uid) AS uid FROM emails WHERE folder_id = ? AND uid > 0').get(folderId) as { uid: number | null }).uid;
  }

  /**
   * Update folder
   */
  async update(id: string, updates: Partial<FolderRecord>): Promise<void> {
    const { setClauses, params } = this.buildUpdateClauses(updates, {
      allowedFields: FOLDER_UPDATE_FIELDS,
      boolFields: ['subscribed', 'backfillComplete', 'syncEnabled'],
    });

    if (setClauses.length === 0) return;

    params.id = id;
    this.db.prepare(`
      UPDATE folders
      SET ${setClauses.join(', ')}
      WHERE id = @id
    `).run(params);
  }

  /** See IEmailStorage.renameFolder. */
  async rename(id: string, to: { path: string; name: string }): Promise<boolean> {
    return renameFolder(this.db, id, to);
  }

  /**
   * Delete folder
   */
  async delete(id: string): Promise<void> {
    this.db.prepare('DELETE FROM folders WHERE id = ?').run(id);
  }

  /**
   * Link an email to a folder (adds folder path as a tag).
   *
   * When the folder is the email's OWN primary folder (`emails.folder_id`), also
   * refresh `emails.uid` to the server's current value for that folder. The
   * primary uid is the single (folder_id, uid) the deletion/expunge reconcile
   * matches on, so it must track the server — e.g. after an external move BACK
   * into a folder repoints the primary and clears the uid (see
   * `unlinkOrDeleteFromFolder`), the next sync of that folder fills it here.
   * A uid is only touched for the primary folder, never for a secondary
   * label/tag, so multi-folder (Gmail label) rows keep their primary uid intact.
   */
  async linkEmail(emailId: string, folderId: string, uid?: number, _flags?: string[]): Promise<void> {
    const folder = this.db.prepare('SELECT path FROM folders WHERE id = ?').get(folderId) as any;
    if (!folder) return;

    const email = this.db.prepare('SELECT tags, folder_id, uid FROM emails WHERE id = ?').get(emailId) as any;
    if (!email) return;

    const newTags = addTag(email.tags, folder.path);
    const isPrimary = email.folder_id === folderId;
    const shouldSetUid = isPrimary && typeof uid === 'number' && uid > 0 && email.uid !== uid;

    if (newTags !== email.tags && shouldSetUid) {
      this.db.prepare('UPDATE emails SET tags = ?, uid = ? WHERE id = ?').run(newTags, uid, emailId);
    } else if (newTags !== email.tags) {
      this.db.prepare('UPDATE emails SET tags = ? WHERE id = ?').run(newTags, emailId);
    } else if (shouldSetUid) {
      this.db.prepare('UPDATE emails SET uid = ? WHERE id = ?').run(uid, emailId);
    }
  }

  /**
   * Move LOCAL-ONLY rows off a mailbox name the app has collapsed away and onto
   * the name it shows. Returns how many rows moved.
   *
   * A row with no server UID exists nowhere but this disk — a sent copy
   * mirrored at send time, before IMAP has the message. Filed under the ALIAS
   * of a duplicated role, nothing will ever correct it: the alias is excluded
   * from every sync, so no pass reads that folder, and the sidebar resolves the
   * role to the other name. The result is mail that was really sent, is on
   * disk, and cannot be seen anywhere in the app.
   *
   * Only rows with no UID move. One carrying a server UID is the server's own
   * copy under the name it was synced from, and re-filing that would lift it
   * out of the UID space its folder's sync reconciles against — which is how a
   * present message starts reading as "missing from the server" and gets
   * deleted.
   */
  async refileLocalRows(fromFolderId: string, toFolderId: string): Promise<number> {
    if (fromFolderId === toFolderId) return 0;
    const pathOf = this.db.prepare('SELECT path FROM folders WHERE id = ?');
    const from = pathOf.get(fromFolderId) as { path: string } | undefined;
    const to = pathOf.get(toFolderId) as { path: string } | undefined;
    if (!from || !to) return 0;

    const rows = this.db
      .prepare('SELECT id, tags FROM emails WHERE folder_id = ? AND COALESCE(uid, 0) = 0')
      .all(fromFolderId) as { id: string; tags: string }[];
    if (rows.length === 0) return 0;

    // `email_tags` is maintained by triggers on `emails`, so writing the tag
    // string is enough to move the membership with the row.
    const move = this.db.transaction((items: { id: string; tags: string }[]) => {
      const stmt = this.db.prepare('UPDATE emails SET folder_id = ?, tags = ? WHERE id = ?');
      for (const item of items) {
        stmt.run(toFolderId, addTag(removeTag(item.tags, from.path), to.path), item.id);
      }
    });
    move(rows);

    logger.info(`Re-filed ${rows.length} local-only row(s) from ${folderLogLabel(from.path)} to ${folderLogLabel(to.path)}`);
    return rows.length;
  }

  /**
   * A message VANISHED from `folderId` on the server (expunged, or moved to
   * another folder). If it still belongs to OTHER folders — i.e. its tags carry
   * another real folder's path (a Gmail label, or a copy this sync already relinked
   * elsewhere) — do NOT destroy the row: drop only this folder's tag, and if this
   * folder was the primary, repoint the primary to a surviving folder (uid cleared
   * so that folder's next sync fills the correct one via `linkEmail`). Only when
   * the message belongs to no other folder is the row deleted.
   *
   * This is the fix for a webmail move (e.g. Trash → Inbox) making a message
   * disappear from BOTH folders: the destination sync relinks the row (adds the
   * new folder tag) and the source expunge then unlinks instead of deleting, so
   * the message survives in its new home. When the destination has not been read
   * yet the row does go, and what only the app knew about it is kept for the
   * moment it turns up there (`departed-mail.ts`). Processes a bounded id list in one
   * transaction. Returns how many rows were unlinked vs hard-deleted.
   *
   * A tag can be a label's as well ("Show in webmail"), and then it need not say
   * more than that the user put the label there. So such a folder is the last
   * choice for the primary, and its next sync removes the row again if the mail
   * is not there ({@link rowsAwaitingUid}). And its own "gone" takes the tag only
   * off mail that was known to lie in it: a sync never takes off a label the user
   * put on. Mail filed in another folder is that folder's to delete, never this one's.
   */
  async unlinkOrDeleteFromFolder(emailIds: string[], folderId: string): Promise<{ unlinked: number; deleted: number }> {
    const result = { unlinked: 0, deleted: 0 };
    if (emailIds.length === 0) return result;

    const folder = this.db.prepare('SELECT path FROM folders WHERE id = ?').get(folderId) as { path: string } | undefined;
    if (!folder) return result;

    // All real folder paths, to tell a folder-membership tag apart from a plain
    // label/flag tag (read/starred/AI category) when scanning an email's tags.
    const allFolders = this.db.prepare('SELECT id, path FROM folders').all() as { id: string; path: string }[];
    const folderIdByPath = new Map(allFolders.map((f) => [f.path, f.id]));
    const labels = labelTagsIn(this.db);
    const isLabel = labels.has(folder.path);

    const now = this.now();
    const run = this.db.transaction((ids: string[]) => {
      forgetLongDeparted(this.db, now);
      const selectStmt = this.db.prepare('SELECT tags, folder_id, uid FROM emails WHERE id = ?');
      const deleteStmt = this.db.prepare('DELETE FROM emails WHERE id = ?');
      const unlinkStmt = this.db.prepare('UPDATE emails SET tags = ? WHERE id = ?');
      const repointStmt = this.db.prepare(
        `UPDATE emails SET tags = ?, folder_id = ?, uid = ${UID_AFTER_MOVE_SQL} WHERE id = ?`,
      );

      for (const id of ids) {
        const email = selectStmt.get(id) as { tags: string; folder_id: string; uid: number | null } | undefined;
        if (!email) continue;
        const isFiledHere = email.folder_id === folderId;
        const keepsLabel = isLabel && !(isFiledHere && (email.uid ?? 0) > 0);
        if (keepsLabel && !isFiledHere) continue;

        // Which OTHER real folders does this message still belong to? Labels' folders
        // last, and one that did not have it passes it on to the next by name only:
        // a mail with two labels would go from one to the other for ever.
        const others = parseTags(email.tags).filter((t: string) => t !== folder.path && folderIdByPath.has(t));
        const otherFolderPaths = [
          ...others.filter((t) => !labels.has(t)),
          ...others.filter((t) => labels.has(t) && !(keepsLabel && t < folder.path)).sort(),
        ];

        if (isFiledHere && otherFolderPaths.length === 0) {
          rememberDeparted(this.db, id, folder, (tag) => (tag === folder.path ? !keepsLabel : folderIdByPath.has(tag) && !labels.has(tag)), now);
          deleteStmt.run(id); // last folder — gone, or on its way to one not read yet
          result.deleted++;
          continue;
        }

        const newTags = keepsLabel ? email.tags : removeTag(email.tags, folder.path);
        if (isFiledHere) {
          // The primary pointer left with this folder — move it to a surviving
          // one; uid cleared so that folder's next sync sets the right value.
          const newPrimary = folderIdByPath.get(otherFolderPaths[0])!;
          repointStmt.run(newTags, newPrimary, id);
        } else {
          unlinkStmt.run(newTags, id);
        }
        result.unlinked++;
      }
    });
    run(emailIds);
    return result;
  }

  /**
   * Re-key a whole folder after a UIDVALIDITY change WITHOUT destroying rows that
   * live in other folders. Selects every row tagged with this folder's path and
   * runs unlink-or-delete on them: a Gmail-label / multi-folder row keeps its
   * other memberships (this folder's tag dropped, primary repointed, uid cleared
   * for a fresh re-sync); a row in no other folder is deleted. Replaces the blind
   * `deleteByFolder` hard-delete that wiped label rows still present elsewhere.
   *
   * Only rows that carry a server UID are re-keyed. A row with none (NULL or 0)
   * holds no number from the old UID space, and it is exactly the kind of row
   * that exists only on this disk: a draft not yet uploaded, a sent copy
   * mirrored before IMAP has it, a message moved here whose new UID the queue
   * has not written back yet. The ordinary deletion reconcile never touches
   * those (it reads `PRIMARY_FOLDER_WITH_UID_SQL` rows only); the re-key used to
   * delete them, and nothing would ever bring them back. They are left as they
   * are, and the folder's re-sync links the server's copy onto them by
   * Message-ID when it has one (`message_id` is UNIQUE, so no duplicate).
   */
  async invalidateFolderMembership(folderId: string): Promise<{ unlinked: number; deleted: number; kept: number }> {
    const folder = this.db.prepare('SELECT path FROM folders WHERE id = ?').get(folderId) as { path: string } | undefined;
    if (!folder) return { unlinked: 0, deleted: 0, kept: 0 };
    const rows = this.db
      .prepare(`SELECT id, COALESCE(uid, 0) > 0 AS keyed FROM emails WHERE instr(tags, '|' || ? || '|') > 0`)
      .all(folder.path) as Array<{ id: string; keyed: number }>;
    const ids = rows.filter((r) => r.keyed === 1).map((r) => r.id);
    const kept = rows.length - ids.length;
    if (ids.length === 0) return { unlinked: 0, deleted: 0, kept };
    return { ...(await this.unlinkOrDeleteFromFolder(ids, folderId)), kept };
  }

  /**
   * The server numbered this folder anew (UIDVALIDITY changed): every UID stored
   * for it names nothing any more. Forget the numbers and keep the rows, with
   * their folder, labels, snooze time and verdicts, which live on the row alone;
   * the folder's re-sync gives each row its new number by Message-ID. (Deleting
   * the rows instead left the folder empty until the re-fetch was through, lost
   * everything that existed only here, and put mail with a waiting archive back.)
   *
   * A row whose number was forgotten is marked by `uid IS NULL`, so rows that had
   * none before are first set to 0 ("never had one"): those may exist only on
   * this disk and are never up for removal. That happens once per re-key: while
   * the folder is still {@link rowsAwaitingUid | waiting}, a second change of
   * numbering must not turn the waiting rows into local-only ones.
   */
  async releaseFolderUids(folderId: string): Promise<{ released: number }> {
    const key = folderRekeyKey(folderId);
    return this.db.transaction(() => {
      const waiting = this.db.prepare('SELECT 1 FROM read_model_state WHERE key = ?').get(key);
      if (!waiting) {
        this.db.prepare('UPDATE emails SET uid = 0 WHERE folder_id = ? AND uid IS NULL').run(folderId);
        this.db.prepare('INSERT INTO read_model_state(key, value) VALUES (?, ?)').run(key, '1');
      }
      const { changes } = this.db.prepare('UPDATE emails SET uid = NULL WHERE folder_id = ? AND uid > 0').run(folderId);
      return { released: changes };
    })();
  }

  /**
   * Rows of a re-keyed folder that have not been given their new UID yet: the
   * server either has not named them so far or no longer holds them. Once none are
   * left the re-key is over, and a row without a UID there is an ordinary local
   * move again.
   *
   * In a folder that is not being re-keyed: only rows without a UID that are in a
   * further folder too. The server may never have made such a move (another
   * device moved the message first), and the row can go to the other folder
   * without being lost. One that is here alone may exist only on this disk,
   * except in a label's folder: there it is mail that left its own folder and was
   * put here because it has the label ({@link unlinkOrDeleteFromFolder}).
   */
  async rowsAwaitingUid(folderId: string): Promise<Array<{ id: string; messageId: string }>> {
    const key = folderRekeyKey(folderId);
    if (!this.db.prepare('SELECT 1 FROM read_model_state WHERE key = ?').get(key)) {
      const folder = this.db.prepare('SELECT path FROM folders WHERE id = ?').get(folderId) as { path: string } | undefined;
      const isLabel = !!folder && labelTagsIn(this.db).has(folder.path);
      return this.db.prepare(`SELECT id, message_id AS messageId FROM emails WHERE folder_id = ? AND uid IS NULL
        ${isLabel ? '' : "AND EXISTS (SELECT 1 FROM folders WHERE folders.id <> emails.folder_id AND instr(emails.tags, '|' || folders.path || '|') > 0)"}`)
        .all(folderId) as Array<{ id: string; messageId: string }>;
    }
    const rows = this.db
      .prepare('SELECT id, message_id AS messageId FROM emails WHERE folder_id = ? AND uid IS NULL')
      .all(folderId) as Array<{ id: string; messageId: string }>;
    if (rows.length === 0) this.db.prepare('DELETE FROM read_model_state WHERE key = ?').run(key);
    return rows;
  }

  /**
   * Unlink an email from a folder (removes folder path tag)
   */
  async unlinkEmail(emailId: string, folderId: string): Promise<void> {
    const folder = this.db.prepare('SELECT path FROM folders WHERE id = ?').get(folderId) as any;
    if (!folder) return;

    const email = this.db.prepare('SELECT tags FROM emails WHERE id = ?').get(emailId) as any;
    if (!email) return;

    const newTags = removeTag(email.tags, folder.path);
    if (newTags !== email.tags) {
      this.db.prepare('UPDATE emails SET tags = ? WHERE id = ?').run(newTags, emailId);
    }
  }

  /**
   * Get all folders an email belongs to (from tags)
   */
  async getEmailFolders(emailId: string): Promise<{ folderId: string; uid: number | null; flags: string[] }[]> {
    const email = this.db.prepare('SELECT tags, uid, folder_id FROM emails WHERE id = ?').get(emailId) as any;
    if (!email) return [];

    const tagList = parseTags(email.tags);
    const imapFlags = tagsToImapFlags(tagList);

    // Get all folders whose path appears as a tag
    const allFolders = this.db.prepare('SELECT id, path FROM folders').all() as { id: string; path: string }[];
    const results: { folderId: string; uid: number | null; flags: string[] }[] = [];

    for (const folder of allFolders) {
      if (tagList.includes(folder.path)) {
        results.push({
          folderId: folder.id,
          uid: folder.id === email.folder_id ? email.uid : null,
          flags: imapFlags,
        });
      }
    }

    return results;
  }

  /**
   * Update flags for an email (tags-based — updates tags on email)
   */
  async updateEmailFolderFlags(emailId: string, _folderId: string, flags: string[]): Promise<void> {
    const email = this.db.prepare('SELECT tags FROM emails WHERE id = ?').get(emailId) as any;
    if (!email) return;

    const tagList = parseTags(email.tags);
    // Remove old flag-related tags
    const nonFlagTags = tagList.filter((t: string) => !(FLAG_TAG_NAMES as readonly string[]).includes(t));
    // Add new flag tags
    const newFlagTags = imapFlagsToTags(flags);
    const newTags = buildTags([...nonFlagTags, ...newFlagTags]);

    this.db.prepare('UPDATE emails SET tags = ? WHERE id = ?').run(newTags, emailId);
  }

  /**
   * Recalculate totalCount and unreadCount for all folders (tags-based).
   *
   * Two strategies, chosen by how many folders the caller asked for:
   * - FEW folders (the hot path: realtime/sync/drain recount ONE folder after new
   *   mail) → {@link recountFoldersTargeted}: a handful of aggregate queries that
   *   stay entirely inside SQLite's C VM and never pull the table into JS.
   * - MANY folders (a full recount / large move) → a SINGLE table pass tallied in
   *   memory, which beats N×instr scans once N is large.
   *
   * The old code always ran the single JS pass, so even a one-folder recount read
   * every row (`SELECT thread_id, tags FROM emails`) and `split('|')`'d it — a
   * ~200ms SYNCHRONOUS main-thread stall that fired dozens of times during an
   * active sync of a big mailbox (macOS beachball / laggy UI). The targeted path
   * removes that cost from the common case; both paths produce identical numbers
   * (pinned by the scoped==full parity tests) so the full recount stays a valid
   * self-healing backstop.
   */
  async recalculateFolderCounts(folderPaths?: string[]): Promise<void> {
    const allFolders = this.db.prepare('SELECT id, path FROM folders').all() as { id: string; path: string }[];
    const wanted = folderPaths && folderPaths.length > 0 ? new Set(folderPaths) : null;
    const folders = wanted ? allFolders.filter((f) => wanted.has(f.path)) : allFolders;
    if (folders.length === 0) return;

    // ONE definition of "unread in this folder" whenever the read model can give
    // it (see readModelUnreadUsable): the badge is then counting exactly the rows
    // the unread-filtered list renders, so the two cannot disagree. The tag-table
    // count below stays as the fallback for a DB whose backfill hasn't finished.
    const fromReadModel = this.readModelUnreadUsable();

    this.recountFolders(folders, fromReadModel);
  }

  /**
   * May `unread_count` be taken from the materialized read model?
   *
   * Two conditions, both necessary:
   *  - the backfill is COMPLETE (`readModelComplete`) — a partial projection
   *    would silently UNDER-report, which is the failure mode that looks like
   *    "my mail disappeared";
   *  - the dirty queue is EMPTY — `thread_folders` is rebuilt asynchronously, so
   *    a pending row means the projection is one drain behind the `emails` table
   *    and a recount fired right after a write (a move, a bulk action) would
   *    store a number that was true a moment ago. With rows pending we recount
   *    from `emails`, which is always current, and the drain's own refresh
   *    re-states the badge from the read model as soon as it catches up.
   */
  private readModelUnreadUsable(): boolean {
    try {
      if (!readModelComplete(this.db)) return false;
      const dirty = this.db.prepare('SELECT EXISTS(SELECT 1 FROM read_model_dirty) AS pending').get() as
        { pending: number } | undefined;
      return (dirty?.pending ?? 0) === 0;
    } catch {
      // No read-model tables at all (a DB below migration v65, or a fixture that
      // builds only the tables it needs). "Can't tell" is not "usable" — fall
      // back to the tags scan rather than counting from a table that isn't there.
      return false;
    }
  }

  /**
   * Re-state `folders.unread_count` from the materialized read model.
   *
   * This is the STRUCTURAL half of keeping the sidebar honest. Every other write
   * to `unread_count` is a hand-maintained adjustment some author has to remember
   * (a +/-1 delta when a flag flips, a recount after a sync) and the bug this
   * exists to end was exactly one forgotten decrement: the INBOX badge sat at 7
   * over a list that had nothing unread in it, for the rest of the session.
   *
   * Driven by the read-model drain instead, it cannot be forgotten: the `emails`
   * triggers dirty a thread on EVERY write to its tags — repository method or
   * ad-hoc `UPDATE emails SET tags` alike — and the drain that clears those rows
   * calls this. So any code path that marks mail read, now or in future, pays the
   * badge update whether or not its author knew a badge existed.
   *
   * `refreshed` is false (and nothing is written) when the read model isn't
   * usable, so a caller can tell "refreshed" from "left to the tags-based
   * recount". `changed` names only the folders whose badge ACTUALLY moved —
   * the `IS NOT` guard skips the rest — because it is what wakes the renderer,
   * and a refresh that woke it on every drain would re-query the sidebar for
   * nothing.
   */
  refreshUnreadFromReadModel(folderIds?: string[]): { refreshed: boolean; changed: string[] } {
    if (!this.readModelUnreadUsable()) return { refreshed: false, changed: [] };
    const scoped = folderIds && folderIds.length > 0;
    const sql = `UPDATE folders SET unread_count = (${READ_MODEL_UNREAD_COUNT_CORRELATED_SQL})`
      + (scoped ? ` WHERE id IN (${folderIds!.map(() => '?').join(',')}) AND` : ' WHERE')
      + ` unread_count IS NOT (${READ_MODEL_UNREAD_COUNT_CORRELATED_SQL})`
      + ' RETURNING path';
    let changed: string[] = [];
    this.timed('refreshUnreadFromReadModel', () => {
      changed = (this.db.prepare(sql).all(...(scoped ? folderIds! : [])) as { path: string }[])
        .map((row) => row.path);
    }, { folderCount: scoped ? folderIds!.length : 'all' });
    return { refreshed: true, changed };
  }

  /**
   * Recount `folders`, one indexed pair of aggregates each.
   *
   * There used to be TWO implementations here and a threshold picking between
   * them: this one, and a `recountFoldersFullScan` that materialised
   * `SELECT thread_id, tags FROM emails` — the whole table — into JS and
   * tallied the tokens by hand. That existed for exactly one reason, stated in
   * its own comment: `instr(tags, ?)` could not use an index, so per-folder
   * counting re-scanned the table 2xN times and one JS pass was the lesser
   * evil. Above six folders it was the path taken, and it is the single most
   * expensive query this app runs — the slow-query log on a 27,785-email
   * mailbox recorded 795 calls totalling 147 SECONDS of main thread, peaking at
   * 610 ms each.
   *
   * `email_tags` (migration 91) removes the premise, so both the threshold and
   * the JS tally are gone: membership is a covering-index seek, and counting
   * only the rows that ARE members beats reading every row for any folder count.
   *
   * Membership is still exact for nested paths — a row of `email_tags` holds
   * the whole token, so `Work` can no more match `Work/Reports` than
   * `instr(tags, '|Work|')` could.
   */
  private recountFolders(folders: Array<{ id: string; path: string }>, fromReadModel = false): void {
    const updateStmt = this.db.prepare('UPDATE folders SET total_count = ?, unread_count = ? WHERE id = ?');
    // total_count = messages tagged with the folder (one per copy, read or not).
    // Index-only: `idx_email_tags_tag` is (tag, email_id), so this never reads
    // an `emails` page — and those pages are the message bodies.
    const totalStmt = this.db.prepare(
      `SELECT COUNT(*) AS c FROM ${EMAIL_TAGS_TABLE} WHERE tag = ?`,
    );
    // The read-model alternative: count the folder's unread threads straight out
    // of the partial index the list reads, one constant (cache-friendly)
    // statement for every folder. Prepared only when it will be used — a store
    // below migration v64 has no `thread_folders` to prepare against.
    const readModelUnreadStmt = fromReadModel ? this.db.prepare(READ_MODEL_UNREAD_COUNT_SQL) : null;
    this.timed('recalculateFolderCounts', () => {
      // unread_count = distinct threads with an unread copy that LISTS in the
      // folder (not read, not \Deleted, not shadowed by Trash/Junk/Sent/…);
      // NULL thread_ids never count, mirroring the JS tally's `thread_id !=
      // null`. One grouped query answers EVERY folder — see unreadByTagSql for
      // why per-folder statements are the slow shape here. Folders with nothing
      // unread are simply absent from the result, hence the `?? 0`.
      const unreadByPath = readModelUnreadStmt ? null : this.unreadThreadsByFolderPath(folders);
      for (const folder of folders) {
        const total = (totalStmt.get(folder.path) as { c: number }).c;
        const unread = readModelUnreadStmt
          ? (readModelUnreadStmt.get(folder.id) as { c: number }).c
          : (unreadByPath!.get(folder.path) ?? 0);
        updateStmt.run(total, unread, folder.id);
      }
    }, { folderCount: folders.length, mode: fromReadModel ? 'readmodel' : 'tags' });
  }

  /**
   * Distinct unread threads per folder path, counted from `email_tags` in one
   * grouped query per chunk of folders. Paths absent from the map have none.
   *
   * Chunked at the same 500 the other `IN (...)` batches here use, so a mailbox
   * with more folders than SQLite takes bound parameters still works.
   */
  private unreadThreadsByFolderPath(folders: Array<{ path: string }>): Map<string, number> {
    const counts = new Map<string, number>();
    const paths = [...new Set(folders.map((folder) => folder.path))];
    const roles = conversationFoldersIn(this.db);
    for (let i = 0; i < paths.length; i += FolderRepository.RECOUNT_CHUNK) {
      const chunk = paths.slice(i, i + FolderRepository.RECOUNT_CHUNK);
      const rows = this.db.prepare(unreadByTagSql(chunk.length, roles))
        .all(...unreadByTagParams(chunk, roles)) as Array<{ tag: string; c: number }>;
      for (const row of rows) counts.set(row.tag, row.c);
    }
    return counts;
  }

  /** Folder paths bound per grouped unread query — the same chunk size the
   *  repository's other `IN (...)` batches use, well under SQLite's parameter
   *  limit for a mailbox with an unusual number of folders. */
  private static readonly RECOUNT_CHUNK = 500;

  /** Above this many flips a single full recount is cheaper than N thread-scoped
   *  lookups, so applyReadFlagDeltaBatch defers to recalculateFolderCounts(). */
  private static readonly UNREAD_DELTA_MAX_BATCH = 200;

  /**
   * Precise, scan-free maintenance of `unread_count` after a SINGLE email's
   * read-flag flip — the hot path (auto-mark-read on open). Thin wrapper over
   * the batch form.
   */
  async applyReadFlagDelta(emailId: string, nowRead: boolean): Promise<void> {
    return this.applyReadFlagDeltaBatch([{ emailId, nowRead }]);
  }

  /**
   * Precise, scan-free maintenance of `unread_count` for a BATCH of read-flag
   * flips (bulk mark-read/unread, realtime server-driven flag sync). A read flip
   * only moves a thread in/out of the unread set of the folders it's tagged in;
   * it never changes a message count, so `total_count` is deliberately left
   * alone. For each affected (thread, folder) we compute the exact ±1 delta from
   * the LIVE `emails` table (indexed by `thread_id`, so it reads a handful of
   * rows, not the whole table) — correct regardless of the async read-model's
   * lag, and regardless of how many copies flipped or in which direction (a
   * thread whose copies flip both ways in one sync is handled):
   *   liveUnread = unread copies in (thread, folder) NOW (after the flips)
   *   before     = liveUnread + (copies flipped→read) − (copies flipped→unread)
   *   delta      = (liveUnread>0 ? 1 : 0) − (before>0 ? 1 : 0)
   * This matches `recalculateFolderCounts`' unread definition exactly (distinct
   * thread_ids with a copy satisfying unreadInFolderPredicate for the folder —
   * not read, not \Deleted, not snoozed, not shadowed by another special folder; NULL
   * thread_id never counts), so the cheap delta and the periodic full recount
   * can't disagree — the full recount stays the self-healing backstop.
   * Above UNREAD_DELTA_MAX_BATCH flips one full recount is cheaper, so defer.
   *
   * The caller may have waited for the mail server since it wrote the flags. By
   * then the read model has taken them in and its drain has restated the badges:
   * a delta would count the same flip twice. So the badges are restated from the
   * read model whenever it is up to date, and the delta is for when it is not
   * (its next drain restates them then).
   */
  async applyReadFlagDeltaBatch(flips: Array<{ emailId: string; nowRead: boolean }>): Promise<void> {
    if (flips.length === 0) return;
    if (flips.length >= FolderRepository.UNREAD_DELTA_MAX_BATCH) {
      await this.recalculateFolderCounts();
      return;
    }
    if (this.refreshUnreadFromReadModel().refreshed) return;

    const dirById = new Map(flips.map((f) => [f.emailId, f.nowRead]));
    const ids = [...dirById.keys()];
    const rows = this.db.prepare(
      `SELECT id, thread_id, tags, snooze_until FROM emails WHERE id IN (${ids.map(() => '?').join(',')})`,
    ).all(...ids) as Array<{ id: string; thread_id: string | null; tags: string | null; snooze_until: number | null }>;
    const roles = conversationFoldersIn(this.db);

    const folderPaths = new Set(
      (this.db.prepare('SELECT path FROM folders').all() as { path: string }[]).map((f) => f.path),
    );

    // Per (thread, folder): how many flipped copies went to read vs unread.
    type Acc = { threadId: string; folder: string; toRead: number; toUnread: number };
    const acc = new Map<string, Acc>();
    for (const r of rows) {
      if (r.thread_id == null || !r.tags) continue; // NULL thread never counts
      const nowRead = dirById.get(r.id);
      if (nowRead === undefined) continue;
      const toks = r.tags.split('|');
      // A \Deleted copy never counts as unread anywhere (unreadInFolderPredicate),
      // so its read flip can't move a badge.
      if (toks.includes('deleted')) continue;
      const snoozed = isSnoozedCopy({ tags: r.tags, snoozeUntil: r.snooze_until });
      for (const tok of toks) {
        if (!tok || !folderPaths.has(tok)) continue;
        // Shadowed here (e.g. an INBOX copy that also sits in Trash) → it was
        // never in this folder's unread set, so the flip contributes nothing.
        if (isShadowedInFolder(toks, tok, roles) || (snoozed && snoozeHidesIn(tok, roles))) continue;
        const key = `${r.thread_id}\u0000${tok}`;
        const a = acc.get(key) ?? { threadId: r.thread_id, folder: tok, toRead: 0, toUnread: 0 };
        if (nowRead) a.toRead++; else a.toUnread++;
        acc.set(key, a);
      }
    }
    if (acc.size === 0) return;

    this.timed('applyReadFlagDeltaBatch', () => {
      // Same per-folder predicate as the recount, prepared once per folder touched.
      const countUnreadByFolder = new Map<string, Statement>();
      const countUnreadFor = (path: string) => {
        let stmt = countUnreadByFolder.get(path);
        if (!stmt) {
          stmt = this.db.prepare(
            `SELECT COUNT(*) AS c FROM emails
             WHERE thread_id = ? AND instr(tags, '|' || ? || '|') > 0 AND ${unreadInFolderPredicate(path, 'tags', roles)}`,
          );
          countUnreadByFolder.set(path, stmt);
        }
        return stmt;
      };
      const folderDelta = new Map<string, number>();
      for (const a of acc.values()) {
        const liveUnread = (countUnreadFor(a.folder).get(a.threadId, a.folder) as { c: number }).c;
        const before = liveUnread + a.toRead - a.toUnread;
        const delta = (liveUnread > 0 ? 1 : 0) - (before > 0 ? 1 : 0);
        if (delta !== 0) folderDelta.set(a.folder, (folderDelta.get(a.folder) ?? 0) + delta);
      }
      const upd = this.db.prepare('UPDATE folders SET unread_count = MAX(0, unread_count + ?) WHERE path = ?');
      for (const [folder, d] of folderDelta) if (d !== 0) upd.run(d, folder);
    }, { flips: flips.length, pairs: acc.size });
  }

  /**
   * Recalculate starred count
   */
  async recalculateStarredCount(): Promise<number> {
    const result = this.db.prepare(
      `SELECT COUNT(*) as count FROM emails WHERE instr(tags, '|starred|') > 0`
    ).get() as { count: number };

    return result?.count || 0;
  }

  /**
   * Convert database row to FolderRecord
   */
  private rowToRecord(row: any): FolderRecord {
    return {
      id: row.id,
      name: row.name,
      path: row.path,
      parentId: row.parent_id,
      uidValidity: row.uid_validity,
      lastSyncUid: row.last_sync_uid,
      lastSyncTime: row.last_sync_time,
      highestModseq: row.highest_modseq || null,  // CONDSTORE support
      rekeyedAt: row.rekeyed_at ?? null,
      totalCount: row.total_count,
      unreadCount: row.unread_count,
      serverMessageCount: row.last_known_message_count || 0,
      backfillOldestUid: row.backfill_oldest_uid ?? null,
      backfillComplete: row.backfill_complete === 1,
      specialUse: row.special_use,
      subscribed: row.subscribed === 1,
      // Per-folder sync policy (v68). Default enabled when the column is absent
      // (older rows) so a missing value never silently stops syncing a folder.
      syncEnabled: row.sync_enabled === undefined || row.sync_enabled === null ? true : row.sync_enabled === 1,
      syncMode: row.sync_mode ?? null,
      keepDays: row.keep_days ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
