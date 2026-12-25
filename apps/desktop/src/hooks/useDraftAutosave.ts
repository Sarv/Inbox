import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { mailTextPart, stripHtmlTags } from '@sarvinbox/core/html-text';
import { createLogger } from '@sarvinbox/core/logger';
import { useEffect, useRef, useCallback, useState } from 'react';

import { threadKeysOf } from '../components/email-detail/utils';
import type { AttachmentFile } from '../components/useCompose';
import { onMessagesDeleted } from '../store/deleted-drafts';
import { useEmailStore } from '../store/email-store';
import { offerUnsentAgain } from '../store/unsent-messages';
import type { LocalCalendarAvailability } from '../types/local-calendar';
import type { UnsentMessage } from '../types/unsent-message';
import { attachmentsKey, nameOfAttachment, toDraftAttachments } from '../utils/compose-attachments';
import { mergeRecipientEmails } from '../utils/compose-recipients';
import type { PgpChoice } from '../utils/pgp-compose';

import { isOnScreen, keepableHtml, useUnsentJournal } from './useUnsentJournal';

const log = createLogger('DraftAutosave');

/**
 * The saved draft of each message being written, by its compose id; null once
 * it was thrown away. Kept outside the composer because the message outlives
 * it: Undo reopens the message in a new composer while the last save of the old
 * one may still be running, and both must mean the same draft.
 */
const savedDraftOf = new Map<string, string | null>();

/** The saved draft holds more than what is being reopened (its files, its pictures): the next save must not replace it. */
export const leaveSavedDraftAlone = (composeId: string): void => { savedDraftOf.delete(composeId); };

/** The draft a message is saved as right now, also after its composer closed. */
export const savedDraftIdOf = (composeId: string): string | undefined => savedDraftOf.get(composeId) ?? undefined;

interface DraftAutosaveOptions {
  /** The message this composer goes on with (Undo, a restore); new when left out. */
  composeId?: string;
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  body: string;
  htmlBody: string;
  inReplyTo?: string;
  /** Thread id of the email being replied to — used to clean up preset/AI draft
   *  rows on discard even when the autosave hook never wrote them itself. */
  threadId?: string;
  /** Message-id of the draft that was OPENED into this editor (edit-an-existing
   *  draft). Seeds the delete-before-resave chain so editing replaces THAT draft
   *  in place, and discard removes exactly it — never its sibling drafts. */
  initialDraftMessageId?: string;
  /** The opened content is NEWER than the saved draft `initialDraftMessageId`
   *  names — an Undo-send restore, where autosave last ran up to DEBOUNCE_MS
   *  before Send. The draft is still owned (so the next save REPLACES it rather
   *  than adding a duplicate), but closing unedited must save, not skip. */
  initialDraftUnsaved?: boolean;
  /** The subject was filled in FOR the user (a forward's "Fwd: …"), so on its
   *  own it is not work worth keeping — only recipients or a typed body are. */
  subjectPrefilled?: boolean;
  /** Shapes what is WRITTEN as the draft body, when that is more than the
   *  editor — a forward's draft carries the forwarded message under the note,
   *  so it still makes sense reopened from Drafts. Change detection keeps
   *  reading the editor content alone. Rejects when the draft would lack a part
   *  of it: nothing is saved then, and the journal keeps the message. */
  composeForSave?: (noteHtml: string) => string | Promise<string>;
  /** Files attached in the composer — saved with the draft, so reopening it
   *  brings them back. Adding or removing one counts as an edit. */
  attachments?: AttachmentFile[];
  /** The attachments were filled in FOR the user (a forward's original files),
   *  so on their own they are not work worth keeping — like subjectPrefilled. */
  attachmentsPrefilled?: boolean;
  /** Await original files still loading for a forward before persisting it. */
  prepareAttachments?: (files: AttachmentFile[] | undefined) => Promise<AttachmentFile[] | undefined>;
  /** Account that owns this draft — routes save/delete to the RIGHT per-account
   *  DB + IMAP engine. Without it they hit the active account (wrong DB when the
   *  draft belongs to another account / opened from All Inboxes). */
  accountId?: string;
  /** The message will go encrypted, so its draft is saved encrypted too. */
  encrypt?: boolean;
  /** It was meant to be encrypted, and nothing says yet whether it can be (PgpComposeState.meantEncrypted): no draft of it is saved, and the journal seals it. */
  meantEncrypted?: boolean;
  /** The draft opened into this editor was saved encrypted. */
  initialDraftEncrypted?: boolean;
  /** App-local scheduling evidence, persisted beside the draft rather than in MIME. */
  calendarAvailability?: LocalCalendarAvailability;
  /** What only the journal of unsent messages keeps: which composer this is, its
   *  options, and an address typed but not yet turned into a chip. */
  unsent?: Pick<UnsentMessage, 'mode' | 'inline' | 'from' | 'sourceEmailId' | 'readReceipt' | 'followUp'>
    & { pgpChoice?: PgpChoice; pendingTo?: string; pendingCc?: string; pendingBcc?: string };
}

