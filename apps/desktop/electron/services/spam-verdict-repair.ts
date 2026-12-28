/**
 * Spam verdict repair (main process) — drains the queue migration v96 left.
 *
 * Two bugs wrote verdicts that the fixes alone cannot take back, because the
 * fixes only change how NEW mail is judged:
 *
 *   - An IMAP server repeated each message's Message-ID in the ENVELOPE's
 *     In-Reply-To slot, so nearly every message was charged
 *     `in-reply-to-self`. v96 took the reason off and re-summed the score, but
 *     a migration cannot move mail, and some of it was filed on those points.
 *   - mailguard < 0.4.2 read numbers in link text (`₹3.2`) as domains and
 *     charged the SendClean click tracker as a disguised link. Only the
 *     content stage, re-run over the stored body, can correct those reasons —
 *     and that stage lives in core, not in the migration.
 *
 * Per queued message: re-run the content stage over the stored body when the
 * verdict carries a link-mismatch reason (keeping every other stage's reasons,
 * attachments included — their bytes are not to hand), then, if the message
 * was filed by the filter and no longer scores as spam, take it back out: the
 * `spam` tag off, the local folder back to INBOX and the server move queued,
 * exactly as "Not spam" does it, minus the user-verdict side effects — nobody
 * judged the sender, the filter was wrong.
 *
 * The content stage is NOT run on mail whose verdict has no link reason: that
 * would be judging it afresh (a 0 turning into a 2 for hidden text), not
 * repairing what the two bugs wrote.
 *
 * "Filed by the filter" is: tagged `spam`, no user verdict, and a score of at
 * least the spam line BEFORE v96 touched it. The tag alone cannot say — the AI
 * clears and rewrites it on every run, so on the reporting mailbox every
 * spam-tagged row had been through the AI. A tag on a row that never reached
 * the line is the AI's own call and is left to it. A user's "Report spam" is a
 * 'spam' verdict and is never touched.
 *
 * The queue only shrinks; nothing but v96 fills it, so a drained queue makes
 * every later launch a single empty SELECT.
 *
 * A second repair, `repairSpamReports`, runs once per account beside it. "Report
 * spam" on a whole conversation used to block everybody in it, the user's own
 * addresses included, and "Not spam" on several messages left the `spam` tag on,
 * which alone keeps mail out of every category view, the AI's sorting and the
 * calendar.
 */
import {
  failureCause,
  accountLogLabel,
  bodyStage,
  classifyFolder,
  createLogger,
  hasTag,
  isSpamScore,
  recipientDomainsOf,
  removeTag,
  rescoreContent,
  type ActionHooks,
  type EmailRecord,
  type FolderRecord,
} from '@sarvinbox/core';

import { getAllAccountRuntimes } from '../shared';

import { readOwnAddresses } from './accounts-registry';
import { readMeta, writeMeta } from './core-db';
import { fileThenSend } from './file-then-send';
import { unfileFromSpam } from './spam-verdict-actions';

const logger = createLogger('spam-repair');

/** Let startup sync and the first folder loads settle first. */
export const REPAIR_FIRST_DELAY_MS = 60_000;
/** Messages per batch; each is a primary-key read, a pure re-score and at most one write. */
export const REPAIR_BATCH_SIZE = 100;

/** The storage surface the repair needs — structural, so tests can fake it. */
export interface RepairStorage {
  getSpamRepairQueue(limit: number): Array<{ emailId: string; scoreBefore: number | null }>;
  dequeueSpamRepair(emailIds: readonly string[]): void;
  getEmail(id: string): Promise<EmailRecord | null>;
  getFolders(): Promise<FolderRecord[]>;
  updateEmail(
    id: string,
    updates: { spamScore?: number; spamReasons?: string; tags?: string; folderId?: string },
  ): Promise<void>;
  recalculateFolderCounts(): Promise<void>;
}

/** The server-side move, from the account's OperationQueue. Null when there is none. */
export interface RepairQueue {
  /** `emailId`: the row, re-filed (UID cleared) before the move is queued. */
  move(sourcePath: string, uid: number, destPath: string, emailId?: string, hooks?: ActionHooks): Promise<unknown>;
}

export interface RepairSummary {
  checked: number;
  rescored: number;
  unfiled: number;
}

