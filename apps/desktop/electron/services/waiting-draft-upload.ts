/**
 * Drafts that were saved while the mail server was away, or that it did not
 * take: they exist on this computer only (a draft row with UID 0) and are put on
 * the server once the account is connected again. After that the older version
 * each one replaced is deleted there (replaced-drafts.ts).
 *
 * The work is read from the account's own database every time, so nothing is
 * forgotten by a restart, nor what an older version of the app left behind.
 */
import { accountLogLabel, createLogger, errorDiagnostic, isTrashFolder, messageIdKey, parseAttachmentNames, uidsByStoredId, withFolderSelected } from '@sarvinbox/core';
import { accountDraftRowSql, cleanBodyExpression, inflateInlineImages, rawBodyExpression } from '@sarvinbox/storage-node';
import type Database from 'better-sqlite3';

import type { DecodedDraftAttachment } from '../ipc/draft-attachments';
import { appendDraft, buildDraftMime, deleteDraft, DRAFT_SCAN_WINDOW, findDraftsFolderPath, isDraftBeingSaved, isDraftOnServer, noteDraftOnServer, removeReplacedDrafts, withDraftConnection } from '../ipc/draft-handlers';
import { getAllAccountRuntimes, type AccountRuntime } from '../shared';

import { readCachedAttachment, resolveAttachmentFile } from './attachment-cache';
import { awaitedReplacements, forgetReplacedBy } from './replaced-drafts';

const logger = createLogger('waiting-draft-upload');

/** How often it looks. A look without waiting drafts is one small indexed read. */
const LOOK_EVERY_MS = 10_000;
/** Drafts of one account per look: they can carry large files. */
const PER_LOOK = 10;
const FIRST_RETRY_MS = 30_000;
const LAST_RETRY_MS = 30 * 60_000;

interface WaitingDraft {
  id: string;
  messageId: string;
  subject: string | null;
  fromAddress: string | null;
  fromName: string | null;
  toAddress: string | null;
  ccAddress: string | null;
  bccAddress: string | null;
  inReplyTo: string | null;
  date: number;
  contentType: string | null;
  cleanBody: string | null;
  rawBody: string | null;
  attachmentNames: string | null;
  attachmentSizes: string | null;
  pgpStatus: string | null;
}

/** A draft whose message cannot be put together as it was saved: it stays here, never goes up incomplete. */
class IncompleteDraftError extends Error {
  constructor(readonly code: 'FILE_MISSING' | 'ENCRYPTED_WITHOUT_SOURCE') { super(code); this.name = 'IncompleteDraftError'; }
}

/**
 * The drafts in the account's Drafts folder that never were on the server: rows
 * this app wrote (their id is their Message-ID) with UID 0. A row whose number is
 * null was there once, so it is not one of them.
 */
const waitingSql = (db: Database.Database, columns: string): string => `
  SELECT ${columns} FROM emails
   WHERE folder_id = (SELECT id FROM folders WHERE path = ?) AND uid = 0
     AND id = REPLACE(REPLACE(message_id, '<', ''), '>', '') AND ${accountDraftRowSql(db, 'emails')}`;

function readWaitingDraft(db: Database.Database, folderPath: string, id: string): WaitingDraft | undefined {
  return db.prepare(`${waitingSql(db, `id, message_id AS messageId, subject, from_address AS fromAddress, from_name AS fromName,
    to_address AS toAddress, cc_address AS ccAddress, bcc_address AS bccAddress, in_reply_to AS inReplyTo, date, content_type AS contentType,
    ${cleanBodyExpression()} AS cleanBody, ${rawBodyExpression()} AS rawBody, attachment_names AS attachmentNames,
    attachment_sizes AS attachmentSizes, pgp_status AS pgpStatus`)} AND id = ?`).get(folderPath, id) as WaitingDraft | undefined;
}

