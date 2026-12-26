// Email store - Zustand state management (slim combiner)
// Each slice lives in ./slices/ and manages a focused domain.

import { create } from 'zustand';

import { trackOpenThread } from '../utils/open-messages';

import { followAccountFolders } from './account-folders';
import { loadSavedViewMode, loadInboxSettings, saveViewMode, setupAICategorizationListeners, setupAiActionsListener, setupPersistedTagListener } from './helpers';
import { followReader, openListView, refreshListView, reopenAllInboxes } from './inbox-loader';
import { ALL_INBOXES, inboxScopeOf, isInboxView } from './inbox-scope';
import { createComposeSlice } from './slices/compose-slice';
import { createConnectionSlice } from './slices/connection-slice';
import { createEmailActionsSlice } from './slices/email-actions-slice';
import { createEmailsSlice } from './slices/emails-slice';
import { createSearchAISlice } from './slices/search-ai-slice';
import { createSyncSlice } from './slices/sync-slice';
import type { EmailStore } from './types';

export const useEmailStore = create<EmailStore>()((...a) => ({
  ...createConnectionSlice(...a),
  ...createSyncSlice(...a),
  ...createEmailsSlice(...a),
  ...createEmailActionsSlice(...a),
  ...createSearchAISlice(...a),
  ...createComposeSlice(...a),

  // UI slice (small enough to inline)
  viewMode: loadSavedViewMode(),
  ...loadInboxSettings(),

  setViewMode: (mode) => {
    a[0]({ viewMode: mode });
    saveViewMode(mode);
  },

  reloadInboxSettings: () => {
    const set = a[0];
    const get = a[1];
    // Apply the new inbox type / sections first.
    set(loadInboxSettings());

    // Section IDs ('section-1', 'section-2', …) are reused across inbox types
    // but their filter meaning changes (e.g. section-1 is 'important' under
    // important_first but 'unread' under unread_first). The cached sectionData
    // — and its stale per-section totals/pagination — would otherwise be
    // rendered against the new filters, making threads vanish. So drop it and
    // re-run whichever view is currently active with the fresh settings.
    const { selectedFolderId, selectedVirtualFolder, viewingSnoozed, viewingAICategory, searchQuery } = get();

    // Curated/flat views don't use inbox-type sections — nothing to reload.
    if (viewingSnoozed || viewingAICategory || searchQuery) return;

    set({ sectionData: {}, sectionScope: null, sectionLoading: new Set() });

    if (selectedVirtualFolder === 'virtual-all') {
      get().loadAllEmails();
      return;
    }
    if (isInboxView(get())) {
      // A section opened full size keeps the page the user is on.
      void (get().viewingSection ? refreshListView : openListView)(get, set);
      return;
    }
    if (selectedVirtualFolder) return; // starred/important virtual folders are flat
    if (selectedFolderId) void get().loadEmails(selectedFolderId);
  },
}));

// Set up AI categorization IPC event listeners (once at module load)
setupAICategorizationListeners(useEmailStore);

// Adopt tag changes main made on its own (extensions acting on a card click).
setupPersistedTagListener(useEmailStore);
setupAiActionsListener(useEmailStore);

// Pin the open thread's messages in the per-message memos (open-messages.ts).
trackOpenThread(useEmailStore);

// What the reader went through keeps its place in the list while it is open.
followReader(useEmailStore);

// What an action may do to a message depends on its own account's folders.
followAccountFolders(useEmailStore);

// All Inboxes lists the accounts it is told to: when they change while it is open,
// it is another inbox (an account was added, removed, or left out of All Inboxes).
useEmailStore.subscribe((state, before) => {
  if (state.accounts === before.accounts || state.selectedVirtualFolder !== ALL_INBOXES || before.selectedVirtualFolder !== ALL_INBOXES) return;
  if (inboxScopeOf(state)?.key !== inboxScopeOf(before)?.key) void reopenAllInboxes(useEmailStore.getState, useEmailStore.setState);
});

// Re-export types for backward compatibility
export type { ComposeMode, ComposeState, ConnectionStatus, ViewMode, AIProcessingProgress } from './types';
