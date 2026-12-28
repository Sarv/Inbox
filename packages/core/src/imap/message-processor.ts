// Message Processor - Memory-efficient email processing

import {
  assessAttachmentSignals,
  authenticationFailed,
  isSpamScore,
  mergeAssessments,
  type SpamAssessment,
} from '@sarv-in/mailguard';
import type { ParsedMail } from 'mailparser';

import { classifyFolder, findFolderByType, isOwnMailFolder, type ClassifiableFolder } from '../config/folder-mapping';
import { LARGE_MAILBOX_THRESHOLD, STALE_FLAG_VERIFY_MAX, SYNC_RECENT_WINDOW_DAYS, recentWindowCutoffDate } from '../config/sync';
import { detectInlinePgp, detectPgpMime } from '../pgp/mime-structure';
import { PGP_ENCRYPTED_PLACEHOLDER } from '../pgp/types';
import { getEventBus, createEvent } from '../pipeline/event-bus';
import type { FilterRule } from '../types/filters';
import { IMAPError, type IMAPMessage, type IIMAPClient } from '../types/imap';
import type { EmailRecord, FolderRecord, PgpStatus } from '../types/models';
import type { IEmailStorage } from '../types/storage';
import { fileNamesOfStructure, messagePartName } from '../utils/attachment-parts';
import { hasCalendarMimePart, MAX_ICS_CHARS, sanitizeIcsText } from '../utils/calendar';
import { hasCidRefs, resolveCidImages, type CidImagePart } from '../utils/cid-images';
import { conversationFoldersOf } from '../utils/conversation-membership';
import { createDeferredFetchError } from '../utils/deferred-fetch-error';
import { EMPTY_BODY, fileFieldsOf, hasNothingToRead } from '../utils/empty-body';
import { errorDiagnostic, failureCause } from '../utils/error-diagnostic';
import { createLoopYielder, createTurnQueue } from '../utils/event-loop';
import { collectFilterActions, computeFilterActionResult, filtersActOn, rulesWithoutText } from '../utils/filters';
import { refreshCountsForFolders } from '../utils/folder-counts';
import { mapGmailLabels, matchKnownCategory, type GmailFolderRole, type KnownCategory } from '../utils/gmail-labels';
import { htmlToPlainText, textOfTextPart } from '../utils/html-text';
import { emailContentHash, generateId, generateThreadId, originalMessageId } from '../utils/id';
import { isLabelTag } from '../utils/label-folders';
import { folderLogLabel } from '../utils/log-labels';
import { logger } from '../utils/logger';
import { messageIdSearchValue } from '../utils/message-id';
import { messageFiles, parseMail } from '../utils/parse-mail';
import {
  isStarredSourceFolder,
} from '../utils/provider';
import { mapServerClassification } from '../utils/server-classification';
import { selectStaleFlagCandidates } from '../utils/stale-flags';
import { buildTags, parseTags, hasTag, addTag, imapFlagsToTags, FLAG_TAG_NAMES } from '../utils/tags';
import { normalizeSubject } from '../utils/validators';

import { bodyStage, recipientDomainsOf, rescoreWithBody } from './body-stage';
import {
  countReplacementChars,
  hasReplacementChar,
  preservesDecodedText,
  transcodeDetectedCharset,
} from './charset-repair';
import { mapEnvelopeFields } from './envelope-mapper';
import type { FetchedBody } from './fetch-body-queued';
import { autocryptSighting, headerStage, reputationSubjectOf, type AutocryptSink } from './header-stage';
import { isServerRefusal } from './imap-errors';
import { createMailMatcher, isStoredAs, ownMailId } from './mail-identity';
import { messagesUnder, uidsOfStoredMail } from './message-lookup';
import { attachmentSizesFromSource } from './raw-mime-part';
import type { ReputationLookup } from './reputation-stage';
import { withFolderSelected } from './with-folder';

/** A parsed message body in the shape storage keeps it. */
export interface ShapedBody {
  rawBody: string;
  cleanBody: string;
  contentType: 'text' | 'html' | 'multipart';
  attachments: { name: string; size: number; contentType: string }[];
  calendarIcs: string | null;
  /** Read successfully, and there is no text in it — see EmailRecord.bodyEmpty. */
  bodyEmpty?: boolean;
  /** OpenPGP shape — see EmailRecord.pgpStatus. Absent means neither. */
  pgp?: PgpStatus | null;
}

/** {@link ShapedBody} plus the one verdict only a live parse can produce. */
export interface ParsedBody extends ShapedBody {
  /**
   * The attachment stage's verdict, or null when the message would not parse.
   * Null is "not judged", not "nothing found" — see `parseBody`.
   */
  attachmentSpam: SpamAssessment | null;
}

/** The first line of a text — where inline PGP armor must stand; see parseBody. */
/** "BEGIN:VCALENDAR" in base64 (15 bytes, so the encoding never depends on what follows). */
const BASE64_VCALENDAR = 'QkVHSU46VkNBTEVOREFS';

const firstLine = (text: string): string => text.split('\n', 1)[0].trimEnd();

/** The top-level PGP/MIME shape, or null — never a throw: a message that
 * does not parse as MIME here is simply not PGP/MIME. */
function pgpMimeShape(bytes: Buffer): 'encrypted' | 'signed' | null {
  try {
    const kind = detectPgpMime(bytes);
    return kind === 'encrypted' || kind === 'signed' ? kind : null;
  } catch {
    return null;
  }
}

/** What an encrypted message stores: a placeholder, no parts, no verdict. */
const encryptedPlaceholder = (): ParsedBody => ({
  rawBody: PGP_ENCRYPTED_PLACEHOLDER,
  cleanBody: PGP_ENCRYPTED_PLACEHOLDER,
  contentType: 'text',
  attachments: [],
  calendarIcs: null,
  pgp: 'encrypted',
  // Not judged: the parts cannot be read, and a verdict on ciphertext would
  // be a verdict on nothing.
  attachmentSpam: null,
});

/** Filter actions that relocate a message. Labels and flags are not moves. */
const MOVE_ACTIONS: ReadonlySet<string> = new Set(['archive', 'delete', 'moveToSpam', 'moveToFolder']);

// Deletion-detection throttle for the CONDSTORE delta path. Flag deltas
// (fetchFlagsChangedSince) run every sync — cheap. But the full server UID set
// for deletion detection needs a `SEARCH ALL` (fetchAllUIDs) which we don't want
// to fire on EVERY sync. Reconcile deletions periodically instead; the interval
// is the worst-case latency for an expunge to reflect on the CONDSTORE path.
// (The full/non-CONDSTORE path already fetches all UIDs every sync via its
// `1:* FLAGS` flag reconciliation, so this throttle doesn't apply there.)
const DELETION_RECONCILE_INTERVAL_MS = 5 * 60_000;
// Keyed by folder RECORD id, not path. Every account has a folder literally
// called "INBOX", so a path-keyed module-global let one account's reconcile
// suppress the others' — with three accounts, two of them silently went up to
// 3x the intended interval without reconciling. Folder ids are per-account.
const lastDeletionReconcile = new Map<string, number>(); // folder.id -> ms
// Re-reading EVERY flag is far more expensive than the UID diff above (SEARCH
// ALL + ceil(n/500) FETCHes + a full local pass), so it gets its own throttle
// rather than riding on `forceDeletion`, which every sync sets. This bounds the
// worst-case flag latency; it does not affect deletion.
const FLAG_RECONCILE_INTERVAL_MS = 5 * 60_000;
const lastFlagReconcile = new Map<string, number>(); // folder.id -> ms
// The stale-flag sweep (old locally-unread/starred rows on a WINDOWED mailbox)
// gets its own throttle rather than riding on the two above. The non-CONDSTORE
// windowed path re-reads its window on EVERY sync, so hanging the sweep off that
// would issue an extra FLAGS batch per folder per sync on exactly the accounts
// whose connection budget is tightest. Same interval, independent clock.
const STALE_FLAG_SWEEP_INTERVAL_MS = 5 * 60_000;
const lastStaleFlagSweep = new Map<string, number>(); // folder.id -> ms

// Per-sync total for the ADDITION reconcile (max UIDs fetched per sync); a bigger gap
// drains over successive syncs. Any shortfall — a failed insert, a windowed/count-capped
// initial sync, or a large mid-range gap the downward-only backfill can't fill — drains
// here. Fetched in ADDITION_FETCH_BATCH sub-batches so no single FETCH times out.
const ADDITION_RECONCILE_MAX = 200;
// Sub-batch size for the reconcile's UID FETCHes. One giant FETCH times out on a slow
// server — a 500-UID FETCH hit the 60s op timeout and inserted NOTHING (all-or-nothing),
// stalling the drain. Small sub-batches keep each FETCH well under the timeout (~250ms/
// header here → ~25s for 100) and let partial progress stick even if a later one fails.
const ADDITION_FETCH_BATCH = 100;
/** Senders the blocklists are asked about at the same time (a handful of DNS queries each). */
const LOOKUPS_AT_ONCE = 12;

/**
 * Is this fetched message really the one we asked for?
 *
 * A UID is only meaningful relative to the mailbox it was read in, and every
 * by-UID fetch here is two awaits — select, then fetch. On the shared primary
 * connection any other operation (a folder sync, a search, a flag store) can
 * SELECT a different mailbox in between, at which point "UID 56" resolves to
 * whatever message holds that UID over there. The fetch SUCCEEDS, so nothing
 * looks wrong, and an unrelated message's content gets stored against this
 * email — which is how a marketing newsletter ended up rendering inside an
 * unrelated work thread.
 *
 * UIDVALIDITY changes and server-side renumbering produce the same class of
 * mismatch, so this checks the invariant itself instead of enumerating causes:
 * the message that came back must carry the message-id we already stored.
 *
 * Returns true when either side has no message-id — some servers omit it, and
 * refusing every such body would be worse than the risk. Callers treat false as
 * "discard and let the retry heal it", never as a hard failure.
 */
export function isExpectedMessage(
  message: IMAPMessage,
  expectedMessageId: string | null | undefined,
): boolean {
  return !message.envelope?.messageId || !expectedMessageId || isStoredAs(message, expectedMessageId);
}

/**
 * Message processor configuration
 */
/**
 * Per-batch context for turning Gmail labels into local tags: this account's
 * path for each system role, plus its category definitions so a `Sarv Inbox/*`
 * mirror label resolves to the right slug. Built once per batch.
 */
interface GmailLabelContext {
  roleToPath: Map<GmailFolderRole, string>;
  knownCategories?: KnownCategory[];
  categoryFolders?: Array<{ path: string; slug: string }>;
}

export interface MessageProcessorConfig {
  batchSize: number;           // Messages per batch (default: 10)
  maxBatchMemoryMB: number;    // Max memory per batch (default: 50MB)
  headersOnly: boolean;        // Only fetch headers initially
  processAttachments: boolean; // Process attachments info
}

const DEFAULT_CONFIG: MessageProcessorConfig = {
  batchSize: 10,
  maxBatchMemoryMB: 50,
  headersOnly: true,
  processAttachments: true,
};

/**
 * Processing result
 */
export interface ProcessResult {
  inserted: number;
  updated: number;
  skipped: number;
  errors: number;
  maxUid: number;
  /**
   * IDs of the freshly-inserted emails (subset of `inserted`).
   * Realtime sync needs this so it can emit one `new-email` event per
   * row — otherwise the renderer only sees a count and can't merge
   * the new rows into the list without a full reload.
   */
  insertedIds: string[];
  /**
   * Folder paths that a relinked (moved-BACK) message still carried tags for —
   * i.e. the SOURCE folder(s) of an external move into this folder. On an IMAP
   * move the source expunged the message, so those memberships are now stale.
   * The realtime path reconciles these folders promptly (they aren't the
   * live-monitored folder, so their removal would otherwise wait for a periodic
   * cycle) — see RealtimeManager.handleNewMessages.
   */
  relinkedFromFolders: string[];
  /** Rows that were in this folder all along and only took their (new) UID. */
  renumbered?: number;
  /**
   * UIDs the server RETURNED but that hit a TRANSIENT per-message error (e.g. a
   * convert/insert hiccup) and were NOT stored. Callers that track "already tried"
   * UIDs (the addition-reconcile / drain convergence sets) must EXCLUDE these so a
   * transient failure isn't mistaken for "downloaded" and suppressed for the whole
   * session — the message must be retried. A permanently-unprocessable message
   * (e.g. no ENVELOPE) is NOT listed here: it can't be stored on any retry, so it
   * IS marked tried (give up) to avoid re-fetching it forever.
   */
  erroredUids: number[];
}


/**
 * Message Processor
 *
 * Handles:
 * - Converting IMAP messages to EmailRecords
 * - Memory-efficient batch processing
 * - Deduplication
 * - Threading detection
 * - Body parsing (lazy loading support)
 */
/**
 * The server-side operations ingest can mirror, keyed like the OperationQueue
 * methods they are wired to. Every one takes the SOURCE folder and the
 * message's uid there — the coordinates the server knows the message by until
 * the op itself moves it.
 */
export interface IngestServerActions {
  markRead(folderPath: string, uid: number): Promise<unknown>;
  star(folderPath: string, uid: number): Promise<unknown>;
  // Moves also take the row's id: ingest re-files the row (clearing its UID)
  // before queuing, so the queue can only learn which message it is from the id.
  moveToSpam(folderPath: string, uid: number, emailId?: string): Promise<unknown>;
  archive(folderPath: string, uid: number, emailId?: string): Promise<unknown>;
  moveToTrash(folderPath: string, uid: number, emailId?: string): Promise<unknown>;
  move(sourcePath: string, uid: number, destPath: string, emailId?: string): Promise<unknown>;
}

/**
 * How long a COMPLETED stale-membership sweep suppresses the next one for the
 * same folder. Exported so the tests can step the clock by exactly this much
 * rather than pinning a literal that would drift from the code.
 */
export const STALE_SWEEP_MIN_INTERVAL_MS = 15 * 60 * 1000;

/**
 * How many rows filed in a folder have no server UID, given how many have one.
 * 0 when the storage cannot say: then nothing waits for a number.
 */
export async function rowsWithoutUid(storage: IEmailStorage, folderId: string, withUid: number): Promise<number> {
  try {
    const filed = await storage.countEmailsFiledIn?.(folderId);
    return typeof filed === 'number' ? Math.max(0, filed - withUid) : 0;
  } catch {
    return 0;
  }
}

export class MessageProcessor {
  private config: MessageProcessorConfig;
  // Supplies UIDs (per folder) that have a pending local flag op not yet sent to
  // the server. syncFlags skips these so a server-wins reconciliation can't
  // revert a just-made local change (e.g. read springing back to unread).
  private pendingUidsProvider?: (folderPath: string) => Promise<Set<number>>;
  // The same messages by Message-ID, which still names them after the server has
  // numbered the folder anew (see OperationQueue.getPendingMessageIds).
  private pendingMessageIdsProvider?: (folderPath?: string) => Promise<Set<string>>;

  // Per-folder set of server UIDs the ADDITION reconcile has already fetched this
  // session and found to be non-progressing — a message that lives PRIMARILY in
  // another folder (e.g. a Gmail INBOX message whose primary is [Gmail]/All Mail)
  // carries this folder's tag but has no uid in this folder's folder_id space, so
  // it resurfaces in `missingFromLocal` on EVERY sync. Without remembering them the
  // reconcile re-fetched the SAME newest 200 forever (all no-ops), and the
  // genuinely-missing older UIDs never got a turn — the folder plateaued short of
  // the server ("stuck at ~8.6k, never finishes downloading"). Excluding them lets
  // the reconcile DRAIN through every candidate once, so real gaps actually fill.
  // Session-only + size-capped: it's a pure convergence optimisation, safe to lose
  // (a restart just re-verifies), never a source of truth.
  private reconcileTriedUids = new Map<string, Set<number>>();
  // How many rows filed in the folder had no server UID when the set above was
  // last used: one more means a row that a UID already tried may now belong to.
  private reconcileUidless = new Map<string, number>();

  // Per-folder ids the stale-membership sweep (Phase 2b) has already verified as
  // PRESENT on the server this session. A legitimately cross-folder message (a
  // reply in both Inbox and Sent, a Gmail label mirror) is a permanent member of
  // the tag-only set, so without this it would cost a HEADER search on every
  // sync. Session-scoped and size-capped like reconcileTriedUids.
  private staleSweepVerified = new Map<string, Set<string>>();

  // Per-folder wall-clock (ms) at which the stale-membership sweep last ran to
  // COMPLETION. The sweep is maintenance — it repairs a tag left behind by a
  // webmail delete the app never saw an expunge for — but it was running on
  // every single flag sync, for every folder, which on a busy account is every
  // few seconds. Nothing about it needs that rate: the condition it repairs is
  // created while the app is CLOSED, so once per folder per interval catches it
  // just as well, and the first sync after launch is never throttled (no entry
  // yet) so a session still opens by reconciling.
  private staleSweepLastRun = new Map<string, number>();
  /** Upper bound on HEADER searches one sweep may issue — one round-trip each. */
  private static readonly STALE_SWEEP_MAX_SEARCHES = 100;
  private static readonly RECONCILE_TRIED_CAP = 50000;

  // Per-folder set of OLD local UIDs the stale-flag sweep has already re-read this
  // session. Drives a newest-first rotation through the locally-unread/starred
  // backlog: without it a user with more than STALE_FLAG_VERIFY_MAX genuinely
  // unread old messages would have the same newest batch re-verified on every
  // sweep forever while the rest never got a turn. Cleared and restarted once
  // every candidate has had its turn (see `wrapped`), so a flag flipped in webmail
  // after we checked a message is still picked up on the next lap. Session-only
  // and size-capped, exactly like reconcileTriedUids — a pure scheduling aid, never
  // a source of truth, safe to lose on restart.
  private staleFlagCheckedUids = new Map<string, Set<number>>();

  // Folder ids whose LAST full read returned zero server UIDs while we still held
  // local mail. A single EXISTS-0 read is not trusted to wipe a folder (a flaky /
  // proxied server can transiently report a non-empty mailbox as empty, and
  // serverListComplete is satisfied by 0>=0, so the completeness gate alone can't
  // catch it). We require TWO consecutive empty reads before applying a
  // whole-folder deletion — a genuine remote-empty stays empty across reads; a
  // blip does not. Session-only; cleared on any non-empty read.
  private foldersSeenEmpty = new Set<string>();

  // Queues the SERVER-side counterpart of what ingest decides locally — the
  // spam filter's re-file and the user's filter rules. Wired by SyncEngine to
  // its OperationQueue: the persisted, replayed-on-reconnect path every user
  // action already takes. Without it a re-file or a flag is local only, and
  // the next reconcile of the source folder finds the server's copy still
  // there (or still unread), reads it as an external change, and reverts it:
  // filed mail reappeared in INBOX within minutes, a rule's "mark read" sprang
  // back to unread. The queued op is also what registers the UID as pending,
  // which is the guard reconcile and syncFlags honour.
  private serverActions: Partial<IngestServerActions> = {};

  // Blocklist lookups for the sender, answering null whenever the user's
  // settings name nobody to ask. Injected rather than constructed here because
  // it goes to the network and owns a cache: one per app, shared across
  // accounts, and absent in a host (or test) that never wires one.
  private reputationLookup?: ReputationLookup;

  // Texts are fetched in parallel and often arrive together. Reading and storing several
  // large ones in one go stops the whole app for a second, so each waits for its own turn.
  private nextTextTurn = createTurnQueue();

  /** Wire the pending-op source (see SyncEngine). */
  setPendingUidsProvider(fn: (folderPath: string) => Promise<Set<number>>): void {
    this.pendingUidsProvider = fn;
  }

  /** Wire the same source by Message-ID (see SyncEngine). */
  setPendingMessageIdsProvider(fn: (folderPath?: string) => Promise<Set<string>>): void {
    this.pendingMessageIdsProvider = fn;
  }

  /** Wire the server-side actions ingest mirrors (see SyncEngine). */
  setServerActions(actions: Partial<IngestServerActions>): void {
    this.serverActions = actions;
  }

  // Told that a folder gained mail no per-message event announces: a hole the
  // reconcile filled, a message another client moved back here.
  private onFolderChanged?: (folderPath: string) => void;

  /** Wire who hears that a folder's list has to be read again (see SyncEngine). */
  setOnFolderChanged(fn: (folderPath: string) => void): void {
    this.onFolderChanged = fn;
  }

  /** Recount the folder, then say that its list changed. Without the second half
   *  the mail was in the database and the open list stayed short of it until the
   *  user went to another folder and back. */
  private async announceFolderChange(storage: IEmailStorage, folder: FolderRecord, context: string): Promise<void> {
    await refreshCountsForFolders(storage, [folder.path], context);
    this.onFolderChanged?.(folder.path);
  }