/** The draft's files as they were saved with it, from the attachment store on this computer. */
async function filesOf(draft: WaitingDraft, accountId: string): Promise<DecodedDraftAttachment[]> {
  const names = parseAttachmentNames(draft.attachmentNames);
  // Two files of one name share a place in the store, so only one of them is there.
  if (new Set(names).size !== names.length) throw new IncompleteDraftError('FILE_MISSING');
  const sizes = JSON.parse(draft.attachmentSizes ?? '[]') as number[];
  const files: DecodedDraftAttachment[] = [];
  for (const [index, filename] of names.entries()) {
    const { filePath } = await resolveAttachmentFile({ emailId: draft.id, filename, accountId });
    const content = await readCachedAttachment(filePath);
    if (content.length !== sizes[index]) throw new IncompleteDraftError('FILE_MISSING');
    files.push({ filename, content });
  }
  return files;
}

/** The message a draft row stands for, as its save would have handed it to the server. */
async function messageOf(db: Database.Database, draft: WaitingDraft, accountId: string): Promise<Buffer> {
  const body = inflateInlineImages(db, draft.rawBody ?? '');
  const isHtml = draft.contentType === 'html';
  // A text draft, and every encrypted one, keeps its message as it was built.
  if (!isHtml && body) return Buffer.from(body, 'utf-8');
  // Never put an encrypted draft together from anything but its ciphertext.
  if (draft.pgpStatus) throw new IncompleteDraftError('ENCRYPTED_WITHOUT_SOURCE');
  return buildDraftMime({
    messageId: draft.messageId,
    accountEmail: draft.fromAddress ?? '',
    accountName: draft.fromName ?? '',
    to: draft.toAddress ?? '',
    cc: draft.ccAddress ?? '',
    bcc: draft.bccAddress ?? '',
    subject: draft.subject ?? '',
    body: draft.cleanBody ?? '',
    htmlBody: isHtml ? body : '',
    inReplyTo: draft.inReplyTo ?? '',
    attachments: await filesOf(draft, accountId),
    date: new Date(draft.date * 1000),
  });
}

/**
 * The number of this draft in the server's Drafts folder, which `conn` has
 * selected: the server may have taken it although its answer was lost. The
 * newest messages are listed, for servers whose search finds nothing.
 */
async function findDraftOnServer(conn: any, storage: any, folderPath: string, messageId: string): Promise<number | undefined> {
  const newest: Map<string, number> = await conn.fetchMessageIdToUidMap(undefined, { recent: DRAFT_SCAN_WINDOW });
  return newest.get(messageIdKey(messageId))
    ?? (await uidsByStoredId(conn, storage, folderPath, [messageId])).get(messageIdKey(messageId))?.at(-1);
}

type Account = { accountId: string; storage: NonNullable<AccountRuntime['storage']>; syncEngine: NonNullable<AccountRuntime['syncEngine']> };

export class WaitingDraftUpload {
  private looking = false;
  private stopped = false;
  /** When a draft that could not be uploaded is tried again, by Message-ID. */
  private readonly retries = new Map<string, { failures: number; at: number }>();

  constructor(private readonly clock: () => number = Date.now) {}

  /** One look at every connected account. */
  async look(): Promise<void> {
    if (this.looking || this.stopped) return;
    this.looking = true;
    try {
      for (const [accountId, { storage, syncEngine }] of getAllAccountRuntimes()) {
        if (!storage || !syncEngine?.isConnected()) continue;
        try { await this.lookAt({ accountId, storage, syncEngine }); }
        catch (error) { logger.warn(`${accountLogLabel(accountId)} waiting drafts are looked at again later:`, errorDiagnostic(error)); }
      }
    } finally { this.looking = false; }
  }

  stop(): void { this.stopped = true; }

