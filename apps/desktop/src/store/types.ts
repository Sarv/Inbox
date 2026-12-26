import type { AiAction, EmailRecord, FolderRecord, Label, SearchRange, SyncStatus, RealtimeEvent, SMTPConfig, SendEmailOptions, SendFollowUpRequest, SendPgpRequest, ViewFilter } from '@sarvinbox/core';
import type { StateCreator } from 'zustand';

import type { AccountRevocation } from '../../electron/services/account-revocation';
import type { InboxType, InboxSection } from '../config/inbox-types';
import type { LocalCalendarAvailability } from '../types/local-calendar';
import type { PgpChoice } from '../utils/pgp-compose';
import type { SearchQuery } from '../utils/search-query';
import type { EmailThread } from '../utils/thread-utils';

import type { InboxProblem } from './inbox-scope';
import type { SearchRangeChoice } from './search-range';

// Compose email types
/** Why a connect was refused before any credential was sent. */
export type SecurityRefusalCode = 'STARTTLS_UNAVAILABLE' | 'CERTIFICATE_UNTRUSTED' | 'PLAINTEXT_NOT_ALLOWED';

/** Why an account not on screen is not receiving mail: its connection security, or the server refused its sign-in. */
export type BackgroundRefusalCode = SecurityRefusalCode | 'AUTH_REFUSED';

/** A password main's vault refused to save (see ConnectionSlice.secretsNotSaved). */
export interface SecretNotSaved {
  accountId: string;
  kind: 'imap' | 'smtp';
  /** Main's own sentence when the refusal named a cause (a locked keychain), else null. */
  detail: string | null;
  /** Refused while the account was being added: a retry may sign in again to renew main's add proof. */
  adding: boolean;
}

export type ComposeMode = 'new' | 'reply' | 'replyAll' | 'forward';

export interface ComposeState {
  /** One per request to write a message; the composer's React key, so one
   *  message is never written over another. */
  id?: number;
  isOpen: boolean;
  mode: ComposeMode;
  /** It opened by itself, for a draft the reader went on to: the cursor stays where the user has it. */
  openedItself?: boolean;
  replyToEmail?: {
    id: string;
    /** Owning account of the replied mail (unified view) — reply sends AS it. */
    accountId?: string;
    subject: string;
    fromAddress: string;
    fromName: string | null;
    toAddress: string;
    ccAddress: string | null;
    date: number;
    cleanBody: string | null;
    rawBody: string | null;
  };
  /** AI-drafted reply body (plain text) — prefilled when agent suggests reply */
  draftBody?: string;
  /** Full existing draft being EDITED in the composer (standalone/new-compose
   *  draft opened from the Drafts list). Carries its own subject/recipients plus
   *  the message-id/thread/account needed to replace + delete it correctly. */
  draft?: {
    to?: string; cc?: string; bcc?: string; subject?: string;
    htmlContent?: string; attachments?: any[];
    draftMessageId?: string; threadId?: string; accountId?: string;
    /** The address it was written as — the composer keeps it when it is an alias of that account. */
    from?: string;
    /** Saved encrypted — reopens with encryption on. */
    pgpEncrypted?: boolean;
    calendarAvailability?: LocalCalendarAvailability;
    /** A send refused for a locked signing key — see RestoreDraft.pgpUnlock. */
    pgpUnlock?: SendPgpRequest;
  };
}

// Connection status types. 'waiting': not connected because this computer cannot
// reach the server's network; the connection check keeps trying by itself.
export type ConnectionStatus = 'connected' | 'disconnected' | 'reconnecting' | 'waiting';

// View mode types
export type ViewMode = 'no-split' | 'vertical' | 'horizontal';

// AI Processing detailed progress
export interface AIProcessingProgress {
  current: number;
  total: number;
  startTime: number;
  mode: 'bulk' | 'realtime';
  categorized: Record<string, number>;
  recentActivity: Array<{
    emailId: string;
    subject: string;
    fromAddress: string;
    categories: string[];
    confidence: number;
    timestamp: number;
  }>;
  failed: number;
  retried: number;
  lastError: string | null;
  currentBatch: number;
  batchSize: number;
  queueSize: number;
}

// --- Slice interfaces ---

/**
 * A configured mail account. Stage 1 of multi-account: the app keeps a list of
 * these (migrated from the legacy single-account credentials); the ACTIVE
 * account drives the existing flat folders/emails state. Data isolation is
 * per-account DB files in the main process (added in a later stage).
 */
