/** How Scan and Review categories in Contacts ended, in one line. */
import { countLabel } from './count-label';
import type { ReviewNote } from './signature-review';

/**
 * What `contacts:scan` answers. `numbersAdded`: contacts that got a phone number they did not have.
 * `unreadMailboxes`: accounts whose mail could not be read this time; `numbersFailed`: no numbers could be looked for.
 */
export interface ContactScanResult { newContacts?: number; numbersAdded?: number; numbersFailed?: boolean; unreadMailboxes?: number }

export function scanNote({ newContacts = 0, numbersAdded = 0, numbersFailed = false, unreadMailboxes = 0 }: ContactScanResult): ReviewNote {
  const found = [
    newContacts ? `${countLabel(newContacts, 'new contact')} found` : '',
    numbersAdded ? `Phone numbers found for ${countLabel(numbersAdded, 'contact')}` : '',
  ].filter(Boolean).join('. ');
  // Nothing was found in the mail that could be read; the rest is not known.
  const missed = unreadMailboxes ? 'ome of your mail could not be read' : numbersFailed ? 'ignatures could not be searched for phone numbers' : '';
  if (missed) return { text: `${found ? `${found}, but s` : 'S'}${missed}. Try again.`, failed: true };
  return { text: `${found || 'No new contacts found'}.`, failed: false };
}

export function categoryReviewNote(changed: number): ReviewNote {
  return { text: changed ? `${countLabel(changed, 'category', 'categories')} changed.` : 'All categories are up to date.', failed: false };
}
