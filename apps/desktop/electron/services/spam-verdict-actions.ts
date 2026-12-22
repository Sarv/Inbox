/**
 * The user's verdict on a message — Report spam, Not spam — done ONE way.
 *
 * Three doors lead here: the message actions, the bulk action bar, and the
 * Security page's Spam tab. Each used to hand-roll the same tag surgery and
 * folder move; now they call this, so the local projection, the server-side
 * op, the spammer list, the stored verdict and the (opt-in) report to the Sarv
 * reputation service cannot drift apart.
 *
 * The stored verdict outranks every score the filter later computes: a 'ham'
 * message is never filed again whatever the reputation stages find, and a
 * 'spam' one stays filed however clean its headers looked.
 */
import {
  addTag,
  classifyFolder,
  computeFilterActionResult,
  createLogger,
  errorDiagnostic,
  failureCause,
  findFolderByType,
  hasTag,
  removeTag,
  type EmailRecord,
  type FolderRecord,
  type SenderReport,
  type SpamUserVerdict,
} from '@sarvinbox/core';

const logger = createLogger('spam-verdict');

/** The storage surface a verdict needs — structural, so tests can fake it. */
export interface VerdictStorage {
  getEmail(id: string): Promise<EmailRecord | null>;
  getFolders(): Promise<FolderRecord[]>;
  updateEmail(id: string, updates: { tags?: string; folderId?: string }): Promise<void>;
  addSpammer(spammer: { email: string; name?: string; reason?: string }): Promise<void>;
  removeSpammer(email: string): Promise<void>;
  trustSender(email: string): Promise<void>;
  untrustSender(email: string): Promise<void>;
  setSpamUserVerdict(id: string, verdict: SpamUserVerdict | null): Promise<void>;
  recalculateFolderCounts(): Promise<void>;
}

/** The server-side ops, from the account's OperationQueue. Null when offline with no queue. */
export interface VerdictQueue {
  // The row's id goes with each move: the row is re-filed (its UID cleared)
  // before the move is queued, so the id is how the queue knows the message.
  moveToSpam(folderPath: string, uid: number, emailId?: string): Promise<unknown>;
  move(sourcePath: string, uid: number, destPath: string, emailId?: string): Promise<unknown>;
}

export interface VerdictDeps {
  storage: VerdictStorage;
  queue: VerdictQueue | null;
  /** Sends the verdict on to the reputation service when the user allows it. */
  report?: (report: SenderReport) => void;
}

export interface VerdictOutcome {
  success: boolean;
  error?: string;
  email?: EmailRecord;
  /** The message changed folder locally (and a server move was queued). */
  moved: boolean;
}

/** The domain of an address, for the report. */
export function senderDomainOf(address: string | null | undefined): string | null {
  const at = (address || '').lastIndexOf('@');
  if (at < 0) return null;
  const d = (address || '').slice(at + 1).trim().toLowerCase();
  return d.includes('.') ? d : null;
}

/** Where a message lands when it stops being spam, and whether it moved to get there. */
export interface UnfiledPlacement {
  tags: string;
  folderId: string;
  moved: boolean;
  /** The folder it moves to; null when it stays where it is. */
  destPath: string | null;
}

/**
 * Take a message out of spam, locally: drop the `spam` tag and, if it sits in
 * the spam folder, move it to INBOX. Pure — the caller writes the row and
 * queues the server move. Shared by "Not spam" and the v96 verdict repair so
 * the two cannot disagree about where un-filed mail goes.
 */