export interface StoredAccount {
  id: string;
  email: string;
  name?: string;
  imapConfig: any;            // IMAPConfig
  smtpConfig: SMTPConfig | null;
  smtpConfigured: boolean;
  /**
   * Sending settings the user typed that have not worked yet, without their
   * password: shown again in the setup and sending forms, so a failed check does
   * not have to be typed again after a restart. Never dialled, and never a
   * statement that sending is set up — `smtpConfig` is what the account sends with.
   */
  smtpDraft?: SMTPConfig | null;
  /** Stable display color (hex) for this account's dot/badge in the unified
   *  view and sidebar. Assigned on add; backfilled for legacy accounts. */
  color?: string;
  /** Include this account's mail in the unified "All Inboxes" view.
   *  Treated as true when undefined (legacy accounts). */
  includeInUnified?: boolean;
  /** Keep this account connected + IDLE in the background even when it isn't the
   *  active account, so new mail and notifications arrive live. True by default. */
  backgroundSync?: boolean;
  /** Show OS notifications for new mail in this account. True by default. */
  notify?: boolean;
  /** Send-as identities: the account's own address plus any aliases the server
   *  lets it send under. Normalised (own address first, deduped) on every
   *  load/upsert; the compose "From" picker offers these. Legacy accounts get
   *  `[email]` backfilled. */
  identities?: string[];
}

/** What the user can change about an account without signing in again. */
export type AccountDetails = Partial<Pick<StoredAccount, 'name' | 'identities' | 'color' | 'includeInUnified' | 'notify'>>;

export interface ConnectionSlice {
  connected: boolean;
  imapConfig: any | null;
  /** All configured accounts (multi-account registry). */
  accounts: StoredAccount[];
  /** Accounts the app lost with its saved data and that have to be added again
   *  (accounts-to-add.ts). In no other list: main opens no mailbox for them. */
  accountsToAdd: StoredAccount[];
  /** Stop listing one of them, and delete the copy of its mail on this computer. */
  removeAccountToAdd: (accountId: string) => Promise<void>;
  /** The account whose mailbox is currently shown; null when none configured. */
  activeAccountId: string | null;
  /** Ids currently being removed. Their rows show "Deleting…" and are disabled
   *  for the whole (often slow, when the connection is wedged) teardown, so the
   *  user can't click a half-torn-down account. Cleared on success or failure. */
  deletingAccountIds: string[];
  /** Set when a removal FAILS: `{ id, message }`. The row re-enables and shows
   *  the message; cleared when that account's removal is retried or succeeds. */
  accountActionError: { id: string; message: string } | null;
  /**
   * Passwords main's vault did not take this session:
   * the account works until the app quits, then asks for it again. One entry
   * per account and kind; a later successful save removes it. Never the
   * password itself — `retrySecretSaves` takes it from the in-memory config.
   */
  secretsNotSaved: SecretNotSaved[];
  /** Ask main's vault again for every entry above; resolves true once all are saved. */
  retrySecretSaves: () => Promise<boolean>;
  /** Stop showing the entries above (the passwords stay unsaved). */
  dismissSecretsNotSaved: () => void;
  checkingConnection: boolean;
  connectionStatus: ConnectionStatus;
  showConnectedMessage: boolean;
  /** Active account's mailbox storage quota in bytes; null when unknown/unavailable
   *  (disconnected, or the server doesn't advertise QUOTA). */
  quota: { used: number; limit: number } | null;
  /** Last-known quota per account id (persisted). Lets a switch or a cold start
   *  paint the bar immediately, with the live lookup refreshing it behind. A
   *  `null` value means "asked, this server has no quota"; a missing key means
   *  "never asked" — only the latter warrants a placeholder. */
  quotaByAccount: Record<string, { used: number; limit: number } | null>;
  /** True while a quota lookup for the active account is in flight. The bar uses
   *  it to hold its place — as a placeholder when there's no figure to show yet —
   *  so the sidebar never reflows around it. */
  quotaLoading: boolean;
  /** Refresh a quota (best-effort; no-op when disconnected). Defaults to the
   *  active account; pass an id when switching, so a slow reply for the account
   *  being left can't overwrite the one being entered. */
  loadQuota: (accountId?: string) => Promise<void>;
  smtpConnected: boolean;
  smtpConfig: SMTPConfig | null;
  /** True once the user has explicitly set up + verified SMTP (sending). Gates
   *  the app: an IMAP-connected account without verified SMTP is prompted for it. */
  smtpConfigured: boolean;

