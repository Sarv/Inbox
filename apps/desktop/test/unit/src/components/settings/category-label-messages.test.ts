import { describe, expect, it } from 'vitest';

import {
  REMOVE_LABELS_QUESTION,
  describeLabelRemoval,
  describeLabelSync,
} from '../../../../../src/components/settings/category-label-messages';

// What breaks if this file goes red: the user agrees to something else than what
// happens on their mail server, or is told "done" while labels are still there.

describe('REMOVE_LABELS_QUESTION', () => {
  // Breaks if the dialog leaves out a kind of account, or what happens there.
  it('says what happens on every kind of account', () => {
    expect(REMOVE_LABELS_QUESTION).toMatch(/Mirroring is turned off first/);
    expect(REMOVE_LABELS_QUESTION).toMatch(/Gmail: the labels are deleted/);
    expect(REMOVE_LABELS_QUESTION).toMatch(/goes back to your Inbox.*A folder that cannot be emptied safely is kept/);
    expect(REMOVE_LABELS_QUESTION).toMatch(/Sarv accounts: nothing is removed.*keyword/);
  });
});

describe('describeLabelRemoval', () => {
  // Breaks if the good case is not plain.
  it('reports what was removed and moved', () => {
    expect(describeLabelRemoval({ accounts: 2, removed: 4, movedToInbox: 12 }))
      .toBe('Mirroring is off. 4 labels or folders removed.\n12 emails moved back to the Inbox.');
    expect(describeLabelRemoval({ removed: 1, movedToInbox: 1 }))
      .toBe('Mirroring is off. 1 label or folder removed.\n1 email moved back to the Inbox.');
  });

  // Breaks if a Sarv-only user reads about a removal that did not happen.
  it.each([{ accounts: 1, removed: 0 }, null, undefined])('says when there was nothing to do: %j', (outcome) => {
    expect(describeLabelRemoval(outcome)).toBe('Mirroring is off. There was nothing to remove.');
  });

  // Breaks if a kept folder, or an account that was offline or failed, is not
  // named, or if the user is given a reason that is not the real one: a folder is
  // also kept for a waiting action or a refused delete, and an account can fail
  // while it is connected.
  it('names what is still there, and never calls that nothing', () => {
    const text = describeLabelRemoval({
      removed: 0,
      kept: [{ account: 'a@test.local', folders: ['Sarv Inbox/Travel', 'Sarv Inbox/Bills'] }, { account: '', folders: ['Sarv Inbox'] }],
      notReached: ['b@test.local', ''],
      failed: ['c@test.local'],
    });
    expect(text.split('\n')).toEqual([
      'Mirroring is off. No label or folder was removed.',
      'Kept on a@test.local, because it could not be removed safely yet: Sarv Inbox/Travel, Sarv Inbox/Bills. You can try again.',
      'Kept on one account, because it could not be removed safely yet: Sarv Inbox. You can try again.',
      'Not done, because it was not connected: b@test.local, one account. Try again once it is.',
      'Something went wrong on: c@test.local. You can try again.',
    ]);
  });

  // Breaks if an account where everything failed reads as "nothing to remove".
  it.each([{ failed: ['c@test.local'] }, { notReached: ['c@test.local'] }])('does not say there was nothing to remove for %j', (outcome) => {
    expect(describeLabelRemoval(outcome)).toMatch(/^Mirroring is off\. No label or folder was removed\.\n.*c@test\.local/);
  });
});

describe('describeLabelSync', () => {
  // Breaks if "Apply to recent mail" answers with counters only a developer can read.
  it('says in plain words what was labelled', () => {
    expect(describeLabelSync({ labeled: 3, connected: 1 })).toBe('3 recent emails labelled.');
    expect(describeLabelSync({ labeled: 1, connected: 1 })).toBe('1 recent email labelled.');
    expect(describeLabelSync({ labeled: 0, connected: 1 })).toMatch(/has a category/);
    expect(describeLabelSync({ labeled: 0, connected: 0 })).toMatch(/No account is connected/);
    expect(describeLabelSync(null)).toMatch(/No account is connected/);
  });
});