export function unfileFromSpam(
  email: Pick<EmailRecord, 'tags' | 'folderId'>,
  folders: FolderRecord[],
): UnfiledPlacement {
  let tags = removeTag(email.tags || '||', 'spam');
  let folderId = email.folderId;
  let moved = false;
  let destPath: string | null = null;
  // Out of the spam folder — but only if that is where it is: "not spam" on
  // a message already in INBOX must not move it anywhere.
  const source = folders.find((f) => f.id === email.folderId) ?? null;
  const inSpam = source ? classifyFolder(source) === 'spam' : false;
  const inbox = findFolderByType(folders, 'inbox') ?? folders.find((f) => f.path.toUpperCase() === 'INBOX') ?? null;
  if (inSpam && inbox) {
    const result = computeFilterActionResult({ tags, folderId }, [{ type: 'moveToFolder', value: inbox.path }], folders);
    tags = result.tags;
    folderId = result.folderId;
    moved = result.changed && result.folderId !== email.folderId;
    destPath = inbox.path;
  }
  return { tags, folderId, moved, destPath };
}

/**
 * Record the user's verdict and act on it. Local first, so the UI is right
 * immediately; the server op is queued regardless of connection state (the
 * queue persists and replays it); the report is fire-and-forget.
 */
export async function applyUserSpamVerdict(deps: VerdictDeps, emailId: string, verdict: SpamUserVerdict): Promise<VerdictOutcome> {
  const { storage } = deps;
  const email = await storage.getEmail(emailId);
  if (!email) return { success: false, error: 'Email not found', moved: false };
  const folders = await storage.getFolders();
  const source = folders.find((f) => f.id === email.folderId) ?? null;

  let tags = email.tags || '||';
  let folderId = email.folderId;
  let moved = false;
  let destPath: string | null = null;

  if (verdict === 'spam') {
    tags = addTag(tags, 'spam');
    const result = computeFilterActionResult({ tags, folderId }, [{ type: 'moveToSpam' }], folders);
    tags = result.tags;
    folderId = result.folderId;
    moved = result.changed && result.folderId !== email.folderId;
    if (moved) destPath = folders.find((f) => f.id === folderId)?.path ?? null;
  } else {
    ({ tags, folderId, moved, destPath } = unfileFromSpam(email, folders));
  }

  if (tags !== (email.tags || '||') || folderId !== email.folderId) {
    await storage.updateEmail(emailId, { tags, folderId });
  }
  try {
    await storage.setSpamUserVerdict(emailId, verdict);
  } catch (e) {
    logger.warn(`[SpamVerdict] could not store the verdict for ${emailId}:`, errorDiagnostic(e));
  }
  // Awaited, so a follow-up folder reload reads fresh counts; a recount hiccup
  // never fails the action itself.
  try { await storage.recalculateFolderCounts(); } catch { /* ignore */ }

  if (email.fromAddress) {
    try {
      if (verdict === 'spam') {
        await storage.addSpammer({ email: email.fromAddress, name: email.fromName || undefined, reason: 'Marked as spam by user' });
        // Reporting a sender you trusted is a change of mind about them: the
        // trust goes, or their next message would bypass the filter again.
        await storage.untrustSender(email.fromAddress);
      } else {
        await storage.removeSpammer(email.fromAddress);
      }
    } catch (e) {
      // The message id and the kind of failure, never the sender's address.
      logger.warn(`[SpamVerdict] spammer list not updated for ${emailId} (${verdict}): ${failureCause(e)}`);
    }
  }

  // Server side: the source uid names the message until the move lands.
  if (moved && deps.queue && email.uid > 0 && source) {
    const op = verdict === 'spam'
      ? deps.queue.moveToSpam(source.path, email.uid, emailId)
      : deps.queue.move(source.path, email.uid, destPath ?? 'INBOX', emailId);
    // The failure's class and code: a server's refusal can quote the message.
    op.catch((err: unknown) => logger.error(`[SpamVerdict] IMAP move (${verdict}) failed:`, errorDiagnostic(err)));
  }

  deps.report?.({ domain: senderDomainOf(email.fromAddress), ip: email.originIp ?? null, verdict });
  return { success: true, email, moved };
}