  /**
   * Fire one server-side op for a message ingest just changed locally.
   * Fire-and-forget, exactly as a user action is: a failure is logged, never a
   * failed sync. Silently a no-op when the action is not wired (tests, a
   * storage with no engine) or the message has no server uid.
   */
  private queueServerAction<K extends keyof IngestServerActions>(
    action: K,
    uid: number,
    args: Parameters<IngestServerActions[K]>,
  ): boolean {
    const fn = this.serverActions[action] as ((...a: Parameters<IngestServerActions[K]>) => Promise<unknown>) | undefined;
    if (!fn || !(uid > 0)) return false;
    fn(...args).catch((err: unknown) => {
      logger.warn(`[Ingest] Server-side ${action} failed for uid ${uid} in ${folderLogLabel(args[0])}: ${failureCause(err)}`);
    });
    return true;
  }

  /** Wire the blocklist lookups (see SyncEngine). Absent means the stage is off. */
  setReputationLookup(fn: ReputationLookup): void {
    this.reputationLookup = fn;
  }

  // Where Autocrypt headers on incoming mail go (the OpenPGP keyring, in the
  // desktop app). Absent means they are ignored.
  private autocryptSink?: AutocryptSink;

  /** Wire the Autocrypt sink (see SyncEngine). */
  setAutocryptSink(fn: AutocryptSink): void {
    this.autocryptSink = fn;
  }