  private async lookAt(account: Account): Promise<void> {
    const { accountId, storage, syncEngine } = account;
    const db = (storage as unknown as { db?: Database.Database }).db;
    const folderPath = db ? await findDraftsFolderPath(storage) : null;
    if (!db || !folderPath) return;
    const waiting = (db.prepare(`${waitingSql(db, 'id, message_id AS messageId')} ORDER BY date`).all(folderPath) as Array<{ id: string; messageId: string }>)
      // A server that takes a draft without giving its number has it all the same; a sync finds it.
      .filter(({ messageId }) => !isDraftBeingSaved(messageId) && !isDraftOnServer(db, messageId) && this.isDue(messageId));
    let uploaded = 0;
    for (const { id, messageId } of waiting.slice(0, PER_LOOK)) {
      if (this.stopped || !syncEngine.isConnected()) break;
      if (await this.attempt(messageId, 'A draft is still on this computer only', () => this.upload(account, db, folderPath, id))) uploaded += 1;
    }
    if (uploaded > 0) logger.info(`${accountLogLabel(accountId)} ${uploaded} draft(s) saved while the server was away are on it now`);
    const awaited = awaitedReplacements(db);
    const trash = awaited.length === 0 ? [] : (await storage.getFolders()).filter(isTrashFolder).map((folder) => folder.id);
    for (const messageId of awaited) {
      if (this.stopped || !syncEngine.isConnected()) break;
      const row = db.prepare('SELECT folder_id AS folderId FROM emails WHERE message_id = ?').get(messageId) as { folderId: string } | undefined;
      // Put in the Trash before it ever was on the server: then the user wants no version of it as a draft.
      if (isDraftOnServer(db, messageId) || (row && trash.includes(row.folderId))) {
        await this.attempt(messageId, 'The older version of a draft is still on the server', async () => {
          if (!await removeReplacedDrafts(accountId, messageId)) throw new Error('neither deleted nor stored for later');
        });
      } else if (!row) {
        // The newer version is nowhere: what the server has is the draft.
        forgetReplacedBy(db, [messageId]);
      }
    }
  }

  private isDue(messageId: string): boolean {
    return (this.retries.get(messageId)?.at ?? 0) <= this.clock();
  }

  /** Run `work` for this draft unless it failed a moment ago; each failure waits twice as long. True when it was done. */
  private async attempt(messageId: string, failure: string, work: () => Promise<void>): Promise<boolean> {
    if (!this.isDue(messageId)) return false;
    try {
      await work();
      this.retries.delete(messageId);
      return true;
    } catch (error) {
      const failures = (this.retries.get(messageId)?.failures ?? 0) + 1;
      this.retries.set(messageId, { failures, at: this.clock() + Math.min(LAST_RETRY_MS, FIRST_RETRY_MS * 2 ** (failures - 1)) });
      logger.warn(`${failure} (try ${failures}):`, errorDiagnostic(error));
      return false;
    }
  }

  private async upload({ accountId, storage, syncEngine }: Account, db: Database.Database, folderPath: string, id: string): Promise<void> {
    const draft = readWaitingDraft(db, folderPath, id);
    if (!draft) return;
    const message = await messageOf(db, draft, accountId);
    const { messageId } = draft;
    await withDraftConnection(syncEngine, async (conn) => {
      const uid = await withFolderSelected(conn, folderPath, () => findDraftOnServer(conn, storage, folderPath, messageId));
      if (uid) noteDraftOnServer(db, folderPath, messageId, uid);
      // Sent, discarded or saved anew while this one waited for its turn: then it is no draft any more.
      else if (readWaitingDraft(db, folderPath, id)) await appendDraft(conn, db, folderPath, messageId, message);
    });
    // The same while it went up. What a composer does with its draft never waits for this.
    if (!db.prepare('SELECT 1 AS found FROM emails WHERE message_id = ?').get(messageId)) await deleteDraft({ messageId, accountId });
  }
}

let upload: WaitingDraftUpload | undefined;
let timer: ReturnType<typeof setInterval> | undefined;

export function startWaitingDraftUpload(): void {
  if (timer) return;
  upload = new WaitingDraftUpload();
  timer = setInterval(() => { void upload?.look(); }, LOOK_EVERY_MS);
  timer.unref?.();
}

export function stopWaitingDraftUpload(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
  upload?.stop();
  upload = undefined;
}
