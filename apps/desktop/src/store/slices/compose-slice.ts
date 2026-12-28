import type { EmailRecord, SendAttachment } from '@sarvinbox/core';
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';
import { senderNameFor } from '@sarvinbox/core/sender-name';

import { threadKeysOf } from '../../components/email-detail/utils';
import { readAppSettings, readUndoSendDelayMs } from '../../utils/app-settings';
import { isPendingMessageId, newOptimisticSentId, newPendingMessageId, type JustSent } from '../../utils/optimistic-sent';
import { paneAccountOf } from '../../utils/pane-account';
import { AttachmentNotSentError } from '../../utils/send-failure';
import { formatSendTime } from '../../utils/time-presets';
import { effectiveSmtpConfig } from '../helpers';
import { closeSendNoticesOf, showSendNotice } from '../send-notice';
import type { ComposeSlice, EmailStore, RestoreDraft, SliceCreator } from '../types';
import { nextUndoOrder } from '../undo-order';

const log = createLogger('ComposeSlice');

export const UNDO_TOO_LATE_MESSAGE = 'Too late to undo: the message has already gone.';
/** For a message whose time to go has come and that could not go yet. */
export const STILL_IN_OUTBOX_MESSAGE = 'Not sent yet. The message waits in the Outbox and goes out by itself.';
/** For one that no try can send, because its account has no sending settings. */
export const SENDING_NOT_SET_UP_MESSAGE = 'Sending is not set up for this account. The message waits in the Outbox until you set it up.';
const NOT_SENT_MESSAGE = 'The message was not sent.';

/** Names whom the server refused while it took the message for the others. For the screen only, never for the log. */
export function partlyRefusedText(refused: readonly string[]): string {
  const named = refused.slice(0, 3).join(', ') + (refused.length > 3 ? ` and ${refused.length - 3} more` : '');
  return `The message was sent, but not to ${named}: the server refused ${refused.length === 1 ? 'this address' : 'these addresses'}. You can see it in the Outbox.`;
}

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
 * A reply passes the parent's real Message-ID, because that is what has to go
 * into the outgoing In-Reply-To header and what `markThreadRepliesAnswered` looks
 * the parent up by. A forward passes the row id, and so does a reply to a message
 * without a Message-ID.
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

/**
 * Whether a message sent from `sendingAccountId` in answer to `replyTarget`
 * belongs to the conversation that is open: it is a reply or forward of one of
 * its messages, from the mailbox the conversation was read from. The same
 * thread id exists in every account that got the mail, and a new message
 * belongs to no conversation that is already open.
 */
