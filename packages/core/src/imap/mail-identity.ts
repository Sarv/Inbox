// Is this the mail we have, or another one with the same Message-ID?
//
// Every look-up runs on the Message-ID, and `emails.message_id` is unique. But
// the sender chooses it: some programs give every mail the same one, and anybody
// can copy one. Two mails under one id used to share one row: the second was
// never shown, and an action on the first could reach the second on the server.
// So a mail whose Message-ID belongs to another one is stored under an id made
// from the mail itself, as mail without a Message-ID always was.

import type { IMAPMessage } from '../types/imap';
import type { EmailRecord } from '../types/models';
import type { IEmailStorage } from '../types/storage';
import { mapGmailLabels } from '../utils/gmail-labels';
import { sharedMessageId, synthesizedMessageId } from '../utils/id';
import { messageIdKey } from '../utils/message-id';
import { hasTag } from '../utils/tags';

import { headerText, mapEnvelopeFields, messageIdentity } from './envelope-mapper';

/** The id made from the mail itself. One that came with a Message-ID keeps that inside it. */
export function ownMailId(message: IMAPMessage): string {
  const { messageId } = message.envelope;
  return messageId && !message.messageIdSynthesized
    ? sharedMessageId(messageIdentity(message), messageId)
    : synthesizedMessageId(messageIdentity(message));
}

/** Whether `message` carries the id a row is stored under: its Message-ID, or the one made from the mail itself. */
export function isStoredAs(message: IMAPMessage, messageId: string): boolean {
  const key = messageIdKey(message.envelope.messageId);
  return (key !== '' && key === messageIdKey(messageId)) || messageId === ownMailId(message);
}

/** What tells a stored mail from another one. */
export type StoredMail = Pick<EmailRecord, 'subject' | 'fromAddress' | 'replyTo' | 'ccAddress' | 'date' | 'tags'>
  & { folderId?: string | null; uid?: number | null };

/** Where the message was read. */
export interface ReadIn {
  folderId?: string;
  path?: string;
  /** This account's Sent folder. */
  sentPath?: string;
}

/** How far two clocks may be apart (seconds): two messages of one folder are two on the server in any case. */
const SLACK_IN_ONE_FOLDER = 60;
const SLACK_BETWEEN_FOLDERS = 3600;

const secondsOf = (date: Date | null | undefined): number | null => {
  const ms = date?.getTime?.();
  return typeof ms === 'number' && Number.isFinite(ms) ? ms / 1000 : null;
};

/** Whether the stored mail has this message's time, to the second: that of its arrival, or its Date after a repair of its header. */
const hasDateOf = (stored: Pick<StoredMail, 'date'>, message: IMAPMessage): boolean =>
  [message.date, message.envelope.date].some((date) => Math.floor(secondsOf(date) ?? NaN) === stored.date);

const isDraft = (message: IMAPMessage, stored: Pick<StoredMail, 'tags'>): boolean =>
  !!message.flags?.includes('\\Draft') || hasTag(stored.tags || '||', 'draft');

const listed = (addresses: string | null | undefined, address: string): boolean =>
  (addresses ?? '').toLowerCase().split(',').some((one) => one.trim() === address);

