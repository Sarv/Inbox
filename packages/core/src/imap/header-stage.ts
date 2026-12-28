/**
 * The header stage: everything a message's own headers can decide, in ONE place.
 *
 * Three columns come out of it — `auth_status`, `spam_score`/`spam_reasons`,
 * and `origin_ip` — and two callers produce them: `convertMessage` when mail
 * arrives, and the header backfill when it sweeps mail that predates the
 * columns. Those two must agree. A score that depends on which code path
 * happened to write it is not a score; it means the Spam filter view lists a
 * message today that an identical message tomorrow would not appear in, and
 * nobody could tell which run was right.
 *
 * So the derivation lives here, as one pure function over an `IMAPMessage`,
 * and both callers get their answer from it. The inputs it reads are exactly
 * the ones a headers-only FETCH returns — envelope, `rawHeaders`, INTERNALDATE
 * — which is what makes the backfill possible at all: the same round-trip that
 * re-reads an authentication verdict already carries everything the scorer
 * needs.
 */
import {
  assessSpamSignals,
  domainOfAddress,
  extractAuthHeaderBlock,
  extractOriginIp,
  headerLookupFromText,
  headerValueFromText,
  headerValuesFromText,
  parseAuthenticationHeaders,
  type AuthStatus,
  type SpamAssessment,
} from '@sarv-in/mailguard';

import type { IMAPMessage } from '../types/imap';
import { bulkHeaderSignals } from '../utils/bulk-mail';
import { isBounceAddress } from '../utils/role-address';

import { mapEnvelopeFields } from './envelope-mapper';
import { receivingAuthserv, writesTopmostAuthResults } from './receiving-authserv';
import type { ReputationSubject } from './reputation-stage';