/**
 * Re-derive one message's verdict and un-file it if it no longer holds.
 * Returns what changed. Throws only on a storage failure, which leaves the
 * message queued for the next launch.
 */
export async function repairMessage(
  email: EmailRecord,
  scoreBefore: number | null,
  folders: FolderRecord[],
  storage: Pick<RepairStorage, 'updateEmail'>,
  queue: RepairQueue | null,
): Promise<{ rescored: boolean; unfiled: boolean }> {
  const update: { spamScore?: number; spamReasons?: string; tags?: string; folderId?: string } = {};
  let score = email.spamScore;

  const hasBody = Boolean(email.rawBody || email.cleanBody);
  const hasLinkReason = (email.spamReasons ?? '').includes('"link-display-mismatch"');
  if (hasBody && hasLinkReason && typeof score === 'number') {
    const scored = rescoreContent(
      email,
      bodyStage({
        subject: email.subject,
        cleanBody: email.cleanBody,
        rawBody: email.rawBody,
        contentType: email.contentType,
        recipientDomains: recipientDomainsOf(email.toAddress, email.ccAddress),
      }),
    );
    const reasons = scored ? JSON.stringify(scored.reasons) : null;
    if (scored && (scored.score !== score || reasons !== email.spamReasons)) {
      update.spamScore = scored.score;
      update.spamReasons = reasons!;
      score = scored.score;
    }
  }

  const filedByFilter = hasTag(email.tags, 'spam') && !email.spamUserVerdict && isSpamScore(scoreBefore);
  let moved: { sourcePath: string; destPath: string } | null = null;
  const unfiled = filedByFilter && typeof score === 'number' && !isSpamScore(score);
  if (unfiled) {
    const placement = unfileFromSpam(email, folders);
    update.tags = placement.tags;
    update.folderId = placement.folderId;
    const source = folders.find((f) => f.id === email.folderId);
    if (placement.moved && placement.destPath && source) {
      moved = { sourcePath: source.path, destPath: placement.destPath };
    }
  }

  const file = async () => { if (Object.keys(update).length > 0) await storage.updateEmail(email.id, update); };
  // The source uid names the message until the move lands, and the queue keeps
  // the move across a disconnect.
  if (moved && queue && email.uid > 0) {
    const { sourcePath, destPath } = moved;
    await fileThenSend((hooks) => queue.move(sourcePath, email.uid, destPath, email.id, hooks), file);
  } else {
    await file();
  }
  return { rescored: update.spamScore !== undefined, unfiled };
}