  constructor(config: Partial<MessageProcessorConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Process a batch of messages
   */
  async processBatch(
    messages: IMAPMessage[],
    folder: FolderRecord,
    storage: IEmailStorage,
    onProgress?: (processed: number, total: number) => void,
    // `quiet` = historical backfill: insert the header rows for search/visibility
    // but SKIP all reactive processing meant for live mail — auto-spam moves,
    // filter-rule application, and the `email:synced` pipeline emit. Without this,
    // paging in a lakh of old mails would fire a lakh of AI categorisations and
    // wake the body-prefetch backlog for the entire archive.
    // `client` = the connection the messages were read on: asked whether the
    // mail a row stands for is still under its old number, beside the new one.
    opts?: { quiet?: boolean; client?: IIMAPClient }
  ): Promise<ProcessResult> {
    const quiet = opts?.quiet === true;
    const result: ProcessResult = {
      inserted: 0,
      updated: 0,
      skipped: 0,
      errors: 0,
      maxUid: 0,
      insertedIds: [],
      relinkedFromFolders: [],
      erroredUids: [],
    };

    if (messages.length === 0) {
      return result;
    }

    const folderPath = folder.path;
    // Provider context is resolved once per batch, covering both Gmail labels
    // and Sarv category flags/folders without per-message definition queries.
    const labelCtx = await this.buildGmailLabelContext(storage);
    // Source folders of any move-BACK relinked in this batch (deduped). The
    // message arrived here but still carries its old folder's tag; that folder
    // needs a reconcile to drop the now-stale membership.
    const relinkedFrom = new Set<string>();
    // Mail another mail program moved into this folder.
    let relinked = 0;
    // Every tag of the mail that spam filing and the user's rules changed below. The folders
    // among them are recounted at the end: a sync recounts only the folder it reads, so the
    // folder a rule files into kept its old total for good.
    const refiledTags = new Set<string>();
    const noteRefiled = (before: string, after: string): void => {
      for (const tag of [...parseTags(before), ...parseTags(after)]) refiledTags.add(tag);
    };
    const isSentFolder = this.isSentFolder(folderPath);
    const isStarredFolder = isStarredSourceFolder(folderPath);
    // The user's own outgoing mail is never spam-scored — see isOwnMailFolder,
    // which the header backfill consults for the same decision.
    const ownMail = isOwnMailFolder(folder);
    const providerSpamFolder = classifyFolder(folder) === 'spam';
    const providerSpamUids = new Set(messages.filter((message) => mapGmailLabels(message.labels ?? []).roles.includes('spam') ||
      message.flags.some((flag) => /^(?:\\|\$)?(?:junk|spam)$/i.test(flag))).map((message) => message.uid));
    const gmailSource = /^\[gmail\]|^\[google mail\]/i.test(folder.path);

    // UIDs in THIS folder with a pending/executing local op (move/delete/flag) not
    // yet confirmed by the server. Used to tell a genuine external move-BACK into
    // this folder (relink) apart from a stale sync racing a local move-AWAY (skip)
    // — see the `movedAway` guard below. Same source syncFlags uses to avoid
    // reverting local changes.
    const pendingUids = new Set(await this.pendingUidsProvider?.(folderPath));
    // ...and by Message-ID: after a UIDVALIDITY change the server shows the same
    // message under a new number, and a waiting archive must still hold it back.
    const pendingMessageIds = new Set(await this.pendingMessageIdsProvider?.(folderPath));
    // The pages of a first sync are 500 messages, half a second of work in one go: the rest
    // of the app gets a turn between the sub-batches. The user can move mail of this very
    // page meanwhile, so those are added. None is taken out: this page was read before
    // whatever has finished by now, and would undo it.
    const breathe = createLoopYielder();
    const letOthersRun = async (): Promise<void> => {
      if (!await breathe()) return;
      for (const uid of await this.pendingUidsProvider?.(folderPath) ?? []) pendingUids.add(uid);
      for (const id of await this.pendingMessageIdsProvider?.(folderPath) ?? []) pendingMessageIds.add(id);
    };

    const asked = quiet || ownMail || !this.reputationLookup
      ? new Map<IMAPMessage, Promise<SpamAssessment | null>>()
      : await this.askAboutSenders(messages, storage, pendingMessageIds, this.reputationLookup);

    // Which stored row each message is. It also knows the messages of this
    // in-flight batch: the storage can't see rows that haven't been inserted
    // yet, so one mail twice in one batch would come out new both times.
    const matcher = createMailMatcher(
      { folderId: folder.id, path: folderPath, sentPath: labelCtx.roleToPath.get('sent') },
      opts?.client && messagesUnder(opts.client, folder),
    );

    // Process in smaller sub-batches for memory efficiency
    for (let i = 0; i < messages.length; i += this.config.batchSize) {
      await letOthersRun();
      const batch = messages.slice(i, i + this.config.batchSize);
      const emailRecords: EmailRecord[] = [];

      // A message with NO envelope at all can't be keyed on identity, so it is
      // unprocessable. Drop it here rather than in the loop below: this pre-pass
      // runs outside the per-message try/catch, so one such message used to throw
      // and lose every remaining message in the sub-batch. maxUid still advances
      // past it, or the sync re-fetches the same broken message forever.
      const usable = batch.filter((message) => {
        if (message.envelope) return true;
        logger.error(`Skipping message UID ${message.uid} in ${folderLogLabel(folderPath)}: no ENVELOPE`);
        result.maxUid = Math.max(result.maxUid, message.uid);
        result.errors++;
        return false;
      });

      // Ensure every message has a (possibly synthesized) Message-ID first, then
      // look up all existing rows for the sub-batch in ONE query instead of a
      // SELECT per message (previously an N+1 on every sync).
      for (const message of usable) {
        if (!message.envelope.messageId) {
          // Messages without a Message-ID header default to '' — they would all
          // dedup against the first such row. Synthesize a deterministic id so
          // each one stays unique.
          //
          // Keyed on the MESSAGE, never on where we found it. This used to hash
          // `folderPath|uid|...`, which meant the same headerless message seen
          // in a second folder — every Gmail message is in All Mail as well as
          // its label — was minted a different id and stored a SECOND time, and
          // a UIDVALIDITY reset re-ingested the lot as new mail.
          //
          // Remember that it WAS synthesised: the spam signals score a missing
          // Message-ID, and the stand-in must not pass for the real header.
          message.messageIdSynthesized = true;
          message.envelope.messageId = ownMailId(message);
        }
      }
      await matcher.read(usable, storage);

      // Sender lookups (spammer list, trusted senders) that failed in this
      // sub-batch, logged ONCE after it: a store that is unreadable mid-sync
      // fails every message's lookup, and the line names no sender.
      const lookupFailures = { spammer: 0, trusted: 0, first: undefined as unknown };

      for (const message of usable) {
        try {
          result.maxUid = Math.max(result.maxUid, message.uid);

          // Its row, and the Message-ID it is stored under: another one than the
          // server's when that belongs to a different mail (see mail-identity).
          const { id: messageId, row: existing, isRepeat } = matcher.match(message);
          if (isRepeat) {
            result.skipped++;
            continue;
          }
          const hasPendingOp = pendingUids.has(message.uid) || pendingMessageIds.has(messageId);

          // Deleted here, and the server has not been told yet: it is not new mail.
          if (!existing && pendingMessageIds.has(messageId)) {
            result.skipped++;
            continue;
          }

          if (existing) {
            // The row currently lives in a DIFFERENT folder and lost this folder's
            // tag — it was moved away from here. That happens two ways, and they
            // need OPPOSITE handling:
            //   1. Restore race: the user just moved it away in-app (a pending op
            //      on THIS uid is in flight). A stale sync must NOT relink it back
            //      or the move springs back — skip.
            //   2. External move-BACK: another client moved it into this folder
            //      again (no pending op — the server is authoritative). We MUST
            //      relink, or the message vanishes: its old folder's expunge then
            //      deletes the row and nothing points here. This was the
            //      Trash→Inbox "disappears everywhere" bug.
            // A pending op on this exact uid is the discriminator.
            const movedAway = existing.folderId !== folder.id && !hasTag(existing.tags || '||', folderPath);
            const isRestoreRace = movedAway && hasPendingOp;
            if (existing.folderId === folder.id && existing.uid !== message.uid) {
              result.renumbered = (result.renumbered ?? 0) + 1;
            }
            if (!isRestoreRace) {
              await storage.linkEmailToFolder(existing.id, folder.id, message.uid, hasPendingOp ? undefined : message.flags);
              // External move-BACK: the row still carries its previous folder
              // tag(s), which the source expunged on the move. Note those source
              // folders so the caller can reconcile them promptly — a reconcile
              // (not a blind drop) is model-safe: it only removes memberships the
              // server confirms are gone, so a Gmail label that still applies stays.
              if (movedAway) {
                relinked += 1;
                for (const tok of parseTags(existing.tags || '')) {
                  if (tok && tok !== folderPath && !(FLAG_TAG_NAMES as readonly string[]).includes(tok)) {
                    relinkedFrom.add(tok);
                  }
                }
              }
            }

            const gmail = gmailSource || message.labels !== undefined || message.gmailCategoriesKnown !== undefined;
            // This mail is filed in another folder and the message read here is a copy of it,
            // such as the one in a label folder. A copy has flags of its own (Gmail's belong to
            // the mail): it never gets a mark that is set later, and keeps one that is taken
            // off. So the message the mail is filed under decides, as it does in syncFlags,
            // and a copy says only which category folder it is in.
            const isCopy = !gmail && existing.folderId !== folder.id;

            if (!hasPendingOp && !isRestoreRace && storage.setServerCategories) {
              const classified = mapServerClassification({ flags: isCopy ? [] : message.flags, labels: message.labels, categories: message.categories,
                folderPath, knownCategories: labelCtx.knownCategories });
              const categories = isCopy
                ? [...new Set([...existing.serverCategories ?? [], ...classified.categories])]
                : this.mergeProviderCategories(labelCtx, existing.tags || '||', existing.serverCategories ?? [], classified.categories, message.labels !== undefined || message.gmailCategoriesKnown !== undefined, message.gmailCategoriesKnown);
              if (message.gmailCategoriesKnown !== undefined && existing.gmailCategoriesPending !== !message.gmailCategoriesKnown) {
                await storage.updateEmail(existing.id, { gmailCategoriesPending: !message.gmailCategoriesKnown });
              }
              await storage.setServerCategories(existing.id, [...categories, ...(!gmail && classified.important ? ['important'] : [])], gmail ? classified.important : null);
            }

            // Update starred if in special folder
            if (isStarredFolder || (!isCopy && message.flags.includes('\\Flagged'))) {
              // Read again: `existing` is from before this message was linked to
              // its folder and given its categories, and the user may have moved
              // it meanwhile. Writing those old tags back would undo all three.
              const current = (await storage.getEmail(existing.id))?.tags ?? existing.tags ?? '||';
              if (!hasTag(current, 'starred')) {
                await storage.updateEmail(existing.id, { tags: addTag(current, 'starred') });
                result.updated++;
              } else {
                result.skipped++;
              }
            } else if (movedAway && !isRestoreRace) {
              // We just ADDED this folder's tag to a row that lived elsewhere — real
              // progress, not a no-op. Count it as updated so the reconcile log
              // reflects actual convergence instead of reporting every relink as
              // "skipped" (which made a working reconcile look stuck).
              result.updated++;
            } else {
              result.skipped++;
            }
            // Header refresh/backfill can discover a calendar part on mail
            // saved before local calendar sync existed. The durable calendar
            // queue deduplicates this independently of categorization.
            if (existing.calendarIcs || hasCalendarMimePart(message.bodyStructure)) {
              getEventBus().emit({ type: 'email:calendar-candidate', emailId: existing.id, timestamp: Date.now() });
            }
            continue;
          }

          // Has the user reported this sender? Looked up BEFORE conversion so
          // the verdict lands in the stored spam score with its own reason,
          // instead of a separate re-file the score knew nothing about. Skipped
          // in quiet/backfill mode with the rest of the reactive work; a
          // failing lookup is "unknown", never a failed message.
          let knownSpammer = false;
          // ...and has the user vouched for them ("Trust this sender")? Read
          // here for the same reason, and a failing lookup is "not trusted":
          // the mail is then judged like anyone's, never lost.
          let trustedSender = false;
          const fromAddress = message.envelope.from?.[0]?.address;
          if (!quiet && fromAddress) {
            try {
              knownSpammer = await storage.isSpammer(fromAddress);
            } catch (err) {
              lookupFailures.spammer += 1;
              lookupFailures.first ??= err;
            }
            try {
              trustedSender = await storage.isTrustedSender(fromAddress);
            } catch (err) {
              lookupFailures.trusted += 1;
              lookupFailures.first ??= err;
            }
          }

          // Convert to EmailRecord
          const email = await this.convertMessage(message, folder.id, folderPath, labelCtx, {
            messageId,
            knownSpammer,
            trustedSender,
            ownMail,
            providerSpamFolder,
            gmailSource,
            // Withheld in quiet/backfill mode with the rest of the reactive
            // work: a sweep of old mail must not become thousands of DNS
            // queries sent to an operator on the user's behalf.
            reputation: quiet ? undefined : (subject) => asked.get(message) ?? this.reputationLookup?.(subject) ?? Promise.resolve(null),
          });

          // Apply folder-specific settings
          if (isSentFolder && !hasTag(email.tags, 'read')) {
            email.tags = addTag(email.tags, 'read');
          }
          if (isStarredFolder || message.flags.includes('\\Flagged')) {
            email.tags = addTag(email.tags, 'starred');
          }

          emailRecords.push(email);
        } catch (error) {
          logger.error(`Error processing message UID ${message.uid}:`, errorDiagnostic(error));
          result.errors++;
          // Transient per-message failure — record so callers don't mark it
          // "tried" and suppress a message that was never actually stored.
          result.erroredUids.push(message.uid);
        }
      }
      if (lookupFailures.spammer > 0 || lookupFailures.trusted > 0) {
        logger.error(
          `[AutoSpam] Sender lookups failed (spammer list: ${lookupFailures.spammer}, trusted senders: ${lookupFailures.trusted}); a failed lookup counts as not reported and not trusted:`,
          errorDiagnostic(lookupFailures.first),
        );
      }

      // Insert batch
      if (emailRecords.length > 0) {
        const moved = new Set(await storage.insertEmailBatch(emailRecords));
        // Its row went when the old folder said "gone", and is back with all that
        // was on it. It did not arrive: no spam or filter rule files it (whoever
        // moved it did), nobody is told of new mail, and the AI does not start over.
        const movedHere = emailRecords.filter((email) => moved.has(email.id));
        const arrived = emailRecords.filter((email) => !moved.has(email.id));
        relinked += movedHere.length;
        for (const email of movedHere) {
          await storage.setServerCategories?.(email.id, email.serverCategories ?? [], email.gmailImportant ?? null);
        }

        // No per-email linkEmailToFolder here: insertEmailBatch already
        // inserted rows whose tags carry the folder path (added in
        // convertMessage), so linkEmail would recompute identical tags and
        // never update — a redundant SELECT+addTag per email.

        // Folder list, loaded once per batch and only if something needs it —
        // the spam re-file below and the user's filter rules both do.
        let allFolders: FolderRecord[] | null = null;
        const getAllFolders = async (): Promise<FolderRecord[]> => {
          if (allFolders === null) allFolders = await storage.getFolders();
          return allFolders;
        };

        // Spam: a message whose stored score crossed the line — header signals,
        // an upstream filter's verdict, or a sender the user reported — is
        // filed into the spam folder locally (no server-side IMAP move at
        // ingest, same as the filter rules below). The move goes through the
        // filter engine's own `moveToSpam`, so the two paths cannot disagree
        // about which folder is spam or how a move rewrites the tags. The row
        // keeps its `spam` tag either way: with no spam folder at all it still
        // stays out of the AI pipeline and says why on the shield. Skipped in
        // quiet/backfill mode with the rest of the reactive work, and for mail
        // the user deleted or wrote (filtersActOn): it lay in Trash, and a
        // report of its sender must not take it out again.
        // Ids the spam filter re-filed: a user rule may still flag or label
        // them, but must not move them a second time — spam wins.
        const spamFiled = new Set<string>();
        if (!quiet) {
          let filed = 0;
          for (const email of arrived) {
            // The user's word outranks the score: a trusted sender's
            // authenticated mail arrives with the `ham` verdict and stays put.
            if (!isSpamScore(email.spamScore) || email.spamUserVerdict === 'ham') continue;
            try {
              const folders = await getAllFolders();
              if (!filtersActOn(email, folder, conversationFoldersOf(folders))) continue;
              const filing = computeFilterActionResult(email, [{ type: 'moveToSpam' }], folders);
              if (!filing.changed) continue;
              await storage.updateEmail(email.id, { folderId: filing.folderId, tags: filing.tags });
              noteRefiled(email.tags || '', filing.tags);
              // Mirror the move on the server — see queueServerAction. The uid
              // still names the message in the folder the server has it in.
              this.queueServerAction('moveToSpam', email.uid, [folder.path, email.uid, email.id]);
              // Keep the in-memory record current: the filter rules and the
              // email:synced event below read it, and must see the re-file.
              email.folderId = filing.folderId;
              email.tags = filing.tags;
              spamFiled.add(email.id);
              filed += 1;
            } catch (err) {
              // Non-fatal — a failed re-file must not break the sync.
              logger.error(`[AutoSpam] Re-file failed for ${email.id}:`, errorDiagnostic(err));
            }
          }
          if (filed > 0) logger.info(`[AutoSpam] Filed ${filed} message(s) into the spam folder`);
        }

        // User filter rules: evaluate each new email, apply the local tag/folder
        // projection, then mirror it on the server through the operation queue
        // — flags first, then the ONE move the message ends up making. Without
        // the mirror a rule's move sprang back on the next reconcile and its
        // "mark read" on the next flag sync, exactly as the spam re-file used
        // to. Rules are invariant across the batch, so they are loaded once,
        // lazily, only if any exist.
        let filterRules: FilterRule[] | null = null;

        try {
          // Without the rules that need the text: it is not here yet.
          filterRules = quiet ? [] : rulesWithoutText(await storage.getEnabledFilterRules());
        } catch (err) {
          logger.error('[Filters] Failed to load filter rules:', errorDiagnostic(err));
          filterRules = [];
        }
        if (filterRules.length > 0) {
          const folders = await getAllFolders();
          const members = conversationFoldersOf(folders);
          // One summary per batch, as the spam re-file above: a line per
          // message would name every matched sender on a first sync.
          let filteredMessages = 0;
          let appliedActions = 0;
          for (const email of arrived) {
            try {
              // Filters are for received mail: not Sent, Drafts, Trash or Spam.
              if (!filtersActOn(email, folder, members)) continue;
              const actions = collectFilterActions(email, filterRules);
              if (actions.length === 0) continue;
              // A message the spam filter already filed keeps its flag and
              // label actions but is not moved again: spam wins over a rule.
              const applicable = (spamFiled.has(email.id) || providerSpamFolder || providerSpamUids.has(email.uid) || (email.spamUserVerdict !== 'ham' && hasTag(email.tags || '||', 'spam'))) ? actions.filter((a) => !MOVE_ACTIONS.has(a.type)) : actions;
              const before = { folderId: email.folderId, tags: email.tags || '' };
              const { tags, folderId, changed } = computeFilterActionResult(email, applicable, folders);
              if (changed) {
                await storage.updateEmail(email.id, { tags, folderId });
                noteRefiled(before.tags, tags);
              }

              // Server side. Flags first, while the uid still names the message
              // in this folder; then the move — mirrored from the RESULT of the
              // projection rather than re-deriving each action, so two moves in
              // one rule (archive, then delete) become the single move the
              // server needs, to wherever the message actually ended up.
              const { uid } = email;
              if (hasTag(tags, 'read') && !hasTag(before.tags, 'read')) this.queueServerAction('markRead', uid, [folder.path, uid]);
              if (hasTag(tags, 'starred') && !hasTag(before.tags, 'starred')) this.queueServerAction('star', uid, [folder.path, uid]);
              if (folderId !== before.folderId) {
                const target = folders.find((f) => f.id === folderId);
                const kind = target ? classifyFolder(target) : null;
                if (kind === 'spam') this.queueServerAction('moveToSpam', uid, [folder.path, uid, email.id]);
                else if (kind === 'trash') this.queueServerAction('moveToTrash', uid, [folder.path, uid, email.id]);
                else if (kind === 'archive') this.queueServerAction('archive', uid, [folder.path, uid, email.id]);
                else if (target) this.queueServerAction('move', uid, [folder.path, uid, target.path, email.id]);
              }
              // Keep the in-memory record current for the email:synced event.
              email.tags = tags;
              email.folderId = folderId;
              filteredMessages += 1;
              appliedActions += applicable.length;
            } catch (err) {
              // Non-fatal — a bad rule must not break sync.
              logger.error(`[Filters] Failed to apply rules for ${email.id}:`, errorDiagnostic(err));
            }
          }
          if (filteredMessages > 0) logger.info(`[Filters] Applied ${appliedActions} action(s) to ${filteredMessages} message(s)`);
        }

        result.inserted += emailRecords.length;
        for (const email of arrived) {
          result.insertedIds.push(email.id);
        }

        // A meeting must reach the local calendar even when AI is disabled or
        // this batch is historical. Only calendar MIME parts wake this path;
        // it does not download unrelated message bodies.
        const calendarUids = new Set(batch.filter(message => hasCalendarMimePart(message.bodyStructure)).map(message => message.uid));
        for (const email of emailRecords) {
          if (email.calendarIcs || calendarUids.has(email.uid)) {
            getEventBus().emit({ type: 'email:calendar-candidate', emailId: email.id, timestamp: Date.now() });
          }
        }

        // Emit email:synced events for the pipeline (agent, categorization,
        // persister). Skipped in quiet/backfill mode — historical mail must not
        // trigger categorisation or wake the body-prefetch backlog.
        if (!quiet) {
          const eventBus = getEventBus();
          for (const email of arrived) {
            eventBus.emit(createEvent.emailSynced(email, folder.path, true));
          }
        } else {
          // Only extensions hear of the user's own sent mail that comes in this
          // way. On Gmail it comes in through All Mail, with the Sent label.
          const sentPath = labelCtx.roleToPath.get('sent');
          for (const email of arrived) {
            const sentIn = classifyFolder(folder) === 'sent' ? folder.path : sentPath && hasTag(email.tags, sentPath) ? sentPath : null;
            if (sentIn) getEventBus().emit(createEvent.emailSentCopy(email, sentIn));
          }
        }
      }

      // Report progress
      const processed = Math.min(i + batch.length, messages.length);
      onProgress?.(processed, messages.length);

      // Clear batch for GC
      batch.length = 0;
      emailRecords.length = 0;
    }

    result.relinkedFromFolders = [...relinkedFrom];
    if (refiledTags.size > 0) await refreshCountsForFolders(storage, refiledTags, 'filing new mail by a rule or as spam');
    // Mail another client moved into this folder is no arrival (no `new-email`),
    // but the open list has to show it. A quiet caller announces its own work.
    if (relinked > 0 && !quiet) await this.announceFolderChange(storage, folder, `move into ${folderLogLabel(folder.path)}`);
    return result;
  }

  /**
   * Ask the blocklists about the senders of all the NEW mail of a batch at once,
   * {@link LOOKUPS_AT_ONCE} at a time, instead of about each when its turn comes:
   * a lookup takes up to a few seconds, and on a first sync of a large mailbox
   * the newest mail used to come in ten at a time. Each answer is still awaited
   * before its message is stored, so a listed sender is never seen in the Inbox;
   * the lookup has its own time limit. Mail that is known, or deleted here a
   * moment ago, is not asked about.
   */
  private async askAboutSenders(
    messages: IMAPMessage[],
    storage: IEmailStorage,
    pendingMessageIds: ReadonlySet<string>,
    lookup: ReputationLookup,
  ): Promise<Map<IMAPMessage, Promise<SpamAssessment | null>>> {
    const asked = new Map<IMAPMessage, Promise<SpamAssessment | null>>();
    const named = messages.filter((message) => message.envelope?.messageId);
    if (named.length < 2 || typeof storage.getRowIdentities !== 'function') return asked;
    let known: Set<string>;
    try {
      const rows = await storage.getRowIdentities({ messageIds: named.map((message) => message.envelope.messageId) });
      known = new Set(rows.map((row) => row.messageId));
    } catch {
      return asked; // each is then asked about in its turn
    }
    const lanes: Promise<unknown>[] = Array.from({ length: LOOKUPS_AT_ONCE }, () => Promise.resolve());
    for (const message of named) {
      const { messageId } = message.envelope;
      if (known.has(messageId) || pendingMessageIds.has(messageId)) continue;
      const lane = asked.size % LOOKUPS_AT_ONCE;
      const answer = lanes[lane].then(() => lookup(reputationSubjectOf(message))).catch(() => null);
      lanes[lane] = answer;
      asked.set(message, answer);
    }
    return asked;
  }

  /**
   * Convert IMAP message to EmailRecord
   */
  /**
   * Resolve Gmail's system label ROLES to this account's real mailbox paths, and
   * load the category definitions a `Sarv Inbox/*` mirror label can name.
   *
   * The path for a role differs per account (`[Gmail]/Sent Mail` vs `Sent`), so
   * it is resolved from the account's own folder list via findFolderByType
   * rather than hardcoded. `\All` is deliberately NOT mapped: All Mail is the
   * superset we are already syncing from, and re-tagging every message with it
   * would put the entire mailbox in one folder view.
   */
  private async buildGmailLabelContext(storage: IEmailStorage): Promise<GmailLabelContext> {
    const roleToPath = new Map<GmailFolderRole, string>();
    let knownCategories: KnownCategory[] | undefined;
    let accountFolders: ClassifiableFolder[] = [];
    try {
      const folders = ((await storage.getFolders?.()) ?? []) as ClassifiableFolder[];
      accountFolders = folders;
      // Ranked, not first-seen: an account can expose two mailboxes for one role
      // (Sarv lists `Sent` and an alias `Sent Mail`), and the canonical one — the
      // one the rest of the app routes to — must win wherever the server listed it.
      const roles: GmailFolderRole[] = ['inbox', 'sent', 'drafts', 'trash', 'spam'];
      for (const role of roles) {
        const folder = findFolderByType(folders, role);
        if (folder) roleToPath.set(role, folder.path);
      }
    } catch (e) {
      logger.warn(`[GmailLabels] could not resolve folder roles: ${failureCause(e)}`);
    }
    try {
      const defs = await (storage as { getCategoryDefinitions?: () => Promise<KnownCategory[]> })
        .getCategoryDefinitions?.();
      if (defs?.length) knownCategories = defs;
    } catch {
      // No definitions available — mapGmailLabels falls back to its slug
      // transform, which is right for the common `Sarv Inbox/Promotions` case.
    }
    const categoryFolders = accountFolders.flatMap((folder) => {
      if (classifyFolder(folder)) return [];
      const slug = matchKnownCategory(folder.path, knownCategories);
      return slug && slug !== 'important' ? [{ path: folder.path, slug }] : [];
    });
    return { roleToPath, knownCategories, categoryFolders };
  }

  private mergeProviderCategories(context: GmailLabelContext, tags: string, previous: readonly string[], current: readonly string[], labelsAuthoritative: boolean, gmailCategoriesKnown?: boolean): string[] {
    if (labelsAuthoritative) {
      // Failed native discovery cannot erase an earlier Google category. Labels may omit category tabs.
      return [...new Set([...current, ...(gmailCategoriesKnown === false ? previous.filter((slug) => !['important', 'social', 'updates', 'forums', 'personal'].includes(slug)) : [])])];
    }
    const folderCategories = context.categoryFolders?.filter((folder) => hasTag(tags, folder.path)).map((folder) => folder.slug) ?? [];
    // A failed definition read is unknown, never permission to remove a category.
    const unknown = context.knownCategories ? [] : previous.filter((slug) => slug !== 'important');
    return [...new Set([...folderCategories, ...unknown, ...current])];
  }

  /**
   * Back-fill folder membership for rows already stored from the All Mail
   * superset WITHOUT re-downloading them.
   *
   * Mail downloaded before labels were fetched carries `|[Gmail]/All Mail|` and
   * nothing else, so it is on disk yet absent from INBOX, Starred and the user's
   * own labels — the "Gmail stuck at 88 mails" symptom. Re-syncing those messages
   * would cost a full download; their labels cost a few bytes each, so this
   * fetches labels only and merges the resulting tags into the existing rows.
   *
   * Mailbox membership repair remains additive. Provider category/importance
   * projection is reconciled separately, after membership writes, and pending
   * local operations protect the user's unacknowledged changes.
   */
  async repairGmailLabels(
    client: IIMAPClient,
    folder: FolderRecord,
    storage: IEmailStorage,
  ): Promise<{ scanned: number; updated: number }> {
    if (typeof client.fetchAllLabels !== 'function') return { scanned: 0, updated: 0 };
    // Whole-mailbox enumeration: it must be the mailbox we asked for, and the
    // only way to know that is to hold the selection across the fetch.
    const labelRows = await withFolderSelected(client, folder.path, async () => {
      const current = client.getCurrentMailboxState?.();
      if (folder.uidValidity && current?.uidValidity && folder.uidValidity !== current.uidValidity) {
        throw new IMAPError('Mailbox UIDVALIDITY changed; sync before repairing labels', 'UIDVALIDITY_MISMATCH');
      }
      return client.fetchAllLabels!(folder.path);
    });
    if (labelRows.length === 0) return { scanned: 0, updated: 0 };

    // Both are optional on the interface — a storage impl without them simply
    // can't be repaired, which is better than throwing on a background pass.
    if (!storage.getEmailTagsInFolder || !storage.bulkUpdateTags) return { scanned: 0, updated: 0 };
    const localRows = await storage.getEmailTagsInFolder(folder.id);
    const byUid = new Map<number, { id: string; tags: string; serverCategories?: string[] | null; gmailCategoriesPending?: boolean; gmailImportant?: boolean | null }>();
    for (const row of localRows) {
      if (row.uid != null) byUid.set(row.uid, { id: row.id, tags: row.tags || '', serverCategories: row.serverCategories, gmailCategoriesPending: row.gmailCategoriesPending, gmailImportant: row.gmailImportant });
    }

    const ctx = await this.buildGmailLabelContext(storage);
    const pendingUids = (await this.pendingUidsProvider?.(folder.path)) ?? new Set<number>();
    let updates: Array<{ id: string; uid: number; tags: string }> = [];
    const classificationUpdates: Array<{ id: string; uid: number; categories: string[]; gmailImportant: boolean; pending?: boolean; categoriesChanged: boolean }> = [];
    // Every tag this repair actually ADDS, so the folders whose membership grew
    // can have their stored counts recomputed. Nothing else will: the repair
    // runs off the backfill scheduler, outside any sync whose end-of-run recount
    // could cover it.
    const touchedTags = new Set<string>();
    for (const { uid, labels, categories, gmailCategoriesKnown } of labelRows) {
      const local = byUid.get(uid);
      if (!local || pendingUids.has(uid)) continue;
      const classification = mapServerClassification({ labels, categories, knownCategories: ctx.knownCategories });
      const providerCategories = this.mergeProviderCategories(ctx, local.tags, local.serverCategories ?? [], classification.categories, true, gmailCategoriesKnown);
      const categoriesChanged = JSON.stringify([...(local.serverCategories ?? [])].sort()) !== JSON.stringify([...providerCategories].sort());
      const pending = gmailCategoriesKnown === undefined ? undefined : !gmailCategoriesKnown;
      if ((storage.setServerCategories && (categoriesChanged || local.gmailImportant !== classification.important)) || (pending !== undefined && local.gmailCategoriesPending !== pending)) {
        classificationUpdates.push({ id: local.id, uid, categories: providerCategories, gmailImportant: classification.important, pending, categoriesChanged });
      }
      const mapped = mapGmailLabels(labels, { knownCategories: ctx.knownCategories });
      const additions = [
        ...mapped.roles.map((r) => ctx.roleToPath.get(r)).filter((p): p is string => !!p),
        ...mapped.labels,
        ...mapped.flags.filter((tag) => tag !== 'important' || !storage.setServerCategories),
        ...(storage.setServerCategories ? [] : mapped.categories),
      ];
      let tags = local.tags;
      for (const tag of additions) {
        if (!hasTag(tags, tag)) {
          tags = addTag(tags, tag);
          touchedTags.add(tag);
        }
      }
      if (tags !== local.tags) updates.push({ id: local.id, uid, tags });
    }

    if (updates.length > 0) {
      const stillPending = (await this.pendingUidsProvider?.(folder.path)) ?? new Set<number>();
      updates = updates.filter((update) => !stillPending.has(update.uid));
      await storage.bulkUpdateTags(updates.map(({ id, tags }) => ({ id, tags })));
      // The rows now belong to folders they weren't counted in. The sidebar
      // badge reads the STORED count, so without this the repair files mail
      // into INBOX/labels that the badge never admits exists.
      await refreshCountsForFolders(storage, touchedTags, `Gmail label repair of ${folderLogLabel(folder.path)}`);
    }
    if (storage.setServerCategories && classificationUpdates.length > 0) {
      const stillPending = (await this.pendingUidsProvider?.(folder.path)) ?? new Set<number>();
      for (const update of classificationUpdates) {
        if (!stillPending.has(update.uid)) {
          if (update.pending !== undefined) await storage.updateEmail(update.id, { gmailCategoriesPending: update.pending });
          await storage.setServerCategories(update.id, update.categories, update.gmailImportant);
        }
      }
    }
    const changed = new Set([...updates.map((update) => update.id), ...classificationUpdates.map((update) => update.id)]);
    logger.info(
      `[GmailLabels] ${folderLogLabel(folder.path)}: repaired folder membership for ${updates.length} of ${labelRows.length} message(s)`,
    );
    return { scanned: labelRows.length, updated: changed.size };
  }

  async convertMessage(
    message: IMAPMessage,
    folderId: string,
    folderPath?: string,
    labelCtx?: GmailLabelContext,
    opts?: {
      /** What the row is stored under, where that is not the server's Message-ID. */
      messageId?: string;
      /** The user has reported this sender (a `spammers` row). */
      knownSpammer?: boolean;
      /**
       * The user trusts this sender (a `trusted_senders` row). Honoured only
       * when the message did not fail authentication — see `trusted` below.
       */
      trustedSender?: boolean;
      /** The user's own outgoing mail (Sent / Drafts) — never spam-scored. */
      ownMail?: boolean;
      providerSpamFolder?: boolean;
      gmailSource?: boolean;
      /**
       * Blocklist lookups for this message's sender. Passed per call rather
       * than read from the field so the quiet/backfill path can withhold it:
       * a sweep of old mail must not send thousands of DNS queries to an
       * operator on the user's behalf.
       */
      reputation?: ReputationLookup;
    },
  ): Promise<EmailRecord> {
    const messageId = opts?.messageId ?? message.envelope.messageId;

    // Address + subject display fields (decoded) — shared with the repair path.
    const envelopeFields = mapEnvelopeFields(message.envelope);
    const subject = envelopeFields.subject ?? '';
    const normalizedSubject = normalizeSubject(subject);

    // Generate thread ID using references
    // references array is already parsed by client.ts — join for generateThreadId's string param
    const inReplyTo = message.envelope.inReplyTo;
    const references = message.envelope.references.length > 0
      ? message.envelope.references.join(' ')
      : null;
    const threadId = generateThreadId(normalizedSubject, messageId, inReplyTo, references);

    // Parse body content (or leave empty for lazy loading)
    let rawBody = '';
    let cleanBody = '';
    let contentType: 'text' | 'html' | 'multipart' = 'text';
    let calendarIcs: string | null = null;
    // Kept for the body stage below: null means this fetch carried no body, so
    // the content and attachment rules did not run and `fetchBody` will run
    // them when the body is finally downloaded.
    let parsedBody: ParsedBody | null = null;

    if (message.body && !this.config.headersOnly) {
      parsedBody = await this.parseBody(message.body);
      rawBody = parsedBody.rawBody;
      cleanBody = parsedBody.cleanBody;
      contentType = parsedBody.contentType;
      calendarIcs = parsedBody.calendarIcs;
    }

    // Content hash of the BODY, or the explicit no-body marker when this is a
    // headers-only fetch. Never a hash of the subject: that is what made the
    // column claim two messages had identical content because they shared a
    // subject line. The real value lands when the body does — see the
    // `content_hash` recompute in EmailRepository.update.
    const contentHash = emailContentHash({ cleanBody, rawBody, messageId });

    // Attachment count / indicator from the body structure (cheap — no full
    // download). Names + byte sizes are left null here and filled accurately
    // from the message SOURCE via mailparser on body fetch (fillAttachments),
    // which is also what the download path matches against.
    let hasAttachments = false;
    let attachmentCount = 0;
    const attachmentNames: string | null = null;
    const attachmentSizes: string | null = null;

    if (this.config.processAttachments && message.bodyStructure) {
      const attachmentInfo = this.extractAttachmentInfo(message.bodyStructure);
      hasAttachments = attachmentInfo.hasAttachments;
      attachmentCount = attachmentInfo.count;
    }

    const now = Math.floor(Date.now() / 1000);

    // Build unified tags: folder path + IMAP flag tags
    const tagList: string[] = [];
    if (folderPath) tagList.push(folderPath);
    tagList.push(...imapFlagsToTags(message.flags));
    // Gmail labels ARE folder membership. A message fetched from the All Mail
    // superset carries every mailbox it belongs to, so without this it would be
    // filed under All Mail alone — present on disk but missing from INBOX,
    // Starred and the user's own labels. Also recovers the category this app
    // previously mirrored to a `Sarv Inbox/*` label, so old mail regains its chip
    // without paying to re-classify it. No-op on non-Gmail servers (no labels).
    if (message.labels?.length) {
      const mapped = mapGmailLabels(message.labels, {
        knownCategories: labelCtx?.knownCategories,
      });
      for (const role of mapped.roles) {
        const path = labelCtx?.roleToPath.get(role);
        if (path) tagList.push(path);
      }
      tagList.push(...mapped.labels, ...mapped.flags, ...mapped.categories);
    }
    const serverClassification = mapServerClassification({
      flags: message.flags, labels: message.labels, categories: message.categories, folderPath,
      knownCategories: labelCtx?.knownCategories,
    });
    tagList.push(...serverClassification.categories);
    if (serverClassification.important && !tagList.includes('important')) tagList.push('important');

    // Mark mailing-list / bulk mail so threading can suppress the subject-based
    // fallback for it (Gmail parity — newsletters/digests never merge on subject).
    // A plain non-flag/non-folder tag: it survives flag sync and never renders as
    // a folder or label, mirroring how AI-category slugs live in the tag string.
    if (message.isBulk) tagList.push('bulk');

    // Mail authentication, the header-only spam signals and the connecting IP,
    // all from the headers this fetch already carried. Derived by the shared
    // `headerStage` so the backfill that sweeps older mail cannot compute a
    // different answer for the same message.
    const { auth, spam, originIp, unsubscribe, automaticReply } = headerStage(message, {
      knownSpammer: opts?.knownSpammer === true,
      ownMail: opts?.ownMail === true,
    });

    // What the blocklists say about the sender, added to the header stage's
    // own signals. This is the only part of the score that costs a network
    // round trip, which is why it is the only part that is injected, governed
    // by the user's Security > Blocklists setting, and awaited HERE rather than
    // in `headerStage`: that function stays pure and synchronous so the
    // backfill can keep sharing it. It is also the ONLY place a sender is asked
    // about — the background reputation pass asks about link domains and
    // registration dates, never about the sender again.
    //
    // It runs before the spam tag and before the caller's re-file decision,
    // because a listing that arrived after either would show the user a
    // message land in the inbox and then leave it. Own mail is never scored,
    // so it is never looked up — the user's own outgoing server has no
    // business being reported to a blocklist operator.
    const reputation = spam && opts?.reputation ? await opts.reputation(reputationSubjectOf(message)) : null;
    // The body stage — what the message SAYS and what it carries — but only
    // when this fetch actually brought a body. Most do not: bodies load
    // lazily here, so for the majority of mail this runs later, in
    // `fetchBody`, against the verdict this line stores. Own mail (`spam`
    // null) is not content-scored either, for the same reason it is not
    // header-scored.
    const body =
      spam && parsedBody
        ? bodyStage({
            subject,
            cleanBody,
            rawBody,
            contentType,
            attachments: parsedBody.attachmentSpam,
            // Whose name a deceptive link may borrow to look like the reader's
            // own site: everyone this message was addressed to.
            recipientDomains: recipientDomainsOf(envelopeFields.toAddress, envelopeFields.ccAddress),
          })
        : null;
    // One total, from every stage that ran. Added, never overridden: they are
    // evidence about the same message, and `mergeAssessments` is the only
    // place the arithmetic lives.
    const scored = spam ? mergeAssessments(spam, reputation, body) : null;

    // Trust. A sender the user vouched for is stored with the `ham` verdict —
    // the standing form of their "Not spam" — so this message is never tagged
    // or filed, and every later stage (reputation, body rescore, the AI)
    // honours it the way it honours a click. The score and reasons are still
    // stored, so the shield can show what was set aside.
    //
    // NOT when authentication failed. The From address is exactly what a
    // forger copies, so a trusted address that did not authenticate is the
    // likeliest forgery of all, and it is judged like anyone's mail.
    const trusted = !!scored && opts?.trustedSender === true && !authenticationFailed(auth);
    if (scored && opts?.trustedSender === true && !trusted) {
      logger.warn(`[AutoSpam] Trust set aside for uid ${message.uid}: a trusted sender's message failed authentication`);
    }

    // The classification tag the AI pipeline excludes on and the Spam filter
    // view lists — the same lowercase `spam` the AI's own verdict writes.
    const providerSpam = opts?.providerSpamFolder || classifyFolder({ path: folderPath || '' }) === 'spam' ||
      mapGmailLabels(message.labels ?? []).roles.includes('spam') ||
      message.flags.some((flag) => /^(?:\\|\$)?(?:junk|spam)$/i.test(flag));
    const judgedSpam = providerSpam || (scored?.isSpam === true && !trusted);
    if (judgedSpam) tagList.push('spam');

    // The sender's key, offered in their Autocrypt header. Own mail carries
    // the user's own key, which the keyring already holds.
    //
    // Only from mail that may speak for its From address: a message that FAILED
    // sender authentication, or that lies in Spam (or was just judged spam), is
    // the one a forger sends to have the app encrypt the next reply to the
    // forger's key. Mail with no verdict still counts: many servers write none,
    // and refusing it would mean never learning a key there. The sighting says
    // whether anybody vouched for the mail, and the keyring weighs it so.
    if (this.autocryptSink && opts?.ownMail !== true && !judgedSpam && !authenticationFailed(auth)) {
      const sighting = autocryptSighting(message, auth);
      if (sighting) {
        try {
          this.autocryptSink(sighting);
        } catch (error) {
          // The kind of failure only: a keyring error's message can quote the
          // key or the sender's address it was handed (CASA 4.1.4).
          logger.warn('Autocrypt sink failed', errorDiagnostic(error));
        }
      }
    }
    const tags = buildTags([...new Set(tagList)]);

    return {
      id: generateId(),
      messageId,
      threadId,
      folderId,
      uid: message.uid,

      // Provider classification survives restart and suppresses duplicate AI work.
      serverCategories: [...serverClassification.categories, ...(!(opts?.gmailSource || message.labels !== undefined || message.gmailCategoriesKnown !== undefined) && serverClassification.important ? ['important'] : [])],
      gmailImportant: (opts?.gmailSource || message.labels !== undefined || message.gmailCategoriesKnown !== undefined) ? serverClassification.important : null,
      gmailCategoriesPending: message.gmailCategoriesKnown === false,
      importanceSource: serverClassification.important ? 'provider' : 'none',

      // Unified tags
      tags,

      // Headers (decoded address + subject fields)
      ...envelopeFields,

      // Timestamps
      // A message with no INTERNALDATE must NOT be lost. This used to be an
      // unguarded `message.date.getTime()`: it threw, the message was counted as
      // an error, and it was never retried because maxUid had already advanced
      // past it. Fall back to the envelope date, then to now — the same
      // defensiveness this function already applies when synthesising an id.
      date: Math.floor(
        (message.date?.getTime?.() ?? message.envelope?.date?.getTime?.() ?? Date.now()) / 1000,
      ),
      receivedDate: now,

      // Content
      cleanBody,
      rawBody,
      contentType,
      contentHash,

      // Threading
      inReplyTo: message.envelope.inReplyTo,
      references: message.envelope.references.join(' '),

      // Metadata
      priority: null,

      // Attachments
      hasAttachments,
      attachmentCount,
      attachmentNames,
      attachmentSizes,

      // Calendar invite (captured here only when the body is downloaded at sync;
      // the headers-only path fills it later on body fetch).
      calendarIcs,

      // Mail authentication (SPF / DKIM / DMARC) as the receiving server
      // recorded it. NULL when the server sent no verdict — that is a real
      // state ("unverifiable"), distinct from "checked and failed", and the
      // security level treats the two differently.
      authStatus: auth ? JSON.stringify(auth) : undefined,

      // Spam filter: every stage that could run on what this fetch carried.
      // NULL when not scored — the user's own outgoing mail — so "not judged"
      // and "judged clean" stay distinct.
      spamScore: scored ? scored.score : null,
      spamReasons: scored ? JSON.stringify(scored.reasons) : null,
      spamUserVerdict: trusted ? 'ham' : null,
      // The connecting client's address, for the reputation stage.
      originIp,

      // How to leave the list, stored verbatim so the Unsubscribe button has
      // something to act on. Both null for ordinary mail.
      listUnsubscribe: unsubscribe.listUnsubscribe,
      listUnsubscribePost: unsubscribe.listUnsubscribePost,

      // OpenPGP shape, when this fetch carried the body (see parseBody).
      pgpStatus: parsedBody?.pgp ?? null,
      bodyEmpty: parsedBody?.bodyEmpty === true,

      // Sent by a program: a vacation notice, a bounce, a notification.
      autoReply: automaticReply,

      // AI
      hasEmbedding: false,
      embeddingLastGenerated: null,

      // Timestamps
      createdAt: now,
      updatedAt: now,
    };
  }

  /**
   * Parse email body + real attachments (filenames + byte sizes) from the raw
   * message source via mailparser. Inline/related images (cid: references in
   * the HTML) are excluded — only true attachments are reported.
   */
  async parseBody(body: string): Promise<ParsedBody> {
    try {
      // `body` is the raw MIME source preserved losslessly as a latin1 string
      // (see ImapFlowClient — one char per byte). Reconstruct the exact bytes so
      // mailparser decodes the message's OWN charset/transfer-encoding correctly
      // instead of choking on a pre-UTF-8-mangled string.
      const bytes = Buffer.from(body || '', 'latin1');
      // An encrypted message is NOT parsed: its only text is ciphertext, and
      // the plaintext must never reach the body columns (and from there FTS,
      // snippets and every AI prompt). The reader decrypts from the source.
      const pgpMime = pgpMimeShape(bytes);
      if (pgpMime === 'encrypted') return encryptedPlaceholder();
      const parsed = await parseMail(bytes);
      const repaired = await this.repairMisdeclaredCharset(bytes, this.shapeParsedBody(parsed));
      // Inline ("traditional") PGP lives inside an ordinary text part, and IS
      // that part: the armor opens the body. One merely quoted further down
      // (a mail about PGP, a forwarded key) leaves the message ordinary.
      const inline = detectInlinePgp(firstLine(repaired.cleanBody.trimStart()));
      if (inline === 'inline-encrypted') return encryptedPlaceholder();
      const pgp: PgpStatus | null = pgpMime === 'signed' || inline === 'inline-signed' ? 'signed' : null;
      const shaped: ShapedBody = pgp ? { ...repaired, pgp } : repaired;
      // The attachment stage runs HERE, and only here, because this is the
      // only moment the decoded bytes exist. Nothing stores them: an
      // attachment is re-downloaded when the user asks for it, so a scorer
      // running later would have to fetch the whole message again to read four
      // magic bytes. Scored off the first parse — a charset repair changes how
      // TEXT decodes, never an attachment's bytes.
      return { ...shaped, attachmentSpam: this.attachmentStage(parsed) };
    } catch (error) {
      logger.warn('Failed to parse email body:', errorDiagnostic(error));
    }

    // A body that would not parse is not scored either: no parts, no verdict.
    // Silence, not a clean bill of health — the caller keeps whatever the
    // header stage decided rather than being told the attachments are fine.
    return { rawBody: body, cleanBody: body, contentType: 'text', attachments: [], calendarIcs: null, attachmentSpam: null };
  }

  /**
   * Score the message's attachments: what each file's name claims, what its
   * declared type claims, and what its first bytes actually are.
   *
   * Nothing is unpacked and nothing is executed — an archive costs a bounded
   * walk of its directory, not a decompression — so this is cheap enough to
   * run on every parse. It is not antivirus, and a clean result means "nothing
   * deceptive", never "safe to open".
   */
  private attachmentStage(parsed: ParsedMail): SpamAssessment {
    return assessAttachmentSignals(
      this.realAttachments(parsed).map(({ part, name, contentType }) => ({
        filename: name,
        mimeType: contentType,
        content: part.content,
      })),
    );
  }

  /**
   * The parts that are genuinely attachments — the files a user would see a
   * paperclip for — with the name and type each one resolves to.
   *
   * Shared, because two very different consumers must agree on the list: the
   * row's `attachment_names`/`attachment_count`, and the attachment stage of
   * the spam score. Filtered separately they would drift, and the drift is
   * silent in exactly the direction that matters — a part the scanner skips is
   * a part nobody looked at.
   */
  private realAttachments(
    parsed: ParsedMail,
  ): Array<{ part: ParsedMail['attachments'][number]; name: string; contentType: string }> {
    // Pictures the page itself draws are the message's own presentation, not
    // files sent to the reader. Everything else is (a PDF Apple Mail placed in
    // the text, a photo nothing in the HTML refers to).
    return messageFiles(parsed)
      // A PGP/MIME signature (signature.asc) is the message's own envelope,
      // shown as the reader's badge, not a file sent to the reader.
      .filter(({ contentType }) => contentType.toLowerCase() !== 'application/pgp-signature')
      // Drop the invite's inline text/calendar event body. Google Calendar
      // ships it as an unnamed attachment part alongside the real invite.ics;
      // mailparser surfaces it but it isn't a downloadable file — it's the
      // event, rendered as the card. Gmail lists only invite.ics. Gated on the
      // missing name so a NAMED calendar file (invite.ics) is always kept.
      .filter(({ part, contentType }) => messagePartName(part) !== '' || !/calendar|\bics\b/i.test(contentType));
  }

  /**
   * Turn one mailparser result into the record shape storage expects. Split out
   * of {@link parseBody} so the charset-repair path can shape a SECOND parse of
   * the same message and compare the two.
   */
  private shapeParsedBody(parsed: ParsedMail): ShapedBody {
    const rawAttachments = parsed.attachments || [];

    // Capture a calendar invite (text/calendar part or .ics attachment) so the
    // detail view can render a Gmail-style event card without re-downloading.
    // Scan the RAW parts (before the inline/attachment filtering below) so a
    // part marked inline is still caught. sanitizeIcsText size-caps + sanity-
    // checks it; malformed/oversized ICS is dropped (returns null).
    const calendarIcs = this.extractCalendarIcs(rawAttachments);

    const attachments = this.realAttachments(parsed).map(({ part, name, contentType }) => ({
      name,
      size: typeof part.size === 'number' ? part.size : 0,
      contentType,
    }));

    if (parsed.html && parsed.html.trim()) {
      // Put back any `cid:` image mailparser declined to rewrite (see
      // cid-images.ts) BEFORE the HTML is stored, so the repaired body flows
      // through inline-image relocation and the renderer like any other.
      const html = this.resolveInlineCids(parsed.html, rawAttachments);
      // An HTML-only mail (no text/plain alternative) leaves mailparser's
      // `text` undefined, which used to store cleanBody EMPTY — measured on
      // 205 of 26,185 real rows. cleanBody is what the list snippet, the
      // filters and every AI prompt read, so those mails looked bodyless even
      // though the HTML was fully downloaded. Derive the text from the HTML.
      // The same for a text part with nothing in it (a space, a line break),
      // which many senders put beside their page.
      const ownText = textOfTextPart(parsed.text);
      const cleanBody = hasNothingToRead(ownText) ? htmlToPlainText(html) : ownText;
      return {
        rawBody: html,
        cleanBody,
        contentType: 'html',
        attachments,
        calendarIcs,
        ...(hasNothingToRead(cleanBody, html) ? { bodyEmpty: true } : {}),
      };
    } else if (parsed.text && !hasNothingToRead(parsed.text)) {
      return { rawBody: parsed.text, cleanBody: textOfTextPart(parsed.text), contentType: 'text', attachments, calendarIcs };
    }
    // Read, and there is no text in it: a mail that is only a PDF, a photo or an
    // invitation. This used to return the message's SOURCE, so the reader showed
    // headers and base64, and the list previewed them.
    return { rawBody: EMPTY_BODY, cleanBody: '', contentType: 'text', attachments, calendarIcs, bodyEmpty: true };
  }

  /**
   * Substitute `cid:` references mailparser left in the HTML with the bytes of
   * the parts they name. A no-op for the overwhelming majority of mail, which
   * has no leftover references at all.
   *
   * Every part is offered, not just the ones filtered into `attachments` above:
   * a cid image is `related`/`inline` by definition, which is exactly what that
   * filter removes.
   */
  private resolveInlineCids(html: string, rawAttachments: ParsedMail['attachments']): string {
    if (!hasCidRefs(html)) return html;
    const parts: CidImagePart[] = (rawAttachments || []).map((attachment) => ({
      cid: attachment.cid,
      contentType: attachment.contentType,
      filename: attachment.filename,
      toBase64: () => Buffer.from(attachment.content).toString('base64'),
    }));
    const resolved = resolveCidImages(html, parts);
    if (resolved !== html) {
      logger.info(`Resolved cid: image reference(s) mailparser left unlinked (${parts.length} parts)`);
    }
    return resolved;
  }

  /**
   * Second chance for a body that decoded to replacement characters: re-parse
   * the message as the encoding its BYTES look like, rather than the one its
   * headers claim.
   *
   * Only reachable when the faithful parse already failed, and it can only ever
   * improve on it — the re-parse is adopted solely when it carries STRICTLY
   * fewer replacement characters. A wrong guess loses and is dropped, which is
   * what makes it safe to act on statistics here at all. See `charset-repair.ts`
   * for why detection is the only cure for a sender's mislabelled part, and why
   * a re-fetch is not.
   *
   * Takes ONLY the bodies from the re-parse and keeps the original's attachments
   * and calendar invite. Transcoding rewrites the whole source, which is
   * byte-for-byte harmless to the ASCII of a base64 or quoted-printable part but
   * would corrupt a binary-transfer-encoded one — so nothing that carries bytes
   * of its own is taken from it.
   */
  private async repairMisdeclaredCharset<
    T extends { rawBody: string; cleanBody: string; contentType: 'text' | 'html' | 'multipart' },
  >(source: Buffer, primary: T): Promise<T> {
    if (!hasReplacementChar(primary.rawBody) && !hasReplacementChar(primary.cleanBody)) return primary;

    const transcoded = transcodeDetectedCharset(source);
    if (!transcoded) return primary;

    const before = countReplacementChars(primary.rawBody) + countReplacementChars(primary.cleanBody);
    try {
      const reparsed = await parseMail(transcoded.bytes);
      const candidate = this.shapeParsedBody(reparsed);
      const after = countReplacementChars(candidate.rawBody) + countReplacementChars(candidate.cleanBody);
      if (after >= before) return primary;
      // Fewer replacement characters is necessary but NOT sufficient: the
      // re-parse must also have kept every character the first parse already
      // decoded correctly. See `preservesDecodedText` — this is what stops a
      // mixed-charset multipart (one honest UTF-8 part, one mislabelled) from
      // being "repaired" by double-encoding the honest half, and what stops a
      // re-parse that lost the body from scoring a perfect zero.
      if (!preservesDecodedText(primary.rawBody, candidate.rawBody)) return primary;
      if (!preservesDecodedText(primary.cleanBody, candidate.cleanBody)) return primary;
      logger.info(
        `Body charset repaired: declared charset decoded to ${before} replacement char(s), `
        + `re-decoded as ${transcoded.charset} leaves ${after}`,
      );
      return {
        ...primary,
        rawBody: candidate.rawBody,
        cleanBody: candidate.cleanBody,
        contentType: candidate.contentType,
      };
    } catch (error) {
      // The repair is strictly optional — a re-parse that throws just means the
      // original stands. Never let it take down a body that did parse.
      logger.warn('Charset re-parse failed; keeping the original body:', errorDiagnostic(error));
      return primary;
    }
  }

  /**
   * Pull the raw iCalendar text out of a message's parsed attachment parts, if
   * one carries a calendar invite (a `text/calendar` part or a `.ics` file).
   * Returns null when there is none or when the content fails the shared safety
   * guard (size cap + `BEGIN:VCALENDAR` sanity check). Never throws.
   *
   * Google sends the same invite twice (inline and as invite.ics), and either
   * copy can arrive damaged: a mail server that re-encodes parts has delivered
   * the inline copy as base64 still labelled `7bit`, with the second one cut off
   * at the end of the message. So every copy is tried, and a complete one wins.
   */
  private extractCalendarIcs(
    attachments: Array<{ content?: unknown; contentType?: string; filename?: string }>
  ): string | null {
    const invites = attachments.filter((a) => {
      const ct = (a.contentType || '').toLowerCase();
      const fn = (a.filename || '').toLowerCase();
      return ct.includes('text/calendar') || ct.includes('application/ics') || fn.endsWith('.ics');
    }).map((part) => this.icsText(part.content)).filter((ics): ics is string => ics !== null);
    return invites.find((ics) => /END:VCALENDAR$/i.test(ics)) ?? invites[0] ?? null;
  }

  /** One calendar part's text, through the shared safety guard. */
  private icsText(content: unknown): string | null {
    let text: string;
    if (typeof content === 'string') {
      text = content;
    } else if (Buffer.isBuffer(content)) {
      // ICS is UTF-8 by RFC 5545, but decode defensively: if the bytes aren't
      // valid UTF-8 (would yield U+FFFD replacement chars / mojibake), fall back
      // to lossless latin1 so the VCALENDAR structure survives byte-for-byte.
      const utf8 = content.toString('utf8');
      text = utf8.includes('�') ? content.toString('latin1') : utf8;
    } else {
      return null;
    }
    // Still base64 because the part's Content-Transfer-Encoding is wrong: the
    // prefix is exactly how "BEGIN:VCALENDAR" encodes. Size-checked first.
    if (text.length <= 2 * MAX_ICS_CHARS && text.trimStart().startsWith(BASE64_VCALENDAR)) {
      text = Buffer.from(text, 'base64').toString('utf8');
    }
    return sanitizeIcsText(text);
  }

  /**
   * Fetch and parse body on-demand
   */
  async fetchBody(
    client: IIMAPClient,
    folderPath: string,
    uid: number,
    storage: IEmailStorage,
    emailId: string
  ): Promise<FetchedBody | null> {
    // Errors propagate to the caller (sync-engine body-fetch queue), which logs
    // each failure once with retry context. Deliberately no try/catch here —
    // catching just to rethrow double-printed every transient failure.
    //
    // Read the target row BEFORE the network round trip: its message-id is the
    // only thing that can prove the body we get back belongs to this email.
    const target = await storage.getEmail(emailId);

    // Every fetch below resolves a UID, and a UID only means anything inside the
    // mailbox it was issued in — so the selection is held for all of them, not
    // just re-asserted before the first.
    const fetchOne = async (targetUid: number) => {
      const found = await withFolderSelected(client, folderPath, () => client.fetchMessagesByUID([targetUid], {
        fetchHeaders: false,
        fetchBody: true,
        fetchBodyStructure: true,
      }));
      // Never just the first: an answer can carry another message as well.
      return found.find((m) => m.uid === targetUid);
    };

    // Resolve the message by its stored UID. A row can carry NO uid at all —
    // cleared when it was relinked to a new folder and never re-synced there,
    // which is COMMON on Gmail, where applying/moving a category label changes an
    // email's PRIMARY folder and blanks its uid. Or a STALE uid: a UID is only
    // meaningful within one mailbox + UIDVALIDITY, so it can point at a slot that
    // now holds a different message. In BOTH cases the body would otherwise never
    // download — the row sits body-less forever (the "few mails' body never
    // downloads", and the Gmail backlog that drained 0/tick). So fall back to the
    // one stable identifier — the message-id — re-resolve the uid, and repair the
    // row so it fetches now and stays fixed.
    let message = uid ? await fetchOne(uid) : undefined;

    const wrongMessage = !!message && !isExpectedMessage(message, target?.messageId);
    if ((!message || wrongMessage) && target?.messageId) {
      logger.trace(
        wrongMessage
          ? `Body fetch identity mismatch for ${emailId} (UID ${uid} in ${folderLogLabel(folderPath)}): expected ${target.messageId}, server returned ${message?.envelope?.messageId}`
          : `Body fetch: no message at UID ${uid || '(none)'} for ${emailId} in ${folderLogLabel(folderPath)} — resolving by message-id`,
      );
      const onServer = messageIdSearchValue(originalMessageId(target.messageId));
      let found: Awaited<ReturnType<typeof uidsOfStoredMail>>;
      try {
        found = await withFolderSelected(client, folderPath, async () => {
          const hits = onServer ? await client.search({ header: [{ name: 'message-id', value: onServer }] }) : [];
          return hits.length > 0 ? uidsOfStoredMail(client, storage, folderPath, target, hits) : { uids: [], unread: 0 };
        });
      } catch (err) {
        // The SEARCH itself failed (timeout, dropped socket, server busy). That
        // is evidence about the CONNECTION, not about the message — returning
        // null here made the prefetcher read "server has no such message" and
        // retire perfectly live mail. Defer instead; the next tick asks again.
        logger.warn(`HEADER Message-ID search failed in ${folderLogLabel(folderPath)}: ${failureCause(err)}`);
        throw createDeferredFetchError(`message-id search failed in "${folderLogLabel(folderPath)}"`);
      }
      // Another mail with its Message-ID that cannot be told from it: the text of
      // that one must never stand on this row, so no verdict.
      if (found.uids.length > 1) throw createDeferredFetchError(`${found.uids.length} messages in "${folderLogLabel(folderPath)}" can be this one`);
      const [correctedUid] = found.uids;
      if (correctedUid === undefined) {
        // Zero hits IS a verdict: the server was asked for this message-id and
        // has none, or none but another mail's. But a hit that then fetched as
        // something else (or as nothing) means the mailbox moved under us — a
        // contradiction, so ask again later rather than retiring the row.
        if (found.unread > 0) {
          logger.warn(`${found.unread} message(s) found for ${emailId} do not match — will retry`);
          throw createDeferredFetchError(`the message-id search disagrees with what "${folderLogLabel(folderPath)}" holds`);
        }
        logger.trace(`Could not re-resolve ${emailId} by message-id in ${folderLogLabel(folderPath)} — leaving body empty`);
        return null;
      }
      // The same UID again: the mail is there while the first FETCH found nothing. A
      // pooled session is told of mail that came since its last command only by the
      // next one, so the fetch was ahead of it. It knows the message now. Put off
      // instead, new mail had no preview line, and no AI sorting, until the
      // background download came by.
      const corrected = await fetchOne(correctedUid);
      if (!corrected || !isExpectedMessage(corrected, target.messageId)) {
        // The search pointed at a UID that then fetched as something else (or as
        // nothing): the mailbox moved under us mid-operation. Deferred, not a
        // verdict — a re-resolve on the next tick usually lands.
        logger.warn(`Re-resolved UID ${correctedUid} for ${emailId} still does not match — will retry`);
        throw createDeferredFetchError(`re-resolved UID ${correctedUid} did not match in "${folderLogLabel(folderPath)}"`);
      }
      if (correctedUid !== uid) {
        logger.info(`Repaired ${uid ? 'stale' : 'missing'} UID for ${emailId} in ${folderLogLabel(folderPath)}: ${uid || '(none)'} -> ${correctedUid}`);
        await storage.updateEmail(emailId, { uid: correctedUid });
      }
      message = corrected;
    }

    if (!message) {
      // No uid AND no message-id to resolve by (or an expunged slot). Return a
      // VERDICT: body-prefetch counts a null as "unavailable" and, after a few
      // strikes, tags the row so it stops being re-seeded every tick.
      logger.trace(`No message found for ${emailId} (UID ${uid || '(none)'} in ${folderLogLabel(folderPath)})`);
      return null;
    }

    if (!message.body) {
      // Identified the message, and the server handed back no source for it. A
      // verdict (there is nothing to download), but log it: this path was silent,
      // so an email stuck here looked identical in the log to one never tried.
      logger.warn(`Body fetch: message for ${emailId} (UID ${message.uid || uid} in ${folderLogLabel(folderPath)}) carries no source`);
      return null;
    }

    await this.nextTextTurn();
    const parsed = await this.parseBody(message.body);

    // Update storage. Attachment name+size are authoritative here (parsed from
    // the source, matching the download path) — only written when we actually
    // found attachments so an inline-only email doesn't clear the sync-time
    // indicator.
    const update: Partial<EmailRecord> = {
      rawBody: parsed.rawBody,
      cleanBody: parsed.cleanBody,
      contentType: parsed.contentType,
      pgpStatus: parsed.pgp ?? null,
      bodyEmpty: parsed.bodyEmpty === true,
    };
    // Reconcile attachment metadata from the source (authoritative, matches the
    // download path). When the source has none, correct the flag/count — a
    // body-structure over-count of inline images shouldn't keep re-triggering
    // a source re-fetch on every open.
    if (parsed.attachments.length > 0) {
      update.hasAttachments = true;
      update.attachmentCount = parsed.attachments.length;
      update.attachmentNames = JSON.stringify(parsed.attachments.map((a) => a.name));
      // Sizes come from the DECODED part, which is wrong for a part whose
      // Content-Transfer-Encoding header lies: raw text claiming `base64`
      // collapses to a handful of junk bytes, and the row then advertised a
      // 400-byte .txt as "7 B" forever — even after the download path started
      // recovering the real content. Cross-check each against the part's raw
      // length in the source we just parsed. Not against the server's
      // BODYSTRUCTURE: mailboxes exist that return every parameter with its
      // value missing, so neither the filename nor the size is there to compare.
      update.attachmentSizes = JSON.stringify(
        await attachmentSizesFromSource(Buffer.from(message.body, 'latin1'), parsed.attachments),
      );
    } else {
      update.hasAttachments = false;
      update.attachmentCount = 0;
      update.attachmentNames = '';
      update.attachmentSizes = '[]';
    }
    // Persist the calendar invite (if any) so the detail view can render the
    // event card offline on subsequent opens. Only set when found — never clear
    // a previously-captured invite on a re-fetch that happened to miss it.
    if (parsed.calendarIcs) {
      update.calendarIcs = parsed.calendarIcs;
    }

    // Before the row is read again below, never between that read and the write.
    await this.nextTextTurn();
    let spamByBody = false;
    // The body stage, finally. This row was scored at sync from its headers
    // alone, because that is all a sync carries — bodies download lazily, so
    // for most mail THIS is the first moment the content and attachment rules
    // have anything to read. Skipped when the row has no score at all: NULL is
    // the user's own outgoing mail or mail that predates the filter, and
    // neither becomes judgeable because a body turned up.
    //
    // `rescoreWithBody` replaces the previous body reasons instead of adding a
    // second copy of each, so the re-fetches this path exists to handle — a
    // repaired UID, a charset re-parse, a re-open — cannot inflate a score by
    // running twice.
    if (target && typeof target.spamScore === 'number') {
      const scored = rescoreWithBody(
        target,
        bodyStage({
          subject: target.subject,
          cleanBody: parsed.cleanBody,
          rawBody: parsed.rawBody,
          contentType: parsed.contentType,
          attachments: parsed.attachmentSpam,
          recipientDomains: recipientDomainsOf(target.toAddress, target.ccAddress),
        }),
      );
      if (scored) {
        update.spamScore = scored.score;
        update.spamReasons = JSON.stringify(scored.reasons);
        // The tag, but deliberately NOT a move. The tag is the
        // classification: it keeps the message out of the AI pipeline, lists
        // it in the Spam filter view and is what the shield reads. Filing is
        // left to ingest and the reputation sweep, which own the folder list
        // and run in the background — this path also runs when somebody OPENS
        // a message, and mail must not disappear out of the folder a reader is
        // looking at. Tagged-but-unmoved is the state a mailbox with no spam
        // folder is already in, and the shield says why.
        // Never on a message the user cleared ("Not spam", or a trusted
        // sender): their verdict outranks whatever the body scored.
        if (isSpamScore(scored.score)) {
          // Read again: `target` is from before the download, and its tags would
          // take back what the user did meanwhile (read, starred, moved, cleared).
          const now = (await storage.getEmail(emailId)) ?? target;
          if (!hasTag(now.tags, 'spam') && now.spamUserVerdict !== 'ham') {
            update.tags = addTag(now.tags, 'spam');
            spamByBody = !isSpamScore(target.spamScore);
          }
        }
      }
    }

    await storage.updateEmail(emailId, update);
    // Whoever files mail in the background hears of it once, and only here: a
    // mark found in the Inbox later may be on mail somebody put there.
    if (spamByBody) getEventBus().emit({ type: 'email:spam-by-body', emailId, timestamp: Date.now() });

    // Return the full raw source alongside the parsed body so the caller can
    // cache it for "Show Original" — it is downloaded here anyway and would
    // otherwise be discarded, forcing a second fetch later.
    return { ...parsed, source: message.body, files: fileFieldsOf(update) };
  }

  /**
   * Extract attachment info from body structure
   */
  private extractAttachmentInfo(bodyStructure: IMAPMessage['bodyStructure']): {
    hasAttachments: boolean;
    count: number;
  } {
    // The body fetch's own rule, as far as the structure can answer it.
    const count = fileNamesOfStructure(bodyStructure).length;
    return { hasAttachments: count > 0, count };
  }

  /**
   * Check if folder is Sent folder
   */
  private isSentFolder(path: string): boolean {
    const lowerPath = path.toLowerCase();
    return (
      lowerPath.includes('sent') ||
      lowerPath === '[gmail]/sent mail'
    );
  }

  /**
   * Sync flags and detect deleted emails
   *
   * Uses two-phase approach:
   * 1. Fetch flags for local UIDs - update any that changed
   * 2. Check for deleted emails by searching for existing UIDs
   */
  async syncFlags(
    client: IIMAPClient,
    folder: FolderRecord,
    storage: IEmailStorage,
    onFlagChange?: (emailId: string, uid: number, flags: string[]) => void,
    onDeleted?: (emailId: string, uid: number) => void,
    options?: { skipDeletion?: boolean; forceDeletion?: boolean; fullReconcile?: boolean },
    // Fires ONLY when a message's read state actually flipped (not on a
    // star-only change), so the caller can maintain folder unread counts with a
    // scan-free delta instead of a full recount.
    onReadChange?: (emailId: string, nowRead: boolean) => void,
    // Progress heartbeat. A whole-mailbox reconcile (fetchAllUIDs + batched
    // fetchFlagsOnly + the addition-reconcile FETCHes) runs on a single POOLED
    // connection and, on a big mailbox like [Gmail]/All Mail, can hold it well
    // past the pool's 120s stuck-eviction timeout. Without a heartbeat the pool
    // reclaims the connection MID-reconcile, which poisons the socket, drops the
    // primary, and triggers the connect-timeout back-off storm (mail stops
    // arriving). Called after each internal sub-step that made progress so the
    // caller can refresh the connection's acquiredAt; a genuinely hung command
    // (no progress > 120s) is still evicted, so leak-safety is preserved.
    touch?: () => void,
  ): Promise<{ updated: number; deleted: number; incomplete?: boolean }> {
    // `incomplete`: mail the server has and this database has not could not be fetched.
    const result: { updated: number; deleted: number; incomplete?: boolean } = { updated: 0, deleted: 0 };

    // Two maps drive the whole pass:
    //  - serverFlagsMap: uid -> flags   (Phase 1 flag reconciliation)
    //  - serverUidsSet:  every uid that exists on the server (Phase 2 deletion)
    // The full path fills BOTH from one `1:*` FLAGS fetch. The CONDSTORE delta
    // path fills serverFlagsMap from only the CHANGED messages (cheap) and
    // serverUidsSet from a UID-only SEARCH ALL — behaviour-identical downstream,
    // it just skips re-fetching flags for unchanged messages.
    const serverUidsSet = new Set<number>();
    const serverFlagsMap = new Map<number, string[]>();
    const serverLabelsMap = new Map<number, string[]>();
    const serverCategoriesMap = new Map<number, string[]>();
    const serverCategoryKnownMap = new Map<number, boolean>();
    const setServerFlags = (state: { uid: number; flags: string[]; labels?: string[]; categories?: string[]; gmailCategoriesKnown?: boolean }): void => {
      serverFlagsMap.set(state.uid, state.flags);
      if (state.labels !== undefined) serverLabelsMap.set(state.uid, state.labels);
      if (state.categories !== undefined) serverCategoriesMap.set(state.uid, state.categories);
      if (state.gmailCategoriesKnown !== undefined) serverCategoryKnownMap.set(state.uid, state.gmailCategoriesKnown);
    };
    // True only when serverUidsSet holds the COMPLETE server UID list this sync,
    // so Phase-2 deletion detection may run. Full path: always (it fetches all
    // flags = all UIDs). Delta path: only on the throttled reconcile tick.
    let deletionSetReady = false;
    // The RECENT-WINDOW server UID list (UID SEARCH SINCE), kept separate from
    // serverUidsSet because the two license completely different things. A window
    // is useless for DELETION — every message older than the cutoff is absent from
    // it and would be read as deleted — but it is authoritative for ADDITION: the
    // server enumerated that date range, so a UID in the window we don't hold is a
    // message we genuinely never stored. Large mailboxes only ever get a windowed
    // list, so without this distinction they got NO addition reconcile at all and a
    // gap in a big INBOX could never close.
    const windowedUidsSet = new Set<number>();
    let windowSetReady = false;
    // Assigned as soon as the server's EXISTS is known (below). Declared HERE so
    // the loaders defined below can close over it without depending on where in
    // this function they happen to be called from.
    let isLargeMailbox = false;

    // Full-path loader (the proven behaviour). Returns false when the server
    // fetch fails so the caller bails without touching local flags. Populates
    // BOTH maps from the single 1:* FLAGS fetch — never errors on deleted UIDs,
    // it only returns what exists.
    const loadFullFlags = async (): Promise<boolean> => {
      let serverFlags: Array<{ uid: number; flags: string[]; labels?: string[]; categories?: string[]; gmailCategoriesKnown?: boolean }>;
      try {
        serverFlags = await client.fetchAllFlags(folder.path);
      } catch (err) {
        logger.warn(`Failed to fetch flags from server for ${folderLogLabel(folder.path)}, skipping flag sync: ${failureCause(err)}`);
        return false;
      }
      for (const sf of serverFlags) {
        serverUidsSet.add(sf.uid);
        setServerFlags(sf);
      }
      return true;
    };

    /**
     * Get the server UID set for a folder whose flag fetch is unusable.
     *
     * Tries the full `1:* FLAGS` fetch first, since one command fills both maps.
     * When that fails — Sarv's INBOX answers a large `FETCH 1:*` with "Command
     * failed" — rebuild the same state from two bounded commands instead:
     * `UID SEARCH ALL` for the complete UID set (Phase-2 deletion), then a
     * BATCHED flag fetch over those UIDs (Phase-1 read/starred). Servers that
     * refuse the whole-mailbox fetch serve bounded ranges fine.
     *
     * Flags are best-effort: if the batched fetch fails entirely, serverFlagsMap
     * stays empty, every uid is a Phase-1 no-op and local flags are left
     * untouched (safe) while deletions still reconcile.
     *
     * Shared by BOTH failure routes. Previously only the non-CONDSTORE branch
     * had this rescue, so a server that advertises CONDSTORE *and* rejects
     * `FETCH 1:*` (imap.sarv.com does both) fell into the delta path, failed
     * both fetches, and returned before Phase 2 — deletions never reconciled
     * and mail trashed in webmail stayed in the app inbox forever.
     *
     * Returns true when serverUidsSet holds the complete server UID list.
     */
    const loadServerUidState = async (reason: string): Promise<boolean> => {
      // Don't even ATTEMPT the unbounded `FETCH 1:*` on a big mailbox. It streams
      // one response line per message under a SINGLE 60s op timeout, and a
      // timed-out IMAP command stays IN-FLIGHT on the socket — so every command
      // queued behind it times out too, IDLE included:
      //   IMAP FETCH flags timed out after 60000ms — recycling the wedged connection
      //   Realtime: Failed to start IDLE: Connection not available
      // On the reported 23,343-message INBOX that fetch was the wedge, and it is
      // reached even for a LARGE mailbox via the background backfill's
      // fullReconcile pass. The route below is bounded (SEARCH ALL for the
      // complete UID set + 500-UID FLAGS batches), so a slow batch fails alone
      // instead of taking the connection down with it. Crucially the UID set
      // still comes from SEARCH ALL, so Phase-2 completeness is unaffected by a
      // partially-failed flag fetch.
      const skipFullFetch = isLargeMailbox && typeof client.fetchAllUIDs === 'function';
      if (!skipFullFetch && await loadFullFlags()) return true;
      if (typeof client.fetchAllUIDs !== 'function') return false;
      try {
        const allUids = await client.fetchAllUIDs(folder.path);
        for (const uid of allUids) serverUidsSet.add(uid);
        touch?.(); // the whole-mailbox UID search landed — heartbeat before the (batched) flag fetch

        // SEARCH ALL yields UIDs but no flags, which is enough for Phase-2
        // deletion and nothing else. Left there, Phase 1 skips every message
        // (empty serverFlagsMap) and read/unread + starred edits made in webmail
        // never reach the app on this folder. Re-fetch the flags in bounded
        // batches — the same server that rejects `1:*` serves ranges fine.
        // Partial results are still a win: whatever lands reconciles.
        if (allUids.length > 0) {
          try {
            const flags = await client.fetchFlagsOnly(allUids, touch, folder.path);
            for (const f of flags) setServerFlags(f);
          } catch (err) {
            logger.warn(`Batched flag fetch failed for ${folderLogLabel(folder.path)}: ${failureCause(err)}`);
          }
        }

        logger.info(
          `syncFlags ${folderLogLabel(folder.path)}: ${reason} — reconciling via SEARCH ALL `
          + `(${allUids.length} server uids, flags for ${serverFlagsMap.size})`,
        );
        return true;
      } catch (err) {
        logger.warn(`fetchAllUIDs deletion fallback failed for ${folderLogLabel(folder.path)}: ${failureCause(err)}`);
        return false;
      }
    };

    /**
     * WINDOWED flag reconcile for large mailboxes (server EXISTS >
     * LARGE_MAILBOX_THRESHOLD). Instead of enumerating the WHOLE mailbox — the
     * `UID SEARCH ALL` / `FETCH 1:*` that returns partial lists or times out at
     * lakh+ scale — reconcile flags for only the recent window
     * (`UID SEARCH SINCE`, compact and reliable). Recent read/unread/starred keep
     * syncing fast; older-mail flag changes are picked up by the background
     * backfill's full reconcile.
     *
     * Deliberately does NOT populate serverUidsSet or set deletionSetReady: a
     * windowed UID set is INCOMPLETE, and diffing local rows against it would
     * falsely "delete" every message outside the window. Whole-folder deletion is
     * therefore deferred to the background pass; hot-path deletions still arrive
     * via CONDSTORE VANISHED (refreshFolderFlags) where the server supports it.
     *
     * Populates serverFlagsMap only (Phase 1). Returns false when the windowed
     * search is unavailable/fails so the caller can fall back.
     */
    const loadWindowedFlags = async (reason: string): Promise<boolean> => {
      if (typeof client.fetchUidsSince !== 'function') return false;
      try {
        const windowUids = await client.fetchUidsSince(recentWindowCutoffDate(), folder.path);
        // Record the window itself, not just the flags read from it — this is the
        // only complete server UID list a large mailbox ever produces, and Phase 2
        // needs it to spot mail that never landed locally (addition only; see the
        // declaration for why it must never drive deletion).
        for (const uid of windowUids) windowedUidsSet.add(uid);
        windowSetReady = true;
        if (windowUids.length > 0) {
          try {
            const flags = await client.fetchFlagsOnly(windowUids, touch, folder.path);
            for (const f of flags) setServerFlags(f);
          } catch (err) {
            logger.warn(`Windowed flag fetch failed for ${folderLogLabel(folder.path)}: ${failureCause(err)}`);
          }
        }
        logger.info(
          `syncFlags ${folderLogLabel(folder.path)}: ${reason} — WINDOWED reconcile `
          + `(${windowUids.length} uids in last ${SYNC_RECENT_WINDOW_DAYS}d, flags for ${serverFlagsMap.size}); `
          + `whole-folder deletion deferred to background backfill`,
        );
        return true;
      } catch (err) {
        logger.warn(`Windowed UID search failed for ${folderLogLabel(folder.path)}: ${failureCause(err)}`);
        return false;
      }
    };

    // Current open-folder CONDSTORE state (read straight off the live mailbox).
    // syncFlags is always called right after the folder is selected, so this is
    // the folder we're about to reconcile. Absent → delta ineligible.
    const currentState = client.getCurrentMailboxState?.() ?? null;
    // SAFETY: syncFlags reads flags/UIDs from whatever mailbox is SELECTED on the
    // connection. If a folder-selection race left a DIFFERENT folder open (e.g.
    // IDLE re-selected INBOX under a parallel sync), reconciling would apply one
    // folder's server state to another's local rows — Phase-1 could wipe flags and
    // Phase-2 could DELETE rows that only look "missing" because we're diffing
    // against the wrong mailbox. Refuse to reconcile on a mismatch.
    if (currentState?.path && currentState.path !== folder.path) {
      logger.warn(
        `[syncFlags] ${folderLogLabel(folder.path)}: ABORTED — connection has "${folderLogLabel(currentState.path)}" selected, not "${folderLogLabel(folder.path)}" (folder-selection race). Skipping to avoid cross-folder flag/deletion corruption.`,
      );
      return result;
    }
    const currentModseq = currentState?.highestModseq;
    const currentUidValidity = currentState?.uidValidity;

    // UIDVALIDITY changed under us (folder recreated/renumbered on the server).
    // Every LOCAL uid for this folder is now keyed to the OLD validity, so:
    //  - Phase-1 matches server flags to local rows BY UID NUMBER → it would apply
    //    the wrong message's flags (read/starred corruption), and
    //  - the end-of-pass persist would ADOPT the new validity onto the folder,
    //    permanently defeating the folder-sync re-key (handleUidValidity then sees
    //    "no change" and never wipes → stale, mis-keyed rows forever).
    // Bail entirely and let FolderSyncer.handleUidValidity do the authoritative,
    // non-destructive re-key + full re-sync.
    if (folder.uidValidity != null && typeof currentUidValidity === 'number' &&
        Number.isFinite(currentUidValidity) && currentUidValidity > 0 &&
        folder.uidValidity !== currentUidValidity) {
      logger.warn(
        `[syncFlags] ${folderLogLabel(folder.path)}: UIDVALIDITY changed (${folder.uidValidity} -> ${currentUidValidity}) — `
        + `skipping flag/deletion reconcile; folder-sync will re-key and re-sync`,
      );
      return result;
    }

    // Server's current message count for this folder. Used by Phase-2's partial-
    // fetch guard to confirm the server UID list is COMPLETE (see below).
    const serverExists = typeof currentState?.exists === 'number' ? currentState.exists : null;
    // Large mailbox: enumerating the WHOLE folder (SEARCH ALL / FETCH 1:*) returns
    // partial lists or times out at lakh+ scale. Above the threshold we reconcile
    // flags for the recent window only and defer whole-folder deletion to the
    // background backfill (see loadWindowedFlags). Unknown EXISTS → treat as small
    // (proven whole-mailbox path).
    isLargeMailbox = serverExists != null && serverExists > LARGE_MAILBOX_THRESHOLD;
    // Windowed reconcile applies to large mailboxes EXCEPT when the caller forces
    // the full whole-mailbox sweep (the background backfill's deferred deletion
    // reconcile — Phase 2). fullReconcile=true → run the proven whole-mailbox path
    // even on a large mailbox (acceptable off the hot path, in the background).
    const windowed = isLargeMailbox && options?.fullReconcile !== true;
    logger.info(
      `[syncFlags] ${folderLogLabel(folder.path)}: entering — server EXISTS=${serverExists ?? '?'}${windowed ? ' (LARGE — windowed reconcile)' : isLargeMailbox ? ' (LARGE — FULL background reconcile)' : ''}, condstore=${client.supportsCondstore()}, storedModseq=${folder.highestModseq ?? 0}, currentModseq=${currentModseq ?? '?'}`,
    );
    const storedModseq = folder.highestModseq ?? 0;

    // Delta eligibility — ALL must hold, else the proven full path:
    //  1. server advertises CONDSTORE and implements both delta helpers
    //  2. we have a stored modseq to diff against (>0; first sync has none)
    //  3. the server reports a current modseq (>0)
    //  4. UIDVALIDITY is unchanged since that stored modseq (else UIDs/modseq
    //     are meaningless — the stored record's validity must equal the live one)
    const deltaEligible =
      client.supportsCondstore() &&
      typeof client.fetchFlagsChangedSince === 'function' &&
      typeof client.fetchAllUIDs === 'function' &&
      storedModseq > 0 &&
      typeof currentModseq === 'number' && currentModseq > 0 &&
      folder.uidValidity != null &&
      typeof currentUidValidity === 'number' &&
      folder.uidValidity === currentUidValidity;

    if (deltaEligible) {
      try {
        // CHANGED flags only (modseq > storedModseq) — the whole optimization.
        const changed = await client.fetchFlagsChangedSince!(storedModseq);
        for (const c of changed) {
          setServerFlags(c);
        }
        // Periodic FULL reconcile (SEARCH ALL + all flags), throttled so it
        // doesn't fire on every sync — the cheap delta above already ran. On
        // non-reconcile ticks serverUidsSet stays empty and deletion detection
        // is skipped this cycle.
        const dueForDeletion =
          options?.forceDeletion === true ||
          Date.now() - (lastDeletionReconcile.get(folder.id) ?? 0) >= DELETION_RECONCILE_INTERVAL_MS;
        if (dueForDeletion && windowed) {
          // Large CONDSTORE mailbox: SKIP the whole-mailbox SEARCH ALL. The
          // CHANGEDSINCE delta above already applied recent flag changes, and
          // deletions arrive via CONDSTORE VANISHED (refreshFolderFlags). Do a
          // WINDOWED flag re-read (throttled) so a drifted/stuck server MODSEQ
          // still can't strand recent read/unread; whole-folder deletion reconcile
          // defers to the background backfill. deletionSetReady stays false → the
          // Phase-2 whole-folder diff is skipped this cycle (safe: never diff
          // against an incomplete window).
          lastDeletionReconcile.set(folder.id, Date.now());
          const dueForFlagReconcile =
            Date.now() - (lastFlagReconcile.get(folder.id) ?? 0) >= FLAG_RECONCILE_INTERVAL_MS;
          if (dueForFlagReconcile) {
            lastFlagReconcile.set(folder.id, Date.now());
            await loadWindowedFlags(`CONDSTORE large-mailbox reconcile (${changed.length} delta changes)`);
          } else {
            logger.debug(
              `syncFlags delta ${folderLogLabel(folder.path)}: ${changed.length} changed since modseq ${storedModseq} (large mailbox — windowed flag re-read throttled, whole-folder deletion deferred)`,
            );
          }
        } else if (dueForDeletion) {
          const allUids = await client.fetchAllUIDs!(folder.path);
          for (const uid of allUids) serverUidsSet.add(uid);
          deletionSetReady = true;
          lastDeletionReconcile.set(folder.id, Date.now());
          touch?.(); // the whole-mailbox UID search landed — heartbeat before the (batched) flag re-read



          // Re-read ALL flags on this tick, not just the CHANGEDSINCE delta.
          //
          // Flags previously had NO full reconcile at all: every flag update
          // came from `fetchFlagsChangedSince`, so the app trusted the server's
          // MODSEQ bookkeeping absolutely. Any bump the server fails to record —
          // or a stored modseq that drifts ahead — desynced read/unread and
          // starred PERMANENTLY, with nothing to correct it, while deletions
          // kept working off their own SEARCH ALL safety net. Observed on
          // imap.sarv.com: HIGHESTMODSEQ sat unchanged across many syncs while
          // messages were being read in webmail, so the delta returned 0 every
          // time and mail stayed bold in the app forever.
          //
          // Throttled SEPARATELY from deletion. `forceDeletion` is set by
          // incrementalSync, i.e. by every folder of every periodic sync and
          // every manual refresh — so piggy-backing on it would run a full
          // SEARCH-ALL-plus-batched-FETCH flag re-read on every single sync, for
          // every folder, on every account. Deletion is a cheap UID diff and can
          // stay on that cadence; re-reading every flag cannot. Worst case a
          // webmail read shows up here one interval late, which is the accepted
          // trade ("syncing a little late is fine, lagging is not").
          const dueForFlagReconcile =
            Date.now() - (lastFlagReconcile.get(folder.id) ?? 0) >= FLAG_RECONCILE_INTERVAL_MS;
          if (dueForFlagReconcile) {
            lastFlagReconcile.set(folder.id, Date.now());
            // Best-effort — a failure just leaves the delta's view in place.
            if (isLargeMailbox) {
              // NEVER re-read the whole flag set on a huge folder ([Gmail]/All Mail,
              // ~26k UIDs = 52 FLAGS batches on ONE pooled connection). Under Gmail's
              // connection cap that doesn't just block — a batch reliably TIMES OUT
              // (observed "flags for 0/1" EVERY cycle), which recycles and POISONS the
              // connection, starves the small pool, and trips the connect-cap back-off:
              //   IMAP FETCH flags (batch) timed out after 60000ms — recycling…
              //   Pool: acquire timeout … / not opening a new connection — 95s back-off
              // i.e. the exact "mail stops arriving" cycle. The CHANGEDSINCE delta above
              // already applied every recent flag change; a WINDOWED re-read (recent
              // 30d only — bounded and reliable) is the drift safety net that actually
              // completes. Whole-mailbox drift on old archive mail is the accepted
              // trade: the whole-mailbox re-read never completed here anyway. Deletion
              // detection is unaffected — it runs off serverUidsSet (fetchAllUIDs above).
              await loadWindowedFlags(`large-mailbox flag drift net (${changed.length} delta changes)`);
            } else {
              try {
                const allFlags = await client.fetchFlagsOnly(allUids, touch, folder.path);
                for (const f of allFlags) setServerFlags(f);
              } catch (err) {
                logger.warn(`Full flag reconcile failed for ${folderLogLabel(folder.path)}: ${failureCause(err)}`);
              }
            }
          }

          logger.info(
            `syncFlags ${folderLogLabel(folder.path)}: reconcile — ${changed.length} changed since modseq ${storedModseq}, `
            + `${allUids.length} server uids, flags for ${serverFlagsMap.size}`
            + `${dueForFlagReconcile ? ' (full flag re-read)' : ''}`,
          );
        } else {
          logger.debug(
            `syncFlags delta ${folderLogLabel(folder.path)}: ${changed.length} changed since modseq ${storedModseq} (deletion reconcile throttled)`,
          );
        }
      } catch (err) {
        // HARD FALLBACK: any delta error → discard partial maps and take the
        // proven full path. Correctness must never depend on the delta working.
        logger.warn(
          `CONDSTORE delta flag sync failed for ${folderLogLabel(folder.path)}, falling back to full fetch: ${failureCause(err)}`,
        );
        serverUidsSet.clear();
        serverFlagsMap.clear();
        serverLabelsMap.clear();
        serverCategoriesMap.clear();
        serverCategoryKnownMap.clear();
        if (!(await loadServerUidState('CONDSTORE delta and FLAGS fetch both failed'))) return result;
        deletionSetReady = true;
      }
    } else if (windowed) {
      // Large NON-CONDSTORE mailbox: the whole `1:* FLAGS` / SEARCH ALL is exactly
      // what times out or returns partial lists here. Reconcile flags for the
      // recent window only; whole-folder deletion defers to the background backfill
      // (deletionSetReady stays false → Phase-2 diff skipped). If the windowed
      // search isn't available/fails, fall back to the proven whole-mailbox path.
      if (!(await loadWindowedFlags('large non-CONDSTORE mailbox'))) {
        if (!(await loadServerUidState('FLAGS fetch failed'))) return result;
        deletionSetReady = true;
      }
    } else {
      // Non-CONDSTORE server: the full `1:* FLAGS` fetch is the proven path,
      // with the SEARCH ALL rescue behind it (see loadServerUidState) for the
      // large mailboxes where that fetch times out or is rejected outright.
      if (!(await loadServerUidState('FLAGS fetch failed'))) return result;
      deletionSetReady = true;
    }

    const classificationContext = await this.buildGmailLabelContext(storage);

    // PHASE 1: Update flags for ALL local emails in the folder
    // (paginated). Previously this was capped at the 200 most-recent
    // emails — which meant a "Mark all as read" done from Gmail
    // webmail (or any other IMAP client) only flowed back to Sarv
    // Inbox for the 200 most-recent emails per folder. Anything older
    // silently stayed at the old read/unread state. Now we paginate
    // through every email in the folder so bulk flag changes done
    // elsewhere always sync correctly.
    const FLAG_SYNC_BATCH = 500;
    const flagTagNames = (FLAG_TAG_NAMES as readonly string[]).filter((tag) => tag !== 'important');
    // UIDs with a pending local flag change — never let the server-wins pass
    // below overwrite them (the change hasn't round-tripped yet).
    const pendingUids = (await this.pendingUidsProvider?.(folder.path)) ?? new Set<number>();
    let flagOffset = 0;

    // ONE cheap read of (id, uid, tags) for the whole folder, shared by BOTH
    // phases. Replaces Phase 1's paginated `getEmailsByFolder` sweep (SELECT *
    // with thread metadata and both body columns, OFFSET-paged and therefore
    // quadratic) AND Phase 2's separate `getEmailUidsInFolder` scan, which
    // re-read the very same rows moments later in the same tick. Loaded lazily
    // so a cycle that does neither phase reads nothing at all.
    let folderRows: Array<{ id: string; uid: number | null; tags: string; serverCategories?: string[] | null; gmailCategoriesPending?: boolean; gmailImportant?: boolean | null }> | null = null;
    let folderRowsLoaded = false;
    const loadFolderRows = async (): Promise<Array<{ id: string; uid: number | null; tags: string; serverCategories?: string[] | null; gmailCategoriesPending?: boolean; gmailImportant?: boolean | null }> | null> => {
      if (!folderRowsLoaded) {
        folderRowsLoaded = true;
        if (typeof storage.getEmailTagsInFolder === 'function') {
          folderRows = await storage.getEmailTagsInFolder(folder.id);
        }
      }
      return folderRows;
    };

    // Google category-only changes need not advance IMAP MODSEQ. Unknown
    // discovery therefore gets a bounded retry even when CHANGEDSINCE is empty.
    // Periodic full FLAGS/label repair also discovers external category changes.
    if (client.supportsGmailLabels?.()) {
      const rows = await loadFolderRows();
      const retryUids = rows?.filter((row) => row.gmailCategoriesPending && row.uid != null && !pendingUids.has(row.uid) && !serverCategoryKnownMap.has(row.uid)).slice(0, FLAG_SYNC_BATCH).map((row) => row.uid!) ?? [];
      if (retryUids.length) {
        try {
          const fresh = await client.fetchFlagsOnly(retryUids, touch, folder.path);
          for (const row of fresh) setServerFlags(row);
        } catch {
          logger.warn('Gmail category discovery retry failed; automatic categorization remains deferred');
        }
      }
    }

    // STALE-FLAG SWEEP — the only flag reconcile that OLD mail on a large mailbox
    // ever gets.
    //
    // A windowed pass (`windowSetReady`) covers the recent window and nothing else,
    // and the whole-mailbox re-read it replaced is never coming back — it was the
    // command that timed out, poisoned the pooled connection and stopped mail
    // arriving. So anything older than the window kept whatever flags it had when
    // it was first downloaded: mail read or unstarred in webmail months ago stayed
    // bold in the app forever and kept inflating the folder badge. Observed live as
    // an INBOX badge of 5 whose five rows (May, July, August) were all already read
    // on the server.
    //
    // Verify only what the user can SEE is wrong — the rows we render unread or
    // starred — so the cost tracks the unread count, not the mailbox size, and
    // stays inside ONE bounded FLAGS batch. Results are merged into serverFlagsMap
    // so Phase 1 below applies them through exactly the same path as windowed
    // flags: pending-op guard, snooze preservation, count deltas, all of it. There
    // is no second copy of the apply logic here, deliberately.
    //
    // Runs BEFORE `shouldRunPhase1` is decided, so a sweep that finds work also
    // turns Phase 1 on for a tick the window alone would have skipped.
    if (windowSetReady) {
      const dueForStaleSweep =
        Date.now() - (lastStaleFlagSweep.get(folder.id) ?? 0) >= STALE_FLAG_SWEEP_INTERVAL_MS;
      const rows = dueForStaleSweep ? await loadFolderRows() : null;
      if (rows) {
        lastStaleFlagSweep.set(folder.id, Date.now());
        const checked = this.staleFlagCheckedUids.get(folder.path) ?? new Set<number>();
        const selection = selectStaleFlagCandidates({
          rows,
          knownUids: new Set(serverFlagsMap.keys()),
          pendingUids,
          alreadyChecked: checked,
          max: STALE_FLAG_VERIFY_MAX,
        });
        // Every candidate has had a turn — start the lap again so a flag flipped in
        // webmail after we last looked at that message is still eventually seen.
        if (selection.wrapped) checked.clear();
        if (selection.uids.length > 0) {
          try {
            const staleFlags = await client.fetchFlagsOnly(selection.uids, touch, folder.path);
            for (const f of staleFlags) setServerFlags(f);
            // Mark the whole REQUESTED batch, not just what came back. A UID the
            // server didn't return is gone from the mailbox — a deletion, which this
            // pass has no authority to act on — and leaving it unmarked would park it
            // at the head of a newest-first rotation and re-request it forever.
            for (const uid of selection.uids) checked.add(uid);
            logger.info(
              `[syncFlags] ${folderLogLabel(folder.path)}: stale-flag sweep — re-read ${staleFlags.length}/${selection.uids.length} `
              + `old unread/starred uid(s) outside the ${SYNC_RECENT_WINDOW_DAYS}d window`
              + `${selection.remaining > 0 ? ` (${selection.remaining} more next sweep)` : ''}`
              + `${selection.wrapped ? ' [rotation restarted]' : ''}`,
            );
          } catch (err) {
            // TRANSIENT: mark nothing, so the same UIDs are retried next sweep
            // rather than suppressed for the session on one flaky response.
            logger.warn(`[syncFlags] ${folderLogLabel(folder.path)}: stale-flag sweep failed: ${failureCause(err)}`);
          }
        }
        // Same bound as the addition reconcile's tried-set: clearing only costs a
        // re-verification lap, so it can never grow without limit.
        if (checked.size > MessageProcessor.RECONCILE_TRIED_CAP) checked.clear();
        this.staleFlagCheckedUids.set(folder.path, checked);
      }
    }

    // Nothing to compare against — skip the whole pagination sweep.
    //
    // Phase 1 used to run unconditionally. On the common "server reported no
    // flag changes" tick that meant reading EVERY row of the folder (5 x 500-row
    // pages on a 2.5k INBOX, ~860ms of synchronous SQLite, and it happens twice
    // per sync cycle) purely to compare each tag string against an empty map.
    // Measured in the field: 1047 SlowQuery hits and ~40s of SQL in a single
    // hour, all of it discovering that nothing changed. Phase 2 has its own data
    // source (serverUidsSet) and is unaffected by this skip.
    const shouldRunPhase1 = serverFlagsMap.size > 0;
    if (!shouldRunPhase1) {
      logger.debug(`[syncFlags] ${folderLogLabel(folder.path)}: Phase-1 skipped — server reported no flags this cycle`);
    }
    // Collected per page and written with one chunked, yielding bulk statement
    // instead of an awaited updateEmail per row (each of which re-SELECTs the
    // row with its bodies and commits its own transaction).
    let tagUpdates: Array<{ id: string; uid: number; tags: string }> = [];
    let classificationUpdates: Array<{ id: string; uid: number; categories: string[]; gmailImportant: boolean | null; counted: boolean; pending?: boolean; categoriesChanged: boolean }> = [];
    const flushTagUpdates = async (): Promise<void> => {
      if (tagUpdates.length === 0 && classificationUpdates.length === 0) return;
      // A correction can queue after this page was read. Protect BOTH the
      // flag tag snapshot and provider projection with the newest durable guard.
      const stillPending = (await this.pendingUidsProvider?.(folder.path)) ?? new Set<number>();
      const acceptedTags = tagUpdates.filter((update) => !stillPending.has(update.uid));
      if (acceptedTags.length && typeof storage.bulkUpdateTags === 'function') {
        await storage.bulkUpdateTags(acceptedTags.map(({ id, tags }) => ({ id, tags })));
      } else {
        for (const u of acceptedTags) await storage.updateEmail(u.id, { tags: u.tags });
      }
      tagUpdates = [];
      if (classificationUpdates.length) {
        for (const update of classificationUpdates) {
          if (stillPending.has(update.uid)) continue;
          if (update.pending !== undefined) await storage.updateEmail(update.id, { gmailCategoriesPending: update.pending });
          await storage.setServerCategories?.(update.id, update.categories, update.gmailImportant);
          if (!update.counted) {
            result.updated++;
            onFlagChange?.(update.id, update.uid, serverFlagsMap.get(update.uid) ?? []);
          }
        }
      }
      classificationUpdates = [];
    };

    /** Reconcile one local row against the server flags. Returns true if changed. */
    const applyServerFlags = (id: string, uid: number, tags: string | null, providerCategories?: readonly string[] | null, gmailCategoriesPending?: boolean, gmailImportant?: boolean | null): boolean => {
      // Skip UIDs with an un-synced local flag change — otherwise the server
      // (which hasn't seen the change yet) would revert it.
      if (pendingUids.has(uid)) return false;
      const newFlags = serverFlagsMap.get(uid);
      if (!newFlags) return false;

      const classified = mapServerClassification({ flags: newFlags, labels: serverLabelsMap.get(uid), categories: serverCategoriesMap.get(uid),
        folderPath: folder.path, providerHost: client.host ?? undefined,
        knownCategories: classificationContext.knownCategories });
      const merged = this.mergeProviderCategories(classificationContext, tags || '||', providerCategories ?? [], classified.categories, serverLabelsMap.has(uid) || serverCategoryKnownMap.has(uid), serverCategoryKnownMap.get(uid));
      const gmail = /gmail|googlemail/i.test(client.host ?? '') || serverLabelsMap.has(uid) || serverCategoryKnownMap.has(uid);
      const categories = [...merged, ...(!gmail && classified.important ? ['important'] : [])];
      const pending = serverCategoryKnownMap.has(uid) ? !serverCategoryKnownMap.get(uid)! : undefined;
      const categoriesChanged = JSON.stringify([...(providerCategories ?? [])].sort()) !== JSON.stringify([...categories].sort());
      const classificationUpdate = { id, uid, counted: false, categories, gmailImportant: gmail ? classified.important : null, pending, categoriesChanged };
      if ((storage.setServerCategories && (categoriesChanged || (gmail && gmailImportant !== classified.important))) || (pending !== undefined && gmailCategoriesPending !== pending)) {
        classificationUpdates.push(classificationUpdate);
      }
      const currentTags = parseTags(tags || '||');
      const isSnoozed = currentTags.includes('snoozed');
      const currentFlagTags = currentTags.filter(t => flagTagNames.includes(t));
      let newFlagTags = imapFlagsToTags(newFlags).filter((tag) => tag !== 'important');
      const providerSpam = classifyFolder(folder) === 'spam' || mapGmailLabels(serverLabelsMap.get(uid) ?? []).roles.includes('spam') ||
          newFlags.some((flag) => /^(?:\\|\$)?(?:junk|spam)$/i.test(flag));

      // Preserve local read/unread state for snoozed emails
      if (isSnoozed) {
        newFlagTags = newFlagTags.filter(t => t !== 'read');
        if (currentTags.includes('read')) newFlagTags.push('read');
      }

      if (currentFlagTags.sort().join(',') === newFlagTags.sort().join(',') && (!providerSpam || currentTags.includes('spam'))) return false;

      const nonFlagTags = currentTags.filter(t => !flagTagNames.includes(t));
      if (providerSpam && !nonFlagTags.includes('spam')) nonFlagTags.push('spam');
      tagUpdates.push({ id, uid, tags: buildTags([...nonFlagTags, ...newFlagTags]) });
      result.updated++;
      classificationUpdate.counted = true;
      onFlagChange?.(id, uid, newFlags);
      // Report a genuine read-state flip (ignoring star-only changes) so the
      // caller can maintain folder unread counts without a full recount.
      const oldRead = currentFlagTags.includes('read');
      const newRead = newFlagTags.includes('read');
      if (oldRead !== newRead) onReadChange?.(id, newRead);
      return true;
    };

    // Yield to the main-process event loop. better-sqlite3 is synchronous, so
    // every `await` around it resolves as a microtask and the queue drains
    // without ever reaching libuv's poll phase — a long loop would hold the
    // thread outright and stall IMAP IDLE plus every renderer IPC reply (the
    // beachball). Same guard the storage layer applies in its own chunked writes.
    const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));

