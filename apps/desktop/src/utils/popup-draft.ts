/** Answers whether a draft is the message in the popup, which comes forward if it is, with the cursor in it or not. */
type DraftClaim = (messageId: string, takesCursor: boolean) => boolean;

let claim: DraftClaim | null = null;

/** The open popup answers for the drafts of its message until the returned call. */
export function answerForPopupDrafts(popup: DraftClaim): () => void {
  claim = popup;
  return () => { if (claim === popup) claim = null; };
}

/**
 * Whether a draft is the message being written in the popup right now. Its
 * window is ahead of the stored copy, so opening that copy would take back what
 * was typed since the last save. `takesCursor`: the user clicked it, rather than
 * came upon it.
 */
export const popupHoldsDraft = (messageId: string | null | undefined, takesCursor: boolean): boolean => !!messageId && !!claim?.(messageId, takesCursor);
