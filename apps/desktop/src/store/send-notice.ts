import { create } from 'zustand';

/** How long a notice that asks for nothing stays on screen. */
export const SEND_NOTICE_MS = 8000;

export interface SendNotice {
  id: number;
  text: string;
  /** Something went wrong: it stays until the user closes it, and is read out at once. */
  problem: boolean;
  /** With a button to the Outbox, where the message is. */
  outbox: boolean;
  /** The composer the message was written in (its id): sent again from there, what this says is over. */
  composeId?: string;
}

interface SendNoticeState {
  notices: SendNotice[];
}

/**
 * What became of a message the user sent, when "Sent" would not be true: it
 * waits for its time, it did not go, or it did not reach everybody. Shown by
 * `SendNotices`, over whatever is on screen: the composer has closed by then.
 *
 * Its text may name the user's own recipients, so it is never logged.
 */
export const useSendNoticeStore = create<SendNoticeState>(() => ({ notices: [] }));

let nextId = 0;

/** Problems wait for the user, however many there are; of the others only the latest is news. */
export function showSendNotice(text: string, { problem = false, outbox = false, composeId }: { problem?: boolean; outbox?: boolean; composeId?: string } = {}): void {
  const kept = useSendNoticeStore.getState().notices.filter((notice) => notice.problem && notice.text !== text);
  useSendNoticeStore.setState({ notices: [...kept, { id: ++nextId, text, problem, outbox, ...(composeId ? { composeId } : {}) }] });
}

function keepNotices(isKept: (notice: SendNotice) => boolean): void {
  useSendNoticeStore.setState({ notices: useSendNoticeStore.getState().notices.filter(isKept) });
}

export function closeSendNotice(id: number): void {
  keepNotices((notice) => notice.id !== id);
}

/** The Outbox is on screen: the notices that point to it have said what they had to. */
export function closeOutboxNotices(): void {
  keepNotices((notice) => !notice.outbox);
}

/** The message of this composer is being sent again: "was not sent" does not stay on screen beside "Sent". */
export function closeSendNoticesOf(composeId: string | undefined): void {
  const { notices } = useSendNoticeStore.getState();
  const kept = notices.filter((notice) => !composeId || notice.composeId !== composeId);
  if (kept.length !== notices.length) useSendNoticeStore.setState({ notices: kept });
}
