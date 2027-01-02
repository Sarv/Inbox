// The ONE place an email's security level is decided — and, now, the one place
// this app's WORDS for it live.
//
// The decision itself is `@sarv-in/mailguard/security` now — the same
// rules the sync-time filter applies, so the level a tooltip shows, the level
// a banner escalates on and the level the Security page explains can never be
// three different answers, and none of them can drift from the verdict that
// actually filed the message. This module is the seam, and it keeps the
// things that belong to the product rather than to the library:
//
//   - the parameter name `authStatus`, which is the emails.auth_status column
//     every caller reads it out of;
//   - the human COPY for each level ({@link LEVEL_COPY}) — a library cannot
//     know the product's voice, its language or its reading age;
//   - the check details that reference Inbox's own behaviour (mail that
//     predates the filter, the Sender identity page, the brand-lookup retry,
//     a message the user marked Not spam);
//   - what counts as PROOF of the sender's domain: DMARC, and nothing less
//     (see {@link assessEmailSecurity});
//   - {@link firstFlaggedEmailId}, the thread-level policy "one banner, on the
//     first message that warrants it", which belongs to this app's thread view.
//
// The entry it imports is renderer-safe: no MIME parser, no Node built-ins,
// unlike the core barrel, which pulls imapflow/mailparser into the browser
// bundle and blanks the renderer.

import {
  assessEmailSecurity as assessSecurity,
  EMPTY_RULES,
  LEVEL_RANK,
  parseAuthStatus,
  type BrandIdentity,
  type LinkRuleSets,
  type SecurityAssessment,
  type SecurityCheck,
  type SecurityLevel,
} from '@sarv-in/mailguard/security';
import { browserReadings } from '@sarvinbox/core/html-text';

import { htmlBodyOf } from '../components/email-detail/utils';

import { boundedHtml } from './bounded-html';
import { createMessageMemo } from './message-memo';
import { openMessages } from './open-messages';
import { storedSpamReasons } from './spam-reasons';

export { EMPTY_RULES, LEVEL_RANK, linkRuleKey, parseAuthStatus, worstLevel } from '@sarv-in/mailguard/security';

export type {
  CheckStatus,
  LinkRuleSets,
  SecurityAssessment,
  SecurityCheck,
  SecurityLevel,
} from '@sarv-in/mailguard/security';

/** Verdicts as stored in emails.auth_status (see core parseAuthenticationHeaders). */
export type { AuthStatus } from '@sarv-in/mailguard/verdict';

/** The domain's BIMI standing as the main process cached it (see sender-identity). */
export type BimiIdentity = BrandIdentity;

/** What the user themselves said about the message (emails.spam_user_verdict). */
export type SpamUserVerdict = 'spam' | 'ham' | null | undefined;

/**
 * Decide the level for one message.
 *
 * Two of the library's readings are narrowed here:
 *
 *   - Only a DMARC pass proves the sender's domain. SPF and DKIM each vouch
 *     for a domain the SENDER chose, which need not be the one in From, and
 *     the stored verdict does not say which it was. The library takes the two
 *     together as proof when the server recorded no DMARC result, so anyone
 *     with a domain of their own could put a firm without a DMARC record in
 *     From and get the green shield. Without a DMARC pass the level is at most
 *     `unverified`.
 *   - A soft SPF result under a DMARC pass is a note. Forwarding causes it on
 *     genuine mail, and the library, which already forgives a hard SPF failure
 *     there, put an amber warning on it that nothing could clear.
 *
 * @param input.authStatus the stored emails.auth_status JSON, if any
 * @param input.spamScore the stored emails.spam_score, if the row was scored
 * @param input.spamReasons the stored emails.spam_reasons JSON, if any
 * @param input.spamUserVerdict what the user said about it. `ham` (Not spam)
 *   overrules the filter's score and nothing else: they judged the content, not
 *   the proof of who sent it
 * @param input.bimi the domain's BIMI standing when the caller has looked it
 *   up: null = not known yet, an object = the cached standing. Omit it entirely
 *   when brand identity is not part of this view, and no check line appears.
 * @param input.rules the user's trust/block rules (defaults to none)
 * @param input.trustedSender the user trusts this sender (utils/trusted-senders):
 *   the name and spam checks are set aside when the message authenticated
 * @param input.html the message's HTML, and none for a text mail (`htmlBodyOf`): a
 *   tag among its words is shown as it is written, and makes no link
 * @param input.bodyLoaded false while the body is still being fetched. Bodies
 *   load lazily here, so most callers know this and must say it: without it an
 *   unread message is assessed as one whose links were checked and found
 *   clean, which is the top level for a body nobody has read. The assessment
 *   comes back `pending` instead.
 */