  checkConnection: () => Promise<boolean>;
  /**
   * Connect the active account with `config`. `accountId` names the existing
   * account the settings belong to (a form editing that account): the connect
   * runs as exactly that id, never one minted from the settings, so an edit can
   * never turn into a second account. Without it, the id is the account with
   * this address and server, else the one an add mints (connectAccountId).
   */
  /** `automatic`: the app started it, not the user — main may answer from a sign-in the server already refused. */
  connect: (config: any, options?: { accountId?: string; automatic?: boolean }) => Promise<void>;
  disconnect: () => Promise<void>;
  reconnect: () => Promise<void>;
  needsReauth: boolean;
  /**
   * Set when the active account's server would not encrypt a STARTTLS session
   * (CASA M-5): the message says what to change. Not an auth failure — the
   * password was never sent. Cleared by any successful connect.
   */
  connectionSecurityIssue: string | null;
  /**
   * The same for the active account's SENDING server: its STARTTLS was refused,
   * so mail waits in the Outbox. Cleared by a successful SMTP connect and on
   * account switch.
   */
  smtpSecurityIssue: string | null;
  /**
   * Why the last check of the active account's saved sending settings failed, in
   * a sentence for the user; null when it passed, or none has ended yet
   * (`smtpConnected` tells the two apart). Cleared on account switch.
   */
  smtpError: string | null;
  /**
   * What kind of refusal each issue above is, for the banner's headline:
   * 'CERTIFICATE_UNTRUSTED' = the server's certificate is not approved (CASA
   * 4.1.2), else a STARTTLS refusal. Set with the issue; read only while it is.
   */
  connectionSecurityCode?: SecurityRefusalCode | null;
  smtpSecurityCode?: SecurityRefusalCode | null;
  /** Not connected. `waitingForNetwork` says why; left out, a wait already shown stays shown. */
  handleDisconnection: (waitingForNetwork?: boolean) => void;
  handleReconnection: () => void;
  setConnectionStatus: (status: ConnectionStatus) => void;
  /** Connect + verify SMTP. Pass an explicit config (from the SMTP setup form);
   *  otherwise falls back to the saved SMTP config or one derived from IMAP. */
  connectSmtp: (config?: SMTPConfig) => Promise<void>;
  disconnectSmtp: () => Promise<void>;
  /** Main connected this account's sending in the background (mail was due there). */
  noteSendingConnected: (accountId: string) => void;
  markSmtpConfigured: (value?: boolean) => void;
  /** Keep the sending settings being tried for an account that has none yet
   *  (`StoredAccount.smtpDraft`). A success replaces them with the real ones. */
  keepSmtpDraft: (accountId: string, config: SMTPConfig) => void;
  /** Remove sending (SMTP) for the ACTIVE account: drop the live session, clear
   *  its saved config, and mark it unconfigured (store + registry). IMAP stays;
   *  outgoing mail queues in the Outbox until SMTP is set up again. */
  removeSmtp: () => Promise<void>;
  /** Switch the active account: point the main process at it, then reconnect +
   *  reload that account's mailbox. No-op if it's already active. Resolves
   *  `true` when that account is the active one afterwards, `false` when it is
   *  unknown or main refused the switch (the previous account stays active). */
  selectAccount: (accountId: string) => Promise<boolean>;
  /** Connect a brand-new account (its own DB) and make it active. SMTP setup is
   *  then prompted by the usual overlay. */
  /** Verifies the credentials before persisting anything. Pass
   *  `{ alreadyVerified: true }` ONLY when the caller has just probed this exact
   *  config (the OAuth flow probes first so it can prompt before overwriting) —
   *  it skips the duplicate connection, never the safety. */
  addAccount: (imapConfig: any, opts?: { alreadyVerified?: boolean }) => Promise<void>;
  /** Remove an account from the registry; if active, switch to another (or none).
   *  Resolves with what happened to its sign-in grant at the provider (OAuth
   *  accounts; undefined otherwise, or when the removal was a no-op). */
  removeAccountById: (accountId: string) => Promise<AccountRevocation | undefined>;
  /** The ONE way an account's own details change: the name recipients see beside
   *  its address (empty means the default, see `senderNameFor`), its send-as
   *  aliases (its own address is always kept), its colour, and whether it is in
   *  All Inboxes and may notify. Saved at once, like the rest of the account
   *  list; only the fields given change. */
  updateAccount: (accountId: string, changes: AccountDetails) => void;
  /** Re-hydrate OAuth mail accounts from the main-process store into the local
   *  registry (self-heal a dropped Gmail/Outlook/Yahoo account). Idempotent. */
  reconcileOAuthAccounts: () => Promise<void>;
  /** Merge accounts from the durable DB registry (the main-owned source of
   *  truth) into the local registry, so a lost/corrupt localStorage can't drop
   *  an account. Runs once at startup, before reconcile/auto-connect. */
  hydrateAccountsFromDb: () => Promise<void>;
}

/** How far a sync has got, as main sends it. Never the error of a failed one: its text is the server's own. */
export type SyncProgress = Omit<SyncStatus, 'lastError'>;

export interface SyncSlice {
  syncing: boolean;
  syncStatus: SyncProgress | null;
  syncingFolders: Map<string, number>;
  idleActive: boolean;
  idleFolder: string | null;

  /** True when mail sync has FAILED repeatedly on a socket that still looks
   *  connected — i.e. the app can't fetch new mail even though the connection
   *  dot would otherwise read "Live". Drives the sync-trouble banner and the
   *  amber "Sync issue" dot, so the user is never left silently waiting. */
  syncTrouble: boolean;
  /** Consecutive sync failures; `syncTrouble` flips on once this reaches the
   *  threshold (so a single blip stays silent, matching the anti-flicker design). */
  syncFailStreak: number;
  /** Epoch ms of the last SUCCESSFUL sync this session (null = none yet). */
  lastSyncOkAt: number | null;

