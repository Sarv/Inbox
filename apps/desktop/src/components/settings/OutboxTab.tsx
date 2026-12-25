import type { OperationType } from '@sarvinbox/core';
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';
import { classifySend, mayHaveBeenSent, sendDeliveryTimeMs } from '@sarvinbox/core/send-status';
import { CalendarClock, Check, Loader2, Trash2, RefreshCw, AlertCircle, Send, SendHorizontal, Clock, Mailbox, Eye, Paperclip, X, Info } from 'lucide-react';
import prettyBytes from 'pretty-bytes';
import { useState, useEffect, useCallback, useRef } from 'react';

import { useClickAway } from '../../hooks/useClickAway';
import { useEscapeToClose } from '../../hooks/useEscapeToClose';
import { useSendLaterDrafts } from '../../hooks/useSendLaterDrafts';
import { closeOutboxNotices } from '../../store/send-notice';
import { clockTime } from '../../utils/clock';
import { SEND_LATER_NOTE } from '../../utils/send-later-note';
import { formatSendTime } from '../../utils/time-presets';
import { useConfirm } from '../ConfirmDialog';
import { Paginator } from '../email-list/Paginator';
import { SandboxedEmailBody } from '../SandboxedEmailBody';
import { SendLaterDropdown } from '../SendLaterDropdown';
import { Tooltip } from '../Tooltip';

import { OutboxWaitReason } from './OutboxWaitReason';

const log = createLogger('OutboxTab');

// Page both lists like the inbox so a large Outbox / dead-letter pile stays
// scannable: 25 rows per page, prev/next replaces the visible page.
const PAGE_SIZE = 25;

/**
 * A row of an account's outbox. Its id is a number in THAT account's database
 * only, so every action on it names `accountId` (handed out by main with the
 * list) — never "whichever account is active when the button is pressed".
 *
 * The list holds every open account's sends (a reply sent as another account
 * and scheduled, held or retrying is in THAT account's outbox), so two rows can
 * share an id: a row is told apart by {@link rowKey}, never by its id alone.
 */
interface OutboxSend {
  id: number;
  accountId: string | null;
  /** A send of an account other than the active one. */
  otherAccount?: boolean;
  /** That account's address, for the reader (display only). */
  accountEmail?: string;
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  status: string;
  retryCount: number;
  lastError: string | null;
  nextRetryAt: number | null;
  /** UTC epoch SECONDS the user chose for delivery; null when not scheduled. */
  scheduledAt: number | null;
  /** SMTP already accepted this message — it is delivered, and in Sent. */
  smtpAccepted?: boolean;
  /** …but its Sent-folder copy still has to be uploaded. */
  sentAppendPending?: boolean;
  createdAt: number;
}

interface OutboxAttachmentMeta {
  filename: string;
  contentType: string;
  size: number;
}

/** Full stored content of a queued/failed send (from outbox:get). */
interface OutboxPreview {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  htmlBody: string;
  status: string;
  lastError: string | null;
  createdAt: number;
  attachments: OutboxAttachmentMeta[];
}

interface FailedOperation {
  id: number;
  /** Whose operation row this is; named on every action on it, as for a send. */
  accountId: string | null;
  /** An action in an account other than the active one, and that account's address (display only). */
  otherAccount?: boolean;
  accountEmail?: string;
  type: string;
  /** The email it is about, when that is on this computer. */
  subject?: string;
  sender?: string;
  /** The folder it is in, and the folder or label it was to go to, as the app names them. */
  folderName?: string;
  destinationName?: string;
  /** What failed, in fixed words: main never sends the server's reply or the command (CASA 6.2.1). */
  lastError: string | null;
  data?: any;
  createdAt: number;
}

const fmtDate = formatSendTime;

/** One row of one account's outbox (or failed actions): its id alone is not unique across accounts. */
const rowKey = (kind: 'send' | 'op', row: { id: number; accountId: string | null }): string =>
  `${kind}:${row.accountId ?? ''}:${row.id}`;

/** Everybody a send goes to, those in Cc and Bcc too. */
const recipientsLine = ({ to, cc, bcc }: OutboxSend): string =>
  [to && `To: ${to}`, cc && `Cc: ${cc}`, bcc && `Bcc: ${bcc}`].filter(Boolean).join(' · ') || 'To: (unknown)';

/** "Trying again at 10:32": the day too, when it is another one. */
const nextTryText = (send: OutboxSend, now: Date): string | null => {
  const at = sendDeliveryTimeMs(send, Math.floor(now.getTime() / 1000));
  if (at === null) return null;
  const next = new Date(at);
  return `Trying again at ${next.toDateString() === now.toDateString() ? clockTime(at) : formatSendTime(at / 1000)}.`;
};

/** What is in the two lists, and what has failed: a notice about one of them is old news once this changes. */
const listsNow = (sends: OutboxSend[], ops: FailedOperation[]): string =>
  [...sends.map((send) => `${rowKey('send', send)}:${send.status === 'failed'}`), ...ops.map((op) => rowKey('op', op))].join('|');

interface Notice { text: string; problem: boolean }

/** Another account's address, or nothing for a row of the active account. */
const otherAccountOf = (row: OutboxSend | FailedOperation): string | null =>
  row.otherAccount ? row.accountEmail || 'another account' : null;