    if (shouldRunPhase1) {
      const rows = await loadFolderRows();
      if (rows) {
        // Cheap path: one index-driven read of (id, uid, tags) for the folder.
        for (let i = 0; i < rows.length; i += FLAG_SYNC_BATCH) {
          for (const row of rows.slice(i, i + FLAG_SYNC_BATCH)) {
            if (row.uid) applyServerFlags(row.id, row.uid, row.tags, row.serverCategories, row.gmailCategoriesPending, row.gmailImportant);
          }
          await flushTagUpdates();
          if (i + FLAG_SYNC_BATCH < rows.length) await yieldToLoop();
        }
      } else {
        // Fallback for storage impls without the lightweight query (mobile).
        for (;;) {
          const batch = await storage.getEmailsByFolder(folder.id, {
            limit: FLAG_SYNC_BATCH,
            offset: flagOffset,
          });
          if (batch.length === 0) break;
          for (const email of batch) {
            // Emails linked to this folder via tags keep the uid of their PRIMARY
            // folder (linkEmailToFolder ignores its uid param) — matching a foreign
            // uid against this folder's UID space would apply flags from an
            // unrelated message. Only trust uids that came from this folder.
            if (email.folderId !== folder.id || !email.uid) continue;
            applyServerFlags(email.id, email.uid, email.tags ?? null, email.serverCategories, email.gmailCategoriesPending, email.gmailImportant);
          }
          await flushTagUpdates();
          if (batch.length < FLAG_SYNC_BATCH) break;
          flagOffset += FLAG_SYNC_BATCH;
          await yieldToLoop();
        }
      }
    }
    await flushTagUpdates();

