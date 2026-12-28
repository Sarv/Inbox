import { create } from 'zustand';

/** How long a notice stays on screen, at least. */
export const ACTION_NOTICE_MS = 5000;

/** Longer for a sentence that takes longer to read: a failure and what to do about it. */
export const noticeMs = (text: string): number => Math.max(ACTION_NOTICE_MS, text.length * 80);

/** A refresh the user asked for, with the button or the key, while the mail server could not be reached. */
export const NOTHING_FETCHED = 'Not connected to the mail server, so nothing new was fetched.';

/** Reconnect or Refresh with no account to connect. */
export const NO_ACCOUNT_TO_CONNECT = 'There is no account to connect. Add an account first.';

interface ActionNoticeState {
  /** `id` changes with every notice, so the same sentence twice restarts the clock. */
  notice: { id: number; text: string } | null;
}

/**
 * One short sentence about a button or key that did nothing, and why: "This
 * mail is already in Trash." A key that is silently ignored looks broken, and
 * the user presses it again. Also what became of a mail action that failed.
 * Shown by `ActionNotice`; it takes no focus and goes away by itself, where a
 * browser alert ("sarv inbox says…") stopped the whole window for it.
 */
export const useActionNoticeStore = create<ActionNoticeState>(() => ({ notice: null }));

let nextId = 0;

/** Fixed sentences only: nothing from a message belongs in one. */
export function showActionNotice(text: string): void {
  useActionNoticeStore.setState({ notice: { id: ++nextId, text } });
}

export function clearActionNotice(): void {
  useActionNoticeStore.setState({ notice: null });
}