export function assessEmailSecurity(input: {
  fromName?: string | null;
  fromAddress?: string | null;
  html?: string | null;
  bodyLoaded?: boolean;
  authStatus?: string | null;
  spamScore?: number | null;
  spamReasons?: string | null;
  spamUserVerdict?: SpamUserVerdict;
  bimi?: BimiIdentity | null;
  rules?: LinkRuleSets;
  trustedSender?: boolean;
}): SecurityAssessment {
  const auth = parseAuthStatus(input.authStatus);
  const facts: AuthFacts = {
    proved: auth?.dmarc === 'pass',
    dmarcRecorded: auth?.dmarc === 'pass' || auth?.dmarc === 'fail',
    softSpf: auth?.dmarc === 'pass' && (auth.spf === 'softfail' || auth.spf === 'neutral') ? auth.spf : null,
  };
  const assessments = (input.html ? readingsOf(input.html) : [input.html]).map((html) => assessSecurity({
    fromName: input.fromName,
    fromAddress: input.fromAddress,
    html,
    bodyLoaded: input.bodyLoaded,
    // As if SPF had said nothing: the row that says what it said is added back below.
    auth: auth && facts.softSpf ? { ...auth, spf: 'none' } : auth,
    ...filterFindings(input),
    rules: input.rules,
    trustedSender: input.trustedSender,
    ...('bimi' in input ? { bimi: input.bimi } : {}),
  }));
  // A mail that can be read in several ways is what the worst of them is. Never all in one: each link would count once for each.
  const assessment = assessments.reduce((worst, next) => (isWorse(next, worst) ? next : worst));
  const proofless = !facts.proved && LEVEL_RANK[assessment.level] < LEVEL_RANK.unverified;
  return {
    ...assessment,
    level: proofless ? 'unverified' : assessment.level,
    checks: assessment.checks.map((check) => inboxCopy(check, input, facts, assessment.trusted)),
  };
}

/** A mail as a browser reads it, and as it is shown if that is not the same ({@link boundedHtml}): its links are what is clicked. */
function readingsOf(html: string): string[] {
  const shown = boundedHtml(html);
  return shown === html ? browserReadings(html) : [...new Set([...browserReadings(html), ...browserReadings(shown)])];
}

/** Whether `one` says more against a mail than `other`. */
function isWorse(one: SecurityAssessment, other: SecurityAssessment): boolean {
  const badLinks = ({ untrustedLinks, blockedLinks }: SecurityAssessment): number => untrustedLinks.length + blockedLinks.length;
  return (LEVEL_RANK[one.level] - LEVEL_RANK[other.level] || badLinks(one) - badLinks(other)) > 0;
}

/** What the stored verdict proves, for the wording of the rows. */
interface AuthFacts {
  /** DMARC passed: the domain in From is the one that authenticated. */
  proved: boolean;
  /** The server recorded a DMARC result at all. */
  dmarcRecorded: boolean;
  /** The SPF result that is only a note here, or null. */
  softSpf: 'softfail' | 'neutral' | null;
}

/**
 * The spam filter's stored findings, as a warning may use them: none for a
 * message the user marked Not spam. The filter keeps its score for the Security
 * page; a warning built on it told the user, on every open, the very thing they
 * had overruled.
 */
export function filterFindings(email: {
  spamScore?: number | null;
  spamReasons?: string | null;
  spamUserVerdict?: SpamUserVerdict;
}): { spamScore: number | null; spamReasons: string | null } {
  if (email.spamUserVerdict === 'ham') return { spamScore: null, spamReasons: null };
  return { spamScore: email.spamScore ?? null, spamReasons: email.spamReasons ? JSON.stringify(storedSpamReasons(email.spamReasons)) : null };
}

/** What {@link assessEmailSecurity} is asked with. */
export type MessageSecurityInput = Parameters<typeof assessEmailSecurity>[0];

/**
 * Do two sets of inputs decide the same assessment? Every field the decision
 * reads, compared exactly: the body by `===` (never by length or by a hash),
 * the rule sets by identity (security-rules builds a new object whenever a rule
 * changes), and the brand standing by value, so a lookup that lands again with
 * the same answer is not a new question. Two readings are deliberately equal:
 * an omitted `bodyLoaded` and `true`, which the library documents as its
 * default; and an omitted `rules` and the empty set, likewise.
 */
