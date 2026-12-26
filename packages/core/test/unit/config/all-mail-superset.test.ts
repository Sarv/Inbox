import { describe, it, expect } from 'vitest';

import { isAllMailSuperset } from '../../../src/config/folder-mapping';

// The backfill uses this to fetch each Gmail message ONCE (via All Mail) instead
// of once per label. It must match the \All superset but NOT a disjoint \Archive.
describe('isAllMailSuperset', () => {
  it('matches the \\All special-use (Gmail All Mail)', () => {
    expect(isAllMailSuperset({ path: '[Gmail]/All Mail', specialUse: '\\All' })).toBe(true);
  });

  it('matches by path when SPECIAL-USE is absent', () => {
    expect(isAllMailSuperset({ path: '[Gmail]/All Mail' })).toBe(true);
    expect(isAllMailSuperset({ path: '[Google Mail]/All Mail' })).toBe(true);
  });

  // Breaks: the mail of every other folder is not downloaded, so search does not find it and the folders show no counts.
  it('does NOT match a folder of the user with that name', () => {
    for (const path of ['All Mail', 'Reports/All Mail', 'INBOX.All Mail', 'Backup/[Gmail]/All Mail']) {
      expect(isAllMailSuperset({ path }), path).toBe(false);
    }
    expect(isAllMailSuperset({ path: 'All Mail', specialUse: '\\All' })).toBe(true); // the server says so (Proton Bridge)
  });

  it('does NOT match a disjoint \\Archive folder', () => {
    expect(isAllMailSuperset({ path: 'Archive', specialUse: '\\Archive' })).toBe(false);
  });

  it('does NOT match ordinary folders', () => {
    expect(isAllMailSuperset({ path: 'INBOX', specialUse: '\\Inbox' })).toBe(false);
    expect(isAllMailSuperset({ path: 'Sent', specialUse: '\\Sent' })).toBe(false);
    expect(isAllMailSuperset({ path: 'Work/All Mailings' })).toBe(false); // not "All Mail"
  });
});
