/**
 * The user's verdict on a message — Report spam, Not spam — done ONE way.
 *
 * Every door leads here: the message actions, whole conversations and list
 * selections (emails:bulkAction), the Inbox Agent and the Security page. Each
 * used to hand-roll the same tag surgery and folder move, and a conversation
 * reported from the list blocked everybody in it, the user included, while its
 * trusted sender stayed trusted.
 *
 * What a report does, whichever door it came through:
 * - it files the RECEIVED mail. What the user sent or is writing stays where it
 *   is (`ownMailAmong`);
 * - it blocks one sender per conversation: whoever started it, never the user
 *   and never a colleague who only answered (`reportedSenders`). Reported as a
 *   conversation, that is asked of all its stored mail, also what is filed in
 *   another folder and stays there (`startersOf`). In doubt nobody is blocked:
 *   the user's own addresses or the conversation cannot be read, or whoever
 *   started it is somebody the user knows, whose own mail was not reported;
 * - the sender loses the trust they had. Trust wins over the blocked list when
 *   their next mail is judged;
 * - a forgery is held against nobody the user knows: mail that failed its
 *   authentication is filed, and the person it names stays as they were, not
 *   blocked, still trusted and not reported (`withoutForgedNames`).
 *
 * The stored verdict outranks every score the filter later computes: a 'ham'
 * message is never filed again whatever the reputation stages find, and a
 * 'spam' one stays filed however clean its headers looked.
 */
import {
  addTag,
  bareSenderAddress,
  classifyFolder,
  compareConversationOrder,
  computeFilterActionResult,
  conversationFoldersOf,
  createLogger,
  errorDiagnostic,
  failedAuthentication,
  failureCause,
  findFolderByType,
  hasTag,
  isDraftRow,
  isOwnMailFolder,
  isSentCopy,
  removeTag,
  UserFacingError,
  type ActionHooks,
  type EmailRecord,
  type FolderRecord,
  type SenderReport,
  type SpamUserVerdict,
} from '@sarvinbox/core';

import { ownAndColleagues } from './colleagues';
import { fileThenSend } from './file-then-send';
import { CHANGE_NOT_STORED_MESSAGE, hasServerIdentity } from './held-mail-change';
import { withSnoozeBack } from './snooze-back';

const logger = createLogger('spam-verdict');

/** Who wrote a message of a conversation, and its place in it. */
export type ConversationRow = Pick<EmailRecord, 'id' | 'tags' | 'date' | 'inReplyTo' | 'references' | 'fromAddress' | 'fromName'> & { uid: number | null };

/** The storage surface a verdict needs — structural, so tests can fake it. */
export interface VerdictStorage {
  getEmail(id: string): Promise<EmailRecord | null>;
  getFolders(): Promise<FolderRecord[]>;
  updateEmail(id: string, updates: { tags?: string; folderId?: string }): Promise<void>;
  addSpammer(spammer: { email: string; name?: string; reason?: string }): Promise<void>;
  removeSpammer(email: string): Promise<void>;
  trustSender(email: string): Promise<void>;
  untrustSender(email: string): Promise<void>;
  isTrustedSender(email: string): Promise<boolean>;
  getSenderStats(email: string): Promise<{ sentToCount: number; repliedCount: number; isVip: boolean } | null>;
  getSpammers(options: { search: string }): Promise<{ email: string; reason?: string | null; reportedCount?: number }[]>;
  /** Every stored message of a conversation, whichever folder it is in. */
  getThreadLightRowsSync(threadId: string): ConversationRow[];
  setSpamUserVerdict(id: string, verdict: SpamUserVerdict | null): Promise<void>;
  recalculateFolderCounts(): Promise<void>;
}

/** Only the user's own mail was chosen: there is nothing to report. */
export const OWN_MAIL_NOT_SPAM_MESSAGE = 'You sent this yourself, so it was not reported as spam.';

/** The account has no folder to file spam in. Nothing was changed. */
export const NO_SPAM_FOLDER_MESSAGE =
  'This account has no Spam folder, so nothing was reported. Create a folder named Spam, for example in your webmail, and try again.';