/** Letters and digits only: older versions and other servers differ in the rest. */
const subjectKey = (subject: string | null | undefined): string => (subject ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Whether the stored mail and the message are both in the user's Sent folder. */
function isSentCopy(message: IMAPMessage, stored: Pick<StoredMail, 'tags'>, here: ReadIn): boolean {
  return !!here.sentPath && hasTag(stored.tags || '||', here.sentPath)
    && (here.path === here.sentPath || mapGmailLabels(message.labels ?? []).roles.includes('sent'));
}

/**
 * One subject may stand inside the other: lists and mail gateways add a mark. A
 * stored one that was damaged or never decoded says nothing.
 */
function subjectsAgree(message: IMAPMessage, stored: string | null | undefined): boolean {
  if (!stored || stored.includes('\uFFFD') || stored.includes('=?')) return true;
  const known = subjectKey(stored);
  const { subject: shown, serverSubject = shown } = message.envelope;
  return [shown, serverSubject].some((subject) => {
    const read = subjectKey(headerText(subject || ''));
    return known.includes(read) || read.includes(known);
  });
}

/**
 * Whether `message`, which carries the Message-ID of `stored`, is another mail.
 * Said only on proof, because one mail in two folders has to stay one row: its
 * own From, its own subject, or a Date later than the arrival of the stored one.
 * When the server received a copy proves nothing by itself: moving, sending and
 * importing mail all set that anew.
 */
export function isAnotherMail(message: IMAPMessage, stored: StoredMail, here: ReadIn = {}): boolean {
  const uid = stored.uid ?? 0;
  const inOneFolder = !!here.folderId && stored.folderId === here.folderId && uid > 0;
  if (inOneFolder && uid === message.uid) return false;
  // A draft keeps its Message-ID through every change, and as sent mail.
  if (isDraft(message, stored)) return false;

  if (!subjectsAgree(message, stored.subject)) return true;
  const read = mapEnvelopeFields(message.envelope);
  const from = (read.fromAddress ?? '').toLowerCase();
  const storedFrom = (stored.fromAddress ?? '').toLowerCase();
  if (from && storedFrom && from !== storedFrom) {
    // Both are the user's own copy in Sent: some servers file it with the
    // account's address in place of the one it was sent from.
    if (isSentCopy(message, stored, here)) return false;
    // A list that writes itself into From names the writer beside it. The
    // user's own mail coming back that way is no new mail.
    const isOwnFromList = !!here.sentPath && (hasTag(stored.tags || '||', here.sentPath)
      ? listed(read.replyTo, storedFrom) || listed(read.ccAddress, storedFrom)
      : listed(stored.replyTo, from) || listed(stored.ccAddress, from));
    return !isOwnFromList;
  }

  const arrived = secondsOf(message.date);
  if (arrived === null || !stored.date) return false;
  // Older than the one we have, and in the folder before it.
  if (inOneFolder && message.uid < uid && arrived < stored.date - SLACK_BETWEEN_FOLDERS) return true;
  const written = secondsOf(message.envelope.date);
  // Written after the stored one had arrived; a clock that is ahead of the server's is no witness.
  return written !== null && arrived >= written - SLACK_IN_ONE_FOLDER
    && stored.date < written - (inOneFolder ? SLACK_IN_ONE_FOLDER : SLACK_BETWEEN_FOLDERS);
}

/** The same question about two messages read together, whose Date headers are both known. */
function isAnotherThanMate(message: IMAPMessage, mate: IMAPMessage, here: ReadIn): boolean {
  if (message.uid === mate.uid) return false;
  const written = secondsOf(message.envelope.date);
  const mateWritten = secondsOf(mate.envelope.date);
  const areDrafts = [message, mate].some((one) => one.flags?.includes('\\Draft'));
  if (!areDrafts && written !== null && mateWritten !== null && written !== mateWritten) return true;
  const read = mapEnvelopeFields(mate.envelope);
  const inSent = !!here.sentPath && here.path === here.sentPath;
  const tags = areDrafts ? '|draft|' : inSent ? `|${here.sentPath}|` : '||';
  return isAnotherMail(message, { ...read, date: secondsOf(mate.date) ?? 0, tags }, { path: here.path, sentPath: here.sentPath });
}

/**
 * Of messages that came with one Message-ID, the ones `stored` can be: one,
 * none, or several that nothing tells apart (then nobody may act on one of
 * them). Of two copies of it, the newer.
 */
export function thoseThatCanBe(messages: IMAPMessage[], stored: StoredMail & { messageId: string }, here: ReadIn): IMAPMessage[] {
  const named = messages.filter((message) => ownMailId(message) === stored.messageId);
  // Its number is what is being looked for: it says nothing here.
  const own = named.length > 0 ? named : messages.filter((message) => !isAnotherMail(message, { ...stored, uid: null }, here));
  const sameSecond = own.filter((message) => hasDateOf(stored, message));
  const likely = sameSecond.length > 0 ? sameSecond : own;
  return likely.every((message) => !isAnotherThanMate(message, likely[0], here)) ? likely.slice(-1) : likely;
}

/** A message, as this computer knows it. */
export interface MatchedMail {
  /** The Message-ID its row has, or is to get. */
  id: string;
  row: EmailRecord | null;
  /** A second copy of a message matched before it, or of one that is in this folder already. */
  isRepeat: boolean;
}

/**
 * Finds the stored rows of messages read from one folder. `read` a few messages
 * at a time, then `match` each once, in order: of several mails with one
 * Message-ID the first keeps it.
 *
 * `ask` answers what this folder holds on the server under a UID now. Two
 * numbers that are both there are two messages, however alike they look: without
 * it, two of a program's mails that came within a minute are taken for one that
 * got a new number.
 */
export function createMailMatcher(here: ReadIn, ask?: (uids: number[]) => Promise<IMAPMessage[]>): {
  read(messages: IMAPMessage[], storage: Pick<IEmailStorage, 'getEmailsByMessageIds'>): Promise<void>;
  match(message: IMAPMessage): MatchedMail;
} {
  const matched = new Map<string, IMAPMessage>();
  let rows = new Map<string, EmailRecord>();
  let under = new Map<number, IMAPMessage>();

  /** The number of the row in this folder, when it is not the message's: is the row's mail still there, beside it? */
  const otherNumber = (message: IMAPMessage, row: EmailRecord | undefined): number | null =>
    (row && row.folderId === here.folderId && row.uid > 0 && row.uid !== message.uid && !isDraft(message, row) ? row.uid : null);

  const besideIt = (message: IMAPMessage, row: EmailRecord): IMAPMessage | null => {
    const there = under.get(otherNumber(message, row) ?? 0);
    if (!there || !isStoredAs(there, row.messageId) || isAnotherMail(there, { ...row, uid: null }, here)) return null;
    // An older version gave the row of one mail the number of the next one. Its date says whose row it is.
    return hasDateOf(row, message) && !hasDateOf(row, there) ? null : there;
  };

  const take = (id: string, message: IMAPMessage): MatchedMail => {
    const isRepeat = matched.has(id);
    if (!isRepeat) matched.set(id, message);
    return { id, row: rows.get(id) ?? null, isRepeat };
  };

  return {
    async read(messages, storage) {
      const ids = new Set(messages.flatMap((message) => [message.envelope.messageId, ownMailId(message)]).filter(Boolean));
      rows = new Map((await storage.getEmailsByMessageIds([...ids])).map((row) => [row.messageId, row]));
      under = new Map(messages.map((message) => [message.uid, message]));
      if (!ask) return;
      const wanted = new Set(messages.map((message) => otherNumber(message, rows.get(message.envelope.messageId)) ?? 0));
      const unknown = [...wanted].filter((uid) => uid > 0 && !under.has(uid));
      if (unknown.length > 0) for (const message of await ask(unknown)) under.set(message.uid, message);
    },
    match(message) {
      const own = ownMailId(message);
      const { messageId } = message.envelope;
      if (!messageId || message.messageIdSynthesized || rows.has(own) || matched.has(own)) return take(own, message);
      const mate = matched.get(messageId);
      if (mate) return take(isAnotherThanMate(message, mate, here) ? own : messageId, message);
      const row = rows.get(messageId);
      if (!row) return take(messageId, message);
      if (isAnotherMail(message, row, here)) return take(own, message);
      const there = besideIt(message, row);
      if (!there) return take(messageId, message);
      // A second copy of it: the row keeps the number of the one it has.
      return isAnotherThanMate(message, there, here) ? take(own, message) : { id: messageId, row, isRepeat: true };
    },
  };
}
