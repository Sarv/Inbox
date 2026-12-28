/**
 * One second look at the mail an older version already downloaded.
 *
 * Called from the body re-heal tick (`body-reheal-scheduler.ts`), for one
 * connected account at a time, newest mail first. Two walks, each done once per
 * mailbox and remembered in its database (storage-node's stored-body-recheck):
 *
 * 1. A message with no text used to have its whole source stored as its body, so
 *    the reader showed headers and base64. Such a body is cleared, which makes the
 *    message one that still has to be downloaded; the ordinary download (or
 *    opening it) then stores it as read and empty.
 * 2. A file placed inside the text (Apple Mail's inline PDF) was never listed.
 *    The server's structure of each message says whether there is one, a few
 *    hundred bytes a message, and only those messages are downloaded again.
 *
 * Nothing is recorded as looked at until it was: a drop or a quit leaves the walk
 * where it stood, and only a folder the server answers for, a few times, with a
 * refusal or with nothing is passed over, never the other folders of its batch.
 * All limits are per tick, so a large mailbox is spread over hours rather than
 * competing with the user.
 */
import {
  createLogger,
  createLoopYielder,
  errorDiagnostic,
  hasUnlistedFile,
  isAuthError,
  isDeferredFetchError,
  isRetryableBodyFetchFailure,
  looksLikeMessageSource,
  noBodyContentHash,
  type IMAPMessage,
} from '@sarvinbox/core';
import {
  INLINE_FILES_KEY,
  SOURCE_BODIES_KEY,
  nextInlineFileRows,
  nextSourceBodyRows,
  readRecheckState,
  writeRecheckState,
  type InlineFileRow,
  type RecheckCursor,
} from '@sarvinbox/storage-node';

const logger = createLogger('body-reheal');

/** Bodies read per query while looking for stored sources. */
export const SOURCE_ROWS = 100;
/** Messages asked about per FETCH, and rows per query. */
export const STRUCTURE_ROWS = 200;
/** Structure batches per account per tick. */
export const STRUCTURE_BATCHES = 5;
/** Messages downloaded again per account per tick. */
export const REFETCH_LIMIT = 10;
/** How long one tick keeps starting new work on either walk. */
export const TICK_BUDGET_MS = 3_000;
/** Times the server may refuse a folder, or have none of its messages, before that folder's part of a batch is passed over. */
export const UNANSWERED_TICKS = 3;
/** Times a message may fail to be read again before it is passed over. */
export const REREAD_TRIES = 3;
/** Ticks a message may be put off ("not now") on a connected account before it is passed over, so one that always times out does not end the walk. */
export const DEFERRED_TICKS = 20;

/** The parts of the account's storage and sync engine this needs. */
export interface RecheckStorage {
  db: Parameters<typeof readRecheckState>[0];
  updateEmail(id: string, patch: { rawBody: string; cleanBody: string; bodyEmpty: boolean; contentHash: string }): Promise<unknown>;
}
export interface RecheckEngine {
  isConnected(): boolean;
  fetchHeaderMessages(folderPath: string, uids: number[], options: { bodyStructure: boolean; throwOnFailure: boolean }): Promise<Map<number, IMAPMessage>>;
  fetchBody(emailId: string, folderPath: string, uid: number): Promise<unknown>;
}

/** What one tick did, for the caller's one log line. */
export interface RecheckReport {
  /** Stored sources cleared for a new download. */
  cleared: number;
  /** Messages downloaded again for a file that was not listed. */
  reread: number;
  /** Messages passed over because they could not be read again. */
  failed: number;
  /** Threads whose stored body changed. */
  threadIds: string[];
}

interface WaitingMessage {
  row: InlineFileRow;
  failures: number;
  putOff: number;
}

/** The batch being worked on. It is recorded as looked at only once nothing of it is left. */
interface OpenBatch {
  /** Messages still to ask the server about, by folder. */
  toAsk: Map<string, InlineFileRow[]>;
  /** Messages still to download again. */
  toRead: WaitingMessage[];
  /** Where the walk stands once the batch is done. */
  next: RecheckCursor;
}

interface WalkState {
  batch: OpenBatch | null;
  /** How often the server refused a folder of the batch, or had none of its messages. */
  unanswered: Map<string, number>;
}

/** This session's part of the walks, by account database. */
const walks = new WeakMap<object, WalkState>();

const cursorOf = (row: RecheckCursor): RecheckCursor => ({ date: row.date, id: row.id });

/** Clear stored sources. The walk is local; the caller has checked that a new download can follow. */
async function clearStoredSources(storage: RecheckStorage, mayGoOn: () => boolean): Promise<number> {
  const breathe = createLoopYielder();
  let { pending, cursor } = readRecheckState(storage.db, SOURCE_BODIES_KEY);
  let cleared = 0;
  while (pending && mayGoOn()) {
    const rows = nextSourceBodyRows(storage.db, cursor, SOURCE_ROWS);
    for (const row of rows) {
      await breathe();
      if (row.head === null || !looksLikeMessageSource(row.head)) continue;
      await storage.updateEmail(row.id, { rawBody: '', cleanBody: '', bodyEmpty: false, contentHash: noBodyContentHash(row.messageId) });
      cleared += 1;
    }
    pending = rows.length === SOURCE_ROWS;
    if (pending) cursor = cursorOf(rows[rows.length - 1]!);
    writeRecheckState(storage.db, SOURCE_BODIES_KEY, pending ? cursor! : 'done');
  }
  return cleared;
}