function sameMessageSecurityInput(a: MessageSecurityInput, b: MessageSecurityInput): boolean {
  return a.html === b.html
    && a.fromName === b.fromName
    && a.fromAddress === b.fromAddress
    && (a.bodyLoaded !== false) === (b.bodyLoaded !== false)
    && a.authStatus === b.authStatus
    && Object.is(a.spamScore, b.spamScore)
    && a.spamReasons === b.spamReasons
    && (a.spamUserVerdict === 'ham') === (b.spamUserVerdict === 'ham')
    && (a.rules ?? EMPTY_RULES) === (b.rules ?? EMPTY_RULES)
    && a.trustedSender === b.trustedSender
    && ('bimi' in a) === ('bimi' in b)
    && sameBrandIdentity(a.bimi, b.bimi);
}

/** Field by field: the cached standing is a flat record of strings and numbers. */
function sameBrandIdentity(a: BimiIdentity | null | undefined, b: BimiIdentity | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a) as Array<keyof BimiIdentity>;
  return keys.length === Object.keys(b).length && keys.every((key) => Object.is(a[key], b[key]));
}

/**
 * One assessment per message and inputs, shared by every view and every
 * mount. See message-memo.ts for why, and for what keeps it from answering
 * with a stale verdict.
 */
const assessments = createMessageMemo<MessageSecurityInput, SecurityAssessment>({
  same: sameMessageSecurityInput,
  // The body it was asked about; the verdict itself is small.
  weight: (input) => input.html?.length ?? 0,
  pins: openMessages,
});

/**
 * {@link assessEmailSecurity} for one stored message, decided once and reused
 * for as long as everything it reads stays the same.
 *
 * The decision parses the body to check its links, and a body in a long reply
 * chain carries the whole conversation: assessing all 56 messages of one such
 * thread on every render, on every remount of a chat bubble, and once more for
 * the thread's banner took seconds. The verdict is a pure function of its
 * inputs, so reusing it never changes what any view shows; a body that lands,
 * a rescored message, a rule, a trusted sender or a brand lookup that changes
 * is a new question and is decided afresh.
 *
 * @param messageId the stored message's id. It only groups the entries; equal
 *   inputs are what reuse a verdict, so two messages can never share one
 *   unless every input, the body included, is the same.
 */
export function assessMessageSecurity(messageId: string, input: MessageSecurityInput): SecurityAssessment {
  // A copy of the brand standing: the entry must keep the values it was
  // decided with, whatever later happens to the caller's object.
  const asked: MessageSecurityInput = input.bimi ? { ...input, bimi: { ...input.bimi } } : { ...input };
  return assessments.get(messageId, asked, assessEmailSecurity);
}

/** Forget every remembered assessment. For tests; nothing in the app needs it. */
export function clearSecurityAssessments(): void {
  assessments.clear();
}

/**
 * The check lines only Inbox can word: why a message has no score (it arrived
 * before the filter existed, or we sent it, or the user overruled the filter),
 * where to read more about an unusable BIMI record, that a failed brand lookup
 * is retried, and what SPF and DKIM did and did not prove about the sender.
 * The library states the same facts generically, because it has no sync history
 * and no Security page. Substituting the copy here keeps the product's voice
 * without a second copy of the logic that chose the status.
 */
function inboxCopy(check: SecurityCheck, input: MessageSecurityInput, facts: AuthFacts, trusted: boolean): SecurityCheck {
  const detail = (text: string): SecurityCheck => ({ ...check, detail: text });
  const { bimi } = input;
  switch (check.id) {
    case 'spf':
      if (facts.softSpf) {
        return detail(`SPF returned ${facts.softSpf}, as it often does for forwarded mail. DMARC still confirmed the sender’s domain`);
      }
      if (check.status !== 'pass') return check;
      // Even under a DMARC pass, the domain SPF vouched for may be a mailing service's.
      return detail(facts.proved
        ? 'The sending server is authorised for the domain it sent as'
        : 'The sending server is authorised for the domain it sent as, which may not be the one in the sender’s address');
    case 'dkim':
      return check.status === 'pass' && !facts.proved
        ? detail('The message signature is valid, but the domain that signed it may not be the one in the sender’s address')
        : check;
    case 'sender':
      return trusted && !facts.proved ? detail('You trust this address. Nothing proves that this message came from it') : check;
    case 'spam':
      if (input.spamUserVerdict === 'ham') return { ...check, status: 'pass', detail: 'You marked this Not spam' };
      return check.status === 'unknown'
        ? detail('Not scored — synced before the spam filter existed, or your own outgoing mail')
        : check;
    case 'brand':
      if (bimi?.status === 'invalid') {
        return detail(`BIMI record unusable: ${bimi.detail ?? 'see Security → Sender identity'}`);
      }
      if (bimi?.status === 'error') return detail('Brand lookup failed; it will be retried');
      return check.status === 'warn' && !facts.dmarcRecorded
        ? detail('The domain publishes a logo. It is not shown, because nothing proves that this message came from the domain')
        : check;
    default:
      return check;
  }
}