  setSyncStatus: (status: SyncProgress) => void;
  /** Handle one sync-progress tick: record the status AND, throttled, show the
   *  mail the batch just committed instead of waiting for the whole sync. */
  handleSyncProgress: (status: SyncProgress) => void;
  /** Record a successful sync — resets the failure streak and clears trouble. */
  noteSyncOk: () => void;
  /** Record a failed sync — bumps the streak and raises trouble past threshold. */
  noteSyncFailure: (error?: unknown) => void;
  /** Clear trouble optimistically (on reconnect or a user-initiated retry). */
  clearSyncTrouble: () => void;
  /** Without `automatic` or `folders` the user asked: it reconnects first when needed, and a failure shows at once. */
  syncEmails: (options?: { folders?: string[]; skipRecentMinutes?: number; automatic?: boolean }) => Promise<void>;
  syncSingleFolder: (folderPath: string) => Promise<void>;
  ensureConnectionAndSync: () => Promise<void>;
  mergeNewEmails: (folderId: string) => Promise<void>;
  startIdle: (folderPath: string) => Promise<void>;
  stopIdle: () => Promise<void>;
  handleRealtimeEvent: (event: RealtimeEvent) => void;
  handleFoldersUpdated: (accountId?: string, folderPath?: string, countedFolders?: string[]) => void;
}

/** What main sends of a message whose text it has stored (`body:fetched`). */
export type StoredBody = Pick<EmailRecord, 'id' | 'rawBody' | 'cleanBody' | 'contentType' | 'bodyEmpty'>
  & Partial<Pick<EmailRecord, 'hasAttachments' | 'attachmentCount' | 'attachmentNames' | 'attachmentSizes'>>;

export interface EmailsSlice {
  folders: FolderRecord[];
  labels: Label[];
  selectedFolderId: string | null;
  loadingFolders: boolean;
  /** The last time they were asked for, the account's mailbox could not be read. Not the same as having none. */
  foldersUnreadable: boolean;

  emails: EmailRecord[];
  selectedEmailId: string | null;
  highlightedEmailId: string | null;
  loadingEmails: boolean;
  loadingMoreEmails: boolean;
  hasMoreEmails: boolean;
  emailsOffset: number;
  /** 0-based current page for Gmail-style discrete pagination (flat/unified/AI). */
  emailsPage: number;
  /** "of N" denominator for the paginator (0 when the total is unknown). */
  emailsTotal: number;

  threadEmails: EmailRecord[];
  /**
   * The account `threadEmails` were read from (`viewAccountId ?? activeAccountId`
   * when the thread loaded), stamped together with them. Account-scoped IPC
   * for the open thread (the first-email split cache) names this account —
   * never "whichever is active now".
   */
  threadAccountId: string | null;
  loadingThread: boolean;

  // Ids of messages that arrived (via IMAP IDLE) into the currently-open
  // thread AFTER it was opened. The reading pane is snapshotted at open time
  // and does not live-append, so these drive a "new message" banner the user
  // can dismiss or click to fold the new messages into the open conversation.
  pendingThreadEmailIds: string[];

  selectedVirtualFolder: string | null;
  viewingSnoozed: boolean;
  /** The Snoozed view was opened from All Inboxes and lists the same accounts. Only read while it is open. */
  snoozedInAllInboxes: boolean;
  manuallyMarkedUnreadId: string | null;
  /** Account of the currently-open email. Only meaningful in the unified "All
   *  Inboxes" view, where the open message can belong to a non-active account —
   *  thread-load / body-fetch / actions route to this account's DB + engine. */
  viewAccountId: string | null;

  // Per-section data (DB-backed section queries)
  sectionData: Record<string, {
    emails: EmailRecord[];
    threads: EmailThread[];
    offset: number;
    hasMore: boolean;
    total: number;
    loading: boolean;
    /** 0-based current page for Gmail-style per-section pagination. */
    page?: number;
    /** Rows kept for the reader below the part that was read again, which do not follow the row above
     *  them: the place of each (`threadId`) in the section. Loading more reads the ones between first. */
    apart?: Record<string, number>;
    /** It could not be read, and there were no older rows to keep: not the same as empty. */
    failed?: boolean;
  }>;
  /** Which inbox `sectionData` was read for (see `sectionDataInScope`): rows of
   *  one scope are never shown or counted in another. */
  sectionScope: string | null;
  sectionLoading: Set<string>;
  /** Mail of the open inbox that could not be read: all of it, or some accounts of All Inboxes. */
  inboxProblem: InboxProblem | null;

  loadingBodies: Set<string>;
  failedBodies: Set<string>;

  // Raw RFC822 source cache for "Show Original" — prefetched in the background
  // when a mail is opened so the modal opens instantly instead of showing a
  // loader. Keyed by email id; entries are the full source string.
  rawSourceCache: Record<string, string>;
  rawSourceLoading: Set<string>;
  prefetchRawSource: (emailId: string, accountId?: string) => Promise<string | undefined>;

  setFolders: (folders: FolderRecord[]) => void;
  selectFolder: (folderId: string) => void;
  loadFolders: () => Promise<void>;
  loadLabels: () => Promise<void>;
  setEmailLabel: (emailId: string, label: string, on: boolean) => Promise<void>;
  showLabel: (label: string) => void;
  /** Change a label's name or colour. `error` and `notice` are sentences to show. */
  saveLabel: (id: string, updates: { name?: string; color?: string }) => Promise<{ success: boolean; error?: string; notice?: string }>;

