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
//   - the three check details that reference Inbox's own behaviour (mail that
//     predates the filter, the Sender identity page, the brand-lookup retry);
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
  type BrandIdentity,
  type LinkRuleSets,
  type SecurityAssessment,
  type SecurityCheck,
  type SecurityLevel,
} from '@sarv-in/mailguard/security';

import { createMessageMemo } from './message-memo';
import { openMessages } from './open-messages';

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

/**
 * Decide the level for one message.
 *
 * @param input.authStatus the stored emails.auth_status JSON, if any
 * @param input.spamScore the stored emails.spam_score, if the row was scored
 * @param input.spamReasons the stored emails.spam_reasons JSON, if any
 * @param input.bimi the domain's BIMI standing when the caller has looked it
 *   up: null = not known yet, an object = the cached standing. Omit it entirely
 *   when brand identity is not part of this view, and no check line appears.
 * @param input.rules the user's trust/block rules (defaults to none)
 * @param input.trustedSender the user trusts this sender (utils/trusted-senders):
 *   the name and spam checks are set aside when the message authenticated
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
  bimi?: BimiIdentity | null;
  rules?: LinkRuleSets;
  trustedSender?: boolean;
}): SecurityAssessment {
  const assessment = assessSecurity({
    fromName: input.fromName,
    fromAddress: input.fromAddress,
    html: input.html,
    bodyLoaded: input.bodyLoaded,
    auth: input.authStatus,
    spamScore: input.spamScore,
    spamReasons: input.spamReasons,
    rules: input.rules,
    trustedSender: input.trustedSender,
    ...('bimi' in input ? { bimi: input.bimi } : {}),
  });
  return { ...assessment, checks: assessment.checks.map((check) => inboxCopy(check, input.bimi)) };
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
 * Three check lines say something only Inbox can say: why a message has no
 * score (it arrived before the filter existed, or we sent it), where to read
 * more about an unusable BIMI record, and that a failed brand lookup is
 * retried. The library states the same facts generically, because it has no
 * sync history and no Security page. Substituting the copy here keeps the
 * product's voice without a second copy of the logic that chose the status.
 */
function inboxCopy(check: SecurityCheck, bimi: BimiIdentity | null | undefined): SecurityCheck {
  const detail = (text: string): SecurityCheck => ({ ...check, detail: text });
  if (check.id === 'spam' && check.status === 'unknown') {
    return detail('Not scored — synced before the spam filter existed, or your own outgoing mail');
  }
  if (check.id === 'brand' && bimi) {
    if (bimi.status === 'invalid') {
      return detail(`BIMI record unusable: ${bimi.detail ?? 'see Security → Sender identity'}`);
    }
    if (bimi.status === 'error') return detail('Brand lookup failed; it will be retried');
  }
  return check;
}

/** Human copy for each level, shared by the tooltip and the Security page. */
export const LEVEL_COPY: Record<SecurityLevel, { title: string; summary: string }> = {
  verified: {
    title: 'Verified',
    // Deliberately not "every link stays on the sender’s own domain": most
    // personal mail contains no links at all, and saying so told a reader a
    // check had passed that never ran. The Links row below distinguishes the
    // two cases; this line only has to be true of both.
    summary: 'Passed SPF, DKIM and DMARC, and nothing in the message points away from the sender’s own domain.',
  },
  authenticated: {
    title: 'Authenticated',
    // "Some links", because one is enough to land here — and a reader looking
    // for the difference between this badge and the green one needs to know
    // it is about the links, not the authentication.
    summary: 'The sending domain is confirmed by SPF, DKIM and DMARC. Some links point elsewhere, which is normal for newsletters and shared documents.',
  },
  unverified: {
    title: 'Unverified',
    summary: 'No authentication verdict was recorded, so the sender cannot be confirmed — common for small senders, not itself suspicious.',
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
    authStatus?: string | null;
    spamScore?: number | null;
    spamReasons?: string | null;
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
      fromName: e.fromName, fromAddress: e.fromAddress, html: e.rawBody, authStatus: e.authStatus,
      spamScore: e.spamScore, spamReasons: e.spamReasons, rules,
      trustedSender: isTrusted(e.fromAddress),
    });
    if (LEVEL_RANK[level] >= LEVEL_RANK.caution) return e.id;
  }
  return null;
}