/** Human copy for each level, shared by the tooltip and the Security page. */
export const LEVEL_COPY: Record<SecurityLevel, { title: string; summary: string }> = {
  verified: {
    title: 'Verified',
    // Deliberately not "every link stays on the sender’s own domain": most
    // personal mail contains no links at all, and saying so told a reader a
    // check had passed that never ran. The Links row below distinguishes the
    // two cases; this line only has to be true of both.
    // DMARC alone is what is claimed: it is what proves the domain, and SPF or
    // DKIM may have failed on the way (a forwarder, a list) under a pass.
    summary: 'The sending domain is confirmed by DMARC, and nothing in the message points away from the sender’s own domain.',
  },
  authenticated: {
    title: 'Authenticated',
    // "Some links", because one is enough to land here — and a reader looking
    // for the difference between this badge and the green one needs to know
    // it is about the links, not the authentication.
    summary: 'The sending domain is confirmed by DMARC. Some links point elsewhere, which is normal for newsletters and shared documents.',
  },
  unverified: {
    title: 'Unverified',
    // Names no check: it covers mail with no verdict at all, and mail whose
    // SPF and DKIM passed for a domain nobody can say is the sender's.
    summary: 'Nothing proves that this message came from the domain in the sender’s address. This is common for small senders and not itself suspicious.',
  },
  caution: {
    title: 'Caution',
    summary: 'Something does not add up: a link goes somewhere other than it says, or the sender’s policy did not vouch for this server.',
  },
  danger: {
    title: 'Dangerous',
    summary: 'Authentication failed, the display name impersonates another domain, or a link you blocked is present.',
  },
};

/**
 * Copy for the state that is not a level: the body has not arrived, so the
 * link checks have not run and a clean-looking result would be provisional.
 *
 * It replaces only the reassuring levels. A `caution` or `danger` comes from
 * the headers, which arrive with the message, and showing a spinner over one
 * of those would withhold the warning at the only moment it matters.
 */
export const PENDING_COPY = {
  title: 'Still checking',
  summary: 'The message has not been downloaded yet, so its links are unchecked. Authentication below is final.',
};

/**
 * Which message in a thread should carry the ONE warning banner.
 *
 * Per-message banners repeated down a long thread; a banner pinned to the
 * first message mislabels a clean opener when message 14 is the spoof. The
 * ThreadList comment records that second failure as a real bug that had to be
 * fixed. So: one banner, on the FIRST message (by date) whose level is caution
 * or worse. Null when nothing in the thread warrants one.
 */
export function firstFlaggedEmailId(
  emails: Array<{
    id: string;
    date: number;
    fromName?: string | null;
    fromAddress?: string | null;
    rawBody?: string | null;
    contentType?: string | null;
    authStatus?: string | null;
    spamScore?: number | null;
    spamReasons?: string | null;
    spamUserVerdict?: SpamUserVerdict;
  }>,
  rules: LinkRuleSets = EMPTY_RULES,
  /** Whether the user trusts a sender — so a trusted sender's mail raises no banner. */
  isTrusted: (address?: string | null) => boolean = () => false,
): string | null {
  const sorted = [...emails].sort((a, b) => a.date - b.date);
  for (const e of sorted) {
    // Remembered per message: this runs again for the whole thread whenever
    // any one of its bodies lands, and only that one has anything new to say.
    const { level } = assessMessageSecurity(e.id, {
      fromName: e.fromName, fromAddress: e.fromAddress, html: htmlBodyOf(e), authStatus: e.authStatus,
      ...filterFindings(e), rules,
      trustedSender: isTrusted(e.fromAddress),
    });
    if (LEVEL_RANK[level] >= LEVEL_RANK.caution) return e.id;
  }
  return null;
}