    // Phase 1 finished — every flag change up to the current modseq is now
    // applied locally, so persist that modseq (paired with its uidValidity) as
    // the new delta baseline. This runs for BOTH paths: the first (full) sync
    // stores its modseq to enable the delta next time, and the delta path
    // advances it. Deliberately BEFORE the Phase-2 returns below (deletion
    // detection is orthogonal to flag-reconciliation and its safety guards may
    // legitimately skip). Only when the server reports a modseq — a
    // non-CONDSTORE server leaves highest_modseq null and always takes the full
    // path. Best-effort: a persist failure must not fail the sync, only forgo
    // the optimization next cycle.
    if (typeof currentModseq === 'number' && currentModseq > 0) {
      const folderUpdate: Partial<FolderRecord> = { highestModseq: currentModseq };
      // Persist uidValidity only when it's the SAME as stored (or first sync). A
      // changed validity is handled by the early bail above + the folder-sync
      // re-key; never adopt it here (that defeated the wipe). Belt-and-suspenders
      // in case a future edit removes the early return.
      if (typeof currentUidValidity === 'number' && Number.isFinite(currentUidValidity) && currentUidValidity > 0 &&
          (folder.uidValidity == null || folder.uidValidity === currentUidValidity)) {
        folderUpdate.uidValidity = currentUidValidity;
      }
      try {
        await storage.updateFolder(folder.id, folderUpdate);
      } catch (err) {
        logger.warn(`Failed to persist highestModseq for ${folderLogLabel(folder.path)}: ${(err as Error).message}`);
      }
    }

