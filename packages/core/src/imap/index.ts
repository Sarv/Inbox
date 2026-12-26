// IMAP module exports

// SyncEngine - main orchestrator
export { GMAIL_CATEGORIES_NEED_GOOGLE_MESSAGE, SyncEngine } from './sync-engine';
export type { SavedMailServer, SyncEngineOptions, SyncOutcome } from './sync-engine';

// Connection management
export { ConnectionManager } from './connection-manager';
export type { ManagerConnectionState, ConnectionEvents, ConnectionManagerConfig } from './connection-manager';

// Sync state management
export {
  SyncStateManager,
  getSyncState,
  resetSyncState,
} from './sync-state';
export type {
  SyncState,
  SyncStatus,
  FolderSyncState,
  SyncStateEvents,
} from './sync-state';

// Folder sync
export { FolderSyncer } from './folder-syncer';
export type { FolderSyncOptions, FolderSyncResult } from './folder-syncer';

// Message processing
export { MessageProcessor } from './message-processor';
export type { MessageProcessorConfig, ProcessResult } from './message-processor';
export { readSourceFiles, type SourceFile, type SourceFiles } from './source-files';

// Real-time monitoring
export { RealtimeManager } from './realtime-manager';
export type {
  RealtimeEvent,
  RealtimeEvents,
  RealtimeConfig,
  RealtimeMode,
} from './realtime-manager';

// Email operations queue
export { DESTINATION_MARK_KEY, OperationQueue } from './operation-queue';
export { ACTION_NOT_PLACED_MESSAGE, isFindableId, uidsByStoredId } from './message-lookup';
export type {
  ActionHooks,
  OperationType,
  OperationTarget,
  QueuedOperation,
  OperationResult,
  HeldOperation,
  QueueConfig,
} from './operation-queue';

// Connection pool
export { IMAPConnectionPool, PoolConnectionParkedError } from './connection-pool';
export type { ConnectionPoolConfig } from './connection-pool';

// Low-level IMAP client
export { ImapFlowClient } from './imapflow-client';
export {
  resolveLabelStrategy,
  keywordForCategory,
  folderPathForCategory,
  SARV_LABEL_PARENT,
  isSarvLabelPath,
  isSarvHost,
  type LabelStrategy,
  type CategoryLabel,
  type CategoryFiling,
  type FolderLabelMode,
} from './label-strategy';

// What a stored row's header text should say, once its message was read again.
export { repairedHeader, type HeaderText, type StoredHeader } from './header-repair';

// What "Remove labels and stop mirroring" did on one account.
export type { LabelCleanupReport } from './label-cleanup';

// Server-search criteria mapping — pure translation of the renderer's parsed
// query into an IMAP SearchCriteria, plus the "is this worth a round-trip?" test.
export {
  buildImapSearchCriteria,
  hasServerSearchableCriteria,
  type ParsedSearchQuery,
} from './search-criteria';

// Shared error classifiers — reused by IMAP flows and any HTTP/LLM caller that
// needs the same "is this a transient network failure?" decision.
export {
  isConnectionError,
  isConnectionRefusedError,
  isMessageGoneError,
  isConnectTimeoutError,
  isNetworkTimeoutError,
  isUpstreamError,
  isAuthError,
  isQuotaError,
  isRateLimited,
  isStartTlsUnavailableError,
  isSecurityRefusalError,
  STARTTLS_UNAVAILABLE,
  getSuggestedBackoffMs,
  describeNetworkError,
} from './imap-errors';

// Queue-aware body fetching — the single deadline policy for every batching
// caller of SyncEngine.fetchBody (prefetch, thread open, background download).
export {
  fetchBodyQueued,
  BODY_FETCH_QUEUE_WAIT_MS,
  BODY_FETCH_RUN_MS,
  type FetchedBody,
  type QueuedBodyFetcher,
} from './fetch-body-queued';

// Mailbox-scoped critical section (select-then-work on a shared connection)
export { withFolderSelected } from './with-folder';

// Permanent delete of exactly the given UIDs (never another client's \Deleted mail)
export { expungeExactly, type ExpungeClient } from './expunge-exactly';

// A bounded attachment download that stopped at its byte limit (not a failed download).
export { AttachmentSizeLimitError, isAttachmentSizeLimitError } from './attachment-size-limit';

// The header stage — the one derivation of `auth_status`, the spam score and
// the origin IP from a fetched message. Shared by ingest (`convertMessage`)
// and the header backfill, so mail scored at either moment gets one answer.
export { autocryptSighting, headerStage, vouchedAutocryptHeader } from './header-stage';
export { receivingAuthserv } from './receiving-authserv';
export type { AutocryptSighting, AutocryptSink, HeaderStageOptions, HeaderStageResult } from './header-stage';
export { bodyStage, recipientDomainsOf, rescoreAuth, rescoreContent, rescoreWithBody } from './body-stage';
export type { BodyStageInput } from './body-stage';

// The reputation stage — blocklist lookups for the sender as mail arrives and
// for a body's link domains after, through one provider and one cache. It
// exists only while the user's settings name somebody to ask.
export { ReputationStage } from './reputation-stage';
export type {
  ReputationCacheStore,
  ReputationItemKind,
  ReputationLookup,
  ReputationStageDeps,
  ReputationSubject,
} from './reputation-stage';