  setEmails: (emails: EmailRecord[]) => void;
  selectEmail: (emailId: string) => void;
  loadEmails: (folderId: string) => Promise<void>;
  loadMoreEmails: () => Promise<void>;
  /** Jump to a 0-based page, REPLACING the visible rows (Gmail-style paging). */
  goToEmailPage: (page: number) => Promise<void>;
  loadEmail: (emailId: string) => Promise<void>;

  /** `quiet`: no spinner, which takes the conversation, and a reply box in it, off the page meanwhile. */
  loadThread: (threadId: string, options?: { quiet?: boolean }) => Promise<void>;

  // Called on each IMAP IDLE 'new' event. If the arriving email resolves to
  // the currently-open thread, it is queued into pendingThreadEmailIds (banner)
  // instead of silently leaving the reading pane stale. No-op when no thread
  // is open or the message is already loaded/queued.
  /** `accountId`: whose mail it is; none means the active account's. */
  noteNewEmailForOpenThread: (emailId?: string, accountId?: string) => Promise<void>;
  // Fold the queued new messages into the open thread (re-fetches the thread)
  // and clear the banner.
  showPendingThreadMessages: () => Promise<void>;
  // Dismiss the banner without folding the messages in. They still appear the
  // next time the thread is opened (nothing is deleted — only the queue clears).
  dismissPendingThreadMessages: () => void;

  loadAllEmails: () => Promise<void>;
  loadImportantEmails: () => Promise<void>;
  loadStarredEmails: () => Promise<void>;
  refreshVirtualFolder: (type: 'all' | 'starred' | 'important' | 'snoozed') => Promise<void>;
  clearVirtualFolder: () => void;

  /** Unified "All Inboxes": merged INBOX across accounts that opted in. */
  selectUnifiedInbox: () => void;
  /** Per-account INBOX unread counts for the sidebar badges (accountId -> count). */
  accountUnread: Record<string, number>;
  /**
   * Background accounts (not the one on screen) whose last connection was
   * refused, by account id: before any credential was sent — an untrusted
   * certificate, a STARTTLS server that would not encrypt, or None for a remote
   * server (CASA M-5 / 4.1.2) — or because the server did not accept the
   * sign-in (AUTH_REFUSED). Set and cleared by runBackgroundSyncCycle and by
   * main's accounts:connectionRefused event (noteBackgroundRefusal), dropped
   * for an account when it comes on screen (followActiveAccount), whose own
   * banner then speaks for it. Shown by the account switcher, Settings →
   * Accounts and BackgroundSecurityBanner.
   */
  backgroundSecurityRefusals: Record<string, BackgroundRefusalCode>;
  /** Main says an account not on screen was refused (`code`), or its connection came back (null). */
  noteBackgroundRefusal: (accountId: string, code: string | null) => void;
  refreshUnreadSummary: () => Promise<void>;
  /** Tier B: sync every opted-in INACTIVE account's INBOX once (serially),
   *  refreshing badges + the merged view. Overlap-guarded; safe to call on an
   *  interval. No-op with 0/1 accounts. */
  runBackgroundSyncCycle: () => Promise<void>;

  loadSnoozedEmails: () => Promise<void>;
  clearSnoozedView: () => void;
  showOutbox: () => void;
  /** Follow-ups: every open "remind me if no reply" reminder, as the list pane. */
  showFollowUps: () => void;
  /** Open a thread by id when its message may not be in the visible list (a
   *  sent message opened from a follow-up reminder). `accountId` routes the
   *  read to that account's DB when it isn't the active one. */
  openThread: (emailId: string, threadId: string, accountId?: string) => void;

  // Inbox and All Inboxes (`inbox-loader.ts`). Whose mail is read, and what each
  // section holds, comes from the view that is open, never from the caller.
  /** Read a section again from its first page. */
  loadSectionEmails: (sectionId: string) => Promise<void>;
  loadMoreSectionEmails: (sectionId: string) => Promise<void>;
  /** Jump a section to a 0-based page, REPLACING its rows (Gmail-style paging). */
  goToSectionPage: (sectionId: string, page: number) => Promise<void>;
  /** Open a section as a full paginated page (its filter as a flat list). The
   *  page size = the section's "Show up to" (maxItems). */
  openSectionFullPage: (filter: string, label: string) => Promise<void>;
  /** Leave the full-page section view and return to the sectioned inbox. */
  closeSectionFullPage: () => Promise<void>;
  loadAllSections: () => Promise<void>;
  /** The mail behind the open list changed, whichever list it is: read again what is on screen, keeping page, selection and scroll. */
  refreshInboxView: () => Promise<void>;
  clearSectionData: () => void;

  _reloadCurrentView: () => Promise<void>;

  fetchEmailBody: (emailId: string) => Promise<void>;
  fetchBodiesForVisibleEmails: (emailIds: string[]) => Promise<void>;
  /** Main has stored the text of a message: the rows that show it get it, collected with what else comes. */
  noteStoredBody: (email: StoredBody) => void;
  /** Show the texts collected so far, now. */
  showStoredBodies: () => void;

  usesSectionNav: () => boolean;
  getNavigationThreads: () => import('../utils/thread-utils').EmailThread[];
}