    // PHASE 2: Detect server-side deletions.
    //
    // We diff EVERY local UID whose primary folder is this one against the
    // server's COMPLETE UID set (serverUidsSet — filled from `1:* FLAGS` on the
    // full path or `SEARCH ALL` on the CONDSTORE path, so it's the whole folder
    // in both). The previous version only checked the 200 most-recent local
    // rows, so a server-side delete of an OLDER message (common on non-CONDSTORE
    // servers like Sarv, where there's no modseq/VANISHED delta) was never
    // detected — the row orphaned locally as a ghost with a dead UID. The safety
    // guards below (server-empty → skip, >50% missing → skip) make the
    // whole-folder diff safe against a partial/bad server fetch.
    // Skip when explicitly disabled, OR when we DON'T have the complete server
    // UID set this sync (CONDSTORE delta path on a throttled tick) — a partial/
    // empty set must never drive deletion.
    // ADDITION-ONLY pass. On a large mailbox `deletionSetReady` is false on every
    // sync by design (the whole-folder enumeration is what we refuse to run), so
    // this early return used to take the ADDITION reconcile down with it — and the
    // addition reconcile is the only thing that repairs mail which never landed
    // locally. A big INBOX could therefore sit permanently short of the server with
    // no path back, which is exactly how a wedged forward sync turns into missing
    // mail that never reappears. The recent window IS a complete server list for
    // its date range, so run additions from it and stop before the deletion diff.
    const additionOnly = !deletionSetReady && windowSetReady && options?.skipDeletion !== true;
    if (options?.skipDeletion || (!deletionSetReady && !additionOnly)) {
      logger.info(
        `[syncFlags] ${folderLogLabel(folder.path)}: Phase-2 deletion SKIPPED — skipDeletion=${options?.skipDeletion === true}, deletionSetReady=${deletionSetReady}, condstore=${client.supportsCondstore()}, force=${options?.forceDeletion === true}, serverUids=${serverUidsSet.size}`,
      );
      return result;
    }

