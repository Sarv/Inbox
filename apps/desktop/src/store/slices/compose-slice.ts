import type { EmailRecord, SendAttachment } from '@sarvinbox/core';
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';

import { readUndoSendDelayMs } from '../../utils/app-settings';
import { AttachmentNotSentError, reportSendFailure } from '../../utils/send-failure';
import { effectiveSmtpConfig } from '../helpers';
import type { ComposeSlice, RestoreDraft, SliceCreator } from '../types';

const log = createLogger('ComposeSlice');

/** A Message-ID is `<...>`; a row id is `<base36>-<hex>` (see core's generateId). */
export function looksLikeMessageId(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith('<') && trimmed.endsWith('>');
}

/** Bare form of a Message-ID, so `<x@y>` and `x@y` compare equal. */
const bareMessageId = (value: string | null | undefined): string =>
  (value ?? '').trim().replace(/^<|>$/g, '');

/**
 * Resolve the mail being replied to, by EITHER its row id or its RFC Message-ID.
 *
 * The two composers identify the parent differently: the popup composer passes
 * `replyToEmail.id` (a row id) while the inline reply passes the parent's real
 * Message-ID — deliberately, because that is what has to go into the outgoing
 * In-Reply-To header and what `markThreadRepliesAnswered` looks the parent up by.
 * This lookup used to match on row id only, so the inline path never found its
 * parent and the optimistic sent row was invented into a `local-thread-<ts>` of
 * its own. That row then became the newest message in the open conversation,
 * which (a) hid the send from the thread it belongs to and (b) defeated the
 * "this thread is handled" suppression keyed by thread id — so the just-sent
 * draft immediately re-opened in the composer underneath the sent mail. It also
 * left the outgoing message with no References header at all.
 */
export function findReplyTarget<T extends { id: string; messageId?: string | null }>(
  candidates: readonly T[] | null | undefined,
  inReplyTo: string,
): T | null {
  if (!candidates?.length) return null;
  const target = bareMessageId(inReplyTo);
  if (!target) return null;
  return candidates.find((e) => e.id === inReplyTo || bareMessageId(e.messageId) === target) ?? null;
}

/**
 * Thread the optimistic sent row joins.
 *
 * A parent with no thread of its own is still a thread — its own row id — and
 * anchoring the send there keeps it in the conversation the user is looking at.
 * Falling through to the invented `local-thread-<ts>` in that case would put the
 * sent mail in a thread nothing else belongs to, which is what defeated the
 * draft suppression keyed by thread id.
 */
export function optimisticThreadId(
  replyTarget: { id: string; threadId?: string | null } | null | undefined,
  fallback: string,
): string {
  if (!replyTarget) return fallback;
  return replyTarget.threadId || replyTarget.id || fallback;
}

/** Match the bytes SMTP will send without importing Node's Buffer in the renderer. */
function attachmentByteLength(file: SendAttachment): number {
  if (typeof file.content !== 'string') return file.content.byteLength;
  if (file.encoding === 'base64') {
    const unpadded = file.content.replace(/\s/g, '').replace(/=+$/, '');
    return Math.floor(unpadded.length * 3 / 4);
  }
  return new TextEncoder().encode(file.content).byteLength;
}

// Flush function for the current pendingSend. Held at module level (the
// PendingSend type lives in types.ts) so a newer send can fire the previous
// delayed send immediately instead of silently cancelling it. Cleared by
// undoSend (intentional cancel) and when the timeout fires naturally.
let pendingFlush: ((early?: boolean) => Promise<void>) | null = null;

/**
 * What reopens the composer a send came from, holding what it held: the inline
 * reply or forward through `restoreDraft` (the thread view seeds itself from
 * it), the popup by reopening the compose window too (App hands it the draft).
 */
const reopenComposer = (draft: RestoreDraft) => ({
  restoreDraft: draft,
  ...(draft.isInline === false ? { compose: { isOpen: true, mode: draft.mode, replyToEmail: draft.replyToEmail } } : {}),
});

