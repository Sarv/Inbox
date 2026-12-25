/**
 * The mail a contact's signature is read from, out of every mailbox given: the
 * contact list belongs to all accounts, but a person may only ever have written
 * to one of them.
 */
import { createLogger, errorDiagnostic } from '@sarvinbox/core';

import type { SignedMailRow } from './contact-signature';
import { storedAiVerdicts, type StoredMailSource } from './filter-ai-skip';

const logger = createLogger('contact-inbound-mail');

/** A raw `emails` row, as the repository returns it. */
export interface InboundMailRow extends SignedMailRow { id: string; date?: number | null }

export interface InboundMailSource extends StoredMailSource {
  getRecentInboundEmailsForContact(address: string, limit: number, bodyReadyOnly: boolean): Promise<unknown[]>;
  getSenderEngagement(address: string): Promise<{ received: number }>;
}

/**
 * Why there is nothing to read: the address is the user's own; mail is here but
 * its text is not yet; the user's filters keep all of it from the AI; mail is
 * here but failed the sender check, so it may be somebody else's; or there is no
 * mail from this address at all.
 */
export type NoInboundMail = 'own_address' | 'awaiting_body' | 'kept_from_ai' | 'unverified_mail' | 'no_inbound_mail';

/**
 * The newest readable emails from `address`, newest first over all `sources`.
 * One mailbox that cannot be read costs only its own mail; when nothing is left
 * because of it, this THROWS: "not read" is not "nothing there".
 *
 * `background`: nobody asked for this review, so the mail the user's filters keep
 * from the AI ("Skip AI checks") is left out. A mailbox whose filters cannot be
 * read counts as one that cannot be read.
 */
export async function recentInboundMail(
  sources: readonly InboundMailSource[], address: string, limit: number, ownAddresses: ReadonlySet<string>, background = false,
): Promise<{ rows: InboundMailRow[]; none?: NoInboundMail }> {
  // The user's own words are no signature of anybody else's, and no business of an AI provider.
  if (ownAddresses.has(address.trim().toLowerCase())) return { rows: [], none: 'own_address' };
  const failures: unknown[] = [];
  /** One question to every mailbox; those that fail are left out and remembered. */
  const ask = async <T>(question: (source: InboundMailSource) => Promise<T>): Promise<T[]> => {
    const answers = await Promise.allSettled(sources.map(async (source) => question(source)));
    return answers.flatMap((answer) => {
      if (answer.status === 'fulfilled') return [answer.value];
      failures.push(answer.reason);
      return [];
    });
  };
  let keptFromAi = 0;
  const newest = async (count: number, bodyReadyOnly: boolean) => (await ask(async (source) => {
    const found = await source.getRecentInboundEmailsForContact(address, count, bodyReadyOnly) as InboundMailRow[];
    if (!background || !bodyReadyOnly) return found;
    const verdictOf = await storedAiVerdicts(source);
    const allowed = found.filter((row) => verdictOf(row.id) === 'run');
    keptFromAi += found.length - allowed.length;
    return allowed;
  })).flat();

  const rows = await newest(limit, true);
  if (rows.length > 0) {
    if (failures.length > 0) logger.warn('Reviewing a contact without the mail of a mailbox that could not be read', { mailboxes: failures.length, failure: errorDiagnostic(failures[0]) });
    return { rows: rows.sort((a, b) => (b.date ?? 0) - (a.date ?? 0)).slice(0, limit) };
  }
  if (keptFromAi > 0 && failures.length === 0) return { rows, none: 'kept_from_ai' };
  const withoutText = await newest(1, false);
  const received = withoutText.length > 0 ? [] : await ask((source) => source.getSenderEngagement(address));
  if (failures.length > 0) throw failures[0];
  if (withoutText.length > 0) return { rows, none: 'awaiting_body' };
  return { rows, none: received.some((sender) => sender.received > 0) ? 'unverified_mail' : 'no_inbound_mail' };
}
