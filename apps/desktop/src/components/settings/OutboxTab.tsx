import { classifySend } from '@sarvinbox/core/send-status';
import { CalendarClock, Check, Loader2, Trash2, RefreshCw, AlertCircle, Send, SendHorizontal, Clock, Mailbox, Eye, Paperclip, X, Info } from 'lucide-react';
import prettyBytes from 'pretty-bytes';
import { useState, useEffect, useCallback, useRef } from 'react';

import { useClickAway } from '../../hooks/useClickAway';
import { useSendLaterDrafts } from '../../hooks/useSendLaterDrafts';
import { useConfirm } from '../ConfirmDialog';
import { Paginator } from '../email-list/Paginator';
import { SandboxedEmailBody } from '../SandboxedEmailBody';
import { SendLaterDropdown } from '../SendLaterDropdown';
import { Tooltip } from '../Tooltip';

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
  type: string;
  folderPath: string;
  uid: number;
  status: string;
  retryCount: number;
  lastError: string | null;
  /** The IMAP command we sent (dead-lettered ops); null on connection failures. */
  attemptedCommand?: string | null;
  /** The server's raw NO/BAD reply; null when there was no server response. */
  serverResponse?: string | null;
  data?: any;
  createdAt: number;
}

const fmtDate = (secs: number) => new Date(secs * 1000).toLocaleString();

/** One row of one account's outbox (or failed actions): its id alone is not unique across accounts. */
const rowKey = (kind: 'send' | 'op', row: { id: number; accountId: string | null }): string =>
  `${kind}:${row.accountId ?? ''}:${row.id}`;

/** The line that says a send is another account's, or nothing for the active account's. */
const fromAccountNote = (send: OutboxSend): string | null =>
  send.otherAccount ? `From ${send.accountEmail || 'another account'}` : null;

/** Human, product-language summary of what the action was trying to do. */
const describeOp = (op: FailedOperation): string => {
  const cats = Array.isArray(op.data?.categories)
    ? op.data.categories.map((c: any) => c?.name || c?.slug || c).filter(Boolean).join(', ')
    : '';
  switch (op.type) {
    case 'applyCategoryLabel': return cats ? `Apply label “${cats}”` : 'Apply category label';
    case 'removeGmailLabels': return 'Remove stale labels';
    case 'markRead': return 'Mark as read';
    case 'markUnread': return 'Mark as unread';
    case 'setFlags': return 'Update flags';
    case 'move': return `Move to ${op.data?.targetFolder || op.data?.destination || 'another folder'}`;
    case 'delete': return 'Delete message';
    case 'star': return 'Star message';
    case 'unstar': return 'Unstar message';
    default: return op.type;
  }
};

