// The email store as the reading pane reads it, for suites that render the
// REAL EmailDetail (and so the real useEmailDetail) around one opened email.
//
// Shared because each such suite mocks the store with this state: a second
// copy drifts, and a pane tested against a store shape the app never has
// protects nothing. Each suite keeps its own `vi.mock` of the store module and
// reads the state it holds through it.
import type { EmailRecord } from '@sarvinbox/core';
import { vi, type Mock } from 'vitest';

/** A store action, recorded and doing nothing. */
const action = (): Mock<(...args: unknown[]) => unknown> => vi.fn();

/** The store with `single` selected and shown as a one-email thread. */
export const readerStoreState = (single: EmailRecord) => ({
  emails: [single],
  folders: [{ id: 'f1', path: 'INBOX', name: 'INBOX', specialUse: null }],
  selectedFolderId: 'f1',
  selectedEmailId: single.id as string | null,
  selectEmail: action(),
  threadEmails: [single] as EmailRecord[],
  threadAccountId: 'acct-a',
  loadingThread: false,
  markAsRead: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  deleteEmail: action(),
  archiveEmail: action(),
  bulkRemoveEmails: action(),
  moveToSpam: action(),
  moveFromSpam: action(),
  clearSelectedEmail: action(),
  manuallyMarkedUnreadId: null,
  openCompose: action(),
  editDraftInComposer: action(),
  searchResults: [],
  searchQuery: '',
  viewingAICategory: null,
  aiBoxActiveTab: null,
  setEmails: action(),
  fetchEmailBody: action(),
  loadingBodies: new Set<string>(),
  failedBodies: new Set<string>(),
  snoozeEmail: action(),
  unsnoozeEmail: action(),
  markAsStarred: action(),
  setEmailLabel: action(),
  restoreDraft: null,
  clearRestoreDraft: action(),
  pendingSend: [],
  viewAccountId: null,
  selectedVirtualFolder: null,
  accounts: [],
  pendingThreadEmailIds: [] as string[],
  showPendingThreadMessages: action(),
  dismissPendingThreadMessages: action(),
  getNavigationThreads: () => [],
  getNavigationTotalCount: () => 0,
  _accountIdFor: () => undefined,
});

export type ReaderStoreState = ReturnType<typeof readerStoreState>;