/** Drain one account's queue. One message's failure never stops the rest. */
export async function repairAccount(
  storage: RepairStorage,
  queue: RepairQueue | null,
  label: string,
): Promise<RepairSummary> {
  const summary: RepairSummary = { checked: 0, rescored: 0, unfiled: 0 };
  const folders = await storage.getFolders();
  for (;;) {
    const batch = storage.getSpamRepairQueue(REPAIR_BATCH_SIZE);
    if (batch.length === 0) break;
    const done: string[] = [];
    for (const { emailId: id, scoreBefore } of batch) {
      try {
        const email = await storage.getEmail(id);
        if (email) {
          const r = await repairMessage(email, scoreBefore, folders, storage, queue);
          summary.checked += 1;
          if (r.rescored) summary.rescored += 1;
          if (r.unfiled) summary.unfiled += 1;
        }
        // A message that no longer exists has nothing left to repair.
        done.push(id);
      } catch (e) {
        logger.warn(`[SpamRepair] ${label}: ${id} left queued: ${failureCause(e)}`);
      }
    }
    storage.dequeueSpamRepair(done);
    // Every id in the batch failed: the next SELECT would return the same
    // batch. Stop, and let the next launch try again.
    if (done.length === 0) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (summary.unfiled > 0) {
    try { await storage.recalculateFolderCounts(); } catch { /* a recount hiccup is not a failed repair */ }
  }
  if (summary.checked > 0) {
    logger.info(
      `[SpamRepair] ${label}: ${summary.checked} verdict(s) checked, ${summary.rescored} re-scored, `
        + `${summary.unfiled} taken back out of spam`,
    );
  }
  return summary;
}

/** What `repairSpamReports` reads and writes, structural so tests can fake it. */
export interface ReportRepairStorage {
  getFolders(): Promise<FolderRecord[]>;
  isSpammer(email: string): Promise<boolean>;
  removeSpammer(email: string): Promise<void>;
  getSpamJudgedEmails(limit: number, suspiciousFrom: number): Array<{
    id: string; tags: string; folderPath: string; spamUserVerdict: 'spam' | 'ham' | null;
  }>;
  updateEmail(id: string, updates: { tags: string }): Promise<void>;
}

/** Rows read at once to find mail the user said is not spam: all of it. */
const EVERY_JUDGED_EMAIL = 1_000_000;

/** One account's marker that `repairSpamReports` has finished for it. */
const reportRepairKey = (accountId: string) => `spam-report-repair:${accountId}`;

/**
 * Undo, once per account, what the old "Report spam" and "Not spam" left: take
 * the user's own addresses off the blocked list, and the `spam` tag off mail
 * they said is not spam and that is not in a Spam folder.
 *
 * Everything it decides from is read first and THROWS when it cannot be read (the
 * accounts' addresses, the folders, the marker): then nothing changes and the
 * next launch tries again. So does a run one write of which failed.
 */
export async function repairSpamReports(
  storage: ReportRepairStorage, accountId: string, ownAddresses: () => ReadonlySet<string>,
): Promise<{ unblocked: number; untagged: number } | null> {
  if (readMeta(reportRepairKey(accountId)) !== null) return null;
  const own = ownAddresses();
  const folders = await storage.getFolders();
  // No folders is an account that has not synced yet, so there is nothing to judge by.
  if (folders.length === 0) return null;
  const spamPaths = new Set(folders.filter((folder) => classifyFolder(folder) === 'spam').map((folder) => folder.path));
  const mistagged = storage.getSpamJudgedEmails(EVERY_JUDGED_EMAIL, Number.POSITIVE_INFINITY)
    .filter((email) => email.spamUserVerdict === 'ham' && hasTag(email.tags, 'spam') && !spamPaths.has(email.folderPath));

  const label = accountLogLabel(accountId);
  const done = { unblocked: 0, untagged: 0 };
  let failed = 0;
  const attempt = async (write: () => Promise<void>) => {
    try { await write(); } catch (e) {
      failed += 1;
      logger.warn(`[SpamRepair] ${label}: one correction of a spam report failed: ${failureCause(e)}`);
    }
  };
  for (const address of own) {
    await attempt(async () => {
      if (!await storage.isSpammer(address)) return;
      await storage.removeSpammer(address);
      done.unblocked += 1;
    });
  }
  for (const email of mistagged) {
    await attempt(async () => {
      await storage.updateEmail(email.id, { tags: removeTag(email.tags, 'spam') });
      done.untagged += 1;
    });
    if (done.untagged % REPAIR_BATCH_SIZE === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  if (failed === 0) writeMeta(reportRepairKey(accountId), '1');
  if (done.unblocked > 0 || done.untagged > 0) {
    logger.info(`[SpamRepair] ${label}: ${done.unblocked} own address(es) unblocked, the spam tag taken off ${done.untagged} message(s)`);
  }
  return done;
}

let timer: NodeJS.Timeout | null = null;

async function run(): Promise<void> {
  timer = null;
  for (const [accountId, rt] of getAllAccountRuntimes()) {
    const storage = rt.storage as unknown as RepairStorage | null;
    if (typeof storage?.getSpamRepairQueue !== 'function') continue;
    const queue = (rt.syncEngine as unknown as { operationQueue?: RepairQueue } | null)?.operationQueue ?? null;
    // The two repairs have nothing to do with each other: one failing leaves the other to run.
    for (const repair of [
      () => repairAccount(storage, queue, accountLogLabel(accountId)),
      () => repairSpamReports(storage as unknown as ReportRepairStorage, accountId, readOwnAddresses),
    ]) {
      try {
        await repair();
      } catch (e) {
        logger.warn(`[SpamRepair] ${accountLogLabel(accountId)}: repair failed (isolated): ${failureCause(e)}`);
      }
    }
  }
}

/** Schedule the one-shot repair. Idempotent. Called from main.ts once accounts are wired. */
export function startSpamVerdictRepair(): void {
  if (timer) return;
  timer = setTimeout(() => { void run(); }, REPAIR_FIRST_DELAY_MS);
}

export function stopSpamVerdictRepair(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}
