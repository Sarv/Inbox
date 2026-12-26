/**
 * What the user is writing right now, kept on this computer so that quitting,
 * an update, a crash or a closed window does not lose it. The window writes an
 * entry per open composer while the user types; an entry goes only when the
 * message is safe elsewhere (stored for sending, saved as a draft) or the user
 * threw it away. What is left at the next start is offered back
 * (UnsentDraftRestore).
 *
 * It lives in the encrypted core DB. A message that will be sent encrypted is
 * sealed by the OS key store as well, or not kept at all: its plaintext draft is
 * exactly what the user turned off. Nothing of an entry ever reaches a log.
 *
 * Attachments are named, never stored: their bytes belong to the saved draft.
 */
import { createLogger, errorClassName, stringifyBounded, UserFacingError, type SendFollowUpRequest } from '@sarvinbox/core';

import type { UnsentMessage, UnsentMessageSummary } from '../../src/types/unsent-message';

import { readBlob, writeBlob } from './core-db';
import { validateDraftCalendarAvailability } from './draft-calendar-metadata';
import { noteFirstUnseal, openJson, sealString, type EnvelopeErrors } from './safe-storage-envelope';

const logger = createLogger('compose-journal');

const KEY = 'compose-journal';
/** Where a journal that is not readable as one is put aside, never thrown away. */
const UNREADABLE_KEY = 'compose-journal-unreadable';

/** The most one entry may hold, in characters. The window leaves pasted pictures out well before it. */
const MAX_ENTRY_CHARS = 4_000_000;

// The window adds what to do about it (`tellNotKept`).
export const JOURNAL_TOO_LARGE_MESSAGE = 'This message is too long to be kept while you write.';
export const JOURNAL_ENTRY_GONE_MESSAGE = 'This message is no longer waiting here.';
export const JOURNAL_LOCKED_MESSAGE = 'This encrypted message could not be opened. Unlock your system keychain, then try again.';

const MODES: readonly UnsentMessage['mode'][] = ['new', 'reply', 'replyAll', 'forward'];

type StoredEntry = Pick<UnsentMessage, 'composeId' | 'rev' | 'mode' | 'accountId'> & { savedAt: number }
  & ({ message: UnsentMessage } | { sealed: string });

const ENVELOPE_ERRORS: EnvelopeErrors = { locked: JOURNAL_LOCKED_MESSAGE, unknownFormat: 'Unknown journal entry format' };

/** Read once; null until then, so a store that could not be read is asked again and never written over. */
let entries: Map<string, StoredEntry> | null = null;

function readEntries(): Map<string, StoredEntry> {
  if (entries) return entries;
  const raw = readBlob(KEY);
  let list: StoredEntry[] = [];
  if (raw) {
    try {
      list = (JSON.parse(raw.toString('utf8')) as { entries: StoredEntry[] }).entries;
      if (!Array.isArray(list)) throw new TypeError('not a list');
    } catch (error) {
      // Its class only: a parse error quotes the text it choked on.
      logger.error(`The journal of unsent messages is not readable (${errorClassName(error)}); kept aside`);
      writeBlob(UNREADABLE_KEY, raw);
      list = [];
    }
  }
  entries = new Map(list.map((entry) => [entry.composeId, entry]));
  return entries;
}

