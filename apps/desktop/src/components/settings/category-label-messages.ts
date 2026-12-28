/**
 * What Settings → General says about the category labels on the mail server.
 * Pure, so every outcome main can report is tested without rendering the tab.
 */

/** Shown before the labels are removed. It must say exactly what core's label clean-up does. */
export const REMOVE_LABELS_QUESTION = [
  'Remove the “Sarv Inbox” labels from your accounts and stop mirroring?',
  '',
  'Mirroring is turned off first. Then, on each connected account:',
  '• Gmail: the labels are deleted. Your mail stays where it is.',
  '• Accounts that use folders: mail that is only in a “Sarv Inbox” folder goes back to your Inbox, extra copies are removed, and the empty folder is deleted. A folder that cannot be emptied safely is kept.',
  '• Sarv accounts: nothing is removed. There a category is a keyword on the message, not a folder.',
].join('\n');

export const REMOVE_LABELS_FAILED = 'The labels could not be removed. Mirroring is off. Please try again.';
export const MIRROR_CHOICE_NOT_SAVED = 'That choice could not be saved, so nothing was changed.';
export const APPLY_LABELS_FAILED = 'Your recent mail could not be labelled. Please try again.';

export interface LabelRemovalOutcome {
  accounts?: number;
  removed?: number;
  movedToInbox?: number;
  kept?: Array<{ account: string; folders: string[] }>;
  notReached?: string[];
  failed?: string[];
}

/** An account whose address is not known is still counted, never left out. */
const names = (accounts: string[]): string => accounts.map((account) => account || 'one account').join(', ');
const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export function describeLabelRemoval(outcome: LabelRemovalOutcome | null | undefined): string {
  const { removed = 0, movedToInbox = 0, kept = [], notReached = [], failed = [] } = outcome ?? {};
  const lines = [
    `Mirroring is off. ${removed > 0 ? `${count(removed, 'label or folder', 'labels or folders')} removed.` : 'There was nothing to remove.'}`,
  ];
  if (removed === 0 && (kept.length > 0 || notReached.length > 0 || failed.length > 0)) lines[0] = 'Mirroring is off. No label or folder was removed.';
  if (movedToInbox > 0) lines.push(`${count(movedToInbox, 'email', 'emails')} moved back to the Inbox.`);
  for (const { account, folders } of kept) {
    lines.push(`Kept on ${names([account])}, because it could not be removed safely yet: ${folders.join(', ')}. You can try again.`);
  }
  if (notReached.length > 0) {
    lines.push(`Not done, because it was not connected: ${names(notReached)}. Try again once it is.`);
  }
  if (failed.length > 0) lines.push(`Something went wrong on: ${names(failed)}. You can try again.`);
  return lines.join('\n');
}

export function describeLabelSync(outcome: { labeled?: number; connected?: number } | null | undefined): string {
  if (!outcome?.connected) return 'No account is connected, so no mail was labelled.';
  if (!outcome.labeled) return 'None of your recent mail has a category to show yet.';
  return `${count(outcome.labeled, 'recent email', 'recent emails')} labelled.`;
}