/** A single delete whose Undo is still on offer. */
export interface PendingDelete {
  emailId: string;
  /** The row as it was, for putting it back; undefined when it was in no loaded list. */
  email: any;
  /** Whether the list on screen showed it (a message of an open conversation need not be in it). */
  listed: boolean;
  /** The reader had it open: Undo opens it again. From the list it only comes back, still unread. */
  wasOpen: boolean;
  /** The lists it was in: it goes back into those and no other. */
  heldBy: { emails: boolean; searchResults: boolean };
  /** Deleted forever, after a confirmation. */
  inTrash: boolean;
  /** When it was deleted, among all that can be undone (store/undo-order). */
  undoOrder: number;
  /** The view the row was taken out of: it is put back only while that view is still showing. */
  viewKey: string;
  /**
   * Main's answer to the delete. By the time it says success the change is
   * stored; `undoId` is what an Undo names.
   */
  request: Promise<{ success: boolean; error?: string; gone?: boolean; undoId?: string }>;
  /** Ends the offer of Undo on screen. It decides nothing about the mail. */
  timeoutId?: number;
  /** Tells a composer whose draft this was how it ended (store/deleted-drafts). */
  deletionEnded: (gone: boolean) => void;
}

export interface EmailActionsSlice {
  pendingDeletes: PendingDelete[];
  /** Resolve an email's owning account (unified view routing). Internal helper. */
  _accountIdFor: (id: string) => string | undefined;
  /** Resolves at once; `stored` says later whether the database has the change (nothing to change counts as stored). */
  markAsRead: (emailId: string, read: boolean) => Promise<{ stored: Promise<boolean> } | void>;
  /**
   * Adopt a tag string the MAIN process already persisted — an extension acting
   * on a card the reader clicked. Not optimistic and never reverted: the write
   * has already happened, this only stops the list from lying about it.
   */
  applyPersistedTags: (emailId: string, tags: string) => void;
  /** What the AI did to one email changed in the database (emails.ai_actions): redraw its row. */
  applyAiActions: (emailId: string, aiActions: AiAction[]) => void;
  markAsStarred: (emailId: string, starred: boolean) => Promise<void>;
  /** Per-message star (chat/bubble view) — stars one email, not the whole thread. */
  markMessageStarred: (emailId: string, starred: boolean) => Promise<void>;
  markImportant: (emailId: string, important: boolean) => Promise<void>;
  /** Snooze these messages; the ones that could not be come back with one message why. */
  snoozeEmails: (emailIds: readonly string[], snoozeUntil: number) => Promise<void>;
  unsnoozeEmails: (emailIds: readonly string[]) => Promise<void>;
  /** The conversation was opened: its mail no longer says that it came back from a snooze. */
  noteReturnedMailOpened: (emailIds: readonly string[]) => void;
  deleteEmail: (emailId: string) => Promise<void>;
  archiveEmail: (emailId: string) => Promise<void>;
  /** `wholeConversation`: all there is on screen of the conversation reported, not one message picked out of it. */
  moveToSpam: (emailId: string, wholeConversation?: boolean) => Promise<void>;
  moveFromSpam: (emailId: string) => Promise<void>;
  /** Move one email to an arbitrary folder (optimistically leaves the current view). */
  moveEmailToFolder: (emailId: string, destFolderId: string) => Promise<void>;
  /** Copy one email to a folder — it stays in the current view too. */
  copyEmailToFolder: (emailId: string, destFolderId: string) => Promise<void>;
  /** Move a selection to a folder in one bulk op. Answers whether anything was moved. */
  bulkMoveToFolder: (emailIds: string[], destFolderId: string) => Promise<boolean>;
  /** Copy a selection to a folder in one bulk op (originals stay). */
  bulkCopyToFolder: (emailIds: string[], destFolderId: string) => Promise<void>;
  /** Answers whether anything was done: not after "Cancel", or a refusal. */
  bulkRemoveEmails: (emailIds: string[], action: 'delete' | 'archive' | 'spam' | 'notspam') => Promise<boolean>;
  /** Restore Trash members to Inbox; returns only ids actually restored. */
  restoreFromTrash: (emailIds: string[]) => Promise<string[]>;
  /** Batched optimistic mark read/unread — one state update + one bulk IPC. */
  bulkMarkRead: (emailIds: string[], read: boolean) => void;
  /** Batched optimistic star/unstar — one state update + one bulk IPC. */
  bulkMarkStarred: (emailIds: string[], starred: boolean) => void;
  clearSelectedEmail: () => void;
  removeDraftFromViews: (emailId: string) => void;
  discardDraft: (messageId: string, threadId?: string, accountId?: string) => Promise<void>;
  /** Take back one delete (without an id: the latest). */
  undoDelete: (emailId?: string) => Promise<void>;
}