/** A Date as unix seconds, or null when absent or unparseable (an invalid Date has a NaN time). */
function toUnixSeconds(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

export interface HeaderStageOptions {
  /** The user has reported this sender (a `spammers` row). */
  knownSpammer?: boolean;
  /** The user's own outgoing mail (Sent / Drafts) — never spam-scored. */
  ownMail?: boolean;
}

/** The two `List-Unsubscribe*` headers, verbatim — see utils/unsubscribe. */
export interface UnsubscribeHeaders {
  listUnsubscribe: string | null;
  listUnsubscribePost: string | null;
}

/**
 * Lift the unsubscribe headers out of a fetched message's header block.
 *
 * Verbatim, unparsed and unvalidated: which entry of `List-Unsubscribe` is
 * useful depends on what the reader asks for later, and a parser improved next
 * month should improve every message already stored rather than only the ones
 * synced after it. The parsing lives in utils/unsubscribe and runs at read time.
 *
 * Unfolding is `headerValueFromText`'s job — these headers are long enough that
 * real senders wrap them, and a value cut at the fold is a URL that 404s.
 */
export function unsubscribeHeaders(rawHeaders: string | null | undefined): UnsubscribeHeaders {
  if (!rawHeaders) return { listUnsubscribe: null, listUnsubscribePost: null };
  return {
    listUnsubscribe: headerValueFromText(rawHeaders, 'list-unsubscribe'),
    listUnsubscribePost: headerValueFromText(rawHeaders, 'list-unsubscribe-post'),
  };
}

/** The address of {@link HeaderStageResult.originIp}. */
function originIpOf(message: IMAPMessage): string | null {
  return extractOriginIp({
    authHeaders: message.authHeaders,
    received: message.rawHeaders ? headerValuesFromText(message.rawHeaders, 'received') : null,
    // The same server `auth` believes, so the address the blocklists judge
    // and the verdict the shield shows come from one header.
    authserv: message.authserv,
  });
}

/**
 * What the blocklists are asked about a message: the machine that delivered it
 * and the REGISTRABLE domains its sender names, which is what a domain blocklist
 * lists: `mail.sarv.com` is not an entry, `sarv.com` is. Reply-To too — a clean
 * From with a notorious Reply-To is where the answers go.
 */
export function reputationSubjectOf(message: IMAPMessage): ReputationSubject {
  const { fromAddress, replyTo } = mapEnvelopeFields(message.envelope);
  return {
    ip: originIpOf(message),
    domains: [
      ...new Set(
        [fromAddress, ...(replyTo ?? '').split(',')]
          .map((address) => domainOfAddress(address))
          .filter((domain): domain is string => !!domain),
      ),
    ],
  };
}

export interface HeaderStageResult {
  /**
   * SPF / DKIM / DMARC as the receiving server recorded it; null when the
   * message carried no authentication header at all. Only the headers worth
   * believing count (the receiving server's, by `message.authserv` when known,
   * else the topmost) — see `parseAuthenticationHeaders`.
   */
  auth: AuthStatus | null;
  /** Null for own mail — "not judged", which the shield renders differently from "judged clean". */
  spam: SpamAssessment | null;
  /**
   * The address that handed the message to the recipient's mail system, and
   * the one every blocklist is asked about. Read from the same trusted
   * `Authentication-Results` as `auth`, else from the Received trace. Never
   * from a `Received-SPF` or ARC header, which a sender can type in to name a
   * clean address of their choosing (see mailguard's `extractOriginIp`).
   */
  originIp: string | null;
  /** How to leave the list, verbatim; both null when the sender offered none. */
  unsubscribe: UnsubscribeHeaders;
  /** Sent by a program (see {@link automaticReplyOf}); null when nobody can say. */
  automaticReply: boolean | null;
}

/** What {@link automaticReplyOf} reads beside the bulk headers. Every header fetch asks for these too, or they never say anything. */
export const AUTOMATIC_MAIL_HEADER_NAMES = ['x-auto-response-suppress', 'return-path'] as const;

/**
 * Whether a program, not a person, sent this message: a vacation notice, a
 * delivery failure, a notification. RFC 3834's `Auto-Submitted` says so for
 * anything but the value `no`; bounces often omit it, but only the mail system
 * writes from mailer-daemon or postmaster, and a bounce has an empty return path.
 * Vacation programs older than that rule mark their notices `Precedence:
 * auto_reply` instead.
 *
 * Null when nobody can say: without a header block to read, because "not asked" is
 * not "a person wrote it", and for mail that wants no automatic answer
 * (`X-Auto-Response-Suppress`). A help desk sets that on what its people write
 * too, so the mail is not a program's; but nothing may answer it by itself.
 */
function automaticReplyOf(message: IMAPMessage, fromAddress: string | null | undefined): boolean | null {
  if (isBounceAddress(fromAddress)) return true;
  if (!message.rawHeaders) return null;
  const headers = headerLookupFromText(message.rawHeaders);
  const value = (name: string) => (headers(name) ?? '').trim().toLowerCase();
  if (bulkHeaderSignals(headers).autoSubmitted || ['auto_reply', 'auto-reply'].includes(value('precedence'))) return true;
  if (value('return-path') === '<>') return true;
  return ['', 'none'].includes(value('x-auto-response-suppress')) ? false : null;
}

/**
 * Derive the header-stage verdicts for one fetched message.
 *
 * `auth` is parsed once and handed to the scorer rather than re-parsed, so the
 * spam score keys on the very same DMARC verdict the shield displays. Anything
 * else would let the two disagree on screen about a single message — which is
 * also why the header backfill stores THIS `auth` rather than parsing again.
 */
export function headerStage(message: IMAPMessage, opts?: HeaderStageOptions): HeaderStageResult {
  const auth = message.authHeaders
    ? parseAuthenticationHeaders(message.authHeaders, { authserv: message.authserv })
    : null;
  const headers = message.rawHeaders ? headerLookupFromText(message.rawHeaders) : null;
  const envelopeFields = mapEnvelopeFields(message.envelope);

  const spam = opts?.ownMail
    ? null
    : assessSpamSignals({
        fromAddress: envelopeFields.fromAddress,
        fromName: envelopeFields.fromName,
        // One address: the rules compare its domain with the sender's.
        replyTo: message.envelope.replyTo?.[0]?.address || null,
        toAddress: envelopeFields.toAddress,
        ccAddress: envelopeFields.ccAddress,
        subject: envelopeFields.subject,
        // The id AS RECEIVED: a synthesised stand-in would hide the missing header.
        messageId: message.messageIdSynthesized ? '' : message.envelope.messageId,
        inReplyTo: message.envelope.inReplyTo,
        references: message.envelope.references.length > 0 ? message.envelope.references.join(' ') : null,
        date: toUnixSeconds(message.envelope.date),
        internalDate: toUnixSeconds(message.date),
        auth,
        headers,
        knownSpammer: opts?.knownSpammer === true,
      });

  return {
    auth,
    spam,
    originIp: originIpOf(message),
    unsubscribe: unsubscribeHeaders(message.rawHeaders),
    automaticReply: automaticReplyOf(message, envelopeFields.fromAddress),
  };
}

/** An Autocrypt header seen on incoming mail, for the keyring to weigh. */
export interface AutocryptSighting {
  /** The message's From address — the only address the header may speak for. */
  fromAddress: string;
  /** The raw header value, unparsed. */
  header: string;
  /** UTC ISO-8601: when the message was sent, never later than it arrived. */
  sentAt: string;
  /**
   * The From domain vouched for the message (DMARC passed), and the account's
   * own mail server is known to have written that down
   * ({@link senderDomainVouched}). SPF or DKIM alone may have passed for any
   * other domain, so they vouch for nothing here.
   */
  vouched: boolean;
}

/** Receives sightings. Fire-and-forget: ingest never waits on the keyring. */
export type AutocryptSink = (sighting: AutocryptSighting) => void;

/** A header block as `[name, value]` in its order, names lowercased and folded lines joined, down to the first blank line. */
function headerFields(block: string): Array<[name: string, value: string]> {
  const fields: Array<[string, string]> = [];
  for (const line of block.split(/\r?\n/)) {
    if (line === '') break;
    const last = fields[fields.length - 1];
    if (/^[ \t]/.test(line)) {
      if (last) last[1] += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(':');
    fields.push([line.slice(0, Math.max(colon, 0)).trim().toLowerCase(), line.slice(colon + 1).trim()]);
  }
  return fields;
}

/** A `Received` line about a hand-over inside the receiving system: into the mailbox store, or between its own servers. */
const isInternalHandover = (received: string): boolean =>
  /\bwith\s+(?:lmtps?a?|https?)\b/i.test(received) && !/\bwith\s+\w*smtp/i.test(received);

/**
 * The topmost `Authentication-Results`, when its place shows that the receiving
 * side wrote it; else null.
 *
 * Every server a message passes puts its lines ABOVE what came in. So whatever
 * stands above the line about the delivery from outside was written after it,
 * by the receiving side, and whatever stands below may have been typed by the
 * sender. That line is the first `Received` that is not about an internal
 * hand-over. A block with no such line, or with From above the result (the
 * server listed the fields in another order), proves nothing.
 */
function resultsAboveDelivery(rawHeaders: string): string | null {
  let results: string | null = null;
  for (const [name, value] of headerFields(rawHeaders)) {
    if (name === 'from') return null;
    if (name === 'authentication-results') results ??= value;
    else if (name === 'received' && !isInternalHandover(value)) return results;
  }
  return null;
}

/**
 * Whether the sender's domain vouched for the message (DMARC passed) AND the
 * account's own server said so. `Authentication-Results` is plain text, and a
 * server that writes none leaves one the sender typed on top: enough for a
 * mark a person weighs beside the rest, not for deciding whose key is whose.
 */
function senderDomainVouched(
  message: Pick<IMAPMessage, 'rawHeaders' | 'authserv' | 'topmostAuthIsServers'>, auth: AuthStatus | null,
): boolean {
  if (auth?.dmarc !== 'pass') return false;
  if (message.authserv?.length || message.topmostAuthIsServers) return true;
  const results = resultsAboveDelivery(message.rawHeaders ?? '');
  return results !== null && parseAuthenticationHeaders(`Authentication-Results: ${results}`).dmarc === 'pass';
}

/** The one Autocrypt header of a block, or null; see {@link autocryptSighting}. */
function autocryptHeaderIn(rawHeaders: string | null | undefined): string | null {
  const headers = rawHeaders ? headerValuesFromText(rawHeaders, 'autocrypt') : [];
  return headers.length === 1 ? headers[0] : null;
}

/**
 * The Autocrypt header of a stored message's source, when the sender's domain
 * vouched for that message; null otherwise. The same rule as
 * {@link autocryptSighting}, for mail that arrived before the rule existed.
 * `imapHost` is the server the account reads its mail from.
 */
export function vouchedAutocryptHeader(source: string, imapHost: string | null | undefined): string | null {
  const end = /\r?\n\r?\n/.exec(source);
  const rawHeaders = end ? source.slice(0, end.index) : source;
  const header = autocryptHeaderIn(rawHeaders);
  if (!header) return null;
  const authserv = receivingAuthserv(imapHost);
  const auth = parseAuthenticationHeaders(extractAuthHeaderBlock(rawHeaders), { authserv });
  const facts = { rawHeaders, authserv, topmostAuthIsServers: writesTopmostAuthResults(imapHost) || undefined };
  return senderDomainVouched(facts, auth) ? header : null;
}

/**
 * The Autocrypt header on a fetched message, or null. Exactly ONE header is
 * required — the spec treats several as none, since at most one of them can
 * be the sender's. The date is the Date header clamped to the arrival time,
 * the spec's "effective date": a message dated in the future must not win
 * "most recently seen" over every real one. `auth` is the verdict the header
 * stage reached for this message.
 */
export function autocryptSighting(message: IMAPMessage, auth: AuthStatus | null): AutocryptSighting | null {
  const header = autocryptHeaderIn(message.rawHeaders);
  if (!header) return null;
  const fromAddress = mapEnvelopeFields(message.envelope).fromAddress;
  if (!fromAddress) return null;
  const sent = toUnixSeconds(message.envelope.date);
  const arrived = toUnixSeconds(message.date);
  const effective = [sent, arrived].filter((value): value is number => value !== null);
  if (effective.length === 0) return null;
  return {
    fromAddress,
    header,
    sentAt: new Date(Math.min(...effective) * 1000).toISOString(),
    vouched: senderDomainVouched(message, auth),
  };
}