/** The line that says a send is another account's, or nothing for the active account's. */
const fromAccountNote = (send: OutboxSend): string | null => {
  const other = otherAccountOf(send);
  return other && `From ${other}`;
};

/** Main hands out this many failed actions of one account at most; its list may be longer. */
const FAILED_PER_ACCOUNT = 200;
const mayBeMore = (ops: FailedOperation[]): boolean => {
  const perAccount = new Map<string | null, number>();
  for (const { accountId } of ops) perAccount.set(accountId, (perAccount.get(accountId) ?? 0) + 1);
  return Math.max(0, ...perAccount.values()) >= FAILED_PER_ACCOUNT;
};

/** What each kind of action was trying to do, in the app's own words: a new kind cannot be forgotten here. */
const OP_WORDS: Record<OperationType, string | ((names: { place: string; label: string }) => string)> = {
  markRead: 'Mark as read',
  markUnread: 'Mark as unread',
  markStarred: 'Add the star',
  markUnstarred: 'Remove the star',
  markAnswered: 'Mark as replied to',
  markForwarded: 'Mark as forwarded',
  setImportance: 'Change the importance',
  move: ({ place }) => `Move to ${place}`,
  copy: ({ place }) => `Copy to ${place}`,
  moveToTrash: 'Move to Trash',
  moveToSpam: 'Move to Spam',
  archive: 'Archive',
  delete: 'Delete forever',
  setLabel: ({ label }) => `Add the label${label}`,
  removeLabel: ({ label }) => `Remove the label${label}`,
  applyCategoryLabel: ({ label }) => `Add the category${label}`,
  removeCategoryLabel: ({ label }) => `Remove the category${label}`,
  setCategorySelection: 'Change the categories',
  removeGmailLabels: 'Remove old labels',
  readBack: 'Read this email again',
};

const describeOp = (op: FailedOperation): string => {
  const words = OP_WORDS[op.type as OperationType] ?? 'Change an email';
  if (typeof words === 'string') return words;
  const categories = Array.isArray(op.data?.categories) ? op.data.categories.map((c: any) => c?.name || c?.slug).filter(Boolean).join(', ') : '';
  const label = op.destinationName || categories;
  return words({ place: op.destinationName || 'another folder', label: label && ` “${label}”` });
};

/** The email a failed action is about, and when it was asked for. */
const aboutOp = ({ subject, sender, createdAt }: FailedOperation): string =>
  [subject === undefined ? 'An email that is no longer on this computer' : subject || '(no subject)', sender, fmtDate(createdAt)].filter(Boolean).join(' · ');

/** One of the page's lists, or null when it could not be read: the other is shown all the same. */
async function readList<Row>(ask: () => Promise<{ success: boolean; data?: unknown }>): Promise<Row[] | null> {
  try {
    const { success, data } = await ask();
    return success && Array.isArray(data) ? data as Row[] : null;
  } catch (error) {
    log.error('Failed to load an Outbox list', errorDiagnostic(error));
    return null;
  }
}