/** What a verdict's Undo restores for one message (see revertUserSpamVerdict). */
export interface VerdictRevert {
  emailId: string;
  /** The message's tags and folder before the verdict. */
  tags: string;
  folderId: string;
  /** Its stored verdict before. */
  verdict: SpamUserVerdict | null;
  /** The sender's listing before, when the verdict changed it. */
  sender?: { address: string; spammer: boolean; trusted: boolean };
}

/**
 * Put a message back as it was before a verdict (the Inbox Agent's Undo): its
 * spam tag and folder, its stored verdict, and its sender's spammer and trusted
 * listing. Only the verdict's own tag moves back; flags changed since (read,
 * starred) stay as they are now. A report already sent to the reputation
 * service cannot be taken back, and is not.
 */
export async function revertUserSpamVerdict(deps: VerdictDeps, row: VerdictRevert): Promise<VerdictOutcome> {
  const { storage } = deps;
  const email = await storage.getEmail(row.emailId);
  if (!email) return { success: false, error: 'Email not found', moved: false };
  const folders = await storage.getFolders();
  const source = folders.find((f) => f.id === email.folderId) ?? null;
  const dest = folders.find((f) => f.id === row.folderId) ?? null;
  if (!dest) return { success: false, error: 'Its folder no longer exists', moved: false };
  // A move back needs the server's UID for where the message is now, which a
  // recent move has not reported yet. Moving it here alone would leave the
  // server copy behind (and the next sync undoing the undo), so refuse until
  // sync has caught up; Undo can be tried again then.
  if (email.folderId !== row.folderId && deps.queue && !(email.uid > 0)) {
    return { success: false, error: 'Not synced yet', moved: false };
  }

  const current = email.tags || '||';
  let tags = hasTag(row.tags || '||', 'spam') ? addTag(current, 'spam') : removeTag(current, 'spam');
  let folderId = email.folderId;
  if (email.folderId !== row.folderId) {
    const result = computeFilterActionResult({ tags, folderId }, [{ type: 'moveToFolder', value: dest.path }], folders);
    tags = result.tags;
    folderId = result.folderId;
  }
  const moved = folderId !== email.folderId;
  if (tags !== current || moved) await storage.updateEmail(row.emailId, { tags, folderId });
  await storage.setSpamUserVerdict(row.emailId, row.verdict);
  try { await storage.recalculateFolderCounts(); } catch { /* ignore */ }

  if (row.sender?.address) {
    const { address, spammer, trusted } = row.sender;
    try {
      if (spammer) await storage.addSpammer({ email: address, name: email.fromName || undefined, reason: 'Marked as spam by user' });
      else await storage.removeSpammer(address);
      if (trusted) await storage.trustSender(address);
      else await storage.untrustSender(address);
    } catch (e) {
      logger.warn(`[SpamVerdict] sender lists not restored: ${(e as Error).name}`);
    }
  }

  if (moved && deps.queue && email.uid > 0 && source) {
    deps.queue.move(source.path, email.uid, dest.path, row.emailId).catch((err: unknown) => logger.error(`[SpamVerdict] IMAP move (undo) failed: ${(err as Error)?.name ?? 'Error'}`));
  }
  return { success: true, email, moved };
}

/**
 * "Trust this sender": remember the address, and take it off the spammer list
 * — trusting someone you once reported is a change of mind about them. From
 * here on their mail arrives with the `ham` verdict and is never filed, as
 * long as it authenticates (the ingest path's rule, not this one's).
 *
 * The message the user clicked on is NOT touched here: the renderer clears it
 * through the ordinary Not spam path for the view it is in, so there stays one
 * way to act on a message.
 */
export async function trustSender(storage: Pick<VerdictStorage, 'trustSender' | 'removeSpammer'>, address: string): Promise<void> {
  const addr = (address || '').trim();
  if (!addr) throw new Error('No sender address to trust');
  await storage.trustSender(addr);
  await storage.removeSpammer(addr);
}
