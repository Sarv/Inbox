import { failureCause } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';
import { useCallback, useEffect, useMemo, useRef } from 'react';

import { tellNotKept } from '../store/unsent-messages';
import type { UnsentMessage } from '../types/unsent-message';

const log = createLogger('UnsentJournal');

/** A pause in typing: write what there is. */
const PAUSE_MS = 1_000;
/** The longest a change waits while the user goes on typing. */
const MAX_WAIT_MS = 5_000;
/** Above this, pasted pictures (base64 in the text) are left out of what is kept. */
const MAX_HTML_CHARS = 2_000_000;

let lastRev = 0;
/** Grows across composers and restarts alike: an entry from yesterday is always older. */
const nextRev = (): number => (lastRev = Math.max(lastRev + 1, Date.now()));

/** Every composer on screen, by compose id: how to keep its message right now. */
const onScreen = new Map<string, () => Promise<boolean>>();

/** Whether this message is being written in a composer on screen. */
export const isOnScreen = (composeId: string): boolean => onScreen.has(composeId);

/** Keep every message being written, now. False when one of them was refused. Main has it run before the window or the app closes. */
export async function keepOpenMessages(): Promise<boolean> {
  return (await Promise.all([...onScreen.values()].map((keep) => keep()))).every(Boolean);
}

/** The text as it is kept. Pictures pasted into it can be megabytes, written again at every pause. */
export function keepableHtml(html: string): Pick<UnsentMessage, 'htmlBody' | 'picturesLeftOut'> {
  if (html.length <= MAX_HTML_CHARS) return { htmlBody: html };
  return { htmlBody: html.replace(/"data:image\/[^"]*"/g, '""'), picturesLeftOut: true };
}

interface UnsentJournalOptions {
  composeId: string;
  /** Changes whenever anything of the message does. */
  changeKey: string;
  /** The message as it is now; null while nothing of it needs keeping (empty, or saved as it is). */
  read: () => Omit<UnsentMessage, 'composeId' | 'rev'> | null;
}

/**
 * Keeps the message of one composer in main's journal while it is written: at
 * every pause, and at least every five seconds. This is on this computer only
 * and quick, unlike the draft, which is uploaded to the mail server.
 */
export function useUnsentJournal({ composeId, changeKey, read }: UnsentJournalOptions) {
  const readRef = useRef(read);
  readRef.current = read;
  const rev = useRef(0);
  const kept = useRef({ rev: 0, ok: true });
  const ended = useRef(false);
  const told = useRef(false);
  const waiting = useRef<{ timer: ReturnType<typeof setTimeout>; since: number } | null>(null);

  const keep = useCallback(async (): Promise<boolean> => {
    if (waiting.current) clearTimeout(waiting.current.timer);
    waiting.current = null;
    if (ended.current || !window.electronAPI.composeJournal) return true;
    if (kept.current.rev === rev.current && kept.current.ok) return true;
    const message = readRef.current();
    const now = { rev: rev.current, ok: true };
    try {
      if (message) {
        const result = await window.electronAPI.composeJournal.keep({ ...message, composeId, rev: now.rev });
        now.ok = result.success;
        // Once per message: a sentence at every pause would only be in the way.
        if (!result.success && !told.current) {
          told.current = true;
          tellNotKept(result.error);
        }
      } else if (kept.current.rev > 0) {
        // Emptied again, or put back as it was saved: nothing left to offer.
        await window.electronAPI.composeJournal.forget(composeId);
      }
    } catch (error) {
      log.warn(`could not keep the message being written (${failureCause(error)})`);
      now.ok = false;
    }
    kept.current = now;
    return now.ok;
  }, [composeId]);

  useEffect(() => {
    rev.current = nextRev();
    if (ended.current) return;
    const since = waiting.current?.since ?? Date.now();
    if (waiting.current) clearTimeout(waiting.current.timer);
    waiting.current = { since, timer: setTimeout(() => void keep(), Math.min(PAUSE_MS, Math.max(0, since + MAX_WAIT_MS - Date.now()))) };
  }, [changeKey, keep]);

  useEffect(() => {
    ended.current = false;
    onScreen.set(composeId, keep);
    window.electronAPI.composeJournal?.onKeepNow(keepOpenMessages);
    return () => {
      // A message reopened under the same id has taken the place over.
      if (onScreen.get(composeId) === keep) onScreen.delete(composeId);
      // Closed: the last words are kept until the draft holds them.
      void keep();
    };
  }, [composeId, keep]);

  return useMemo(() => ({
    /** Which state of the message this is: names what a draft save saved. */
    currentRev: () => rev.current,
    /** Keep it now, without waiting for a pause. */
    keep,
    /** Nothing of this composer is kept from here on. A discarded message is forgotten; a sent one is main's to forget, once it is stored for sending. */
    end: (how: 'sent' | 'discarded') => {
      if (how === 'sent') void keep();
      ended.current = true;
      if (waiting.current) clearTimeout(waiting.current.timer);
      waiting.current = null;
      if (how === 'discarded') window.electronAPI.composeJournal?.forget(composeId).catch(() => { /* logged by main */ });
    },
  }), [composeId, keep]);
}