/** The user tried to block an address of their own. */
export const OWN_ADDRESS_NOT_BLOCKED_MESSAGE = 'This is one of your own addresses, so it was not blocked.';

/** The server-side ops, from the account's OperationQueue. Null when offline with no queue. */
export interface VerdictQueue {
  // The row's id goes with each move: the row is re-filed (its UID cleared)
  // before the move is queued, so the id is how the queue knows the message.
  moveToSpam(folderPath: string, uid: number, emailId?: string, hooks?: ActionHooks): Promise<unknown>;
  move(sourcePath: string, uid: number, destPath: string, emailId?: string, hooks?: ActionHooks): Promise<unknown>;
}

export interface VerdictDeps {
  storage: VerdictStorage;
  queue: VerdictQueue | null;
  /** The addresses of every configured account (readOwnAddresses). THROWS when they cannot be read. */
  ownAddresses: () => ReadonlySet<string>;
  /** Sends the verdict on to the reputation service when the user allows it. */
  report?: (report: SenderReport) => void;
}

export interface VerdictOutcome {
  success: boolean;
  error?: string;
  /** This account no longer holds the message (sync removed it meanwhile). */
  gone?: true;
  email?: EmailRecord;
  /** The tags the message has now (`email` is as it was before). */
  tags?: string;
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

/** The mail a sender list or the filing is decided from. */
type JudgedMail = ConversationRow & Pick<EmailRecord, 'threadId' | 'authStatus' | 'originIp' | 'spamUserVerdict'>;

/** `reason`: why they are listed, when it is not a mail of theirs that was reported. */
type ReportedSender = JudgedMail & { reason?: string };

const addressOf = (email: Pick<EmailRecord, 'fromAddress'>): string => (email.fromAddress ?? '').trim().toLowerCase();

function byConversation(emails: JudgedMail[]): JudgedMail[][] {
  const conversations = new Map<string, JudgedMail[]>();
  for (const email of emails) {
    const key = email.threadId || email.id;
    conversations.set(key, [...(conversations.get(key) ?? []), email]);
  }
  return [...conversations.values()];
}

/** Every configured address, or null when they cannot be read — which is not "none". */
function readOwn(deps: Pick<VerdictDeps, 'ownAddresses'>): ReadonlySet<string> | null {
  try {
    return deps.ownAddresses();
  } catch (error) {
    logger.warn(`[SpamVerdict] own addresses could not be read, so no sender is blocked: ${failureCause(error)}`);
    return null;
  }
}

/** Mail the user sent or is still writing: it sits in Sent or Drafts, or carries their tag. */
function isSentOrDraft(email: Pick<EmailRecord, 'tags' | 'folderId'>, folders: FolderRecord[]): boolean {
  const folder = folders.find((f) => f.id === email.folderId);
  const paths = conversationFoldersOf(folders);
  return (!!folder && isOwnMailFolder(folder)) || isSentCopy(email.tags, paths) || isDraftRow(email.tags, paths);
}

/**
 * Which of the reported messages are the user's own, and so are not spam: what
 * is in Sent or Drafts, and a reply of theirs that came back to them (a copy to
 * self) beside somebody else's mail. Mail that only claims to be from the user
 * is the opposite, a forgery, and is filed: it failed its authentication, or it
 * is all the user reported.
 */
export function ownMailAmong(emails: EmailRecord[], folders: FolderRecord[], ownAddresses: ReadonlySet<string> | null): Set<string> {
  const { isOwn } = ownAndColleagues(ownAddresses ?? []);
  const received = emails.filter((email) => !isSentOrDraft(email, folders));
  const fromOthers = received.some((email) => !isOwn(email.fromAddress));
  const reported = received.filter((email) => !fromOthers || !isOwn(email.fromAddress) || failedAuthentication(email.authStatus));
  const kept = new Set(reported.map((email) => email.id));
  return new Set(emails.filter((email) => !kept.has(email.id)).map((email) => email.id));
}

/**
 * Whom a report is about: one sender per conversation. Not the user. Not a
 * colleague, unless the conversation is theirs alone and really is from them:
 * they answered the mail, or their address was forged on it. Of the others,
 * whoever wrote first: the rest answered, or were only copied.
 */
export function reportedSenders(emails: JudgedMail[], ownAddresses: ReadonlySet<string> | null): JudgedMail[] {
  const { isOwn, isColleague } = ownAndColleagues(ownAddresses ?? []);
  const bySender = new Map<string, JudgedMail>();
  for (const members of byConversation(emails.filter((email) => !!email.fromAddress && !isOwn(email.fromAddress)))) {
    const senders = new Set(members.map(addressOf));
    const [first] = members
      .filter((email) => !isColleague(email.fromAddress) || (senders.size === 1 && !failedAuthentication(email.authStatus)))
      .sort(compareConversationOrder);
    if (first) bySender.set(addressOf(first), first);
  }
  return [...bySender.values()];
}

/** Somebody the user wrote to, or chose to trust or follow. */
async function isKnownSender(storage: VerdictStorage, address: string): Promise<boolean> {
  const stats = await storage.getSenderStats(address);
  return (stats?.sentToCount ?? 0) > 0 || (stats?.repliedCount ?? 0) > 0 || stats?.isVip === true || await storage.isTrustedSender(address);
}

/**
 * The `senders` of one reported conversation that the report may be held
 * against. Not somebody the user knows when mail in their name failed its
 * authentication: it is a forgery of them, also beside their real mail, and
 * blocking the address sent their next real mail to Spam. When it cannot be
 * told whether the user knows them, nobody is blocked for a forgery either.
 */
async function withoutForgedNames<T extends JudgedMail>(storage: VerdictStorage, reported: JudgedMail[], senders: T[]): Promise<T[]> {
  const kept: T[] = [];
  for (const sender of senders) {
    const forged = reported.some((email) => addressOf(email) === addressOf(sender) && failedAuthentication(email.authStatus));
    try {
      if (!forged || !await isKnownSender(storage, addressOf(sender))) kept.push(sender);
    } catch (error) {
      logger.warn(`[SpamVerdict] whether the sender of ${sender.id} is known could not be read, so they are not blocked: ${failureCause(error)}`);
    }
  }
  return kept;
}

/** `reportedSenders`, without whoever a forgery only names. */
async function answerableSenders(storage: VerdictStorage, emails: JudgedMail[], ownAddresses: ReadonlySet<string> | null): Promise<JudgedMail[]> {
  const senders = new Map<string, JudgedMail>();
  for (const reported of byConversation(emails)) {
    for (const sender of await withoutForgedNames(storage, reported, reportedSenders(reported, ownAddresses))) senders.set(addressOf(sender), sender);
  }
  return [...senders.values()];
}

/**
 * Whom the report of one whole conversation is about: `starter`, whoever started
 * it, when no mail of theirs was reported (it was archived, moved or deleted
 * before somebody answered it), else the `sender` the reported mail names by
 * itself. Neither, when colleagues wrote it between them.
 */
async function senderOfConversation(
  storage: VerdictStorage, reported: JudgedMail[], folders: FolderRecord[], ownAddresses: ReadonlySet<string>,
): Promise<{ starter?: EmailRecord; sender?: JudgedMail }> {
  const [sender] = reportedSenders(reported, ownAddresses);
  const { threadId } = reported[0];
  if (!threadId) return { sender };
  const { isOwn, isColleague } = ownAndColleagues(ownAddresses);
  const paths = conversationFoldersOf(folders);
  const received = (row: ConversationRow) =>
    !!row.fromAddress && !isOwn(row.fromAddress) && !isSentCopy(row.tags, paths) && !isDraftRow(row.tags, paths);
  const taken = new Set(reported.map((email) => email.id));
  const rest = storage.getThreadLightRowsSync(threadId).filter((row) => !taken.has(row.id) && received(row));
  const [first] = [...reported.filter(received), ...rest].filter((row) => !isColleague(row.fromAddress)).sort(compareConversationOrder);
  if (first) {
    const [byThem] = reported.filter((email) => addressOf(email) === addressOf(first)).sort(compareConversationOrder);
    if (byThem) return { sender: byThem };
    const starter = await storage.getEmail(first.id);
    if (!starter) throw new Error('The first message is gone');
    return { starter };
  }
  const answersAnother = !!sender && rest.some((row) => addressOf(row) !== addressOf(sender));
  return answersAnother ? {} : { sender };
}

/** Said of a sender blocked for a mail that was not reported itself, so that "Not spam" can tell the block it made. */
const STARTER_REASON = 'Started a conversation the user marked as spam';

/**
 * Whom a report of whole conversations blocks. An answer in the Inbox to mail
 * that was archived is not from whoever started it: blocking its sender sent
 * the next mail of a person who only answered to Spam, while the spammer's went
 * on arriving. Of a conversation in `doubtful` nobody is blocked.
 */
async function sendersOfConversations(storage: VerdictStorage, emails: JudgedMail[], ownAddresses: ReadonlySet<string>): Promise<{ senders: ReportedSender[]; doubtful: JudgedMail[] }> {
  const senders = new Map<string, ReportedSender>();
  const doubtful: JudgedMail[] = [];
  let folders: FolderRecord[] | undefined;
  for (const reported of byConversation(emails)) {
    try {
      folders ??= await storage.getFolders();
      const { starter, sender } = await senderOfConversation(storage, reported, folders, ownAddresses);
      // A mail nobody reported says whom to block here, unless the user said it is not
      // spam or knows its sender: a scam can come as an answer to a friend's mail.
      if (starter && (starter.spamUserVerdict === 'ham' || await isKnownSender(storage, addressOf(starter)))) {
        doubtful.push(...await answerableSenders(storage, reported, ownAddresses));
      } else if (starter) {
        if (!senders.has(addressOf(starter))) senders.set(addressOf(starter), { ...starter, reason: STARTER_REASON });
      } else if (sender) {
        for (const answerable of await withoutForgedNames(storage, reported, [sender])) senders.set(addressOf(sender), answerable);
      }
    } catch (error) {
      logger.warn(`[SpamVerdict] the conversation of ${reported[0].id} could not be read, so nobody in it is blocked: ${failureCause(error)}`);
      doubtful.push(...await answerableSenders(storage, reported, ownAddresses));
    }
  }
  return { senders: [...senders.values()], doubtful };
}

/** Whoever the report of these messages blocked for a mail that is not among them: "Not spam" takes that back too, and no other block. */
async function startersReportedWith(deps: Pick<VerdictDeps, 'storage' | 'ownAddresses'>, emails: JudgedMail[]): Promise<JudgedMail[]> {
  const starters: JudgedMail[] = [];
  for (const reported of byConversation(emails.filter((email) => email.spamUserVerdict === 'spam'))) {
    try {
      const { starter } = await senderOfConversation(deps.storage, reported, await deps.storage.getFolders(), deps.ownAddresses());
      if (!starter) continue;
      const listed = (await deps.storage.getSpammers({ search: addressOf(starter) })).find((entry) => entry.email.toLowerCase() === addressOf(starter));
      if (listed?.reason === STARTER_REASON && listed.reportedCount === 1) starters.push(starter);
    } catch (error) {
      logger.warn(`[SpamVerdict] the conversation of ${reported[0].id} could not be read, so whoever started it stays as listed: ${failureCause(error)}`);
    }
  }
  return starters;
}

/**
 * Block a sender, which also ends the trust they had: a trusted sender's mail
 * passes the filter whatever the blocked list says. Trust goes first, so a
 * failure half-way never leaves someone "blocked" whose mail still comes
 * through. Refuses an address of the user's own.
 */
export async function blockSender(
  storage: Pick<VerdictStorage, 'addSpammer' | 'untrustSender'>,
  sender: { email: string; name?: string; reason?: string },
  ownAddresses: ReadonlySet<string>,
): Promise<void> {
  if (ownAndColleagues(ownAddresses).isOwn(bareSenderAddress(sender.email))) throw new UserFacingError(OWN_ADDRESS_NOT_BLOCKED_MESSAGE);
  await storage.untrustSender(sender.email);
  await storage.addSpammer(sender);
}

/**
 * What a verdict on these messages says about their senders: the blocked and
 * trusted lists, and the (opt-in) report to the reputation service, once per
 * sender. A list that cannot be written never undoes the verdict on the mail.
 *
 * `wholeConversations`: the user judged the conversations these messages are of,
 * not each message by itself. The Inbox Agent never does: its card names the
 * senders it touches, and one who only started a conversation is not among them.
 */
export async function settleSenders(
  deps: Pick<VerdictDeps, 'storage' | 'report' | 'ownAddresses'>,
  emails: JudgedMail[],
  verdict: SpamUserVerdict,
  ownAddresses: ReadonlySet<string> | null = verdict === 'spam' ? readOwn(deps) : null,
  { wholeConversations = false }: { wholeConversations?: boolean } = {},
): Promise<void> {
  const { storage } = deps;
  let senders: ReportedSender[];
  let doubtful: JudgedMail[] = [];
  if (verdict === 'ham') {
    const judged = wholeConversations ? [...emails, ...await startersReportedWith(deps, emails)] : emails;
    senders = [...new Map(judged.filter((email) => email.fromAddress).map((email) => [addressOf(email), email])).values()];
  } else if (wholeConversations && ownAddresses) {
    ({ senders, doubtful } = await sendersOfConversations(storage, emails, ownAddresses));
  } else {
    senders = await answerableSenders(storage, emails, ownAddresses);
  }
  const listed = async (emailId: string, write: () => Promise<void>) => {
    // The message id and the kind of failure, never the sender's address.
    try { await write(); } catch (e) { logger.warn(`[SpamVerdict] spammer list not updated for ${emailId} (${verdict}): ${failureCause(e)}`); }
  };
  for (const { id, fromAddress: email } of doubtful) await listed(id, () => storage.untrustSender(email!));
  for (const { id, fromAddress: email, fromName, reason = 'Marked as spam by user' } of senders) {
    if (verdict === 'ham') await listed(id, () => storage.removeSpammer(email!));
    else if (ownAddresses) await listed(id, () => blockSender(storage, { email: email!, name: fromName || undefined, reason }, ownAddresses));
    // Whether it is an own address cannot be told, so it is not blocked. Ending a trust harms nobody.
    else await listed(id, () => storage.untrustSender(email!));
  }

  if (verdict === 'spam' && !ownAddresses) return;
  // Mail without a sender address can still be told by the server it came from.
  const reported = [...senders, ...emails.filter((email) => !email.fromAddress)];
  const seen = new Set<string>();
  for (const email of reported) {
    const domain = senderDomainOf(email.fromAddress);
    const key = domain ?? email.originIp ?? '';
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deps.report?.({ domain, ip: email.originIp ?? null, verdict });
  }
}

/** Store the user's word on one message. Losing it never undoes the action itself. */
export async function storeVerdict(storage: Pick<VerdictStorage, 'setSpamUserVerdict'>, emailId: string, verdict: SpamUserVerdict | null): Promise<void> {
  try {
    await storage.setSpamUserVerdict(emailId, verdict);
  } catch (e) {
    logger.warn(`[SpamVerdict] could not store the verdict for ${emailId}:`, errorDiagnostic(e));
  }
}

/**
 * Record the user's verdict and act on it. The server move is stored first,
 * regardless of connection state (the queue persists and replays it), then the
 * mail is filed here, and only then is the server told: the UI does not wait for
 * it. The report is fire-and-forget.
 *
 * `senders: false`: the caller judges a whole conversation and settles its
 * senders together (settleSenders) once every message has its verdict.
 *
 * `wholeConversation`: the message is what the user sees of a conversation, and
 * that is what they judged. Without it a report is about this one message, and
 * its own sender is blocked. "Not spam" always takes back the whole report.
 */
export async function applyUserSpamVerdict(
  deps: VerdictDeps, emailId: string, verdict: SpamUserVerdict,
  { senders = true, wholeConversation = verdict === 'ham' }: { senders?: boolean; wholeConversation?: boolean } = {},
): Promise<VerdictOutcome> {
  const { storage } = deps;
  const email = await storage.getEmail(emailId);
  if (!email) return { success: false, error: 'Email not found', gone: true, moved: false };
  const folders = await storage.getFolders();
  const source = folders.find((f) => f.id === email.folderId) ?? null;

  let tags = email.tags || '||';
  let folderId = email.folderId;
  let moved = false;
  let destPath: string | null = null;

  if (verdict === 'spam') {
    if (isSentOrDraft(email, folders)) return { success: false, error: OWN_MAIL_NOT_SPAM_MESSAGE, moved: false };
    if (!findFolderByType(folders, 'spam')) return { success: false, error: NO_SPAM_FOLDER_MESSAGE, moved: false };
    tags = addTag(tags, 'spam');
    const result = computeFilterActionResult({ tags, folderId }, [{ type: 'moveToSpam' }], folders);
    tags = result.tags;
    folderId = result.folderId;
    moved = result.changed && result.folderId !== email.folderId;
    if (moved) destPath = folders.find((f) => f.id === folderId)?.path ?? null;
  } else {
    ({ tags, folderId, moved, destPath } = unfileFromSpam(email, folders));
  }

  // Moved here alone, the next sync would bring it back without a word.
  if (moved && !deps.queue && email.uid > 0) return { success: false, error: CHANGE_NOT_STORED_MESSAGE, moved: false };

  const file = async () => {
    if (tags !== (email.tags || '||') || folderId !== email.folderId) await storage.updateEmail(emailId, { tags, folderId });
  };
  const { queue } = deps;
  if (moved && queue && hasServerIdentity(email) && source) {
    // The source uid names the message until the move lands. One whose number is
    // not known here (0) is found by its Message-ID.
    const uid = email.uid > 0 ? email.uid : 0;
    await fileThenSend((hooks) => (verdict === 'spam'
      ? queue.moveToSpam(source.path, uid, emailId, hooks)
      : queue.move(source.path, uid, destPath ?? 'INBOX', emailId, hooks)), file);
  } else {
    await file();
  }
  await storeVerdict(storage, emailId, verdict);
  // Awaited, so a follow-up folder reload reads fresh counts; a recount hiccup
  // never fails the action itself.
  try { await storage.recalculateFolderCounts(); } catch { /* ignore */ }

  if (senders) await settleSenders(deps, [email], verdict, undefined, { wholeConversations: wholeConversation });

  return { success: true, email, moved, tags };
}

/** What a report of several messages leaves alone, and the addresses it was decided with. */
export function planReport(
  deps: Pick<VerdictDeps, 'ownAddresses'>, emails: EmailRecord[], folders: FolderRecord[],
): { ownAddresses: ReadonlySet<string> | null; ownIds: Set<string> } {
  const ownAddresses = readOwn(deps);
  return { ownAddresses, ownIds: ownMailAmong(emails, folders, ownAddresses) };
}

/** What a verdict's Undo restores for one message (see revertUserSpamVerdict). */
export interface VerdictRevert {
  emailId: string;
  /** The message's tags and folder before the verdict. */
  tags: string;
  folderId: string;
  /** Its stored verdict before. */
  verdict: SpamUserVerdict | null;
  /** The snooze it had before (Unix seconds): the move to Spam ended it. */
  snoozeUntil?: number | null;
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
  const file = async () => {
    if (tags !== current || moved) await storage.updateEmail(row.emailId, { ...withSnoozeBack(row, tags), folderId });
  };
  const { queue } = deps;
  if (moved && queue && source) await fileThenSend((hooks) => queue.move(source.path, email.uid, dest.path, row.emailId, hooks), file);
  else await file();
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
      logger.warn(`[SpamVerdict] sender lists not restored: ${failureCause(e)}`);
    }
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
