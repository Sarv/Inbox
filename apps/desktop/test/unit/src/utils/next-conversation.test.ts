import type { EmailRecord } from '@sarvinbox/core';
import { describe, expect, it } from 'vitest';

import { nextConversation } from '../../../../src/utils/next-conversation';

/**
 * Where the user stands after conversations left the list. What breaks: the
 * next key press lands on the wrong mail, or on what an archive left behind.
 */
const list = ['A', 'B', 'C', 'D', 'E'].map((threadId) => ({
  threadId, emails: [`${threadId}1`, `${threadId}2`].map((id) => ({ id })) as EmailRecord[],
}));
const next = (removed: string[], anchor?: string | null, options?: { forwardOnly?: boolean }) =>
  nextConversation(list, new Set(removed), anchor, options)?.threadId ?? null;

describe('nextConversation', () => {
  // Breaks: after an archive the highlight jumps to the top of the list.
  it('is the one after the removed conversation the user was on', () => {
    expect(next(['B1', 'B2'], 'B1')).toBe('C');
    expect(next(['B1', 'D1'], 'B2')).toBe('C');
  });

  // Breaks: the Sent copy an archive leaves behind becomes the next mail.
  it('passes over a conversation that lost only one message', () => {
    expect(next(['B1', 'C2'], 'B1')).toBe('D');
  });

  // Breaks: ticked rows far from the highlight leave the user at the top.
  it('follows the last removed row when the user was on none of them', () => {
    expect(next(['A1', 'C1'], 'E1')).toBe('D');
    expect(next(['A1', 'C1'])).toBe('D');
  });

  // Breaks: at the end of the list nothing is highlighted, or the reader goes backwards.
  it('at the end of the list is the one before, or none for the reader', () => {
    expect(next(['E1'], 'E1')).toBe('D');
    expect(next(['D1', 'E1'], 'E1')).toBe('C');
    expect(next(['E1'], 'E1', { forwardOnly: true })).toBeNull();
    expect(next(['A1', 'B1', 'C1', 'D1', 'E1'], 'C1')).toBeNull();
  });

  // Breaks: mail that is not in this list moves the highlight of the list.
  it('is nothing when none of the list was removed', () => {
    expect(next(['Z1'], 'A1')).toBeNull();
    expect(next([], 'A1')).toBeNull();
  });
});
