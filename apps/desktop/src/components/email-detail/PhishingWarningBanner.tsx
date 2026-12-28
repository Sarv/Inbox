import type { LinkMismatch } from '@sarv-in/mailguard/links';
import { authenticationFailed } from '@sarv-in/mailguard/verdict';
import { ShieldAlert, ShieldX, Check, Ban, UserCheck, Loader2, OctagonAlert } from 'lucide-react';
import { useEffect, useState } from 'react';

import { useEmailStore } from '../../store/email-store';
import { LEVEL_RANK, parseAuthStatus } from '../../utils/email-security';
import { addLinkRule } from '../../utils/security-rules';
import { trustSender } from '../../utils/trusted-senders';
import { useEmailSecurity } from '../../utils/use-email-security';

interface PhishingWarningBannerProps {
  /**
   * The message, for "Trust this sender" (without it the button is not
   * offered), and so its verdict is shared with the shield and the thread's
   * banner decision rather than decided again.
   */
  emailId?: string;
  /** The message's account (pane-account.ts `messageAccountOf`): whose trusted
   *  senders the warning checks, and where "Trust this sender" is saved. */
  accountId?: string;
  /**
   * Clear THIS message once its sender is trusted, the way the view it is in
   * does "Not spam" (out of the Spam folder, or just un-flagged in place).
   * Without it the button is not offered.
   */
  onTrusted?: () => Promise<unknown> | void;
  fromName?: string | null;
  fromAddress?: string | null;
  /** Rendered HTML body — scanned for deceptive links (anchor text ≠ href). */
  html?: string | null;
  /** Stored SPF/DKIM/DMARC verdict JSON (emails.auth_status), when known. */
  authStatus?: string | null;
  /** Stored spam filter score / reasons (emails.spam_score, emails.spam_reasons). */
  spamScore?: number | null;
  spamReasons?: string | null;
  /** Outer spacing. Defaults to `mb-4` (banner above a body); a caller that
   *  renders it BELOW a body — the chat bubble, whose library gives no slot
   *  above one — passes its own margin instead. */
  className?: string;
  /** False in a thread for every message but the one that carries the warning. The AI's
   *  hint belongs to one message, so it is not held back with it. */
  showWarning?: boolean;
}

/** What is said above one message: the AI's opinion that it is spam, then the security warning. */
export function PhishingWarningBanner({ showWarning = true, ...message }: PhishingWarningBannerProps) {
  return (
    <>
      {message.emailId && <AiSpamHint emailId={message.emailId} accountId={message.accountId} className={message.className} />}
      {showWarning && <SecurityWarning {...message} />}
    </>
  );
}

/**
 * Store the user's "Not spam" without moving the message in the list, and show the tags it has
 * now on the open mail and its row: its spam tag is what holds its pictures back.
 */
async function storeNotSpam(emailId: string, accountId?: string): Promise<boolean> {
  try {
    const answer = await window.electronAPI.spam.setUserVerdict(emailId, 'ham', accountId);
    if (answer?.success && answer.data?.tags) useEmailStore.getState().applyPersistedTags(emailId, answer.data.tags);
    return !!answer?.success;
  } catch {
    return false;
  }
}

/** The hints on screen. A chat shows up to 40 at once, so they share one listener for the AI's verdicts. */
const openHints = new Set<(emailId: string) => void>();
let stopListening: (() => void) | undefined;

function onAiVerdict(hint: (emailId: string) => void): () => void {
  if (openHints.size === 0) {
    stopListening = window.electronAPI?.agent?.onEmailProcessed?.((done) => openHints.forEach((open) => open(done?.emailId)));
  }
  openHints.add(hint);
  return () => {
    openHints.delete(hint);
    if (openHints.size === 0) stopListening?.();
  };
}

/**
 * "AI thinks this is spam", with the user's two answers. The model's opinion alone moves
 * and tags nothing: it was tagged as spam on this device only, so the mail left the Inbox
 * here while every other device still showed it, and nothing said why.
 */
export function AiSpamHint(props: { emailId: string; accountId?: string; className?: string }) {
  return <SpamOpinion key={`${props.accountId}:${props.emailId}`} {...props} />;
}