export function OutboxTab() {
  const { confirm, confirmDialog } = useConfirm();
  const [sends, setSends] = useState<OutboxSend[]>([]);
  const [failedOps, setFailedOps] = useState<FailedOperation[]>([]);
  const [loading, setLoading] = useState(false);
  // The row an action is running on (rowKey): ids repeat across accounts.
  const [busyId, setBusyId] = useState<string | null>(null);
  // What the last action came to ("Message sent.", "Still failing: …"), so a
  // button always visibly reports what happened — beside the lists it was
  // about: once they change, it would read as said of another message.
  const [notice, setNotice] = useState<(Notice & { beside: string }) | null>(null);
  /** Which of the two lists could not be read: that is not an empty one. */
  const [unreadable, setUnreadable] = useState({ sends: false, ops: false });
  const [sendsPage, setSendsPage] = useState(0);
  const [failedPage, setFailedPage] = useState(0);
  // Outbox message preview (what content is queued). previewId drives the modal;
  // preview holds the fetched content (null while loading).
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [preview, setPreview] = useState<OutboxPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  /** Which scheduled row (rowKey) has its "pick a new time" menu open. */
  const [reschedulingId, setReschedulingId] = useState<string | null>(null);
  // Only the open row carries this ref, so a click anywhere else — including on
  // another row's clock — closes the menu that is showing.
  const rescheduleRef = useRef<HTMLDivElement | null>(null);
  const closeReschedule = useCallback(() => setReschedulingId(null), []);
  useClickAway(rescheduleRef, reschedulingId !== null, closeReschedule);
  useEscapeToClose(reschedulingId !== null, closeReschedule);
  // A new time typed for a row outlives the menu closing on it — the same
  // preservation the composer gets, kept per row so they cannot collide.
  const { draftFor, updateDraft } = useSendLaterDrafts();

  /** The lists as last read, for the notice that is shown beside them. */
  const shown = useRef<{ sends: OutboxSend[]; ops: FailedOperation[] }>({ sends: [], ops: [] });
  const lists = listsNow(sends, failedOps);
  useEffect(() => { setNotice((shownNotice) => (shownNotice && shownNotice.beside !== lists ? null : shownNotice)); }, [lists]);

  // Current page's slice of each list (client-side — both are already loaded).
  // A scheduled send is waiting on a time the user picked, not on a failure, so
  // it gets its own section with its own actions. classifySend is the SAME
  // classifier the main process schedules by — see @sarvinbox/core/send-status.
  const nowSeconds = Math.floor(Date.now() / 1000);
  const kindOf = (send: OutboxSend) => classifySend(send, nowSeconds);
  const scheduledSends = sends.filter((send) => kindOf(send) === 'scheduled');
  // A send SMTP has accepted has LEFT the outbox as far as the reader is
  // concerned: it is in their Sent folder and in the recipient's inbox. Listing
  // it under Messages (with a Discard bin next to it) says the opposite. What
  // is left to do — upload the Sent copy — retries on its own and is reported
  // as a footnote instead.
  const deliveredSends = sends.filter((send) => kindOf(send) === 'sent');
  const queuedSends = sends.filter((send) => !['scheduled', 'sent'].includes(kindOf(send)));
  const pagedSends = queuedSends.slice(sendsPage * PAGE_SIZE, sendsPage * PAGE_SIZE + PAGE_SIZE);
  const pagedFailed = failedOps.slice(failedPage * PAGE_SIZE, failedPage * PAGE_SIZE + PAGE_SIZE);

  // Clamp the page if the list shrank (retry/discard) so we never strand the
  // view on an empty page past the end.
  useEffect(() => {
    const maxPage = Math.max(0, Math.ceil(queuedSends.length / PAGE_SIZE) - 1);
    if (sendsPage > maxPage) setSendsPage(maxPage);
  }, [queuedSends.length, sendsPage]);
  useEffect(() => {
    const maxPage = Math.max(0, Math.ceil(failedOps.length / PAGE_SIZE) - 1);
    if (failedPage > maxPage) setFailedPage(maxPage);
  }, [failedOps.length, failedPage]);

  const load = useCallback(async (): Promise<string> => {
    setLoading(true);
    try {
      const [readSends, readOps] = await Promise.all([
        readList<OutboxSend>(() => window.electronAPI.outbox.list()),
        readList<FailedOperation>(() => window.electronAPI.opQueue.failed()),
      ]);
      setUnreadable({ sends: readSends === null, ops: readOps === null });
      if (readSends) shown.current.sends = readSends;
      if (readOps) shown.current.ops = readOps;
      setSends(shown.current.sends);
      setFailedOps(shown.current.ops);
      // What a notice points to is on screen now.
      if (readSends) closeOutboxNotices();
    } finally {
      setLoading(false);
    }
    return listsNow(shown.current.sends, shown.current.ops);
  }, []);

  /**
   * Run one action, then read the lists again and say what it came to: the
   * text the action returns, or why it failed. A handler that answers
   * `success: false` or throws must be visible, not a button that silently
   * does nothing. `key` is the row it runs on; none is a whole list.
   */
  const act = async (key: string | null, action: () => Promise<Notice | null>) => {
    setNotice(null);
    if (key) setBusyId(key);
    else setLoading(true);
    try {
      let outcome: Notice | null;
      try {
        outcome = await action();
      } catch (error) {
        log.error('An Outbox action failed', errorDiagnostic(error));
        outcome = { text: 'That did not work. Please try again.', problem: true };
      }
      const beside = await load();
      if (outcome) setNotice({ ...outcome, beside });
    } finally {
      setBusyId(null);
      setLoading(false);
    }
  };
  const failure = (text: string | undefined, fallback: string): Notice => ({ text: text || fallback, problem: true });

  // Load on mount and poll while the tab is open so retries/drains are visible.
  useEffect(() => {
    load();
    // Live on any outbox change; interval kept only as a slow backstop.
    const off = window.electronAPI.outbox.onChanged?.(load);
    const t = window.setInterval(load, 30000);
    return () => { window.clearInterval(t); off?.(); };
  }, [load]);

  // Human-readable outcome of a retry, so the button never looks like it did
  // nothing. Distinguishes "sent" from "re-queued because SMTP is offline" from
  // "failed again" — the three real cases the user was previously blind to.
  const describeRetry = (
    outcome: 'sent' | 'queued' | 'failed',
    connected: boolean,
    lastError: string | null,
  ): string => {
    if (outcome === 'sent') return 'Message sent.';
    // Not "failing": the server has it, and the row says what that means.
    if (lastError && mayHaveBeenSent({ status: outcome, lastError })) return lastError;
    if (outcome === 'failed') return `Still failing: ${lastError || 'send was rejected'}`;
    return connected
      ? 'Re-queued — retrying now; it will send shortly.'
      : 'Sending (SMTP) is offline — message re-queued and will send automatically when the connection returns.';
  };

  const retrySend = (send: OutboxSend) => act(rowKey('send', send), async () => {
    const res = await window.electronAPI.outbox.retry(send.id, send.accountId);
    if (!res.success || !res.data) return failure(res.error, 'Retry failed');
    const { outcome, connected, lastError } = res.data;
    return { text: describeRetry(outcome, connected, lastError), problem: false };
  });

  const retryAllSends = () => act(null, async () => {
    const res = await window.electronAPI.outbox.retryAll();
    if (!res.success || !res.data) return failure(res.error, 'Retry failed');
    const { retried, maybeSent = 0, connected, drained } = res.data;
    const messages = `${retried} message${retried === 1 ? '' : 's'}`;
    const text = connected
      ? `Retried ${messages}: ${drained.sent} sent, ${drained.queued} still queued, ${drained.failed} failed.`
      : `Sending (SMTP) is offline — ${messages} re-queued; they'll send automatically when the connection returns.`;
    // Left as it is, so that people do not get it twice.
    const left = maybeSent > 0 ? ' What may already have been sent was left alone: Retry beside it sends it again.' : '';
    return { text: text + left, problem: false };
  });

  // Load the full stored content for a send and open the preview modal.
  const openPreview = async (send: OutboxSend) => {
    const { id, accountId } = send;
    setPreviewId(rowKey('send', send));
    setPreview(null);
    setPreviewError(null);
    try {
      const res = await window.electronAPI.outbox.get(id, accountId);
      if (res.success && res.data) setPreview(res.data);
      else setPreviewError(res.error || 'Could not load message');
    } catch (error) {
      log.error('Failed to open a message of the Outbox', errorDiagnostic(error));
      setPreviewError('Could not load message');
    }
  };

  const closePreview = () => { setPreviewId(null); setPreview(null); setPreviewError(null); };
  useEscapeToClose(previewId !== null, closePreview);

  const discardAllSends = async () => {
    const failedCount = sends.filter((s) => s.status === 'failed').length;
    const unsure = sends.some(mayHaveBeenSent) ? ' Those that may already have been sent are not called back.' : '';
    const ok = await confirm({
      title: 'Discard failed messages',
      message: `Discard ${failedCount} failed message${failedCount === 1 ? '' : 's'}? They won't be sent and can't be recovered.${unsure} Queued messages waiting to send are kept.`,
      confirmLabel: 'Discard all',
      cancelLabel: 'Keep them',
    });
    if (!ok) return;
    await act(null, async () => {
      const res = await window.electronAPI.outbox.discardAll();
      return res?.success === false ? failure(res.error, 'The messages could not be discarded.') : null;
    });
  };

  const deleteSend = async (send: OutboxSend) => {
    const ok = await confirm({
      title: 'Discard message',
      message: mayHaveBeenSent(send)
        ? "Discard this message? It won't be sent again, and its text can't be recovered. If it has already been sent, that is not undone."
        : "Discard this message? It won't be sent and can't be recovered.",
      confirmLabel: 'Discard',
      cancelLabel: 'Keep it',
    });
    if (!ok) return;
    // Main leaves a message alone that is being sent at this moment, and says so.
    await act(rowKey('send', send), async () => {
      const res = await window.electronAPI.outbox.delete(send.id, send.accountId);
      return res?.success === false ? failure(res.error, 'The message could not be discarded.') : null;
    });
  };

  const retryAllOps = () => act(null, async () => {
    const res = await window.electronAPI.opQueue.retry();
    return res?.success === false ? failure(res.error, 'Retry failed') : null;
  });

  const retryOp = (op: FailedOperation) => act(rowKey('op', op), async () => {
    const res = await window.electronAPI.opQueue.retryOne(op.id, op.accountId);
    return res?.success === false ? failure(res.error, 'Retry failed') : null;
  });

  const discardAllOps = async () => {
    const ok = await confirm({
      title: 'Discard all failed actions',
      message: `Discard all ${failedOps.length} failed action${failedOps.length === 1 ? '' : 's'}? The emails go back to how they are on the mail server.`,
      confirmLabel: 'Discard all',
      cancelLabel: 'Keep them',
    });
    if (!ok) return;
    await act(null, async () => {
      const res = await window.electronAPI.opQueue.discardAll();
      return res?.success === false ? failure(res.error, 'The actions could not be discarded.') : null;
    });
  };

  const deleteOp = async (op: FailedOperation) => {
    const ok = await confirm({
      title: 'Discard failed action',
      message: 'Discard this failed action? The email goes back to how it is on the mail server.',
      confirmLabel: 'Discard',
      cancelLabel: 'Keep it',
    });
    if (!ok) return;
    await act(rowKey('op', op), async () => {
      const res = await window.electronAPI.opQueue.delete(op.id, op.accountId);
      return res?.success === false ? failure(res.error, 'The action could not be discarded.') : null;
    });
  };

  /** Send a scheduled message now: release the wait and drain it immediately. */
  const sendScheduledNow = (send: OutboxSend) => act(rowKey('send', send), async () => {
    const res = await window.electronAPI.smtp.commitSend(send.id, send.accountId);
    // Refused for good, no longer here, or its account is not open: say so,
    // instead of "Message sent." for a message that was not.
    if (!res?.success) return failure(res?.error, 'The message could not be sent.');
    // Queued (offline, retrying) or deferred still means persisted-and-will-
    // drain, never lost — but not sent yet, so it is not called sent.
    return { text: res.outcome === 'sent' ? 'Message sent.' : 'Sending — it will go out as soon as the server answers.', problem: false };
  });

  /** Move a scheduled message to a new delivery time. */
  const moveScheduled = async (send: OutboxSend, sendAt: number) => {
    await act(rowKey('send', send), async () => {
      const res = await window.electronAPI.smtp.rescheduleSend(send.id, sendAt, send.accountId);
      // moved === false means the drain already has it: say so rather than
      // showing a new time for a message that is already going out. A refusal
      // (its account is not available) says why instead.
      if (res?.success === false) return failure(res.error, 'The message could not be moved.');
      return res?.moved ? null : { text: 'Too late to move this one — it is already on its way.', problem: false };
    });
    setReschedulingId(null);
  };

  /** Cancel a scheduled message outright (it is never sent). */
  const cancelScheduled = async (send: OutboxSend) => {
    const ok = await confirm({
      title: 'Do not send this message?',
      message: "It won't be sent at its time, and its text can't be recovered.",
      confirmLabel: 'Do not send',
      cancelLabel: 'Keep it',
    });
    if (!ok) return;
    await act(rowKey('send', send), async () => {
      const res = await window.electronAPI.smtp.cancelSend(send.id, send.accountId);
      if (res?.success === false) return failure(res.error, 'The message could not be cancelled.');
      return res?.cancelled ? null : { text: 'Too late to cancel — it is already on its way.', problem: false };
    });
  };

  // Read from the SAME classifier the queue drains by, never from the raw row:
  // 'append_pending' with retryCount 0 used to fall through to "Queued" for a
  // message that had already been delivered. (A delivered send never reaches
  // here now — it is not in this list at all — so there is no 'sent' badge.)
  const statusBadge = (send: OutboxSend) => {
    const kind = kindOf(send);
    if (mayHaveBeenSent(send)) {
      return (
        <span className="inline-flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400">
          <AlertCircle className="h-3 w-3" /> May have been sent
        </span>
      );
    }
    if (kind === 'failed') {
      return (
        <span className="inline-flex items-center gap-1 text-xs text-destructive">
          <AlertCircle className="h-3 w-3" /> Failed
        </span>
      );
    }
    if (kind === 'sending') {
      return (
        <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
          <Loader2 className="h-3 w-3 animate-spin" /> Sending
        </span>
      );
    }
    if (send.retryCount > 0) {
      return (
        <span className="inline-flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400">
          <Clock className="h-3 w-3" /> Retrying ({send.retryCount})
        </span>
      );
    }
    // Tried, with nothing to count: the server could not be reached.
    if (send.lastError) {
      return (
        <span className="inline-flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400">
          <Clock className="h-3 w-3" /> Waiting to try again
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
        <Clock className="h-3 w-3" /> Queued
      </span>
    );
  };

  return (
    <>
    {/* Outside the spaced column: a first child of it pushes everything down while a question is open. */}
    {confirmDialog}
    <div className="w-full min-w-0 space-y-6">
      {notice && (
        <div
          role={notice.problem ? 'alert' : 'status'}
          className={`flex items-start gap-2 text-xs border rounded-md px-3 py-2 ${notice.problem
            ? 'text-destructive bg-destructive/10 border-destructive/30'
            : 'text-blue-700 dark:text-blue-300 bg-blue-500/10 border-blue-500/30'}`}
        >
          {notice.problem ? <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" /> : <Info className="h-4 w-4 shrink-0 mt-0.5" />}
          <span className="flex-1">{notice.text}</span>
          <Tooltip content="Close" delayMs={40}>
            <button onClick={() => setNotice(null)} className="opacity-70 hover:opacity-100" aria-label={notice.problem ? 'Dismiss error' : 'Dismiss message'}>
              &times;
            </button>
          </Tooltip>
        </div>
      )}
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border pb-4">
        <div>
          <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wider">
            Outbox
          </h3>
          <p className="text-sm text-muted-foreground mt-1">
            Messages that have not gone out yet, and changes that did not reach the server. A waiting
            message is tried again by itself; a failed one goes out only when you press Retry.
          </p>
        </div>
        <Tooltip content="Refresh" delayMs={40}>
          <button
            onClick={load}
            className="p-2 text-muted-foreground hover:text-foreground hover:bg-muted/50 rounded-md transition-colors"
            aria-label="Refresh outbox"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </Tooltip>
      </div>

      {/* Scheduled sends — waiting on a time the user picked, not on a failure.
          Hidden entirely when there are none, so the Outbox looks unchanged for
          anyone who never schedules anything. */}
      {scheduledSends.length > 0 && (
        <div>
          <h4 className="text-sm font-medium flex items-center gap-2 mb-1">
            <CalendarClock className="h-4 w-4" /> Scheduled ({scheduledSends.length})
          </h4>
          <p className="text-xs text-muted-foreground mb-3">{SEND_LATER_NOTE}</p>
          {/* No `overflow-hidden` here: the "change delivery time" menu is
              absolutely positioned inside a row, and a clipping ancestor hides
              it however high its z-index. The rows round their own outer
              corners instead. */}
          <div className="border border-border rounded-lg divide-y divide-border">
            {scheduledSends.map((send) => {
              const key = rowKey('send', send);
              const from = fromAccountNote(send);
              return (
              <div
                key={key}
                className="flex items-start justify-between px-4 py-3 hover:bg-muted/30 first:rounded-t-lg last:rounded-b-lg"
              >
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-sm truncate">{send.subject || '(no subject)'}</span>
                    <span className="inline-flex items-center gap-1 text-xs text-primary">
                      {/* Stored UTC, rendered in the reader's own zone. */}
                      <CalendarClock className="h-3 w-3" /> {fmtDate(send.scheduledAt ?? send.nextRetryAt ?? send.createdAt)}
                    </span>
                  </div>
                  <div className="text-xs text-muted-foreground mt-1 truncate">
                    {recipientsLine(send)}{from ? ` · ${from}` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-1 ml-4">
                  <Tooltip content="Preview message" delayMs={40}>
                    <button
                      onClick={() => openPreview(send)}
                      className="p-2 text-muted-foreground hover:text-primary hover:bg-primary/10 rounded-md transition-colors"
                      aria-label="Preview message"
                    >
                      <Eye className="h-4 w-4" />
                    </button>
                  </Tooltip>
                  <Tooltip content="Send now" delayMs={40}>
                    <button
                      onClick={() => sendScheduledNow(send)}
                      disabled={busyId === key}
                      className="p-2 text-muted-foreground hover:text-primary hover:bg-primary/10 rounded-md transition-colors disabled:opacity-50"
                      aria-label="Send now"
                    >
                      {busyId === key ? <Loader2 className="h-4 w-4 animate-spin" /> : <SendHorizontal className="h-4 w-4" />}
                    </button>
                  </Tooltip>
                  <div
                    className="relative flex items-center"
                    ref={reschedulingId === key ? rescheduleRef : undefined}
                  >
                    <Tooltip content="Change delivery time" delayMs={40} hidden={reschedulingId === key}>
                      <button
                        onClick={() => setReschedulingId((open) => (open === key ? null : key))}
                        disabled={busyId === key}
                        aria-label="Change delivery time"
                        aria-expanded={reschedulingId === key}
                        className="p-2 text-muted-foreground hover:text-primary hover:bg-primary/10 rounded-md transition-colors disabled:opacity-50"
                      >
                        <Clock className="h-4 w-4" />
                      </button>
                    </Tooltip>
                    {reschedulingId === key && (
                      <SendLaterDropdown
                        direction="down"
                        align="right"
                        onPick={(sendAt) => void moveScheduled(send, sendAt)}
                        onClose={() => setReschedulingId(null)}
                        // Keyed by row: a time typed against one scheduled
                        // message stays with it, and never leaks into another.
                        draft={draftFor(key)}
                        onDraftChange={(patch) => updateDraft(key, patch)}
                      />
                    )}
                  </div>
                  <Tooltip content="Cancel" delayMs={40}>
                    <button
                      onClick={() => cancelScheduled(send)}
                      disabled={busyId === key}
                      className="p-2 text-muted-foreground hover:text-destructive hover:bg-destructive/10 rounded-md transition-colors disabled:opacity-50"
                      aria-label="Cancel scheduled message"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </Tooltip>
                </div>
              </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Pending / failed sends */}
      <div>
        <div className="flex items-center justify-between mb-3">
          <h4 className="text-sm font-medium flex items-center gap-2">
            <Send className="h-4 w-4" /> Messages{unreadable.sends && queuedSends.length === 0 ? '' : ` (${queuedSends.length})`}
          </h4>
          {queuedSends.some((s) => s.status === 'failed') && (
            <div className="flex items-center gap-2">
              {/* Only for mail that did not leave: what may have been sent has a Retry of its own. */}
              {queuedSends.some((s) => s.status === 'failed' && !mayHaveBeenSent(s)) && (
                <button
                  onClick={retryAllSends}
                  disabled={loading}
                  className="text-xs px-3 py-1.5 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 disabled:opacity-50 flex items-center gap-1.5"
                >
                  <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} /> Retry all
                </button>
              )}
              <button
                onClick={discardAllSends}
                disabled={loading}
                className="text-xs px-3 py-1.5 border border-border text-destructive rounded-md hover:bg-destructive/10 disabled:opacity-50 flex items-center gap-1.5"
              >
                <Trash2 className="h-3 w-3" /> Discard all
              </button>
            </div>
          )}
        </div>
        <div className="border border-border rounded-lg overflow-hidden">
          {queuedSends.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-8 text-muted-foreground">
              <Mailbox className="h-8 w-8 mb-2" />
              <p className="text-sm">{unreadable.sends ? 'The Outbox could not be read' : 'Outbox is empty'}</p>
              <p className="text-xs mt-1">
                {unreadable.sends ? 'Messages may be waiting in it. Press Refresh to try again.' : <>Sent messages appear here only if they can&apos;t go out yet</>}
              </p>
            </div>
          ) : (
            <div className="divide-y divide-border">
              {pagedSends.map((send) => {
                const key = rowKey('send', send);
                const from = fromAccountNote(send);
                const kind = kindOf(send);
                // One that has been tried, and waits for its next turn.
                const waiting = kind !== 'failed' && kind !== 'sending' && (send.retryCount > 0 || !!send.lastError);
                const nextTry = waiting ? nextTryText(send, new Date()) : null;
                return (
                <div key={key} className="flex items-start justify-between px-4 py-3 hover:bg-muted/30">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-sm truncate">
                        {send.subject || '(no subject)'}
                      </span>
                      {statusBadge(send)}
                    </div>
                    <div className="text-xs text-muted-foreground mt-1 truncate">
                      {recipientsLine(send)} · {fmtDate(send.createdAt)}{from ? ` · ${from}` : ''}
                    </div>
                    <OutboxWaitReason accountId={send.accountId} lastError={send.lastError} failed={kind === 'failed'} nextTry={nextTry} />
                  </div>
                  <div className="flex items-center gap-1 ml-4">
                    <Tooltip content="Preview message" delayMs={40}>
                      <button
                        onClick={() => openPreview(send)}
                        className="p-2 text-muted-foreground hover:text-primary hover:bg-primary/10 rounded-md transition-colors"
                        aria-label="Preview message"
                      >
                        <Eye className="h-4 w-4" />
                      </button>
                    </Tooltip>
                    {(kind === 'failed' || waiting) && (
                      <Tooltip content="Retry now" delayMs={40}>
                        <button
                          onClick={() => retrySend(send)}
                          disabled={busyId === key}
                          className="p-2 text-muted-foreground hover:text-primary hover:bg-primary/10 rounded-md transition-colors disabled:opacity-50"
                          aria-label="Retry send"
                        >
                          {busyId === key ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                        </button>
                      </Tooltip>
                    )}
                    {/* No bin for one that is being sent: it can no longer be held back. */}
                    {kind !== 'sending' && (
                      <Tooltip content="Discard" delayMs={40}>
                        <button
                          onClick={() => deleteSend(send)}
                          disabled={busyId === key}
                          className="p-2 text-muted-foreground hover:text-destructive hover:bg-destructive/10 rounded-md transition-colors disabled:opacity-50"
                          aria-label="Discard send"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </Tooltip>
                    )}
                  </div>
                </div>
                );
              })}
              {queuedSends.length > PAGE_SIZE && (
                <Paginator
                  page={sendsPage}
                  pageSize={PAGE_SIZE}
                  count={pagedSends.length}
                  total={queuedSends.length}
                  hasMore={(sendsPage + 1) * PAGE_SIZE < queuedSends.length}
                  loading={loading}
                  onGoToPage={(p) => setSendsPage(Math.max(0, p))}
                />
              )}
            </div>
          )}
        </div>
        {/* Delivered, but the Sent copy hasn't been filed yet (IMAP offline
            when SMTP accepted it). Said plainly instead of listed above, so
            nobody reads a delivered message as one still waiting to go. */}
        {deliveredSends.length > 0 && (
          <p className="text-xs text-muted-foreground mt-2 flex items-start gap-1.5">
            <Check className="h-3.5 w-3.5 shrink-0 mt-px text-emerald-600 dark:text-emerald-400" />
            <span>
              {deliveredSends.length === 1
                ? '1 message has been sent'
                : `${deliveredSends.length} messages have been sent`}{' '}
              and {deliveredSends.length === 1 ? 'is' : 'are'} in your Sent folder — filing the
              server-side copy finishes on its own once IMAP reconnects.
            </span>
          </p>
        )}
      </div>

      {/* Failed IMAP operations */}
      <div>
        <div className="flex items-center justify-between mb-3">
          <h4 className="text-sm font-medium flex items-center gap-2">
            <AlertCircle className="h-4 w-4" /> Failed actions{unreadable.ops && failedOps.length === 0 ? '' : ` (${failedOps.length}${mayBeMore(failedOps) ? '+' : ''})`}
          </h4>
          {failedOps.length > 0 && (
            <div className="flex items-center gap-2">
              <button
                onClick={retryAllOps}
                disabled={loading}
                className="text-xs px-3 py-1.5 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 disabled:opacity-50 flex items-center gap-1.5"
              >
                <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} /> Retry all
              </button>
              <button
                onClick={discardAllOps}
                disabled={loading}
                className="text-xs px-3 py-1.5 border border-border text-destructive rounded-md hover:bg-destructive/10 disabled:opacity-50 flex items-center gap-1.5"
              >
                <Trash2 className="h-3 w-3" /> Discard all
              </button>
            </div>
          )}
        </div>
        <p className="text-xs text-muted-foreground mb-2">
          Changes the mail server did not accept, or that could not reach it.
        </p>
        <div className="border border-border rounded-lg overflow-hidden">
          {failedOps.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-6 text-muted-foreground">
              <p className="text-sm">{unreadable.ops ? 'Failed actions could not be read. Press Refresh to try again.' : 'No failed actions'}</p>
            </div>
          ) : (
            <div className="divide-y divide-border">
              {pagedFailed.map((op) => (
                <div key={rowKey('op', op)} className="flex items-start justify-between px-4 py-3 hover:bg-muted/30">
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium">
                      {describeOp(op)} <span className="text-xs text-muted-foreground">in {op.folderName}{op.otherAccount ? ` · ${otherAccountOf(op)}` : ''}</span>
                    </div>
                    <div className="truncate text-xs text-muted-foreground mt-1">{aboutOp(op)}</div>
                    {/* What failed, in main's fixed words (the IMAP response
                        code when the server named one), never its reply. */}
                    {op.lastError && (
                      <p className="text-xs text-destructive mt-1 break-all" title={op.lastError}>
                        {op.lastError}
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-1 ml-4">
                    <Tooltip content="Retry now" delayMs={40}>
                      <button
                        onClick={() => retryOp(op)}
                        disabled={busyId === rowKey('op', op)}
                        className="p-2 text-muted-foreground hover:text-primary hover:bg-primary/10 rounded-md transition-colors disabled:opacity-50"
                        aria-label="Retry failed action"
                      >
                        {busyId === rowKey('op', op) ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                      </button>
                    </Tooltip>
                    <Tooltip content="Discard" delayMs={40}>
                      <button
                        onClick={() => deleteOp(op)}
                        disabled={busyId === rowKey('op', op)}
                        className="p-2 text-muted-foreground hover:text-destructive hover:bg-destructive/10 rounded-md transition-colors disabled:opacity-50"
                        aria-label="Discard failed action"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </Tooltip>
                  </div>
                </div>
              ))}
              {failedOps.length > PAGE_SIZE && (
                <Paginator
                  page={failedPage}
                  pageSize={PAGE_SIZE}
                  count={pagedFailed.length}
                  total={failedOps.length}
                  hasMore={(failedPage + 1) * PAGE_SIZE < failedOps.length}
                  loading={loading}
                  onGoToPage={(p) => setFailedPage(Math.max(0, p))}
                />
              )}
            </div>
          )}
        </div>
      </div>

      {/* Message preview — what content is actually queued for this send. */}
      {previewId !== null && (
        <div
          className="fixed inset-0 !m-0 z-[200] flex items-center justify-center bg-black/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Message preview"
          onClick={closePreview}
        >
          <div
            className="bg-card border border-border rounded-xl shadow-xl w-full max-w-2xl max-h-[85vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-border">
              <h4 className="text-sm font-semibold flex items-center gap-2">
                <Eye className="h-4 w-4" /> Message preview
              </h4>
              <Tooltip content="Close" delayMs={40}>
                <button
                  onClick={closePreview}
                  className="p-1.5 text-muted-foreground hover:text-foreground hover:bg-muted/50 rounded-md transition-colors"
                  aria-label="Close preview"
                >
                  <X className="h-4 w-4" />
                </button>
              </Tooltip>
            </div>
            <div className="flex-1 overflow-y-auto">
              {previewError ? (
                <div className="flex items-center gap-2 text-sm text-destructive p-6">
                  <AlertCircle className="h-4 w-4 shrink-0" /> {previewError}
                </div>
              ) : !preview ? (
                <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground p-10">
                  <Loader2 className="h-4 w-4 animate-spin" /> Loading…
                </div>
              ) : (
                <div className="p-4 space-y-3">
                  {/* Headers */}
                  <div className="space-y-1 text-sm">
                    <div className="flex gap-2">
                      <span className="text-muted-foreground w-16 shrink-0">To</span>
                      <span className="flex-1 break-words">{preview.to.join(', ') || '(none)'}</span>
                    </div>
                    {preview.cc.length > 0 && (
                      <div className="flex gap-2">
                        <span className="text-muted-foreground w-16 shrink-0">Cc</span>
                        <span className="flex-1 break-words">{preview.cc.join(', ')}</span>
                      </div>
                    )}
                    {preview.bcc.length > 0 && (
                      <div className="flex gap-2">
                        <span className="text-muted-foreground w-16 shrink-0">Bcc</span>
                        <span className="flex-1 break-words">{preview.bcc.join(', ')}</span>
                      </div>
                    )}
                    <div className="flex gap-2">
                      <span className="text-muted-foreground w-16 shrink-0">Subject</span>
                      <span className="flex-1 font-medium break-words">{preview.subject || '(no subject)'}</span>
                    </div>
                  </div>

                  {/* Attachments */}
                  {preview.attachments.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 border-t border-border pt-3">
                      {preview.attachments.map((att, i) => (
                        <span
                          key={i}
                          className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-muted/50 border border-border text-xs text-muted-foreground"
                        >
                          <Paperclip className="h-3 w-3" />
                          <span className="truncate max-w-[220px]">{att.filename}</span>
                          {att.size > 0 && <span className="opacity-70">({prettyBytes(att.size)})</span>}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Body — render the composed HTML faithfully; fall back to text.
                      Remote images stay blocked until "Load images": a reply or
                      forward carries the ORIGINAL sender's HTML, tracking pixel
                      included (CASA M-4). */}
                  <div className="border-t border-border pt-3">
                    {preview.htmlBody ? (
                      <SandboxedEmailBody html={preview.htmlBody} transparentCanvas />
                    ) : (
                      <pre className="text-sm whitespace-pre-wrap break-words font-sans text-foreground/90">
                        {preview.body || '(empty message)'}
                      </pre>
                    )}
                  </div>

                  {preview.lastError && (
                    <div className="flex items-start gap-2 text-xs text-destructive bg-destructive/10 border border-destructive/30 rounded-md px-3 py-2">
                      <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                      <span className="flex-1 break-words">{preview.lastError}</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
    </>
  );
}
