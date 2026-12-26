// How Scan and Review categories say that they ended.
import { describe, expect, it } from 'vitest';

import { categoryReviewNote, scanNote } from '../../../../src/utils/contact-job-notes';
import { countLabel } from '../../../../src/utils/count-label';

// Breaks: "1 contacts" (audit CAL-D23).
it('counts in words', () => {
  expect(countLabel(0, 'contact')).toBe('0 contacts');
  expect(countLabel(1, 'contact')).toBe('1 contact');
  expect(countLabel(1204, 'contact')).toBe(`${(1204).toLocaleString()} contacts`);
  expect(countLabel(2, 'category', 'categories')).toBe('2 categories');
});

describe('the end of a scan', () => {
  // Breaks: Scan stops turning and the user cannot tell whether it did anything.
  it('names what it found, or that there was nothing', () => {
    expect(scanNote({ newContacts: 0, unreadMailboxes: 0 })).toEqual({ text: 'No new contacts found.', failed: false });
    expect(scanNote({ newContacts: 1 })).toEqual({ text: '1 new contact found.', failed: false });
    expect(scanNote({ newContacts: 12 })).toEqual({ text: '12 new contacts found.', failed: false });
    expect(scanNote({})).toEqual({ text: 'No new contacts found.', failed: false });
  });

  // Breaks (LT-125): Scan says "No new contacts found." right after it filled in phone numbers.
  it('names the phone numbers it found', () => {
    expect(scanNote({ numbersAdded: 1 })).toEqual({ text: 'Phone numbers found for 1 contact.', failed: false });
    expect(scanNote({ newContacts: 2, numbersAdded: 3 })).toEqual({ text: '2 new contacts found. Phone numbers found for 3 contacts.', failed: false });
    expect(scanNote({ numbersFailed: true })).toEqual({ text: 'Signatures could not be searched for phone numbers. Try again.', failed: true });
    expect(scanNote({ newContacts: 2, numbersFailed: true }).text).toBe('2 new contacts found, but signatures could not be searched for phone numbers. Try again.');
  });

  // Breaks: "No new contacts found" for a mailbox that could not be read at all.
  it('does not call unread mail searched', () => {
    expect(scanNote({ newContacts: 0, unreadMailboxes: 1 })).toEqual({ text: 'Some of your mail could not be read. Try again.', failed: true });
    expect(scanNote({ newContacts: 3, unreadMailboxes: 1 })).toEqual({ text: '3 new contacts found, but some of your mail could not be read. Try again.', failed: true });
  });
});

// Breaks: Review categories ends without a word.
it('says whether a review changed anything', () => {
  expect(categoryReviewNote(0)).toEqual({ text: 'All categories are up to date.', failed: false });
  expect(categoryReviewNote(1).text).toBe('1 category changed.');
  expect(categoryReviewNote(5).text).toBe('5 categories changed.');
});