    // WHOLE-folder local UIDs (cheap id+uid query). Falls back to the recent-200
    // window on storage impls that lack the lightweight query. The primary-folder
    // filter (folder_id = this folder) is the same cross-folder guard as Phase 1:
    // an email whose primary folder is elsewhere carries a foreign uid, so
    // "missing from this folder's UID space" is expected, not a deletion.
    let folderUids: Array<{ id: string; uid: number }>;
    const sharedRows = await loadFolderRows();
    if (sharedRows) {
      // Reuse the single read Phase 1 already paid for (or take it now if Phase 1
      // was skipped) — this used to be a second full scan of the same rows.
      folderUids = sharedRows
        .filter((r): r is { id: string; uid: number; tags: string } => !!r.uid)
        .map((r) => ({ id: r.id, uid: r.uid }));
    } else if (typeof storage.getEmailUidsInFolder === 'function') {
      folderUids = await storage.getEmailUidsInFolder(folder.id);
    } else {
      folderUids = (await storage.getEmailsByFolder(folder.id, { limit: 200, offset: 0 }))
        .filter(e => e.folderId === folder.id && e.uid)
        .map(e => ({ id: e.id, uid: e.uid! }));
    }
    const localUids = folderUids.map(e => e.uid);
    // NOT an early return. `localUids` counts only rows whose PRIMARY folder_id
    // is this folder, and a Gmail label mirror has NONE of those — every message
    // in `Sarv Inbox/Access` lives primarily in All Mail and belongs here by tag.
    // Returning here skipped the ADDITION reconcile for exactly those folders, so
    // a mirror folder could never recover mail it was missing. With no local uids
    // the deletion diff below simply finds nothing to delete, which is correct:
    // there is nothing in this folder's uid space to delete.
    if (localUids.length === 0) {
      logger.debug(`[syncFlags] ${folderLogLabel(folder.path)}: no rows in this folder's own UID space — deletion diff is a no-op, addition reconcile still runs`);
    }

    // Completeness guard for whole-folder detection: a `1:* FLAGS` fetch / SEARCH
    // ALL streams low→high, so a mid-stream connection drop truncates the NEWEST
    // UIDs. If our newest LOCAL uid is beyond the newest the SERVER returned, the
    // server list is likely partial — diffing against it would falsely "delete"
    // the whole truncated tail. Skip. (A genuine deletion of the very newest
    // message is rare; leaving one stale row is far safer than mass-deleting on a
    // partial fetch. The next full sync with a complete list will catch it.)
    let serverMaxUid = 0;
    for (const u of serverUidsSet) if (u > serverMaxUid) serverMaxUid = u;
    let localMaxUid = 0;
    for (const u of localUids) if (u > localMaxUid) localMaxUid = u;
    // The server UID list is PROVABLY complete when we received at least as many
    // UIDs as the mailbox says it holds (EXISTS). In that case localMaxUid >
    // serverMaxUid is NOT a truncated fetch — it's a genuine deletion of the
    // NEWEST message(s) (e.g. the top mails moved to Trash from webmail). Without
    // this, the guard below skipped ALL deletions whenever the newest local mail
    // was the one deleted, so webmail-trashed top mail never left the app inbox.
    const serverListComplete = serverExists != null && serverUidsSet.size >= serverExists;

    // PROVENANCE guard — does this UID set even belong to this folder?
    //
    // Every guard above asks whether the server list is COMPLETE. None of them
    // asks whether it is THIS MAILBOX'S list, and all three are defeated by a
    // wrong list that is LARGER than the folder: on 2026-09-13 a recycled pooled
    // connection enumerated INBOX while the code believed it held "Interview",
    // and 24,662 INBOX UIDs arrived for a 917-message folder. size >= exists made
    // serverListComplete TRUE, local max 985 < server max 27394 passed the
    // truncation guard, and the 46% missing ratio sat under the 50% ceiling — so
    // the completeness check AUTHORISED deleting 410 live messages.
    //
    // Two cheap facts the mailbox itself reports settle provenance:
    //  - UIDNEXT: nothing in this folder can carry a UID at or above it.
    //  - EXISTS: a complete list is about as long as the folder is, never orders
    //    of magnitude longer (slack for mail arriving mid-enumeration).
    // Either one failing means the list came from somewhere else. Skip the whole
    // reconcile — a wrong list must never reach the deletion diff.
    const serverUidNext = typeof currentState?.uidNext === 'number' ? currentState.uidNext : null;
    if (serverUidNext != null && serverMaxUid >= serverUidNext) {
      logger.error(
        `[syncFlags] ${folderLogLabel(folder.path)}: ABORTED — server UID list contains UID ${serverMaxUid} at/above this folder's UIDNEXT ${serverUidNext}; the list is not this mailbox's. Skipping flag/deletion reconcile.`,
      );
      return result;
    }
    const EXISTS_OVERSHOOT_SLACK = 100;
    if (serverExists != null && serverUidsSet.size > serverExists * 2 + EXISTS_OVERSHOOT_SLACK) {
      logger.error(
        `[syncFlags] ${folderLogLabel(folder.path)}: ABORTED — server UID list has ${serverUidsSet.size} UIDs but the mailbox reports EXISTS=${serverExists}; the list is not this mailbox's. Skipping flag/deletion reconcile.`,
      );
      return result;
    }

    // A pure Gmail label mirror has NO rows in its own folder_id UID space (every
    // message lives primarily in All Mail), so every UID in the window would look
    // "missing" on every sync and we'd re-fetch and re-link the same window forever
    // without converging. Those folders are covered by All Mail's own reconcile.
    // Whole-folder mode is unaffected — it has the tag-count gate for this.
    const additionFromWindow = additionOnly && localUids.length > 0;
    // `localUidSpace`, NOT `local`. This counts only rows whose PRIMARY folder is
    // this one; a message linked here by tag (its primary copy living in another
    // folder — every Gmail label, and anything moved) is absent from it by
    // design. Printed as "local" beside a server total it reads as a message
    // deficit, and it is not one: an INBOX showing localUidSpace=1873 against
    // server=1957 held 1954 of those 1957 by tag and was three short, not
    // eighty-four. Hours went into chasing that phantom gap. The comparable
    // number is the tag count, which the addition reconcile below logs as
    // `tagged` — the two are different questions and must not look alike.
    logger.info(
      `[syncFlags] ${folderLogLabel(folder.path)}: Phase-2 running — localUidSpace=${localUids.length} (max ${localMaxUid}; rows primary to this folder — NOT comparable to server total), server=${serverUidsSet.size} (max ${serverMaxUid}, exists ${serverExists ?? '?'}), complete=${serverListComplete}`
      + `${additionOnly ? `, ADDITION-ONLY from ${windowedUidsSet.size}-uid recent window${additionFromWindow ? '' : ' (skipped — no rows in this folder\'s own UID space)'}` : ''}`,
    );
    if (serverMaxUid > 0 && localMaxUid > serverMaxUid && !serverListComplete) {
      logger.warn(`Deletion detection for ${folderLogLabel(folder.path)}: local max UID ${localMaxUid} > server max ${serverMaxUid} (server has ${serverUidsSet.size}, exists ${serverExists ?? '?'}), server list may be partial — skipping`);
      return result;
    }

    // ADDITION reconcile — the mirror of the deletion pass below. If the server
    // lists UIDs the DB does NOT have (and its list is trustworthy), those are
    // messages that never landed locally: a failed insert, or a windowed initial
    // sync that skipped mid-range UIDs. Neither the forward sync (uid > last) nor
    // the backfill (uid < oldest) ever re-fetches these MID-RANGE holes, so a
    // folder silently drifts short of the server — the parity bug where Sent
    // showed 100 of 108. Fetch the missing ones and insert them. BOUNDED: only
    // when the server list is COMPLETE (so "missing" is real, not a truncated
    // fetch) and the gap is small; a bigger shortfall is a fresh/gutted folder the
    // bulk backfill handles. Runs BEFORE the deletion pass and never touches it.
    if ((serverListComplete || additionFromWindow) && typeof client.fetchMessagesByUID === 'function') {
      const localUidSet = new Set(localUids);
      // Whole-folder list when we have one, otherwise the recent window — both are
      // COMPLETE for the range they claim to cover, which is all this pass needs.
      const additionSource = additionFromWindow ? windowedUidsSet : serverUidsSet;
      // NEW mail (uid above the sync watermark) is NOT this pass's job — the
      // forward sync fetches it moments later, as live mail. Reconciling it here
      // instead inserted it with `quiet: true`, which suppresses BOTH the
      // `email:synced` pipeline emit (no AI categorisation, no body prefetch) and
      // the renderer's `new-email` event (no notification, no live list update).
      // The user's mail simply appeared later with no sign it had arrived, and the
      // following getNewMessages reported "0 inserted" because this pass had
      // already taken them.
      const syncWatermark = folder.lastSyncUid || 0;
      const missingFromLocal = [...additionSource].filter(
        (uid) => uid <= syncWatermark && !localUidSet.has(uid) && !pendingUids.has(uid),
      );

      // `localUids` counts only rows whose PRIMARY folder_id is this folder. A
      // message that lives primarily in ANOTHER folder but also belongs here — a
      // reply that landed in both Inbox and Sent — carries this folder's TAG, so it
      // already shows in the folder view, but it never enters this folder's
      // folder_id UID space. Such a message shows up in `missingFromLocal` on EVERY
      // sync; re-fetching + re-linking it each cycle is pure waste and never
      // converges. Gate on the TAG-based membership count (what the view renders):
      // once it accounts for every server message, nothing is genuinely absent.
      let genuinelyMissing = missingFromLocal.length;
      let tagCount: number | null = null;
      if (missingFromLocal.length > 0 && serverExists != null && typeof storage.countEmailsWithFolderTag === 'function') {
        try {
          tagCount = await storage.countEmailsWithFolderTag(folder.path);
          // A label's tag is on mail of other folders too, so the count says nothing
          // here. Not on Gmail, where a message's folders ARE its labels.
          if (client.supportsGmailLabels?.() || !await isLabelTag(storage, folder.path)) {
            genuinelyMissing = Math.max(0, serverExists - tagCount);
          }
        } catch { /* fall back to the folder_id diff */ }
        if (tagCount !== null) {
          // Rows filed here without a server number (moved here on this computer,
          // or released by a re-key) carry the folder's tag, so by tags alone they
          // look present and would never get their number: no flag change, delete
          // or archive could then reach the server for them.
          const uidless = await rowsWithoutUid(storage, folder.id, localUids.length);
          genuinelyMissing = Math.max(genuinelyMissing, Math.min(uidless, missingFromLocal.length));
          if (uidless > (this.reconcileUidless.get(folder.path) ?? 0)) this.reconcileTriedUids.delete(folder.path);
          this.reconcileUidless.set(folder.path, uidless);
        }
      }

      // Exclude UIDs we've already fetched this session and that made no progress
      // (present in another folder, no folder_id-space uid here). Without this the
      // reconcile re-fetched the SAME newest 200 every sync — all no-ops — and the
      // genuinely-missing older UIDs never got a turn, so the folder plateaued short
      // of the server forever. Draining the UNtried candidates lets real gaps fill.
      const tried = this.reconcileTriedUids.get(folder.path);
      const drainable = tried ? missingFromLocal.filter((uid) => !tried.has(uid)) : missingFromLocal;

      if (missingFromLocal.length > 0 && genuinelyMissing === 0) {
        // Fully covered by tags → converged. Free the per-folder tried-set (mirrors
        // the drain, which clears on convergence) so it doesn't hold UIDs for the
        // session after the gap is closed.
        this.reconcileTriedUids.delete(folder.path);
        logger.debug(`[syncFlags] ${folderLogLabel(folder.path)}: ${missingFromLocal.length} UID(s) outside folder_id space already present by tag (${tagCount}/${serverExists}) — nothing to reconcile`);
      } else if (genuinelyMissing > 0 && drainable.length === 0) {
        // Every candidate has been fetched once already this session; the residual
        // gap is messages this pass can't resolve (present-elsewhere, or a count
        // artefact). Re-fetching them would just re-loop — wait for a restart /
        // the downward backfill instead of hammering the same no-ops.
        logger.debug(`[syncFlags] ${folderLogLabel(folder.path)}: ${genuinelyMissing} still unaccounted but all ${missingFromLocal.length} candidate UID(s) already tried this session — not re-fetching`);
      } else if (genuinelyMissing > 0) {
        // DRAIN, don't defer: fetch up to ADDITION_RECONCILE_MAX of the missing UIDs
        // THIS sync; a larger gap fills across successive syncs. (Previously a gap >
        // MAX was "left to the backfill" — but the backfill is downward-only, can't
        // fill mid-range holes, and latches backfillComplete while still short, so a
        // big gap stranded forever: e.g. an INBOX stuck at local=1165/server=3215 for
        // days. Newest-missing first so recent mail fills soonest.) Bounded per sync so
        // a huge gap can't stall the loop; runs only while serverListComplete.
        const ordered = drainable.slice().sort((a, b) => b - a);
        const toFetch = ordered.slice(0, ADDITION_RECONCILE_MAX);
        const remaining = ordered.length - toFetch.length;
        logger.info(`[syncFlags] ${folderLogLabel(folder.path)}: addition reconcile — ${genuinelyMissing} genuinely missing (server ${serverExists ?? '?'}, tagged ${tagCount ?? '?'}); fetching ${toFetch.length} of ${drainable.length} untried this sync${remaining > 0 ? ` (${remaining} remaining next sync)` : ''}`);
        // Fetch in small sub-batches: one giant UID FETCH times out on a slow server and
        // inserts nothing (all-or-nothing). Sub-batching keeps each FETCH under the op
        // timeout and makes partial progress durable — if a later sub-batch fails, the
        // earlier ones are already inserted and the rest drains next sync.
        let inserted = 0, linked = 0, renumbered = 0, unchanged = 0, attempted = 0;
        const triedSet = tried ?? new Set<number>();
        for (let i = 0; i < toFetch.length; i += ADDITION_FETCH_BATCH) {
          const sub = toFetch.slice(i, i + ADDITION_FETCH_BATCH);
          try {
            const fetched = await client.fetchMessagesByUID(sub, {
              fetchHeaders: true,
              fetchBody: false,          // header-only; bodies backfill lazily
              fetchBodyStructure: true,
            });
            attempted += sub.length;
            if (fetched.length > 0) {
              const r = await this.processBatch(fetched, folder, storage, undefined, { quiet: true, client });
              inserted += r.inserted;
              // Keep these apart. `updated` is real convergence (a row gained
              // this folder's tag); `skipped` is a no-op (the row already had
              // it, or the Message-ID was a duplicate within the batch).
              // Reporting their SUM as "linked" made a reconcile that achieved
              // nothing read as one that placed every message — a gap that never
              // closes while the log says it is closing every cycle. That line
              // cost real debugging time; the two numbers must stay separate.
              linked += r.updated;
              renumbered += r.renumbered ?? 0;
              unchanged += r.skipped - (r.renumbered ?? 0);
              // Mark tried ONLY the UIDs the server RETURNED and we actually
              // ACCOUNTED FOR (stored, matched, or permanently unprocessable). A UID
              // requested-but-not-returned (partial FETCH) or one that hit a
              // TRANSIENT per-message error is NOT marked — it must be retried, not
              // suppressed for the session on one flaky response.
              const errored = new Set(r.erroredUids);
              for (const m of fetched) if (!errored.has(m.uid)) triedSet.add(m.uid);
            }
            // This header FETCH runs under a 60s op timeout; two of them chained
            // (ADDITION_RECONCILE_MAX / ADDITION_FETCH_BATCH) held a pooled
            // connection ~124s — past the 120s stuck-eviction — and got reclaimed
            // mid-run, poisoning the socket and cascading into the reconnect storm.
            // Heartbeat after each completed sub-batch so a progressing reconcile
            // keeps its connection.
            touch?.();
          } catch (e) {
            logger.warn(`[syncFlags] ${folderLogLabel(folder.path)}: addition reconcile sub-batch failed (${inserted} inserted so far, rest next sync): ${failureCause(e)}`);
            // A message the server refuses to hand out for good is no reason to
            // say, at every sync from now on, that this one left mail out.
            if (!isServerRefusal(e)) result.incomplete = true;
            break; // keep what stuck; the remainder drains on the next sync
          }
        }
        // Cap the per-folder tried-set so it can't grow without bound; clearing it
        // just means the next sync re-verifies from scratch (correct, only slower).
        if (triedSet.size > MessageProcessor.RECONCILE_TRIED_CAP) triedSet.clear();
        this.reconcileTriedUids.set(folder.path, triedSet);
        // Always report the outcome, including "nothing changed". A reconcile
        // that fetches messages and places none of them is the signature of a
        // gap that cannot close, and staying silent about it is what let one run
        // unnoticed: the only visible line said `linked 53` every cycle, which
        // read as progress. `unchanged` is that case, named.
        if (attempted > 0) {
          logger.info(
            `[syncFlags] ${folderLogLabel(folder.path)}: addition reconcile inserted ${inserted}, linked ${linked}, `
            + `numbered ${renumbered}, unchanged ${unchanged}, of ${attempted} attempted`
            + `${inserted + linked + renumbered === 0 ? ' — NO PROGRESS: every message was already present' : ''}`,
          );
        }
        if (inserted + linked > 0) {
          // Recount HERE rather than reporting upwards. syncFlags returns only
          // {updated, deleted} — flag changes and expunges — and every one of its
          // six callers gates its recount on exactly those two numbers. So a pass
          // that inserted or relinked hundreds of messages left the folder's
          // stored counts untouched: observed live as an INBOX badge frozen at 5
          // while the folder actually held 15 unread, with `linked 200` logged on
          // every sync. Scoped to this folder so it stays on the cheap targeted
          // path (a full recount is a ~200ms synchronous main-thread stall);
          // membership this batch added to OTHER folders via Gmail labels is
          // picked up when those folders sync.
          await this.announceFolderChange(storage, folder, `addition reconcile of ${folderLogLabel(folder.path)}`);
        }
      }
    }