export function belongsToOpenConversation(
  state: Pick<EmailStore, 'threadEmails' | 'threadAccountId' | 'viewAccountId' | 'activeAccountId'>,
  replyTarget: { id: string; threadId?: string | null } | null | undefined,
  sendingAccountId: string | null,
): boolean {
  const { threadEmails } = state;
  if (!replyTarget || threadEmails.length === 0) return false;
  if ((paneAccountOf(state) ?? state.activeAccountId ?? null) !== sendingAccountId) return false;
  const open = threadKeysOf(threadEmails);
  return threadEmails.some((email) => email.id === replyTarget.id) || threadKeysOf([replyTarget]).some((key) => open.includes(key));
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

/** The files of a message as a composer takes them; undefined when it cannot take one of them. */
function filesAsSent(files: SendAttachment[], sizes: number[]): JustSent['sentFiles'] {
  const taken = files.flatMap(({ content, ...file }, at) =>
    (typeof content === 'string' ? [{ ...file, content, size: sizes[at]!, type: 'attachment' }] : []));
  return taken.length === files.length ? taken : undefined;
}

// Flush function for the current pendingSend. Held at module level (the
// PendingSend type lives in types.ts) so a newer send can fire the previous
// delayed send immediately instead of silently cancelling it. Cleared by
// undoSend (intentional cancel) and when the timeout fires naturally.
let pendingFlush: ((early?: boolean) => Promise<void>) | null = null;

/**
 * Every request to write a message gets its own id, which is the composer's
 * React key. A request that arrives while a composer is open (Undo, a shortcut,
 * a clicked draft) therefore closes that one first, and closing saves its text
 * as a draft. The composer used to be reused: the new request blanked the text
 * being written, or its Send and Discard cleaned up the other message's draft.
 */
let composeRequests = 0;
const nextComposeId = (): number => ++composeRequests;

/**
 * What reopens the composer a send came from, holding what it held: the inline
 * reply or forward through `restoreDraft` (the thread view seeds itself from
 * it), the popup by reopening the compose window too (App hands it the draft).
 */
const reopenComposer = (draft: RestoreDraft) => ({
  restoreDraft: draft,
  ...(draft.isInline === false
    ? { compose: { id: nextComposeId(), isOpen: true, mode: draft.mode, replyToEmail: draft.replyToEmail } }
    : {}),
});

/** A popup draft that Undo handed over belongs to the composer it opened, not to the next one. */
const dropPopupRestore = (restoreDraft: RestoreDraft | null) =>
  (restoreDraft?.isInline === false ? { restoreDraft: null } : {});

/** A message that did not go out after all (Undo, a refusal): the draft of its conversation may open by itself again. */
const withoutSent = (state: Pick<EmailStore, 'sentThreadKeys' | 'sentComposeIds'>, keys: readonly string[], composeId?: string) => ({
  sentThreadKeys: (state.sentThreadKeys ?? []).filter((key) => !keys.includes(key)),
  sentComposeIds: (state.sentComposeIds ?? []).filter((id) => id !== composeId),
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
  sentThreadKeys: [],
  sentComposeIds: [],

  draftSavedIn: (threadKeys) => {
    if (get().sentThreadKeys.some((key) => threadKeys.includes(key))) set(withoutSent(get(), threadKeys));
  },

  openCompose: (mode, replyToEmail, draftBody) => {
    set({
      ...dropPopupRestore(get().restoreDraft),
      compose: {
        id: nextComposeId(),
        isOpen: true,
        mode,
        replyToEmail,
        draftBody,
      },
    });
  },

  editDraftInComposer: (draft, { openedItself = false } = {}) => {
    // A standalone draft opens as a full compose window (Gmail-style) so the user
    // can edit the subject/recipients — a reply box has no subject field.
    set({
      ...dropPopupRestore(get().restoreDraft),
      compose: {
        id: nextComposeId(),
        isOpen: true,
        mode: 'new',
        replyToEmail: undefined,
        draftBody: undefined,
        draft,
        openedItself,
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

  reopenMessage: (draft) => {
    set(reopenComposer(draft));
  },

  clearRestoreDraft: () => {
    set({ restoreDraft: null });
  },

  undoSend: async () => {
    const { pendingSend } = get();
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
        log.warn('Undo cancelSend failed', errorDiagnostic(err));
        cancelled = false;
      }
    }

    if (!cancelled) {
      // Too late to unsend: say so, and leave the row in the conversation.
      set({ pendingSend: null, sendingStatus: 'idle' });
      showSendNotice(UNDO_TOO_LATE_MESSAGE);
      log.info('Undo send: too late, message already committed to outbox');
      return;
    }

    // Remove optimistic email from thread; the draft is untouched in the DB, so the
    // reopened composer restores it with nothing lost.
    // The list as it is NOW: another conversation can have been opened while the
    // Outbox was asked, and its messages must not be replaced by this one's.
    set({
      threadEmails: get().threadEmails.filter(e => e.id !== pendingSend.optimisticEmailId),
      ...withoutSent(get(), pendingSend.threadKeys ?? [], pendingSend.draftCleanup?.composeId),
      pendingSend: null,
      sendingStatus: 'idle',
      ...reopenComposer(pendingSend.draft),
    });

    log.info('Undo send: cancelled held outbox send, restoring draft');
  },

  sendEmail: async (options) => {
    const { smtpConnected, imapConfig, threadEmails, accounts, activeAccountId } = get();
    const optimisticId = newOptimisticSentId();
    closeSendNoticesOf(options.draftCleanup?.composeId);
    // The conversations this message goes into, from the first moment on: its
    // draft is still there while it is being sent, and the reader must not
    // offer it for a second send. A forward is a message of its own, and leaves
    // a reply being written in that conversation alone.
    const threadKeys: string[] = [];
    const recordSentThreads = (rows: Parameters<typeof threadKeysOf>[0]) => {
      if (options.kind !== 'forward') threadKeys.push(...threadKeysOf(rows));
      return {
        sentThreadKeys: [...new Set([...(get().sentThreadKeys ?? []), ...threadKeys])],
        sentComposeIds: [...new Set([...(get().sentComposeIds ?? []), ...(options.draftCleanup?.composeId ? [options.draftCleanup.composeId] : [])])],
      };
    };
    set(recordSentThreads([
      options.draft?.replyToEmail,
      options.draftCleanup?.threadId ? { threadId: options.draftCleanup.threadId } : null,
    ]));
    /** This message did not go out: its row leaves the conversation, and the draft there may open again. */
    const takeBack = () => ({
      threadEmails: get().threadEmails.filter(e => e.id !== optimisticId),
      ...withoutSent(get(), threadKeys, options.draftCleanup?.composeId),
    });
    // The composer closed when Send was pressed. A message main did not store
    // exists nowhere else, so the composer comes back with everything it held.
    // Not for a refusal over a file: that reopened it already.
    const reopenUnsent = (error?: unknown) =>
      (options.draft && !(error instanceof AttachmentNotSentError) ? reopenComposer({ ...options.draft }) : {});

    if (!imapConfig) {
      set({ ...takeBack(), ...reopenUnsent() });
      throw new Error('Add an email account first, then send it again.');
    }

    // Send AS — for a reply/forward to a mail from a non-active account (unified
    // "All Inboxes"), send FROM that account: its SMTP, its outbox, its identity.
    // The caller passes options.accountId (the mail's owning account).
    const sendAsId = options.accountId;
    const crossAccount = !!sendAsId && sendAsId !== activeAccountId;
    const sendingAccount = crossAccount ? accounts.find((a) => a.id === sendAsId) : null;
    // The alias chosen in the composer, as the recipients will see it.
    const fromAddr = options.from || (crossAccount ? sendingAccount?.email : imapConfig?.username) || '';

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
          log.warn('Cross-account SMTP connect failed; send will be queued', errorDiagnostic(error));
        }
      } else {
        log.warn('Sending account has no verified SMTP; send will be queued to its outbox');
      }
    } else if (!smtpConnected) {
      try {
        await get().connectSmtp();
      } catch (error) {
        log.warn('SMTP auto-connect failed; send will be queued to the outbox', errorDiagnostic(error));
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
          log.error('Failed to flush previous pending send', errorDiagnostic(err));
        });
      }
    }

    // --- Unified Delayed Send with Undo ---

    // Find target if we are replying/forwarding to something
    let replyTarget: any = null;
    if (options.inReplyTo) {
      // The answered message was sent moments ago: its row has a real Message-ID by now.
      const answeredId = options.draft?.replyToEmail?.id;
      if (isPendingMessageId(options.inReplyTo) && answeredId) replyTarget = threadEmails.find((email) => email.id === answeredId) ?? null;
      replyTarget ??= findReplyTarget(threadEmails, options.inReplyTo)
        ?? findReplyTarget(get().emails, options.inReplyTo);

      // The DB can resolve a row we don't hold, by its row id only: a Message-ID is
      // not a key this endpoint understands, so asking it would just log a failure.
      const answered = options.draft?.replyToEmail;
      const rowId = looksLikeMessageId(options.inReplyTo) ? answered?.id : options.inReplyTo;
      if (!replyTarget && rowId) {
        try {
          // In the mailbox the row is of: from All Inboxes it need not be the active one.
          const res = await window.electronAPI.emails.get(rowId, answered?.accountId ?? sendAsId);
          if (res.success && res.data) replyTarget = findReplyTarget([res.data], options.inReplyTo);
        } catch (e) {
          log.warn('Failed to fetch reply target', errorDiagnostic(e));
        }
      }
      // Not read (a Message-ID without a row id, a mailbox that did not open): a
      // search or a section still on screen may list it.
      replyTarget ??= findReplyTarget(
        [...(get().searchResults ?? []), ...Object.values(get().sectionData ?? {}).flatMap((section) => section.emails ?? [])],
        options.inReplyTo,
      );
    }

    // Never the row id: outside this computer it names nothing, and the
    // recipient's mail app shows the reply as a conversation of its own.
    let inReplyToMessageId = options.inReplyTo && looksLikeMessageId(options.inReplyTo) && !isPendingMessageId(options.inReplyTo)
      ? options.inReplyTo : undefined;
    let references: string[] | undefined;

    if (isPendingMessageId(replyTarget?.messageId)) {
      // Nobody can say yet what that message is called: this one joins the
      // conversation at the message it answered.
      inReplyToMessageId = replyTarget.inReplyTo || undefined;
      references = (replyTarget.references || replyTarget.inReplyTo || '').split(' ').filter(Boolean);
    } else if (replyTarget?.messageId) {
      inReplyToMessageId = replyTarget.messageId;
      const refString = replyTarget.references ? `${replyTarget.references} ${replyTarget.messageId}` : replyTarget.messageId;
      references = refString.split(' ').filter(Boolean);
    }

    // Add optimistic sent email to thread immediately
    const now = Math.floor(Date.now() / 1000);
    // The held send appears in both readers before SMTP writes its Sent mirror.
    // Encrypted sends keep their plaintext files inside the outgoing envelope.
    const files = options.attachments ?? [];
    const sizes = files.map(attachmentByteLength);
    const optimisticAttachments = options.pgp?.encrypt ? [] : files;

    const sentEmail: EmailRecord & JustSent = {
      id: optimisticId,
      messageId: newPendingMessageId(),
      threadId: optimisticThreadId(replyTarget, `local-thread-${Date.now()}`),
      folderId: 'sent',
      uid: 0,
      subject: options.subject,
      // As the recipients see it, and as main's own copy will: a reply to this row quotes it.
      fromName: senderNameFor(fromAddr, accounts.find((account) => account.id === (sendAsId ?? activeAccountId))?.name, readAppSettings().profileName),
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
      attachmentSizes: JSON.stringify(options.pgp?.encrypt ? [] : sizes),
      // A reply to it, or a forward of it, stays encrypted like the message itself.
      pgpStatus: options.pgp?.encrypt ? 'encrypted' : null,
      sentFiles: filesAsSent(files, sizes),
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
      const state = get();
      // The row makes the reader look for a draft to open, and the one of this
      // very message is still there until the send is really out.
      set({
        ...recordSentThreads([replyTarget]),
        ...(belongsToOpenConversation(state, replyTarget, sendAsId ?? activeAccountId ?? null)
          ? { threadEmails: [...state.threadEmails, sentEmail] } : {}),
      });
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
      kind: sendOptions.kind, // a forward answers nobody — main leaves the conversation's reply draft alone
      attachments: sendOptions.attachments,
      accountId: sendAsId, // send AS the mail's owning account (undefined = active)
      from: sendOptions.from, // chosen identity/alias header From (undefined = default)
      requestReadReceipt: sendOptions.requestReadReceipt,
      followUp: sendOptions.followUp, // "remind me if nobody replies" — recorded by main after the send succeeds
      pgp: sendOptions.pgp, // OpenPGP encrypt/sign — applied by main as the MIME is built
      // What main removes once this is sent, whether or not a window is open then.
      composer: draftCleanup && { id: draftCleanup.composeId, draftMessageId: draftCleanup.messageId },
    };

    // Send later: the same persist-first outbox, held until the time the user
    // picked instead of until the undo window elapses. There is no undo toast
    // and no commit timer — the drain sends it, and the Outbox's Scheduled
    // section is where it can be cancelled, moved or sent now.
    if (scheduledAt !== null) {
      try {
        const res = await window.electronAPI.smtp.scheduleSend(payload, scheduledAt);
        if (refusedLocked(res)) {
          set(takeBack());
          return;
        }
        reopenAfterAttachmentRefusal(res);
        if (!res?.success) throw new Error(res?.error || 'Failed to schedule send');
      } catch (error) {
        // Nothing was persisted: keep the draft and surface the failure rather
        // than letting the composer close on a send that does not exist.
        // Its kind only: the error's text can name an attachment or a recipient.
        log.error('Failed to schedule send', errorDiagnostic(error));
        set({ ...takeBack(), sendingStatus: 'idle', ...reopenUnsent(error) });
        throw error;
      }
      // Durable in the outbox → the draft copy is now redundant.
      if (draftCleanup) {
        window.electronAPI.drafts.delete(draftCleanup).catch(() => {});
      }
      set({ sendingStatus: 'idle' });
      showSendNotice(`Will be sent ${formatSendTime(scheduledAt)}.`, { outbox: true });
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
        set(takeBack());
        return;
      }
      reopenAfterAttachmentRefusal(enq);
      if (enq?.success && typeof enq.id === 'number') {
        sendId = enq.id;
        outboxAccountId = enq.accountId ?? null;
        // Its real name, from the first moment on: a reply to it names it.
        if (enq.messageId) {
          const { messageId } = enq;
          set({ threadEmails: get().threadEmails.map((e) => (e.id === optimisticId ? { ...e, messageId } : e)) });
        }
      } else {
        throw new Error(enq?.error || 'Failed to persist send to outbox');
      }
    } catch (error) {
      // Could not even persist — leave the DRAFT intact (never deleted here) and
      // drop the optimistic row so nothing is silently lost.
      // Its kind only: the error's text can name an attachment or a recipient.
      log.error('Failed to persist send to outbox', errorDiagnostic(error));
      set({
        ...takeBack(),
        sendingStatus: 'idle',
        ...reopenUnsent(error),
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
      let refusal: { text: string; outbox: boolean } | null = null;
      let sent = false;
      let refused: string[] = [];
      try {
        const res = await window.electronAPI.smtp.commitSend(sendId!, outboxAccountId);
        sent = res?.outcome === 'sent';
        refused = res?.refused ?? [];
        if (res && res.success === false) {
          refusal = res.outcome === 'failed'
            ? { text: res.error || NOT_SENT_MESSAGE, outbox: true }
            : { text: `${NOT_SENT_MESSAGE} ${res.error ?? ''}`.trim(), outbox: false };
          log.warn(`commitSend did not send it (${res.notFound ? 'not-found' : res.unavailable ? 'unavailable' : res.outcome ?? 'refused'})`);
        }
      } catch (error) {
        // The send stays persisted in the outbox and drains later — not a loss.
        log.error('commitSend failed (the send remains queued in the outbox)', errorDiagnostic(error));
      }
      if (refusal === null) {
        // Out: main removed the draft with the send. Still in the Outbox, on
        // its way: the draft is redundant now, and would be sent twice.
        if (draftCleanup && !sent) {
          window.electronAPI.drafts.delete(draftCleanup).catch(() => {});
        }
        if (refused.length > 0) showSendNotice(partlyRefusedText(refused), { problem: true, outbox: true });
        if (owns()) {
          // "Sent" only for a message that is: one still in the Outbox says so.
          set({ pendingSend: null, sendingStatus: sent ? 'sent' : 'idle' });
          if (sent) setTimeout(() => set({ sendingStatus: 'idle' }), 2000);
        }
        if (!sent) {
          // Asked now, not when Send was pressed: it may have been set up in between.
          const sender = get().accounts.find((account) => account.id === (sendAsId ?? activeAccountId));
          showSendNotice(sender && !effectiveSmtpConfig(sender) ? SENDING_NOT_SET_UP_MESSAGE : STILL_IN_OUTBOX_MESSAGE, { outbox: true });
        }
      } else {
        // Not sent. The draft is KEPT — the user's copy to fix and send again
        // (a failed send waits in the Outbox too, but cannot be edited there) —
        // the optimistic row that showed it as sent leaves the thread, and the
        // user is told, as for any other send that fails.
        set(takeBack());
        if (owns()) set({ pendingSend: null, sendingStatus: 'idle' });
        log.error('A message was not sent: refused for good, or no longer in the Outbox');
        showSendNotice(refusal.text, { problem: true, outbox: refusal.outbox, composeId: draftCleanup?.composeId });
      }
      get().syncEmails({ folders: ['[Gmail]/Sent Mail', 'Sent', 'Sent Items'] }).catch(() => { });
    };

    const timeoutId = window.setTimeout(() => {
      if (pendingFlush === commit) pendingFlush = null;
      // Its time is over, so the button goes now, not when the server has answered.
      if (get().pendingSend?.optimisticEmailId === optimisticId) set({ pendingSend: null });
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
        undoOrder: nextUndoOrder(),
        undoDelayMs,
        draftCleanup,
        threadKeys,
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