export interface SearchAISlice {
  searchQuery: string;
  /** The folder the active search is limited to, null for all folders. Means
   *  nothing without a `searchQuery`; read it through `listedFolderId`. */
  searchFolderId: string | null;
  searchResults: EmailRecord[];
  searching: boolean;
  searchInterpretation: string | null;
  searchSuggestions: string[];
  /** Parsed predicate for the active search — kept so the list can re-check the
   *  live state tokens (is:unread / is:starred) after an optimistic action and
   *  instantly drop rows that no longer match. Null when no search is active. */
  searchFilter: SearchQuery | null;
  /** Where the active search really looked (main's answer: `in:sent` can replace
   *  the open folder). Null until it answers, or when no search is active. */
  searchRange: SearchRange | null;
  /** The range the user chose beside the search box, for the view it was chosen in. */
  searchRangeChoice: SearchRangeChoice | null;
  /** Why the results are not what was asked for: the search could not run. */
  searchError: string | null;
  /** Discrete pagination for search results (mirrors emailsPage/hasMoreEmails):
   *  current 0-based page and whether a full page came back (i.e. there's more). */
  searchPage: number;
  searchHasMore: boolean;
  /** True total of all matches (a COUNT over the whole mailbox) for the "of N"
   *  paginator label. 0 = unknown (falls back to searchHasMore). */
  searchTotal: number;
  /** A server-side search (IMAP UID SEARCH → pull missing matches into the local
   *  index) is in flight for the active query. */
  searchingServer: boolean;
  /** The folder the server is being asked about now, and how far through the folders that is. */
  serverSearchStep: { folder: string; at: number; of: number } | null;
  /** A server search already ran for the active query — gates auto-escalation so
   *  it never re-fires for the same query (the manual button still can). */
  serverSearchRan: boolean;
  /** One-line human summary of the last server search, for the status chip.
   *  Null = nothing to show. */
  serverSearchStatus: string | null;

  viewingAICategory: string | null;
  /** When set, the list shows ONE inbox section's filter as a full paginated
   *  page (Gmail: click a section's "X–Y of Z" count). Holds the DB filter. */
  viewingSection: string | null;
  /** Display label of the section being viewed full-page (for the page header). */
  viewingSectionLabel: string | null;
  /** Page size for the full-page section view = that section's "Show up to". */
  viewingSectionPageSize: number;
  aiBoxActiveTab: string;
  aiProcessing: boolean;
  aiProcessingProgress: AIProcessingProgress | null;
  /** Why the last manual run did not start: main's sentence, shown under "Start Processing". */
  aiProcessingError: string | null;
  aiCategoryCountsLastUpdate: number;

  /** Active quick-filter applied to the sectioned inbox (unread / read / starred /
   *  attachment / unlabelled). Null = no filter. Unlike a text search this keeps
   *  the sectioned layout and its pagination — it's just ANDed into every section
   *  query. Set via a quick-filter chip or its word in the search box; a click on
   *  the chip of the one that is on, or "Clear filter", takes it off. */
  activeInboxFilter: ViewFilter | null;
  /** Human label of the active inbox filter, for the "Filtered: X" indicator. */
  activeInboxFilterLabel: string | null;

  search: (query: string, context?: { folderId?: string; aiCategory?: string }) => Promise<void>;
  /** Where the next searches of this view look: the open folder, or all mail. */
  chooseSearchRange: (range: SearchRangeChoice['range']) => void;
  /** Apply a quick-filter over the sectioned inbox; null clears it, and nothing else
   *  does. Reloads the sections with the filter. */
  setInboxFilter: (filter: ViewFilter | null, label?: string | null) => Promise<void>;
  /** Jump to a discrete page of the current search (prev/next). */
  goToSearchPage: (page: number) => Promise<void>;
  /** Internal: load one page of the active search (offset = page * pageSize). */
  _loadSearchPage: (page: number, query: string) => Promise<void>;
  /** Escalate the active search to the server: run an IMAP UID SEARCH, pull the
   *  newest missing matches into the local index, then re-show the local page.
   *  The explicit "Search server" affordance; also invoked automatically when a
   *  local search comes back thin. */
  searchServer: () => Promise<void>;
  /** Internal: the shared server-search worker (manual + auto escalation). */
  _runServerSearch: (query: string, options?: { everyFolder?: boolean }) => Promise<void>;
  clearSearch: () => void;
  fetchSearchSuggestions: (partial: string) => Promise<void>;

  /** Bump aiCategoryCountsLastUpdate so category badges refetch immediately.
   *  Call after any DB write that changes unread-per-category counts. */
  refreshCategoryCounts: () => void;

  loadAICategoryEmails: (category: string) => Promise<void>;
  clearAICategoryView: () => void;
  setAIBoxActiveTab: (tab: string) => void;
  stopAIProcessing: () => void;

  processEmailsForAICategorization: () => Promise<void>;
  startAutoAICategorization: () => void;
}

export type SendingStatus = 'idle' | 'sending' | 'sent';

/** Identity for deleting a thread's draft(s) after the send is durably persisted
 *  (never before — see the persist-first undo-send flow). Mirrors the drafts:delete
 *  IPC shape. Never by subject: that is how a send deleted other drafts. */
export interface DraftCleanup {
  threadId?: string;
  messageId?: string;
  /** The composer it was written in: names a draft still being saved as well. */
  composeId?: string;
  accountId?: string;
}