function SpamOpinion({ emailId, accountId, className = 'mb-4' }: { emailId: string; accountId?: string; className?: string }) {
  const [suspected, setSuspected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let current = true;
    const ask = async () => {
      const answer = await window.electronAPI?.agent?.getAiSpamOpinion?.(emailId, accountId).catch(() => null);
      if (current) setSuspected(answer?.success === true && answer.data === true);
    };
    void ask();
    // The verdict may arrive while the email is open.
    const off = onAiVerdict((sorted) => { if (sorted === emailId) void ask(); });
    return () => { current = false; off(); };
  }, [emailId, accountId]);

  if (!suspected) return null;

  const notSpam = async () => {
    setBusy(true);
    setFailed(false);
    const stored = await storeNotSpam(emailId, accountId);
    setBusy(false);
    if (stored) setSuspected(false);
    else setFailed(true);
  };
  const button = 'inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 hover:bg-muted/60 disabled:opacity-50 transition-colors';

  return (
    <div className={`${className} flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/[0.07] p-3 text-xs dark:bg-amber-400/[0.10]`} role="status">
      <OctagonAlert className="h-4 w-4 flex-shrink-0 text-amber-600 dark:text-amber-400" />
      <span className="font-medium text-foreground/80">AI thinks this may be spam.</span>
      <span className="text-muted-foreground">It stays where it is until you decide.</span>
      <button onClick={() => void useEmailStore.getState().moveToSpam(emailId)} disabled={busy} className={button}>
        <Ban className="h-3 w-3" /> Move to Spam
      </button>
      <button onClick={() => void notSpam()} disabled={busy} className={button}>
        {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />} Not spam
      </button>
      {failed && <span className="text-red-700 dark:text-red-300">Could not save your answer. Try again.</span>}
    </div>
  );
}

/**
 * Warning shown on a message whose security level is `caution` or `danger` —
 * the SAME level the shield beside the sender shows, from the same
 * assessment, so the two can never disagree. Two tones:
 *   - danger (red)   — authentication FAILED, the display name impersonates
 *     another domain, or a link the user has blocked is present.
 *   - caution (amber) — a link goes somewhere other than it says, or the
 *     sender's policy declined to vouch for the sending server.
 * Renders nothing otherwise, so its presence stays meaningful.
 *
 * Each deceptive link carries two actions. "I trust this link" records the
 * (sender, shown → actual) pair so it stops being flagged — for THIS sender
 * only. "Block this link" records the opposite, so any future message from
 * this sender carrying it is marked dangerous. Both land in Security →
 * Trusted & blocked links, where they can be revoked.
 *
 * "Trust this sender" is offered when the warning is about WHO sent it — the
 * sender name or the spam score — and the message authenticated. It stores the
 * address (Security → Spam → Trusted senders), clears this message, and from
 * then on their authenticated mail is never filed. Never offered on a message
 * that failed authentication: that is where a forged copy of a trusted address
 * would be, and one click must not wave it through.
 */