/** Store first, then believe it: a failed write leaves what was known before. */
function write(next: Map<string, StoredEntry>): void {
  const json = stringifyBounded({ entries: [...next.values()] });
  if (json === null) throw new UserFacingError(JOURNAL_TOO_LARGE_MESSAGE);
  writeBlob(KEY, Buffer.from(json, 'utf8'));
  entries = next;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const optionalText = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

/** Exactly the known fields, each of its own kind: nothing else the window sends is stored. */
function unsentMessage(value: unknown): UnsentMessage {
  const raw = (value ?? {}) as Record<string, unknown>;
  const composeId = optionalText(raw.composeId);
  const mode = MODES.find((known) => known === raw.mode);
  if (!composeId || composeId.length > 100 || !mode || !Number.isSafeInteger(raw.rev)) throw new TypeError('Not an unsent message');
  const followUp = raw.followUp as SendFollowUpRequest | undefined;
  return {
    composeId, mode, rev: raw.rev as number,
    to: text(raw.to), cc: text(raw.cc), bcc: text(raw.bcc), subject: text(raw.subject), htmlBody: text(raw.htmlBody),
    attachments: (Array.isArray(raw.attachments) ? raw.attachments : [])
      .map((file: { filename?: unknown; size?: unknown } | null) => ({ filename: text(file?.filename), size: Number(file?.size) || 0 })),
    inline: raw.inline === true || undefined,
    picturesLeftOut: raw.picturesLeftOut === true || undefined,
    accountId: optionalText(raw.accountId), from: optionalText(raw.from),
    sourceEmailId: optionalText(raw.sourceEmailId), threadId: optionalText(raw.threadId), draftMessageId: optionalText(raw.draftMessageId),
    encrypt: raw.encrypt === true || undefined,
    sign: typeof raw.sign === 'boolean' ? raw.sign : undefined,
    readReceipt: raw.readReceipt === true || undefined,
    followUp: Number.isFinite(followUp?.afterSeconds) ? { afterSeconds: followUp!.afterSeconds } : Number.isFinite(followUp?.at) ? { at: followUp!.at } : undefined,
    calendarAvailability: raw.calendarAvailability === undefined ? undefined : validateDraftCalendarAvailability(raw.calendarAvailability),
  };
}

/**
 * Keep the newest state of a message. Throws when it was not kept — the window
 * then says so, and asks before it closes. An encrypted message that cannot be
 * sealed also takes its older, unencrypted entry with it.
 */
export function keepUnsentMessage(value: unknown): void {
  const message = unsentMessage(value);
  const json = stringifyBounded(message, MAX_ENTRY_CHARS);
  if (json === null) throw new UserFacingError(JOURNAL_TOO_LARGE_MESSAGE);
  const { composeId, rev, mode, accountId } = message;
  const next = new Map(readEntries());
  const about = { composeId, rev, mode, accountId, savedAt: Date.now() };
  if (message.encrypt) {
    let sealed: string;
    try {
      sealed = sealString(json).toString('base64');
    } catch (error) {
      if (next.delete(composeId)) write(next);
      throw error;
    }
    next.set(composeId, { ...about, sealed });
  } else {
    next.set(composeId, { ...about, message });
  }
  write(next);
}

/**
 * The message is safe elsewhere, or thrown away. `savedRev`: only what a draft
 * save covered; what was typed while it ran stays.
 */
export function forgetUnsentMessage(composeId: string, savedRev?: number): void {
  const known = readEntries();
  const entry = known.get(composeId);
  if (!entry || (savedRev !== undefined && entry.rev > savedRev)) return;
  const next = new Map(known);
  next.delete(composeId);
  write(next);
}

/** The account is removed from this computer, and what was being written from it goes too. */
export function forgetUnsentMessagesOf(accountId: string): void {
  const known = readEntries();
  const next = new Map([...known].filter(([, entry]) => entry.accountId !== accountId));
  if (next.size < known.size) write(next);
}

/** What is still unsent, newest first. Throws when the journal cannot be read: that is not "nothing". */
export function listUnsentMessages(): UnsentMessageSummary[] {
  return [...readEntries().values()]
    .sort((a, b) => b.savedAt - a.savedAt)
    .map((entry) => ({
      composeId: entry.composeId, mode: entry.mode, accountId: entry.accountId, savedAt: entry.savedAt,
      ...('message' in entry ? { encrypted: false, subject: entry.message.subject, to: entry.message.to } : { encrypted: true }),
    }));
}

/** One unsent message, whole. It stays in the journal: opening it is not saving it. */
export function openUnsentMessage(composeId: string): UnsentMessage {
  const entry = readEntries().get(composeId);
  if (!entry) throw new UserFacingError(JOURNAL_ENTRY_GONE_MESSAGE);
  if ('message' in entry) return entry.message;
  const sealed = Buffer.from(entry.sealed, 'base64');
  let message: UnsentMessage;
  try {
    message = openJson<UnsentMessage>(sealed, ENVELOPE_ERRORS);
  } catch (error) {
    logger.warn(`An encrypted unsent message could not be opened (${errorClassName(error)})`);
    throw new UserFacingError(JOURNAL_LOCKED_MESSAGE);
  }
  noteFirstUnseal(logger, 'journal of unsent encrypted messages', sealed);
  return message;
}