export function OutboxTab() {
  const { confirm, confirmDialog } = useConfirm();
  const [sends, setSends] = useState<OutboxSend[]>([]);
  const [failedOps, setFailedOps] = useState<FailedOperation[]>([]);
  const [loading, setLoading] = useState(false);
  // The row an action is running on (rowKey): ids repeat across accounts.
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // Transient, non-error outcome of the last retry ("Sent.", "SMTP offline —
  // re-queued…"), so the retry button always visibly reports what happened.
  const [actionInfo, setActionInfo] = useState<string | null>(null);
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
  // A new time typed for a row outlives the menu closing on it — the same
  // preservation the composer gets, kept per row so they cannot collide.
  const { draftFor, updateDraft } = useSendLaterDrafts();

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

  // Run a mutating outbox/queue action, surfacing any IPC failure instead of
  // swallowing it (a handler returning { success:false } or throwing must be
  // visible, not a button that silently does nothing).
  const runAction = useCallback(
    async (fn: () => Promise<{ success: boolean; error?: string } | void>) => {
      setActionError(null);
      try {
        const res = await fn();
        if (res && res.success === false) {
          setActionError(res.error || 'Action failed');
          return false;
        }
        return true;
      } catch (err) {
        setActionError((err as Error)?.message || 'Action failed');
        return false;
      }
    },
    [],
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [sendsRes, opsRes] = await Promise.all([
        window.electronAPI.outbox.list(),
        window.electronAPI.opQueue.failed(),
      ]);
      if (sendsRes.success && sendsRes.data) {
        setSends(Array.isArray(sendsRes.data) ? sendsRes.data : []);
      }
      if (opsRes.success && opsRes.data) {
        setFailedOps(Array.isArray(opsRes.data) ? opsRes.data : []);
      }
    } catch (error) {
      console.error('Failed to load outbox:', error);
    } finally {
      setLoading(false);
    }
  }, []);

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
    if (outcome === 'failed') return `Still failing: ${lastError || 'send was rejected'}`;
    return connected
      ? 'Re-queued — retrying now; it will send shortly.'
      : 'Sending (SMTP) is offline — message re-queued and will send automatically when the connection returns.';
  };

  const retrySend = async (send: OutboxSend) => {
    const { id, accountId } = send;
    setBusyId(rowKey('send', send));
    setActionError(null);
    setActionInfo(null);
    try {
      const res = await window.electronAPI.outbox.retry(id, accountId);
      if (res.success && res.data) {
        const { outcome, connected, lastError } = res.data;
        setActionInfo(describeRetry(outcome, connected, lastError));
      } else if (res.success === false) {
        setActionError(res.error || 'Retry failed');
      }
      await load();
    } catch (err) {
      setActionError((err as Error)?.message || 'Retry failed');
    } finally {
      setBusyId(null);
    }
  };

  const retryAllSends = async () => {
    setLoading(true);
    setActionInfo(null);
    try {
      const res = await window.electronAPI.outbox.retryAll();
      if (res.success && res.data) {
        const { retried, connected, drained } = res.data;
        setActionInfo(
          connected
            ? `Retried ${retried} message${retried === 1 ? '' : 's'}: ${drained.sent} sent, ${drained.queued} still queued, ${drained.failed} failed.`
            : `Sending (SMTP) is offline — ${retried} message${retried === 1 ? '' : 's'} re-queued; they'll send automatically when the connection returns.`,
        );
      } else if (res.success === false) {
        setActionError(res.error || 'Retry failed');
      }
      await load();
    } finally {
      setLoading(false);
    }
  };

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
    } catch (err) {
      setPreviewError((err as Error)?.message || 'Could not load message');
    }
  };

  const closePreview = () => { setPreviewId(null); setPreview(null); setPreviewError(null); };

  const discardAllSends = async () => {
    const failedCount = sends.filter((s) => s.status === 'failed').length;
    const ok = await confirm({
      title: 'Discard failed messages',
      message: `Discard ${failedCount} failed message${failedCount === 1 ? '' : 's'}? They won't be sent and can't be recovered. Queued messages waiting to send are kept.`,
      confirmLabel: 'Discard all',
    });
    if (!ok) return;
    setLoading(true);
    try {
      await runAction(() => window.electronAPI.outbox.discardAll());
      await load();
    } finally {
      setLoading(false);
    }
  };

  const deleteSend = async (send: OutboxSend) => {
    const { id, accountId } = send;
    const ok = await confirm({
      title: 'Discard message',
      message: "Discard this queued message? It won't be sent and can't be recovered.",
      confirmLabel: 'Discard',
    });
    if (!ok) return;
    setBusyId(rowKey('send', send));
    try {
      // Only drop the row from the list when main really discarded it — that
      // row: another account's send with the same id stays.
      if (await runAction(() => window.electronAPI.outbox.delete(id, accountId))) {
        setSends(prev => prev.filter(s => rowKey('send', s) !== rowKey('send', send)));
      }
    } finally {
      setBusyId(null);
    }
  };

  const retryAllOps = async () => {
    setLoading(true);
    try {
      await runAction(() => window.electronAPI.opQueue.retry());
      await load();
    } finally {
      setLoading(false);
    }
  };

  const retryOp = async (op: FailedOperation) => {
    const { id, accountId } = op;
    setBusyId(rowKey('op', op));
    try {
      await runAction(() => window.electronAPI.opQueue.retryOne(id, accountId));
      await load();
    } finally {
      setBusyId(null);
    }
  };

  const discardAllOps = async () => {
    const ok = await confirm({
      title: 'Discard all failed actions',
      message: `Discard all ${failedOps.length} failed action${failedOps.length === 1 ? '' : 's'}? They won't be retried and can't be recovered.`,
      confirmLabel: 'Discard all',
    });
    if (!ok) return;
    setLoading(true);
    try {
      await runAction(() => window.electronAPI.opQueue.discardAll());
      await load();
    } finally {
      setLoading(false);
    }
  };

  const deleteOp = async (op: FailedOperation) => {
    const { id, accountId } = op;
    const ok = await confirm({
      title: 'Discard failed action',
      message: "Discard this failed action? It won't be retried.",
      confirmLabel: 'Discard',
    });
    if (!ok) return;
    setBusyId(rowKey('op', op));
    try {
      if (await runAction(() => window.electronAPI.opQueue.delete(id, accountId))) {
        setFailedOps(prev => prev.filter(o => rowKey('op', o) !== rowKey('op', op)));
      }
    } finally {
      setBusyId(null);
    }
  };

  /** Send a scheduled message now: release the wait and drain it immediately. */
  const sendScheduledNow = async (send: OutboxSend) => {
    const { id, accountId } = send;
    setBusyId(rowKey('send', send));
    setActionError(null);
    try {
      const res = await window.electronAPI.smtp.commitSend(id, accountId);
      if (res?.success) {
        // Queued (offline, retrying) or deferred still means persisted-and-will-
        // drain, never lost — but not sent yet, so it is not called sent.
        setActionInfo(res.outcome === 'sent' ? 'Message sent.' : 'Sending — it will go out as soon as the server answers.');
      } else {
        // Refused for good, no longer here, or its account is not open: say
        // so, instead of "Message sent." for a message that was not.
        setActionError(res?.error || 'The message could not be sent.');
      }
      await load();
    } catch (error) {
      setActionError((error as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  /** Move a scheduled message to a new delivery time. */
  const moveScheduled = async (send: OutboxSend, sendAt: number) => {
    const { id, accountId } = send;
    setBusyId(rowKey('send', send));
    setActionError(null);
    try {
      const res = await window.electronAPI.smtp.rescheduleSend(id, sendAt, accountId);
      // moved === false means the drain already has it: say so rather than
      // showing a new time for a message that is already going out. A refusal
      // (its account is not available) says why instead.
      if (res?.success === false) setActionError(res.error || 'The message could not be moved.');
      else if (!res?.moved) setActionInfo('Too late to move this one — it is already on its way.');
      await load();
    } catch (error) {
      setActionError((error as Error).message);
    } finally {
      setBusyId(null);
      setReschedulingId(null);
    }
  };

  /** Cancel a scheduled message outright (it is never sent). */
  const cancelScheduled = async (send: OutboxSend) => {
    const { id, accountId } = send;
    const ok = await confirm({
      title: 'Cancel scheduled message',
      message: "Cancel this scheduled message? It won't be sent, and the text can't be recovered.",
      confirmLabel: 'Cancel message',
    });
    if (!ok) return;
    setBusyId(rowKey('send', send));
    setActionError(null);
    try {
      const res = await window.electronAPI.smtp.cancelSend(id, accountId);
      if (res?.success === false) setActionError(res.error || 'The message could not be cancelled.');
      else if (!res?.cancelled) setActionInfo('Too late to cancel — it is already on its way.');
      await load();
    } catch (error) {
      setActionError((error as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  // Read from the SAME classifier the queue drains by, never from the raw row:
  // 'append_pending' with retryCount 0 used to fall through to "Queued" for a
  // message that had already been delivered. (A delivered send never reaches
  // here now — it is not in this list at all — so there is no 'sent' badge.)
  const statusBadge = (send: OutboxSend) => {
    const kind = kindOf(send);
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
    return (
      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
        <Clock className="h-3 w-3" /> Queued
      </span>
    );
  };

  return (
    <div className="w-full min-w-0 space-y-6">
      {confirmDialog}
      {actionError && (
        <div className="flex items-start gap-2 text-xs text-destructive bg-destructive/10 border border-destructive/30 rounded-md px-3 py-2">
          <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
          <span className="flex-1">{actionError}</span>
          <button
            onClick={() => setActionError(null)}
            className="text-destructive/70 hover:text-destructive"
            aria-label="Dismiss error"
          >
            &times;
          </button>
        </div>
      )}
      {actionInfo && (
        <div className="flex items-start gap-2 text-xs text-blue-700 dark:text-blue-300 bg-blue-500/10 border border-blue-500/30 rounded-md px-3 py-2">
          <Info className="h-4 w-4 shrink-0 mt-0.5" />
          <span className="flex-1">{actionInfo}</span>
          <button
            onClick={() => setActionInfo(null)}
            className="text-blue-700/70 hover:text-blue-700 dark:text-blue-300/70 dark:hover:text-blue-300"
            aria-label="Dismiss message"
          >
            &times;
          </button>
        </div>
      )}
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border pb-4">
        <div>
          <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wider">
            Outbox
          </h3>
          <p className="text-sm text-muted-foreground mt-1">
            Messages waiting to send and actions that failed to sync. Everything here retries
            automatically when your connection returns.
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
          <h4 className="text-sm font-medium flex items-center gap-2 mb-3">
            <CalendarClock className="h-4 w-4" /> Scheduled ({scheduledSends.length})
          </h4>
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
                    To: {send.to || '(unknown)'}{from ? ` · ${from}` : ''}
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
            <Send className="h-4 w-4" /> Messages ({queuedSends.length})
          </h4>
          {queuedSends.some((s) => s.status === 'failed') && (
            <div className="flex items-center gap-2">
              <button
                onClick={retryAllSends}
                disabled={loading}
                className="text-xs px-3 py-1.5 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 disabled:opacity-50 flex items-center gap-1.5"
              >
                <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} /> Retry all
              </button>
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
              <p className="text-sm">Outbox is empty</p>
              <p className="text-xs mt-1">Sent messages appear here only if they can&apos;t go out yet</p>
            </div>
          ) : (
            <div className="divide-y divide-border">
              {pagedSends.map((send) => {
                const key = rowKey('send', send);
                const from = fromAccountNote(send);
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
                      To: {send.to || '(unknown)'} · {fmtDate(send.createdAt)}{from ? ` · ${from}` : ''}
                    </div>
                    {send.lastError && (
                      <p className="text-xs text-destructive mt-1 truncate" title={send.lastError}>
                        {send.lastError}
                      </p>
                    )}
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
                    {send.status === 'failed' && (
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
            <AlertCircle className="h-4 w-4" /> Failed actions ({failedOps.length}{failedOps.length >= 200 ? '+' : ''})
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
          Read/star/move/delete changes that couldn&apos;t reach the server after several tries.
        </p>
        <div className="border border-border rounded-lg overflow-hidden">
          {failedOps.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-6 text-muted-foreground">
              <p className="text-sm">No failed actions</p>
            </div>
          ) : (
            <div className="divide-y divide-border">
              {pagedFailed.map((op) => (
                <div key={rowKey('op', op)} className="flex items-start justify-between px-4 py-3 hover:bg-muted/30">
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium">
                      {describeOp(op)} <span className="text-xs text-muted-foreground">in {op.folderPath}</span>
                    </div>
                    <div className="text-xs text-muted-foreground mt-1">
                      {/* A delete queued by Message-ID alone carries no UID (its key is negative). */}
                      {op.type} · {op.uid > 0 ? `UID ${op.uid}` : 'by Message-ID'} · {op.retryCount} retries · {fmtDate(op.createdAt)}
                    </div>
                    {/* What we sent → what the server said. For a pure connection
                        failure there's no command/response, so the message
                        ("Connection not available") is shown on its own. */}
                    {op.attemptedCommand && (
                      <p className="text-xs mt-1 break-all">
                        <span className="text-muted-foreground">Sent: </span>
                        <code className="text-foreground/80">{op.attemptedCommand}</code>
                      </p>
                    )}
                    {op.serverResponse ? (
                      <p className="text-xs text-destructive mt-1 break-all">
                        <span className="text-muted-foreground">Server: </span>{op.serverResponse}
                      </p>
                    ) : op.lastError && (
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
          className="fixed inset-0 z-[200] flex items-center justify-center bg-black/40 p-4"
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
  );
}