export const createComposeSlice: SliceCreator<ComposeSlice> = (set, get) => ({
  compose: {
    isOpen: false,
    mode: 'new',
    replyToEmail: undefined,
  },
  sendingStatus: 'idle',
  pendingSend: null,
  restoreDraft: null,

  openCompose: (mode, replyToEmail, draftBody) => {
    set({
      compose: {
        isOpen: true,
        mode,
        replyToEmail,
        draftBody,
      },
    });
  },

  editDraftInComposer: (draft) => {
    // A standalone draft opens as a full compose window (Gmail-style) so the user
    // can edit the subject/recipients — a reply box has no subject field.
    set({
      compose: {
        isOpen: true,
        mode: 'new',
        replyToEmail: undefined,
        draftBody: undefined,
        draft,
      },
    });
  },

  closeCompose: () => {
    set({
      compose: {
        isOpen: false,
        mode: 'new',
        replyToEmail: undefined,
        draftBody: undefined,
      },
    });
  },

  clearRestoreDraft: () => {
    set({ restoreDraft: null });
  },

  undoSend: async () => {
    const { pendingSend, threadEmails } = get();
    if (!pendingSend) return;

    // Cancel the local commit timer (intentional — do NOT commit).
    clearTimeout(pendingSend.timeoutId);
    pendingFlush = null;

    // Cancel the HELD outbox send. This only succeeds while it's still held; if the
    // window already elapsed and it committed, the mail is on its way and we accept
    // that (a delivered mail beats a lost one). We NEVER deleted the draft yet
    // (deletion is deferred to commit), so nothing the user typed is lost either way.
    let cancelled = true;
    if (pendingSend.sendId != null) {
      try {
        const r = await window.electronAPI.smtp.cancelSend(pendingSend.sendId, pendingSend.accountId ?? null);
        cancelled = !!r?.cancelled;
      } catch (err) {
        console.warn('[Store] Undo cancelSend failed:', err);
        cancelled = false;
      }
    }

    if (!cancelled) {
      // Too late to unsend — leave the optimistic row and let it settle as sent.
      set({ pendingSend: null, sendingStatus: 'sent' });
      setTimeout(() => set({ sendingStatus: 'idle' }), 1500);
      console.log('[Store] Undo send — too late, message already committed to outbox');
      return;
    }

    // Remove optimistic email from thread; the draft is untouched in the DB, so the
    // reopened composer restores it with nothing lost.
    const filtered = threadEmails.filter(e => e.id !== pendingSend.optimisticEmailId);
    set({
      threadEmails: filtered,
      pendingSend: null,
      sendingStatus: 'idle',
      ...reopenComposer(pendingSend.draft),
    });

    console.log('[Store] Undo send — cancelled held outbox send, restoring draft');
  },

  sendEmail: async (options) => {
    const { smtpConnected, imapConfig, threadEmails, accounts, activeAccountId } = get();

    if (!imapConfig) {
      throw new Error('No account configured');
    }

    // Send AS — for a reply/forward to a mail from a non-active account (unified
    // "All Inboxes"), send FROM that account: its SMTP, its outbox, its identity.
    // The caller passes options.accountId (the mail's owning account).
    const sendAsId = options.accountId;
    const crossAccount = !!sendAsId && sendAsId !== activeAccountId;
    const sendingAccount = crossAccount ? accounts.find((a) => a.id === sendAsId) : null;
    const fromAddr = (crossAccount ? sendingAccount?.email : imapConfig?.username) || '';

    // Best-effort SMTP connect. Never throw on failure: the send persists in the
    // (per-account) outbox and retries once connected — so it's never lost.
    if (crossAccount) {
      // OAuth accounts derive their SMTP (smtp.gmail.com + token, immune to the
      // same-email crossing); password accounts use their verified stored config.
      const smtpCfg = effectiveSmtpConfig(sendingAccount) as any;
      if (smtpCfg) {
        try {
          // The sending account's config is stripped of its password; main
          // injects the vaulted one for this account (only for its saved host),
          // and the OAuth token for OAuth accounts.
          await window.electronAPI.smtp.connectFor(sendAsId!, smtpCfg);
        } catch (error) {
          console.warn('[Store] Cross-account SMTP connect failed; send will be queued:', error);
        }
      } else {
        console.warn('[Store] Sending account has no verified SMTP; send will be queued to its outbox');
      }
    } else if (!smtpConnected) {
      try {
        await get().connectSmtp();
      } catch (error) {
        console.warn('[Store] SMTP auto-connect failed; send will be queued to the outbox:', error);
      }
    }

    // A live pendingSend means the PREVIOUS email's delayed smtp.send hasn't
    // fired yet — flush it immediately rather than cancelling it, otherwise
    // sending twice within the undo window silently loses the first email.
    const existingPending = get().pendingSend;
    if (existingPending) {
      clearTimeout(existingPending.timeoutId);
      const prevFlush = pendingFlush;
      pendingFlush = null;
      set({ pendingSend: null });
      if (prevFlush) {
        prevFlush(true).catch((err) => {
          console.error('[Store] Failed to flush previous pending send:', err);
        });
      }
    }

    // --- Unified Delayed Send with Undo ---

    // Find target if we are replying/forwarding to something
    let replyTarget: any = null;
    if (options.inReplyTo) {
      replyTarget = findReplyTarget(threadEmails, options.inReplyTo)
        ?? findReplyTarget(get().emails, options.inReplyTo);

      // Only the DB can resolve a row id we don't hold; a Message-ID is not a
      // key this endpoint understands, so asking it would just log a failure.
      if (!replyTarget && !looksLikeMessageId(options.inReplyTo)) {
        try {
          const res = await window.electronAPI.emails.get(options.inReplyTo);
          if (res.success && res.data) replyTarget = res.data;
        } catch (e) {
          console.warn('[Store] Failed to fetch reply target:', e);
        }
      }
    }

    let inReplyToMessageId = options.inReplyTo;
    let references: string[] | undefined;

    if (replyTarget?.messageId) {
      inReplyToMessageId = replyTarget.messageId;
      const refString = replyTarget.references ? `${replyTarget.references} ${replyTarget.messageId}` : replyTarget.messageId;
      references = refString.split(' ').filter(Boolean);
    }

    // Add optimistic sent email to thread immediately
    const optimisticId = `sent-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const now = Math.floor(Date.now() / 1000);
    // The held send appears in both readers before SMTP writes its Sent mirror.
    // Encrypted sends keep their plaintext files inside the outgoing envelope.
    const optimisticAttachments = options.pgp?.encrypt ? [] : (options.attachments ?? []);

    const sentEmail: EmailRecord = {
      id: optimisticId,
      messageId: `<pending-${Date.now()}@local>`,
      threadId: optimisticThreadId(replyTarget, `local-thread-${Date.now()}`),
      folderId: 'sent',
      uid: 0,
      subject: options.subject,
      fromName: fromAddr.split('@')[0] || 'Me',
      fromAddress: fromAddr,
      toAddress: Array.isArray(options.to) ? options.to.join(', ') : options.to,
      toNames: null,
      ccAddress: options.cc ? (Array.isArray(options.cc) ? options.cc.join(', ') : options.cc) : null,
      ccNames: null,
      bccAddress: options.bcc ? (Array.isArray(options.bcc) ? options.bcc.join(', ') : options.bcc) : null,
      bccNames: null,
      replyTo: null,
      date: now,
      receivedDate: now,
      rawBody: options.htmlBody || options.body,
      cleanBody: options.body,
      contentType: options.htmlBody ? 'html' : 'text',
      contentHash: '',
      inReplyTo: inReplyToMessageId || null,
      references: references ? references.join(' ') : null,
      tags: '|read|',
      priority: null,
      hasAttachments: optimisticAttachments.length > 0,
      attachmentCount: optimisticAttachments.length,
      attachmentNames: optimisticAttachments.length ? JSON.stringify(optimisticAttachments.map((file) => file.filename)) : '',
      attachmentSizes: JSON.stringify(optimisticAttachments.map(attachmentByteLength)),
      hasEmbedding: false,
      embeddingLastGenerated: null,
      createdAt: now,
      updatedAt: now,
    };

    // A scheduled mail has NOT been sent, so it gets no optimistic row in the
    // thread — showing one would claim a delivery that is hours away, and the
    // real Sent copy appears when it actually goes out.
    const scheduledAt = typeof options.sendAt === 'number' ? Math.floor(options.sendAt) : null;
    if (scheduledAt === null) {
      const newThreadEmails = [...get().threadEmails, sentEmail];
      set({ threadEmails: newThreadEmails });
      console.log('[Store] Added optimistic sent email to thread');
    }

    // Store draft info and schedule actual send after delay
    const { draft, draftCleanup, ...sendOptions } = options;

    // Main refused the send because it must be signed with a key still locked
    // this session (`code: 'locked'`, the only cause it names; nothing was
    // queued). The composer closed when Send was pressed, so it is reopened
    // with what it held — the draft row was never deleted — and the unlock
    // prompt; after unlocking, the user sends again. Without a draft there is
    // no composer to reopen, and it is an ordinary failure.
    const refusedLocked = (result: { code?: 'locked' | 'attachment' } | undefined): boolean => {
      if (result?.code !== 'locked' || !draft) return false;
      set({ sendingStatus: 'idle', ...reopenComposer({ ...draft, pgpUnlock: { encrypt: sendOptions.pgp?.encrypt === true, sign: true } }) });
      return true;
    };
    // Main did not send over an attachment (`code: 'attachment'`; nothing was
    // queued): the user said Cancel to its question about a file — a program,
    // or one whose contents don't match its type — or an attachment carried no
    // file content. The composer closed on Send, so it comes back with what it
    // held, and the caller shows main's note as written (AttachmentNotSentError:
    // the user's own choice, not a failure).
    const reopenAfterAttachmentRefusal = (result: { code?: 'locked' | 'attachment'; error?: string } | undefined): void => {
      if (result?.code !== 'attachment') return;
      if (draft) set({ sendingStatus: 'idle', ...reopenComposer({ ...draft }) });
      throw new AttachmentNotSentError(result.error || 'Not sent.');
    };

    const payload = {
      to: sendOptions.to,
      cc: sendOptions.cc,
      bcc: sendOptions.bcc,
      subject: sendOptions.subject,
      body: sendOptions.body,
      htmlBody: sendOptions.htmlBody,
      inReplyTo: inReplyToMessageId,
      references,
      attachments: sendOptions.attachments,
      accountId: sendAsId, // send AS the mail's owning account (undefined = active)
      from: sendOptions.from, // chosen identity/alias header From (undefined = default)
      requestReadReceipt: sendOptions.requestReadReceipt,
      followUp: sendOptions.followUp, // "remind me if nobody replies" — recorded by main after the send succeeds
      pgp: sendOptions.pgp, // OpenPGP encrypt/sign — applied by main as the MIME is built
    };

    // Send later: the same persist-first outbox, held until the time the user
    // picked instead of until the undo window elapses. There is no undo toast
    // and no commit timer — the drain sends it, and the Outbox's Scheduled
    // section is where it can be cancelled, moved or sent now.
    if (scheduledAt !== null) {
      try {
        const res = await window.electronAPI.smtp.scheduleSend(payload, scheduledAt);
        if (refusedLocked(res)) return;
        reopenAfterAttachmentRefusal(res);
        if (!res?.success) throw new Error(res?.error || 'Failed to schedule send');
      } catch (error) {
        // Nothing was persisted: keep the draft and surface the failure rather
        // than letting the composer close on a send that does not exist.
        // Its kind only: the error's text can name an attachment or a recipient.
        log.error('Failed to schedule send', errorDiagnostic(error));
        set({ sendingStatus: 'idle' });
        throw error;
      }
      // Durable in the outbox → the draft copy is now redundant.
      if (draftCleanup) {
        window.electronAPI.drafts.delete(draftCleanup).catch(() => {});
      }
      set({ sendingStatus: 'sent' });
      setTimeout(() => set({ sendingStatus: 'idle' }), 2000);
      return;
    }

    // PERSIST-FIRST: write the mail to the outbox NOW, HELD for the undo window.
    // The message is durable in the DB before we touch anything else — a crash
    // during the window can only DELAY delivery (the outbox drains it on restart),
    // never lose it. The old path kept the mail only in renderer memory for 5s and
    // deleted the draft up front, so a quit within that window destroyed the email.
    // The undo window is the user's choice (Settings -> General -> Undo send),
    // read per send so a change applies to the very next one. Both the outbox
    // hold and the local commit timer use this ONE value: a hold shorter than
    // the timer transmits the mail while the Undo button is still on screen.
    const undoDelayMs = readUndoSendDelayMs();

    let sendId: number | null = null;
    // Whose outbox holds `sendId`, as main decided when it persisted the send.
    // A row id is a number in ONE account's outbox, so commit and Undo name this
    // account — never "whichever account is active by then".
    let outboxAccountId: string | null = null;
    try {
      const enq = await window.electronAPI.smtp.sendWithUndo(payload, undoDelayMs);
      if (refusedLocked(enq)) {
        set({ threadEmails: get().threadEmails.filter(e => e.id !== optimisticId) });
        return;
      }
      reopenAfterAttachmentRefusal(enq);
      if (enq?.success && typeof enq.id === 'number') {
        sendId = enq.id;
        outboxAccountId = enq.accountId ?? null;
      } else {
        throw new Error(enq?.error || 'Failed to persist send to outbox');
      }
    } catch (error) {
      // Could not even persist — leave the DRAFT intact (never deleted here) and
      // drop the optimistic row so nothing is silently lost.
      // Its kind only: the error's text can name an attachment or a recipient.
      log.error('Failed to persist send to outbox', errorDiagnostic(error));
      set({
        threadEmails: get().threadEmails.filter(e => e.id !== optimisticId),
        sendingStatus: 'idle',
      });
      throw error;
    }

    // Commit fires when the undo window elapses (or early, when a newer send
    // supersedes this one): release the outbox hold so it transmits now, THEN
    // delete the draft — only once the mail is provably persisted.
    const commit = async (early = false) => {
      const owns = () => {
        const p = get().pendingSend;
        return !early && (!p || p.optimisticEmailId === optimisticId);
      };
      // Main says what became of THIS send. Only a send it released (sent —
      // by this commit or by a drain that beat it to it — or queued to go) is
      // shown as "Sent". A refusal — failed for good, not in the Outbox and not
      // sent, its account not open — is a send that did not go.
      let refusal: string | null = null;
      try {
        const res = await window.electronAPI.smtp.commitSend(sendId!, outboxAccountId);
        if (res && res.success === false) {
          refusal = res.error || 'The message could not be sent.';
          log.warn(`commitSend did not send it (${res.notFound ? 'not-found' : res.unavailable ? 'unavailable' : res.outcome ?? 'refused'})`);
        }
      } catch (error) {
        // The send stays persisted in the outbox and drains later — not a loss.
        log.error('commitSend failed (the send remains queued in the outbox)', errorDiagnostic(error));
      }
      if (refusal === null) {
        // Released: the mail is out or in the Outbox on its way, so the draft
        // is redundant now.
        if (draftCleanup) {
          window.electronAPI.drafts.delete(draftCleanup).catch(() => {});
        }
        if (owns()) {
          set({ pendingSend: null, sendingStatus: 'sent' });
          setTimeout(() => set({ sendingStatus: 'idle' }), 2000);
        }
      } else {
        // Not sent. The draft is KEPT — the user's copy to fix and send again
        // (a failed send waits in the Outbox too, but cannot be edited there) —
        // the optimistic row that showed it as sent leaves the thread, and the
        // user is told, as for any other send that fails.
        set({ threadEmails: get().threadEmails.filter(e => e.id !== optimisticId) });
        if (owns()) set({ pendingSend: null, sendingStatus: 'idle' });
        reportSendFailure(new Error(refusal));
      }
      get().syncEmails({ folders: ['[Gmail]/Sent Mail', 'Sent', 'Sent Items'] }).catch(() => { });
    };

    const timeoutId = window.setTimeout(() => {
      if (pendingFlush === commit) pendingFlush = null;
      void commit();
    }, undoDelayMs);

    pendingFlush = commit;
    set({
      sendingStatus: 'sending',
      pendingSend: {
        options: sendOptions,
        timeoutId,
        optimisticEmailId: optimisticId,
        sendId,
        accountId: outboxAccountId ?? undefined,
        undoDelayMs,
        draftCleanup,
        // A caller without a draft (non-composer send) still gets the durable
        // hold + commit; only the undo-restore needs draft content.
        draft: draft ?? {
          to: Array.isArray(sendOptions.to) ? sendOptions.to.join(', ') : (sendOptions.to as string),
          cc: '', htmlContent: sendOptions.htmlBody || sendOptions.body || '',
          attachments: [], replyToEmail: null, mode: 'new', isInline: true,
        },
      },
    });
  },
});