const DEBOUNCE_MS = 10_000; // 10 seconds
/** The longest a change waits for its draft while the user types on without a pause. */
const MAX_UNSAVED_MS = 30_000;
/** A draft with files is uploaded whole every time, so its saves keep this apart. The text is safe in the journal meanwhile. */
const WITH_FILES_MS = 120_000;

/** Everything a person can change a composer with: keys, a press, paste, drop, dictation. */
const USER_INPUT_EVENTS = ['keydown', 'pointerdown', 'beforeinput', 'input', 'paste', 'drop'] as const;

/**
 * What closing a composer should do:
 *  - `discard` — nothing worth keeping (empty, or only an auto-filled reply
 *    header): close and clean up, no question.
 *  - `keep` — an opened draft the user didn't change: close and leave it as it
 *    was, no question.
 *  - `ask` — there is work the user hasn't said what to do with: ask Save/Discard.
 */
export type CloseAction = 'ask' | 'keep' | 'discard';

export function decideCloseAction(state: { hasContent: boolean; unchangedSinceOpened: boolean }): CloseAction {
  if (!state.hasContent) return 'discard';
  return state.unchangedSinceOpened ? 'keep' : 'ask';
}

export function useDraftAutosave(opts: DraftAutosaveOptions) {
  // Keep latest values in refs to avoid stale closures
  const latestRef = useRef(opts);
  latestRef.current = opts;

  // The save currently in flight, so a close can wait for it and then persist
  // anything typed after it started (see the unmount effect).
  const inFlightRef = useRef<Promise<void> | null>(null);
  /** A save was asked for while one was in flight. */
  const saveAgainRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // How this composer ended, once it has: nothing of it is saved after that.
  const endedRef = useRef<'sent' | 'discarded' | null>(null);
  const closedRef = useRef(false);
  // Its saved draft was deleted, in the reader or the list, and nothing saved since.
  // `over`: for good. Undone or refused, there is no deletion any more.
  const deletedRef = useRef<{ key: string; gone: Promise<boolean>; over: boolean } | null>(null);
  // Closed together with that draft: how the deletion ended, once it is known.
  const leavingRef = useRef<Promise<void> | null>(null);
  // When a draft was last saved, 0 before the first time.
  const savedAtRef = useRef(0);
  /** Since when something typed has waited for its save. */
  const waitingSinceRef = useRef<number | null>(null);
  const [composeId] = useState(() => {
    const id = opts.composeId ?? crypto.randomUUID();
    if (!savedDraftOf.get(id) && opts.initialDraftMessageId) savedDraftOf.set(id, opts.initialDraftMessageId);
    return id;
  });
  // The message-id of the draft this message currently "owns" — either the one
  // opened into the editor (initialDraftMessageId) or the one we last saved.
  // Every save writes a fresh one, then deletes THIS message-id; discard deletes
  // THIS message-id. Message-id is the stable per-draft identity, so a thread
  // with several drafts only ever loses the one in play (Gmail-style 6→5)
  // instead of all of them.
  const ownedMessageId = useCallback(() => savedDraftIdOf(composeId), [composeId]);
  // Every Message-ID this message was a draft under: the Drafts list can still
  // show the one before the last save, and it shows the next one as soon as main
  // has written its row, long before the upload ends and the save answers.
  const knownIdsRef = useRef(new Set([ownedMessageId()]));
  useEffect(() => window.electronAPI.drafts?.onSaved?.((saved) => {
    if (saved.composeId === composeId) knownIdsRef.current.add(saved.messageId);
  }), [composeId]);
  /** Whether a draft is this very message, as it was saved at some time. */
  const holdsDraft = useCallback((messageId: string) => knownIdsRef.current.has(messageId), []);
  // Whether the copy this hook owns is stored encrypted. Turning encryption on
  // leaves a plaintext copy behind until the next save, so that save must
  // happen even when the text itself did not change.
  const savedEncryptedRef = useRef(opts.initialDraftEncrypted === true);

  // A stable fingerprint of the editable content. Used to detect whether the
  // user actually CHANGED an opened draft — if not, we must never re-save it.
  const contentKey = useCallback(() => {
    // Use htmlBody (canonical editor content, set SYNCHRONOUSLY from the opened
    // draft) — NOT plainBody, which an InlineReply effect sets one render LATER.
    // Including it made the baseline (captured while plainBody was '') never match
    // once it filled in, re-saving an unedited opened draft every time (churn).
    const { to, cc, bcc, subject, htmlBody, attachments, unsent } = latestRef.current;
    return [to, cc || '', bcc || '', subject, htmlBody, attachmentsKey(attachments), unsent?.from || ''].join('\u0000');
  }, []);

  // Baseline = the content as it was OPENED into the editor.
  //  - Editing an EXISTING draft (initialDraftMessageId set): the content it
  //    mounts with (the effect below); saveDraft skips while the key still equals
  //    this baseline. This is THE fix for immortal drafts — merely opening a
  //    draft (no edits) used to trigger a re-save every 10s that minted a NEW
  //    message-id, and that churn outpaced the discard, so the draft could
  //    never die.
  //  - Fresh reply/compose (no initialDraftMessageId): baseline '' so the first
  //    real content counts as a change and saves normally.
  const baselineKeyRef = useRef<string | null>(
    opts.initialDraftMessageId && !opts.initialDraftUnsaved ? null : '',
  );
  // The content as OPENED, frozen for the life of the editor (the baseline above
  // moves on every save). Only an opened, already-saved draft has one: closing it
  // unchanged needs no question. Fresh compose and an unsaved restore stay null.
  const openedKeyRef = useRef<string | null>(null);
  // The opened body's text, until the user does anything at all. The editor
  // rewrites markup it does not know (the tables of a forwarded message) into its
  // own form as it opens, and reports that like an edit: the draft was then saved
  // again, flattened, just for being looked at. Same text and no input yet = it
  // was the editor, and its form is the opened content.
  const untouchedTextRef = useRef<string | null>(null);
  useEffect(() => {
    const forget = () => { untouchedTextRef.current = null; };
    USER_INPUT_EVENTS.forEach((type) => document.addEventListener(type, forget, true));
    return () => USER_INPUT_EVENTS.forEach((type) => document.removeEventListener(type, forget, true));
  }, []);
  useEffect(() => {
    // The user is writing: nothing to compare, and this runs for every key.
    if (baselineKeyRef.current !== null && untouchedTextRef.current === null) return;
    const text = stripHtmlTags(opts.htmlBody).replace(/\s/g, '');
    if (baselineKeyRef.current === null) untouchedTextRef.current = text;
    else if (untouchedTextRef.current !== text || baselineKeyRef.current !== openedKeyRef.current) return;
    baselineKeyRef.current = contentKey();
    openedKeyRef.current = baselineKeyRef.current;
  }, [opts.htmlBody, contentKey]);

  const hasContent = useCallback(() => {
    const { to, subject, body, htmlBody, inReplyTo, subjectPrefilled, attachments, attachmentsPrefilled } = latestRef.current;
    // A file the user attached is work, even with nothing typed around it.
    // Whitespace is not work in either body: `trim()` drops the U+00A0 an
    // editor's `&nbsp;` decodes to, as it does the spaces of the plain body.
    const bodyHasContent = !!(body.trim() || stripHtmlTags(htmlBody).trim())
      || (!attachmentsPrefilled && (attachments?.length ?? 0) > 0);
    // For a REPLY/reply-all the recipient + subject are auto-filled, so they must
    // NOT count as "content" — only a user-typed body makes the draft worth
    // keeping. This is what makes "open a reply, type nothing, click away" simply
    // close (no draft), while "type something, click away" saves a draft — and it
    // stops empty replies from piling up as drafts just by being opened.
    if (inReplyTo) return bodyHasContent;
    // New compose (or forward): any user-entered field counts.
    return bodyHasContent || !!to.trim() || (!subjectPrefilled && !!subject.trim());
  }, []);

  // Already saved as a draft exactly as it is now (or as it was opened).
  const savedAsIs = useCallback((): boolean => {
    const plaintextToReplace = latestRef.current.encrypt === true && !savedEncryptedRef.current;
    return (baselineKeyRef.current === null || contentKey() === baselineKeyRef.current) && !plaintextToReplace;
  }, [contentKey]);

  // The same message in the journal of unsent ones, on this computer. It has
  // the text within seconds, so quitting before the next draft save loses nothing.
  const journal = useUnsentJournal({
    composeId,
    changeKey: JSON.stringify([contentKey(), opts.encrypt === true, opts.meantEncrypted === true, opts.unsent]),
    read: () => {
      if (!hasContent() || savedAsIs()) return null;
      const { to, cc = '', bcc = '', subject, htmlBody, attachments, accountId, threadId, encrypt, meantEncrypted, calendarAvailability, unsent } = latestRef.current;
      const { pgpChoice, pendingTo = '', pendingCc = '', pendingBcc = '', ...about } = unsent ?? { mode: 'new' as const };
      return {
        ...about,
        to: mergeRecipientEmails(to, pendingTo).join(', '),
        cc: mergeRecipientEmails(cc, pendingCc).join(', '),
        bcc: mergeRecipientEmails(bcc, pendingBcc).join(', '),
        subject,
        ...keepableHtml(htmlBody),
        attachments: (attachments ?? []).map((file) => ({ filename: nameOfAttachment(file), size: file.size })),
        accountId, threadId, encrypt: encrypt || meantEncrypted, sign: pgpChoice?.sign, calendarAvailability,
        draftMessageId: ownedMessageId(),
      };
    },
  });

  // What the close button should do with this editor — see decideCloseAction.
  const closeAction = useCallback(
    (): CloseAction =>
      decideCloseAction({
        hasContent: !endedRef.current && hasContent(),
        unchangedSinceOpened: openedKeyRef.current !== null && contentKey() === openedKeyRef.current,
      }),
    [hasContent, contentKey],
  );

  const runSave = useCallback(async () => {
    if (endedRef.current) return;
    if (!hasContent()) return;
    // Unchanged since it was opened → do NOT re-save. Re-saving an untouched
    // draft mints a new message-id every cycle and that churn outpaces discard,
    // making the draft effectively immortal. Only a real edit gets saved.
    if (baselineKeyRef.current !== null && savedAsIs()) return;
    // A plain copy of it on the mail server would undo what was meant. The
    // journal has it, sealed; closed like this it is offered back from there.
    if (latestRef.current.meantEncrypted) {
      log.info('Draft not saved yet: whether it can be encrypted is not known');
      if (closedRef.current) offerUnsentAgain();
      return;
    }
    const { to, cc, bcc, subject, inReplyTo, threadId, accountId, composeForSave, attachments, encrypt = false } = latestRef.current;

    const { body: typed, htmlBody: note } = latestRef.current;
    // Fingerprint of exactly what THIS save writes. The baseline must be this
    // snapshot, not contentKey() read after the await: that read picks up edits
    // typed while the save was in flight, marks them "saved", and the next
    // autosave/close then skips them as unchanged — they are never persisted.
    const savedKey = contentKey();
    const journalRev = journal.currentRev();
    let kept = false;

    try {
      // SAVE-THEN-DELETE (never delete-then-save). The old order deleted the
      // thread's draft(s) FIRST and only then saved the new content, so between
      // the two awaits the thread had NO persisted draft — a kill/quit or a
      // failed IMAP append in that gap lost both the prior draft and the new
      // edit. We now persist the NEW draft first (minting a fresh Message-ID),
      // then remove the superseded one, so the user's content is never absent.
      const htmlBody = composeForSave ? await composeForSave(note) : note;
      const res: any = await window.electronAPI.drafts.save({
        composeId,
        journalRev,
        to,
        cc,
        bcc,
        subject,
        body: htmlBody ? mailTextPart(htmlBody) : typed,
        htmlBody,
        inReplyTo,
        accountId,
        attachments: toDraftAttachments(latestRef.current.prepareAttachments
          ? await latestRef.current.prepareAttachments(attachments)
          : attachments),
        // Group the draft into the SAME thread as the mail being replied to, so
        // reopening the thread finds this draft and edits it in place instead of
        // spawning a brand-new standalone draft every time (the "immortal draft"
        // bug). Without it, writeLocalDraftRow falls back to threadId = its own
        // message-id and the draft is orphaned in its own one-message thread.
        threadId,
        // Main takes the account's address from its own records.
        from: latestRef.current.unsent?.from,
        pgp: encrypt ? { encrypt: true } : undefined,
        ...(latestRef.current.calendarAvailability ? { calendarAvailability: latestRef.current.calendarAvailability } : {}),
      });

      // Closed because the user deleted the draft this was saving over: the copy
      // goes the way of that deletion.
      await leavingRef.current;

      // If the user discarded WHILE this save was in flight, undo it — otherwise
      // the just-written draft resurrects the one they just deleted. (The discard
      // path already removed the superseded draft, so skip that delete too.)
      // Sent is not discarded: until the message is really out, this draft is
      // the user's copy of it. Main removes it once the send succeeded.
      if (savedDraftOf.get(composeId) === null) {
        if (res?.messageId) {
          window.electronAPI.drafts.delete({ messageId: res.messageId, accountId }).catch(() => {});
        }
        return;
      }

      // Take ownership of the freshly written draft so the next save/discard
      // targets it, and update the baseline so an unchanged follow-up won't re-save.
      // A refused save stored nothing (an encrypted draft that could not be
      // encrypted is not saved at all), so this content still needs saving.
      if (res?.success === false) {
        log.warn('Draft not saved');
        return;
      }
      const newMessageId: string | undefined = res?.messageId;
      const supersededMessageId = ownedMessageId();
      if (newMessageId) {
        savedDraftOf.set(composeId, newMessageId);
        knownIdsRef.current.add(newMessageId);
      }
      baselineKeyRef.current = savedKey;
      savedEncryptedRef.current = encrypt;
      deletedRef.current = null;
      kept = true;
      savedAtRef.current = Date.now();

      // Enforce ONE draft per thread: now that the new draft is persisted, remove
      // the superseded one by its Message-ID. Targeting the OLD message-id (never
      // threadId) means we can't delete the draft we just wrote — save() always
      // mints a brand-new id, so newMessageId !== supersededMessageId. This keeps
      // repeated edits from accumulating duplicates WITHOUT the loss window. Main
      // is told which one replaces it: saved with the mail server away, the older
      // version is all the server has, and goes there only after the new one came.
      if (supersededMessageId && supersededMessageId !== newMessageId) {
        window.electronAPI.drafts
          .delete({ messageId: supersededMessageId, accountId, replacedBy: newMessageId })
          .catch(() => {});
      }
      // Not the message sent into this conversation before: this one may open there by itself.
      if (!endedRef.current) useEmailStore.getState().draftSavedIn(threadKeysOf([{ id: latestRef.current.unsent?.sourceEmailId, threadId }]));
      log.info('Draft saved');
    } catch (error) {
      log.error('Failed to save draft', errorDiagnostic(error));
    } finally {
      // Closed, and not in Drafts: the journal still has it, so offer it back now
      // rather than at the next start.
      if (!kept && closedRef.current && !endedRef.current) offerUnsentAgain();
    }
  }, [composeId, ownedMessageId, hasContent, contentKey, savedAsIs, journal]);

  const saveDraftRef = useRef<() => Promise<void>>(runSave);
  const saveDraft = useCallback((): Promise<void> => {
    // One save at a time. Asked for while one is uploading, however long that
    // takes, the next starts when it is done and writes what was typed since.
    if (inFlightRef.current) {
      saveAgainRef.current = true;
      return inFlightRef.current;
    }
    const run = runSave().finally(() => {
      inFlightRef.current = null;
      if (!saveAgainRef.current) return;
      saveAgainRef.current = false;
      return saveDraftRef.current();
    });
    inFlightRef.current = run;
    return run;
  }, [runSave]);
  saveDraftRef.current = saveDraft;

  // Mark this draft as done WITHOUT deleting — cancels the pending autosave and
  // blocks the unmount re-save, then hands the caller the message-id it currently
  // owns. Undefined if nothing was ever saved.
  //  - discarded: an optimistic discard (instant UI removal + background delete +
  //    rollback) targets exactly this draft;
  //  - sent: the draft stays the message's until the send succeeded, also when it
  //    is still being saved (draftCleanup names it by compose id too).
  const end = useCallback((how: 'sent' | 'discarded'): string | undefined => {
    endedRef.current = how;
    journal.end(how);
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const owned = ownedMessageId();
    if (how === 'discarded') savedDraftOf.set(composeId, null);
    return owned;
  }, [composeId, ownedMessageId, journal]);
  const markDiscarded = useCallback(() => end('discarded'), [end]);
  const markSent = useCallback(() => end('sent'), [end]);

  const endRef = useRef(end);
  endRef.current = end;
  useEffect(() => onMessagesDeleted((messageIds, gone) => {
    if (!messageIds.has(ownedMessageId() ?? '')) return;
    const deletion = { key: contentKey(), gone, over: false };
    deletedRef.current = deletion;
    void gone.then((isGone) => {
      if (isGone) deletion.over = true;
      else if (deletedRef.current === deletion) deletedRef.current = null;
    });
  }), [ownedMessageId, contentKey]);

  // The user answered "Save draft". With the saved copy deleted there is nothing it
  // could be the same as: it is saved whatever the text.
  const saveChosen = useCallback(() => {
    if (!deletedRef.current) return;
    deletedRef.current = null;
    baselineKeyRef.current = '';
  }, []);

  /**
   * Whether this composer closes because its draft was deleted: a box under a message
   * goes with its draft at once, and unchanged. The popup and a box that outlived the
   * deletion are closed by something else, and written on it is a message again.
   *
   * Nothing is saved then, or the deleted draft would be back. The journal keeps what
   * was written until the deletion is final; undone or refused, it is offered from there.
   */
  const leaveWithDraft = useCallback((): boolean => {
    const deletion = deletedRef.current;
    if (endedRef.current || !deletion || deletion.over || !latestRef.current.unsent?.inline || deletion.key !== contentKey()) return false;
    leavingRef.current = deletion.gone.then((isGone) => {
      if (!isGone) offerUnsentAgain();
      // Opened again meanwhile: that composer decides now.
      else if (!isOnScreen(composeId)) endRef.current('discarded');
    });
    return true;
  }, [composeId, contentKey]);

  // Debounced save on content change
  const attachmentsFingerprint = attachmentsKey(opts.attachments);
  useEffect(() => {
    if (endedRef.current) return;

    if (timerRef.current) {
      clearTimeout(timerRef.current);
    }

    const now = Date.now();
    waitingSinceRef.current ??= now;
    const wait = Math.min(DEBOUNCE_MS, waitingSinceRef.current + MAX_UNSAVED_MS - now);
    const apart = (latestRef.current.attachments?.length ?? 0) > 0 ? savedAtRef.current + WITH_FILES_MS - now : 0;
    timerRef.current = setTimeout(() => {
      waitingSinceRef.current = null;
      saveDraft();
    }, Math.max(0, wait, apart));

    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [opts.to, opts.cc, opts.bcc, opts.subject, opts.body, opts.htmlBody, attachmentsFingerprint, opts.encrypt, opts.meantEncrypted, opts.unsent?.from, saveDraft]);

  // Save on unmount (close without send). Goes through saveDraft, so it gets
  // the same content/unchanged/discarded checks and the same save-then-delete of
  // the superseded draft. If an autosave is still uploading, wait for it and
  // THEN save: skipping here (the old behaviour) dropped whatever was typed after
  // that autosave began — close within a few seconds of a pause lost the edit.
  // The follow-up save is a no-op when nothing changed since (baseline match).
  useEffect(() => {
    closedRef.current = false;
    return () => {
      closedRef.current = true;
      if (leaveWithDraft()) return;
      // Latest saveDraft via ref — this closure is from the first render.
      const save = () => saveDraftRef.current();
      const pending = inFlightRef.current;
      if (pending) {
        void pending.then(save);
      } else {
        void save();
      }
    };
  }, [leaveWithDraft]); // never changes — runs only on unmount

  return { composeId, markDiscarded, markSent, closeAction, saveChosen, holdsDraft };
}
