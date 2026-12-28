import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';

import { createEmailsSlice } from '../../../../../src/store/slices/emails-slice';

/**
 * A section page is cut by the database and sorted again by the window. Both
 * must use one order, or the page holds the wrong conversations.
 */
const row = (id: string) => ({ id, threadId: id, accountId: 'a', date: 1, tags: '|INBOX|important|' });
const listBySection = vi.fn(async (..._args: unknown[]) => ({ success: true, data: Array.from({ length: 25 }, (_, i) => row(`e${i}`)) }));
const sectionCounts = vi.fn(async (sections: string[], ..._args: unknown[]) => ({ success: true, data: Object.fromEntries(sections.map((s) => [s, 90])) }));

const getImportant = vi.fn(async (..._args: unknown[]) => ({ success: true, data: [row('e1')] }));
const getVirtualFolderCounts = async ([key]: string[]) => ({ success: true, data: { [key]: 90 } });

function build(view: Record<string, unknown> = {}) {
  vi.stubGlobal('window', { electronAPI: { emails: { listBySection, sectionCounts, getImportant, getVirtualFolderCounts } } });
  return createStore<any>((set, get, api) => ({
    ...createEmailsSlice(set, get, api),
    activeAccountId: 'a', accounts: [{ id: 'a' }], folders: [{ id: 'inbox', path: 'INBOX' }],
    selectedFolderId: 'inbox', selectedVirtualFolder: null, viewingAICategory: null, viewingSnoozed: false,
    viewingSection: null, viewingSectionPageSize: 50, searchQuery: '', pendingDeletes: [], activeInboxFilter: { isUnread: true },
    inboxType: 'important_first', inboxSections: [{ id: 'section-1', filter: 'important', maxItems: 25, hideWhenEmpty: false }],
    ...view,
  })).getState;
}
const setPriority = (on: boolean) => vi.stubGlobal('localStorage', {
  getItem: (key: string) => ({
    'sarvinbox-agent-config': JSON.stringify({ enabled: true, autoPrioritize: on }),
    'sarvinbox-agent-config-version': '4', // The user's own choice.
  })[key] ?? null,
  setItem: () => {}, removeItem: () => {},
});

beforeEach(() => { listBySection.mockClear(); sectionCounts.mockClear(); getImportant.mockClear(); });
afterEach(() => vi.unstubAllGlobals());

describe.each([
  { order: 'newest first', on: false, filter: { isUnread: true, sections: ['important'] } },
  { order: 'priority', on: true, filter: { isUnread: true, sections: ['important'], priorityFirst: true } },
])('section pages in $order order', ({ on, filter }) => {
  // Breaks: with priority order off, a new important email with a low score
  // waits on page 2 under a list that reads newest first (and with it on, the
  // highest scores are not the ones on page 1).
  it('asks the database for the order the list shows, on every route', async () => {
    setPriority(on);
    const get = build();
    await get().loadAllSections();
    await get().loadMoreSectionEmails('section-1');
    await get().goToSectionPage('section-1', 1);
    await get().loadSectionEmails('section-1');
    await build({ viewingSection: 'important' })().goToEmailPage(0);
    expect(listBySection).toHaveBeenCalledTimes(5);
    for (const call of listBySection.mock.calls) expect(call[4]).toEqual(filter);
    // The total is a count: the order is no part of it.
    for (const call of sectionCounts.mock.calls) expect(call[2]).toEqual({ isUnread: true, sections: ['important'] });
  });

  // Breaks: the same in the Important view, on its first load, on another page
  // and on the refresh after a sync.
  it('asks for the Important view in that order too', async () => {
    setPriority(on);
    const get = build({ selectedFolderId: null, selectedVirtualFolder: 'virtual-important' });
    await get().loadImportantEmails();
    await get().goToEmailPage(1);
    await get().refreshVirtualFolder('important');
    expect(getImportant).toHaveBeenCalledTimes(3);
    for (const call of getImportant.mock.calls) expect(call[2]).toBe(on);
  });
});
