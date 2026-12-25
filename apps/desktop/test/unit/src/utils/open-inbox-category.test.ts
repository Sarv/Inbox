import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  calls: [] as string[],
  state: { folders: [] as Array<{ id: string; path: string; specialUse?: string | null }> },
}));
vi.mock('../../../../src/store/email-store', () => ({
  useEmailStore: { getState: () => ({
    folders: h.state.folders,
    selectFolder: (id: string) => { h.calls.push(`folder ${id}`); },
    loadAICategoryEmails: async (category: string) => { h.calls.push(`category ${category}`); },
  }) },
}));

import { openInboxCategory } from '../../../../src/utils/open-inbox-category';

beforeEach(() => { h.calls = []; });

describe('openInboxCategory', () => {
  // Breaks: a tile of the AI dashboard opens the category in whatever folder was open
  // last, with another number of emails than the tile says.
  it('opens the Inbox first, then the category in it', async () => {
    h.state.folders = [{ id: 'sent', path: 'Sent' }, { id: 'in', path: 'INBOX' }];
    await openInboxCategory('promotions');
    expect(h.calls).toEqual(['folder in', 'category promotions']);
  });

  // Breaks: an account whose folders are not listed yet cannot open a category at all.
  it('still opens the category while the folders are not known', async () => {
    h.state.folders = [];
    await openInboxCategory('promotions');
    expect(h.calls).toEqual(['category promotions']);
  });
});