export interface PendingSend {
  options: Omit<SendEmailOptions, 'inReplyTo'> & { inReplyTo?: string };
  timeoutId: number;
  optimisticEmailId: string;
  /** Outbox rowid of the HELD send (persisted, awaiting commit-or-cancel). */
  sendId: number | null;
  /** The account whose outbox holds `sendId`, as main reported it when it
   *  persisted the send. Commit and Undo name it: a row id is a number in ONE
   *  account's outbox, and the active account can change within the window. */
  accountId?: string;
  /** When it was sent, among all that can be undone (store/undo-order). */
  undoOrder: number;
  /** The undo window this send was held for, in ms (Settings -> General). The
   *  toast counts down against THIS, not a constant of its own — a progress bar
   *  that empties before the send commits is an Undo button that looks dead. */
  undoDelayMs: number;
  /** Draft to remove once the send commits (deferred so a crash never loses it). */
  draftCleanup?: DraftCleanup;
  /** The conversations this message was sent into (`sentThreadKeys`), given back when it is undone. */
  threadKeys?: string[];
  /** What an Undo reopens the composer with. */
  draft: RestoreDraft;
}

export interface RestoreDraft {
  to: string;
  cc: string;
  bcc?: string;
  subject?: string;
  htmlContent: string;
  attachments: any[];
  replyToEmail: any;
  mode: ComposeMode;
  isInline?: boolean;
  /** The saved draft this content belongs to — kept in the DB through the undo
   *  window as the crash backstop. The reopened composer must OWN it, so its next
   *  save replaces it; without these the reopen saved a second copy beside it. */
  draftMessageId?: string;
  /** The same message, still being written: its drafts stay one draft. */
  composeId?: string;
  threadId?: string;
  accountId?: string;
  /** Content is newer than that saved draft (autosave trails typing by up to
   *  10s), so closing the reopened composer unedited must still save it. */
  unsaved?: boolean;
  calendarAvailability?: LocalCalendarAvailability;
  /** The send-as alias the composer had chosen (undefined = the account's own
   *  address). Reopened without it, the composer would send — sign, and encrypt
   *  or not — as the primary address instead. */
  from?: string;
  /**
   * Set when main refused the send because it asked to be signed with a key
   * still locked this session (its `locked` code): the reopened composer shows
   * the unlock prompt, with encrypt/sign as this send asked.
   */
  pgpUnlock?: SendPgpRequest;
  /** Whether it is encrypted and signed, as it was when Send was pressed or the app closed. */
  pgpChoice?: PgpChoice;
  /** Its text comes from something encrypted (restore-unsent-message.ts). */
  pgpEncrypted?: boolean;
  readReceipt?: boolean;
  followUp?: SendFollowUpRequest;
}

export interface ComposeSlice {
  compose: ComposeState;
  sendingStatus: SendingStatus;
  pendingSend: PendingSend | null;
  restoreDraft: RestoreDraft | null;
  /**
   * The conversations (`threadKeysOf`) a message was sent into this session,
   * from the moment its row is shown. No draft opens by itself in them: the one
   * there is the message just sent, which is only removed once it is out.
   */
  sentThreadKeys: readonly string[];
  /** The messages sent this session, by compose id: the draft of one is there until it is out, and a click must not open it to be sent again. */
  sentComposeIds: readonly string[];

  /** A message written since was saved as a draft in these conversations (`threadKeysOf`): drafts may open by themselves there again. */
  draftSavedIn: (threadKeys: readonly string[]) => void;
  openCompose: (mode: ComposeMode, replyToEmail?: ComposeState['replyToEmail'], draftBody?: string) => void;
  /** Open the full composer to EDIT an existing standalone draft (with subject). */
  editDraftInComposer: (draft: NonNullable<ComposeState['draft']>, options?: Pick<ComposeState, 'openedItself'>) => void;
  closeCompose: () => void;
  /** Reopen a message as it was being written, in the composer it was written in. */
  reopenMessage: (draft: RestoreDraft) => void;
  /** `sendAt` (UTC epoch SECONDS) turns this into a scheduled send: no undo
   *  toast, no optimistic Sent row — the outbox transmits it at that time. */
  sendEmail: (options: Omit<SendEmailOptions, 'inReplyTo'> & { inReplyTo?: string; sendAt?: number; draft?: PendingSend['draft']; draftCleanup?: DraftCleanup }) => Promise<void>;
  undoSend: () => void;
  clearRestoreDraft: () => void;
}

export interface UISlice {
  viewMode: ViewMode;
  inboxType: InboxType;
  showImportanceMarkers: boolean;
  inboxSections: InboxSection[];

  setViewMode: (mode: ViewMode) => void;
  reloadInboxSettings: () => void;
}

// Combined store type
export type EmailStore =
  ConnectionSlice &
  SyncSlice &
  EmailsSlice &
  EmailActionsSlice &
  SearchAISlice &
  ComposeSlice &
  UISlice;

// Slice creator type — each slice gets access to the full EmailStore via get/set
export type SliceCreator<T> = StateCreator<EmailStore, [], [], T>;