    // STOP before the deletion diff whenever the server list was a window. Every
    // message older than the window cutoff is legitimately absent from it, so the
    // diff below would read the entire back catalogue as server-side deletions and
    // wipe the folder. An explicit return rather than trusting the ratio guards
    // downstream: those exist to catch a partial fetch, and a 30-day window of a
    // multi-year mailbox is not "partial", it is a different question entirely.
    if (additionOnly) return result;

    // Find local emails whose UIDs are not on server. Never treat a UID with an
    // in-flight local op (pending move/delete, or a just-moved row) as a
    // server-side deletion — the same guard Phase 1 applies. Otherwise a pending
    // move/delete gets clobbered locally before it round-trips. Excluding these
    // from missingUids also keeps the missingRatio safety check meaningful
    // (it then reflects only genuine server deletions).
    const missingUids = localUids.filter(uid => !serverUidsSet.has(uid) && !pendingUids.has(uid));

    // Any non-empty server read clears the "seen empty last time" mark so a later
    // transient EXISTS-0 still needs two fresh consecutive empties (see below).
    if (serverUidsSet.size > 0) this.foldersSeenEmpty.delete(folder.id);

    if (missingUids.length > 0) {
      // Set for O(1) membership in the deletion loop below (both lists are up
      // to 200, so a linear .includes per email was ~40k comparisons).
      const missingUidSet = new Set(missingUids);
      const missingRatio = missingUids.length / localUids.length;

      // Safety check 1: server returned no UIDs at all — likely a connection/
      // fetch problem. Test the FULL uid set (serverUidsSet), NOT the flag data:
      // in the delta path the flag delta is legitimately empty when nothing
      // changed while the folder is still full, so gating on the delta size
      // would falsely skip real deletions. serverUidsSet is the whole server
      // UID space in both paths, so an empty one genuinely means "server has
      // nothing" and still trips this guard.
      // Safety check 1: server returned no UIDs at all for a folder we still hold
      // mail in. This is EITHER a genuine remote-empty OR a transient blip — and
      // serverListComplete can't tell them apart (a spurious EXISTS 0 makes
      // 0>=0 → "complete", which is exactly how a flaky server used to wipe a full
      // folder). So require the empty read to REPEAT: defer on the first empty,
      // act only when a SECOND consecutive read is also empty. A real empty stays
      // empty; a blip is gone by the next sync. (Trash/Spam "empty folder" from
      // another client simply clears one sync later — acceptable vs wiping mail.)
      if (serverUidsSet.size === 0 && localUids.length > 5) {
        if (!this.foldersSeenEmpty.has(folder.id)) {
          this.foldersSeenEmpty.add(folder.id);
          logger.warn(`Server returned 0 UIDs but we have ${localUids.length} local emails in ${folderLogLabel(folder.path)} — deferring deletion until a second confirming empty read (possible transient)`);
          return result;
        }
        // Only claim we're applying when we actually will: a truly-empty folder has
        // serverExists===0 → serverListComplete true → the ratio guard below lets
        // it through. If serverExists is unknown (null), serverListComplete is false
        // and Safety check 2 defers anyway, so don't log a misleading "applying".
        if (serverListComplete) {
          logger.info(`${folderLogLabel(folder.path)}: server empty on two consecutive reads — applying deletion of ${localUids.length} local row(s)`);
        }
      }

      // Safety check 2: a >50% missing ratio usually means a partial/failed fetch, not
      // real mass deletion — UNLESS the server UID list is PROVEN complete
      // (serverUidsSet.size >= serverExists, computed above as serverListComplete). A
      // message absent from a COMPLETE server list is genuinely expunged (e.g. server
      // retention auto-expired thousands), so applying it is authoritative, not a
      // guess — this is exactly what lets a drifted folder self-heal instead of piling
      // up stale rows forever behind the guard. Only skip when completeness is NOT
      // proven (the failure mode the guard actually protects against: a truncated
      // fetch would leave serverUidsSet.size < serverExists → serverListComplete false).
      if (missingRatio > 0.5 && missingUids.length > 5 && !serverListComplete) {
        logger.warn(`Suspicious deletion: ${missingUids.length}/${localUids.length} UIDs missing (${Math.round(missingRatio * 100)}%), skipping (fetch likely incomplete)`);
        return result;
      }
      if (missingRatio > 0.5 && missingUids.length > 5) {
        logger.info(`[syncFlags] ${folderLogLabel(folder.path)}: applying large deletion — ${missingUids.length}/${localUids.length} missing but server list is COMPLETE (${serverUidsSet.size}>=${serverExists}), so these are genuine expiries`);
      }

      logger.info(`Syncing ${missingUids.length} deleted emails in ${folderLogLabel(folder.path)} (server has ${serverUidsSet.size}, local has ${localUids.length})`);

      // Unlink-or-delete rather than a blind bulk delete: a message that VANISHED
      // from THIS folder but still carries another folder's tag (a webmail move
      // BACK into another folder that a concurrent sync already relinked, or a
      // Gmail label) must NOT be destroyed — only its membership here is dropped.
      // Only messages with no other folder survive as a real delete.
      const doomed = folderUids.filter((e) => missingUidSet.has(e.uid));
      // Chunk the apply: a genuine mass-expiry can be tens of thousands of rows, and
      // one unlinkOrDelete transaction that big blocks the (synchronous) main thread.
      // 500/chunk keeps each transaction short.
      const DELETE_CHUNK = 500;
      // Per-row onDeleted drives an in-place UI removal event each — perfect for a
      // normal delete, but a mass reconcile (thousands of expired rows) would flood
      // the IPC bridge. Above the cap, skip per-row events; the folder isn't being
      // viewed at that size and reloads fresh (correct count) on next open, and the
      // caller recounts the badge after sync regardless.
      const EMIT_PER_ROW_MAX = 500;
      const emitPerRow = doomed.length <= EMIT_PER_ROW_MAX;
      for (let i = 0; i < doomed.length; i += DELETE_CHUNK) {
        const chunk = doomed.slice(i, i + DELETE_CHUNK);
        await storage.unlinkOrDeleteEmailsFromFolder(chunk.map((e) => e.id), folder.id);
        if (emitPerRow) for (const e of chunk) onDeleted?.(e.id, e.uid);
      }
      result.deleted = doomed.length;
      if (!emitPerRow) {
        logger.info(`[syncFlags] ${folderLogLabel(folder.path)}: ${doomed.length} rows reconciled (bulk — per-row UI events skipped; folder reloads fresh on open)`);
      }
    }

    // PHASE 2b: stale TAG-ONLY memberships. The diff above only sees rows whose
    // PRIMARY folder is this one. A message whose primary is elsewhere — a copy
    // Trash's sync linked onto an existing INBOX row, a Gmail label — belongs
    // here purely by TAG, and if it later leaves this folder on the server
    // (webmail delete/move while the app was closed, so no expunge was seen),
    // nothing ever drops the tag: the row stays |INBOX|Trash| forever, the
    // badge counts it, the list hides it. Only with a COMPLETE server list can
    // "not here" be trusted, so this runs under the same proof as the diff.
    if (serverListComplete && serverExists != null) {
      try {
        result.deleted += await this.dropRowsWithoutNewUid(client, folder, storage, serverUidsSet, onDeleted, touch);
        const unlinked = await this.sweepStaleMemberships(
          client, folder, storage, serverUidsSet, serverExists, localUids, onDeleted, touch,
        );
        // Counted as a deletion: every caller gates its badge recount on
        // `deleted`, and a dropped membership changes the folder's counts.
        result.deleted += unlinked;
      } catch (err) {
        // A failed sweep leaves stale tags in place until the next sync — a
        // cosmetic lag, never worth failing the flag sync over.
        logger.warn(`[syncFlags] ${folderLogLabel(folder.path)}: stale-membership sweep failed: ${failureCause(err)}`);
      }
    }

    return result;
  }

  /**
   * After the server numbered `folder` anew, its rows wait for their new UID
   * (`releaseFolderUids`). The ones whose message is still there get it from the
   * re-sync; the rest have left the server, and this removes them, the way the
   * diff above removes a row whose UID is gone. Needs the COMPLETE server list.
   *
   * The same for a row that was filed here while the server has its message in
   * another folder it carries too: it leaves this one only.
   *
   * Removed only on proof: every message the server lists already has its own row
   * here, so nothing is left that a waiting row could be; or, once the re-sync has
   * fetched every message it can, the server answers that it holds none with that
   * Message-ID. A row an operation is still waiting for is never touched.
   */
  private async dropRowsWithoutNewUid(
    client: IIMAPClient,
    folder: FolderRecord,
    storage: IEmailStorage,
    serverUidsSet: Set<number>,
    onDeleted?: (emailId: string, uid: number) => void,
    touch?: () => void,
  ): Promise<number> {
    const all = await storage.rowsAwaitingUid?.(folder.id) ?? [];
    if (all.length === 0) return 0;
    const pending = (await this.pendingMessageIdsProvider?.()) ?? new Set<string>();
    const waiting = all.filter((row) => !pending.has(row.messageId));
    if (waiting.length === 0) return 0;

    // The same caution as the deletion diff: one empty answer may be a blip.
    if (serverUidsSet.size === 0 && waiting.length > 5 && !this.foldersSeenEmpty.has(folder.id)) {
      this.foldersSeenEmpty.add(folder.id);
      logger.warn(`Server returned 0 UIDs but ${waiting.length} rows of ${folderLogLabel(folder.path)} wait for a new one — deferring until a second empty read`);
      return 0;
    }

    // Read again: the addition reconcile above has just given out numbers.
    const known = new Set((await storage.getEmailUidsInFolder?.(folder.id) ?? []).map((row) => row.uid));
    const unmatched = [...serverUidsSet].filter((uid) => !known.has(uid));
    const tried = this.reconcileTriedUids.get(folder.path);
    // Mail the re-sync has not fetched yet: any waiting row may be one of them.
    if (unmatched.some((uid) => !tried?.has(uid))) return 0;

    let gone = waiting;
    if (unmatched.length > 0) {
      if (typeof client.search !== 'function') return 0;
      gone = [];
      const present = this.staleSweepVerified.get(folder.path) ?? new Set<string>();
      const candidates = waiting.filter((row) => !present.has(row.id) && messageIdSearchValue(row.messageId));
      for (const row of candidates.slice(0, MessageProcessor.STALE_SWEEP_MAX_SEARCHES)) {
        const hits = await withFolderSelected(client, folder.path, () =>
          client.search({ header: [{ name: 'message-id', value: messageIdSearchValue(row.messageId) }] }));
        touch?.();
        // A hit keeps the row and nothing more: the search matches parts of an
        // id, so its UID may be another message's.
        if (hits.length === 0) gone.push(row);
        else present.add(row.id);
      }
      this.staleSweepVerified.set(folder.path, present);
    }

    const CHUNK = 500;
    for (let i = 0; i < gone.length; i += CHUNK) {
      const chunk = gone.slice(i, i + CHUNK);
      await storage.unlinkOrDeleteEmailsFromFolder(chunk.map((row) => row.id), folder.id);
      // One event per row, but not for thousands (see the deletion pass).
      if (gone.length <= CHUNK) for (const row of chunk) onDeleted?.(row.id, 0);
    }
    if (gone.length > 0) logger.info(`[syncFlags] ${folderLogLabel(folder.path)}: ${gone.length} row(s) without a new UID are no longer on the server — removed`);
    return gone.length;
  }

  /**
   * Phase 2b worker (see syncFlags). Finds the tag-only members of `folder`,
   * decides arithmetically whether ANY of them can be stale, and only then
   * verifies candidates one HEADER Message-ID search at a time, unlinking the
   * folder's tag from those the server no longer has.
   *
   * The arithmetic gate: the server holds `serverExists` messages; `accounted`
   * of them are our primary rows still present (localUids ∩ serverUidsSet). Every
   * OTHER server message can at most be one tag-only member. So if the tag-only
   * set is no bigger than the unaccounted remainder, it can be entirely
   * legitimate and nothing is searched — this keeps a converged folder (Gmail
   * label mirrors, Inbox+Sent replies) at zero extra round-trips per sync.
   *
   * Returns the number of memberships unlinked (rows are unlinked-or-deleted, so
   * a message that lives elsewhere is never destroyed — only its tag here goes).
   */
  private async sweepStaleMemberships(
    client: IIMAPClient,
    folder: FolderRecord,
    storage: IEmailStorage,
    serverUidsSet: Set<number>,
    serverExists: number,
    localUids: number[],
    onDeleted?: (emailId: string, uid: number) => void,
    touch?: () => void,
  ): Promise<number> {
    if (typeof storage.getFolderMembersOutsideUidSpace !== 'function' || typeof client.search !== 'function') return 0;
    // Schedule gate FIRST, ahead of the membership read: skipping the sweep has
    // to skip its query too, or the throttle saves nothing.
    const lastRun = this.staleSweepLastRun.get(folder.path);
    if (lastRun !== undefined && Date.now() - lastRun < STALE_SWEEP_MIN_INTERVAL_MS) return 0;

    const members = await storage.getFolderMembersOutsideUidSpace(folder.id, folder.path);
    if (members.length === 0) {
      this.staleSweepVerified.delete(folder.path);
      this.staleSweepLastRun.set(folder.path, Date.now());
      return 0;
    }
    // The user put them there: the app keeps a label for itself, so the server
    // has none of this mail in the folder, and says so at every check.
    if (await isLabelTag(storage, folder.path)) {
      this.staleSweepLastRun.set(folder.path, Date.now());
      return 0;
    }

    let accounted = 0;
    for (const u of localUids) if (serverUidsSet.has(u)) accounted++;
    const unaccounted = Math.max(0, serverExists - accounted);
    if (members.length <= unaccounted) {
      // All tag-only members can be real — converged. A settled folder is
      // exactly the case worth throttling, so this stamps too.
      this.staleSweepLastRun.set(folder.path, Date.now());
      return 0;
    }

    const verified = this.staleSweepVerified.get(folder.path) ?? new Set<string>();
    const folderPathById = new Map((await storage.getFolders()).map((f) => [f.id, f.path] as const));
    const pendingByFolder = new Map<string, Set<number>>();
    // At least (members − unaccounted) are stale; verify at most that many PLUS
    // the legitimate ones we pass on the way, bounded by the search cap.
    let searched = 0;
    let unlinked = 0;
    // True when the loop stopped with candidates still unexamined — the search
    // cap, or a SEARCH that failed. Either way this sweep did NOT finish.
    let stoppedEarly = false;
    for (const m of members) {
      if (verified.has(m.id) || !m.messageId) continue;
      if (searched >= MessageProcessor.STALE_SWEEP_MAX_SEARCHES) { stoppedEarly = true; break; }
      // A pending local op on the row's primary copy (a move in flight) means the
      // server view is about to change — leave it for the next sync.
      const primaryPath = folderPathById.get(m.folderId);
      if (primaryPath && m.uid != null) {
        let pending = pendingByFolder.get(primaryPath);
        if (!pending) {
          pending = (await this.pendingUidsProvider?.(primaryPath)) ?? new Set<number>();
          pendingByFolder.set(primaryPath, pending);
        }
        if (pending.has(m.uid)) continue;
      }

      searched++;
      // HEADER search without angle brackets — servers substring-match the raw
      // header value and a bracketed query misses on some (same as body fetch).
      const bare = m.messageId.replace(/^<|>$/g, '');
      let hits: number[];
      try {
        hits = await withFolderSelected(client, folder.path, () =>
          client.search({ header: [{ name: 'message-id', value: bare }] }));
      } catch (err) {
        // The SEARCH failed: evidence about the CONNECTION, not the message. Stop
        // the sweep here (nothing unlinked on a guess); the next sync asks again.
        logger.warn(`[syncFlags] ${folderLogLabel(folder.path)}: stale-membership HEADER search failed after ${searched - 1} check(s): ${failureCause(err)}`);
        stoppedEarly = true;
        break;
      }
      touch?.();
      if (hits.length > 0) {
        verified.add(m.id);
        continue;
      }
      // Zero hits from a server whose list we hold complete IS a verdict.
      await storage.unlinkOrDeleteEmailsFromFolder([m.id], folder.id);
      onDeleted?.(m.id, m.uid ?? 0);
      unlinked++;
    }

    if (verified.size > MessageProcessor.RECONCILE_TRIED_CAP) verified.clear();
    this.staleSweepVerified.set(folder.path, verified);
    // Stamp only a sweep that got THROUGH the candidates. One that stopped on
    // the search cap, or on a failed SEARCH, has work left — throttling it
    // would strand the remainder for the whole interval, which is the bug this
    // sweep exists to fix, reintroduced by its own rate limit.
    if (!stoppedEarly) this.staleSweepLastRun.set(folder.path, Date.now());
    if (unlinked > 0) {
      logger.info(`[syncFlags] ${folderLogLabel(folder.path)}: stale-membership sweep unlinked ${unlinked} tag-only member(s) no longer on the server (${searched} searched, ${members.length} tag-only, ${unaccounted} unaccounted)`);
    }
    return unlinked;
  }
}
