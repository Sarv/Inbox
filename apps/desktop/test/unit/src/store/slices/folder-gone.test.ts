import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';

import { createEmailsSlice } from '../../../../../src/store/slices/emails-slice';

// Another mail program deletes the folder that is open here. What breaks if this
// file goes red: the window stays on a folder that is in no list any more, with
// mail that is gone, or it jumps to the Inbox while the open folder is still there.

const INBOX = { id: 'in', path: 'INBOX' };
const OPEN = { id: 'p', path: 'Projects' };

async function reload(answer: unknown, over: Record<string, unknown> = {}) {
  vi.stubGlobal('window', { electronAPI: { folders: { list: async () => answer } } });
  const store = createStore<any>()(createEmailsSlice as any);
  const selectFolder = vi.fn();
  store.setState({ activeAccountId: 'work', folders: [INBOX, OPEN], selectedFolderId: OPEN.id, selectedVirtualFolder: null, viewingSnoozed: false, viewingAICategory: null, selectFolder, ...over });
  await store.getState().loadFolders();
  return selectFolder.mock.calls.flat();
}

describe('loadFolders when the open folder', () => {
  afterEach(() => vi.unstubAllGlobals());

  // Breaks: an emptied folder that exists nowhere stays open, and the sidebar marks nothing.
  it('is gone from the account, opens the Inbox', async () => {
    expect(await reload({ success: true, data: [INBOX] })).toEqual([INBOX.id]);
    expect(await reload({ success: true, data: [INBOX] }, { selectedFolderId: null })).toEqual([INBOX.id]);
  });

  // Breaks: a sync that refreshes the folders throws the user out of the folder, label or view he reads.
  it.each<[string, unknown, Record<string, unknown>]>([
    ['is there under another name', { success: true, data: [INBOX, { ...OPEN, path: 'Vorhaben' }] }, {}],
    ['could not be read', { success: false }, {}],
    ['is in an empty list, as while the account opens', { success: true, data: [] }, {}],
    ['was never in the list', { success: true, data: [INBOX] }, { folders: [] }],
    ['is not what is shown: a label is', { success: true, data: [INBOX] }, { selectedVirtualFolder: 'label:Azul' }],
    ['is not what is shown: Snoozed is', { success: true, data: [INBOX] }, { viewingSnoozed: true }],
  ])('%s, stays where it is', async (_name, answer, over) => {
    expect(await reload(answer, over)).toEqual([]);
  });
});