function SecurityWarning({
  emailId,
  accountId,
  onTrusted,
  fromName,
  fromAddress,
  html,
  className = 'mb-4',
  authStatus,
  spamScore,
  spamReasons,
}: Omit<PhishingWarningBannerProps, 'showWarning'>) {
  const assessment = useEmailSecurity({ emailId, fromName, fromAddress, html, authStatus, spamScore, spamReasons, accountId });
  const [busy, setBusy] = useState<string | null>(null);
  const [trustError, setTrustError] = useState<string | null>(null);

  if (LEVEL_RANK[assessment.level] < LEVEL_RANK.caution) return null;

  const isDanger = assessment.level === 'danger';
  const Icon = isDanger ? ShieldX : ShieldAlert;
  // Only the checks that went wrong belong in a warning.
  const reasons = assessment.checks.filter((c) => c.status === 'fail' || c.status === 'warn');
  const canTrust =
    !!emailId && !!fromAddress && !!onTrusted && !assessment.trusted
    && !authenticationFailed(parseAuthStatus(authStatus ?? null))
    && reasons.some((r) => r.id === 'sender' || r.id === 'spam');

  const trust = async () => {
    setBusy('trust-sender');
    setTrustError(null);
    try {
      const res = await trustSender(fromAddress, accountId);
      if (!res.success) { setTrustError(res.error ?? 'Could not trust this sender'); return; }
      await onTrusted?.();
    } finally {
      setBusy(null);
    }
  };

  const decide = async (m: LinkMismatch, verdict: 'trust' | 'block') => {
    const id = `${m.shown}->${m.actual}:${verdict}`;
    setBusy(id);
    try {
      await addLinkRule({ senderDomain: assessment.senderDomain ?? '', shownDomain: m.shown, actualDomain: m.actual, verdict });
    } finally {
      setBusy(null);
    }
  };

  const shell = isDanger
    ? 'border-red-500/40 bg-red-500/[0.07] dark:bg-red-500/[0.10]'
    : 'border-amber-500/40 bg-amber-500/[0.07] dark:bg-amber-400/[0.10]';
  const iconWrap = isDanger
    ? 'bg-red-500/15 text-red-600 dark:text-red-400'
    : 'bg-amber-500/15 text-amber-600 dark:text-amber-400';
  const heading = isDanger ? 'text-red-700 dark:text-red-300' : 'text-amber-700 dark:text-amber-300';

  // The user's own "Block this link" says nothing about who sent the message.
  const onlyBlockedLink = assessment.blockedLinks.length > 0 && reasons.every((r) => r.id === 'links' || r.id === 'spam');
  const title = isDanger
    ? onlyBlockedLink ? 'This message contains a link you blocked' : 'This message may not be from who it claims to be'
    : assessment.spam.verdict === 'spam' && !assessment.trusted
      ? 'The spam filter flagged this message'
      : 'Be careful with this message';

  return (
    <div className={`${className} rounded-lg border ${shell} overflow-hidden`} role="alert">
      <div className="flex items-start gap-3 p-3">
        <div className={`flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-md ${iconWrap}`}>
          <Icon className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className={`text-sm font-semibold ${heading}`}>{title}</div>
          <ul className="mt-1 space-y-1">
            {reasons.map((r) => (
              <li key={r.id} className="text-xs text-muted-foreground break-words">
                <span className="font-medium text-foreground/80">{r.label}:</span> {r.detail}
              </li>
            ))}
          </ul>
          {assessment.untrustedLinks.length > 0 && (
            <ul className="mt-2 space-y-1.5">
              {assessment.untrustedLinks.map((m) => {
                const k = `${m.shown}->${m.actual}`;
                return (
                  <li key={k} className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-muted-foreground">
                      <span className="font-medium text-foreground/80">{m.shown}</span> → {m.actual}
                    </span>
                    <button
                      onClick={() => decide(m, 'trust')}
                      disabled={busy !== null}
                      className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 hover:bg-muted/60 disabled:opacity-50 transition-colors"
                    >
                      <Check className="h-3 w-3" /> I trust this link
                    </button>
                    <button
                      onClick={() => decide(m, 'block')}
                      disabled={busy !== null}
                      className="inline-flex items-center gap-1 rounded-md border border-red-500/40 bg-background px-2 py-0.5 text-red-700 dark:text-red-300 hover:bg-red-500/10 disabled:opacity-50 transition-colors"
                    >
                      <Ban className="h-3 w-3" /> Block this link
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {canTrust && (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
              <button
                onClick={() => void trust()}
                disabled={busy !== null}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 hover:bg-muted/60 disabled:opacity-50 transition-colors"
              >
                {busy === 'trust-sender' ? <Loader2 className="h-3 w-3 animate-spin" /> : <UserCheck className="h-3 w-3" />}
                I trust this sender
              </button>
              <span className="text-muted-foreground">Their mail to you won&apos;t be marked as spam again.</span>
              {trustError && <span className="text-red-700 dark:text-red-300">{trustError}</span>}
            </div>
          )}
          <div className="mt-1.5 text-xs text-muted-foreground">
            Don&apos;t click links, open attachments, or share passwords or payment details unless you&apos;re sure the sender is genuine.
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * What "I trust this sender" does to the message it was clicked on: the same
 * as the view's own Not spam. In the Spam folder that is the view's handler —
 * out of Spam, list updated. Anywhere else the message stays where it is and
 * only loses its spam verdict (it may carry the tag without having been filed).
 */
export function clearAfterTrust(
  ctx: { isInSpam: boolean; handleNotSpam: () => Promise<void> },
  emailId: string,
  accountId?: string,
): Promise<unknown> {
  if (ctx.isInSpam) return ctx.handleNotSpam();
  return storeNotSpam(emailId, accountId);
}