/** The next messages to ask about, or null when the walk is over. */
function openNextBatch(storage: RecheckStorage): OpenBatch | null {
  const { pending, cursor } = readRecheckState(storage.db, INLINE_FILES_KEY);
  if (!pending) return null;
  const rows = nextInlineFileRows(storage.db, cursor, STRUCTURE_ROWS);
  if (rows.length === 0) {
    writeRecheckState(storage.db, INLINE_FILES_KEY, 'done');
    return null;
  }
  const toAsk = new Map<string, InlineFileRow[]>();
  for (const row of rows) {
    if (row.hasBody <= 0 || row.uid <= 0) continue;
    const inFolder = toAsk.get(row.folderPath);
    if (inFolder) inFolder.push(row);
    else toAsk.set(row.folderPath, [row]);
  }
  return { toAsk, toRead: [], next: cursorOf(rows[rows.length - 1]!) };
}

/** Ask about one folder's messages. `null`: the server refused the folder or had none of them. */
async function askAbout(engine: RecheckEngine, folder: string, rows: InlineFileRow[]): Promise<Map<number, IMAPMessage> | null> {
  try {
    const answers = await engine.fetchHeaderMessages(folder, rows.map((row) => row.uid), { bodyStructure: true, throwOnFailure: true });
    return answers.size > 0 ? answers : null;
  } catch (error) {
    if (isDeferredFetchError(error)) throw error;
    logger.debug('Body re-check: the server refused a folder', errorDiagnostic(error));
    return null;
  }
}

/** Ask about every folder of the batch that has not answered yet, each on its own. */
async function ask(engine: RecheckEngine, walk: WalkState, batch: OpenBatch, mayGoOn: () => boolean): Promise<void> {
  for (const [folder, rows] of [...batch.toAsk]) {
    if (!mayGoOn()) return;
    let answers: Map<number, IMAPMessage> | null;
    try {
      answers = await askAbout(engine, folder, rows);
    } catch {
      continue; // Could not ask: nothing is known, so nothing is counted either.
    }
    if (answers === null) {
      if (!engine.isConnected()) return;
      const times = (walk.unanswered.get(folder) ?? 0) + 1;
      walk.unanswered.set(folder, times);
      if (times < UNANSWERED_TICKS) continue;
    } else {
      const found = answers;
      for (const row of rows) {
        // A message the server no longer has misses nothing.
        if (hasUnlistedFile(found.get(row.uid)?.bodyStructure, row.attachmentCount)) batch.toRead.push({ row, failures: 0, putOff: 0 });
      }
    }
    walk.unanswered.delete(folder);
    batch.toAsk.delete(folder);
  }
}

/** Download the waiting messages again, each at most once a tick and up to the tick's limit. */
async function reread(engine: RecheckEngine, batch: OpenBatch, mayGoOn: () => boolean, report: RecheckReport): Promise<void> {
  const left = (message: WaitingMessage): void => { batch.toRead = batch.toRead.filter((other) => other !== message); };
  for (const message of [...batch.toRead]) {
    if (report.reread + report.failed >= REFETCH_LIMIT || !mayGoOn()) return;
    const { row } = message;
    try {
      const body = await engine.fetchBody(row.id, row.folderPath, row.uid);
      left(message);
      if (body === null) {
        report.failed += 1; // The server's verdict: it has no such message.
        continue;
      }
      report.reread += 1;
      if (row.threadId) report.threadIds.push(row.threadId);
    } catch (error) {
      // The connection or the sign-in: not about this message.
      if (!engine.isConnected() || isAuthError(error)) return;
      if (isRetryableBodyFetchFailure(error)) message.putOff += 1;
      else message.failures += 1;
      if (message.failures < REREAD_TRIES && message.putOff < DEFERRED_TICKS) continue;
      left(message);
      report.failed += 1;
      logger.trace('Body re-check: a message could not be read again', errorDiagnostic(error));
    }
  }
}

async function relistInlineFiles(storage: RecheckStorage, engine: RecheckEngine, mayGoOn: () => boolean, report: RecheckReport): Promise<void> {
  const walk = walks.get(storage.db) ?? { batch: null, unanswered: new Map<string, number>() };
  walks.set(storage.db, walk);
  for (let batches = 0; batches < STRUCTURE_BATCHES && mayGoOn() && engine.isConnected(); batches += 1) {
    walk.batch ??= openNextBatch(storage);
    if (!walk.batch) return;
    await ask(engine, walk, walk.batch, mayGoOn);
    await reread(engine, walk.batch, mayGoOn, report);
    if (walk.batch.toAsk.size > 0 || walk.batch.toRead.length > 0) return;
    // Only now: a quit before this point asks about the batch again, and the
    // messages already read no longer miss anything.
    writeRecheckState(storage.db, INLINE_FILES_KEY, walk.batch.next);
    walk.batch = null;
  }
}

/** One tick's share of both walks for one connected account. `stopped` ends it between two messages. */
export async function recheckStoredBodies(storage: RecheckStorage, engine: RecheckEngine, stopped: () => boolean): Promise<RecheckReport> {
  const until = Date.now() + TICK_BUDGET_MS;
  const mayGoOn = (): boolean => !stopped() && Date.now() < until;
  const report: RecheckReport = { cleared: 0, reread: 0, failed: 0, threadIds: [] };
  report.cleared = await clearStoredSources(storage, mayGoOn);
  await relistInlineFiles(storage, engine, mayGoOn, report);
  return report;
}
