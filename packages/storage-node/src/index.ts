// Sarv Inbox Storage Node - Desktop SQLite implementation

export {
  SQLiteStorage,
  type SignaturePattern,
  type SenderStats,
  type SnoozedEmail,
  type EmailAICategory,
  type ThreadSummaryRecord,
  type AICategoryCounts,
  type SpammerRecord,
  type CategoryDefinition,
  type DynamicCategoryCounts,
} from './sqlite-storage';
export { SQLiteVectorStorage } from './vector-storage';
export { createMigrationManager, HEADER_STAGE_MAX_ATTEMPTS, type Migration } from './migrations';
// The shared contact directory's filename. Exported because the desktop app's
// orphan-DB sweep has to know this file is not an account DB — it deleted the
// whole address book once by assuming it was.
export { SHARED_CONTACTS_FILE, SHARED_SCHEMA } from './shared-contacts';
// Every writer of the `emails` table must record the thread resolver's lookup
// key — including the sent-mail append and the draft save in the Electron main
// process, which insert rows directly rather than through EmailRepository.
export { writeThreadKey } from './thread-keys';
// Where the header repair starts, and what it reads and writes (header-repair.ts).
export { HEADER_REPAIR_START, type HeaderRepairRow, type HeaderRepairState, type RepairedHeaderRow } from './header-repair';
// Main's raw draft deletes select their rows with the ONE draft predicate
// (core isDraftRow's SQL twin), never with bare tag markers of their own.
export { accountDraftRowSql } from './repositories/thread-sql';
// For a list of mail main reads by itself: no Trash or Spam of another name and
// no snoozed mail is in it.
export { conversationFoldersIn, notSnoozedSql, threadFolderExclusion } from './repositories/thread-sql';
// A mailbox that cannot be read: damaged, or opened with the wrong key?
export { isDatabaseDamage, isFileRefused, provesKey } from './db-health';
export { setSlowQueryReporter, type SlowQueryEvent } from './slow-query-reporter';

// Is the native addon loadable by this process? better-sqlite3 dlopens lazily,
// so an ABI mismatch surfaces as an empty read rather than an error — anything
// that boots on top of this package should provoke and report the failure
// itself. See native-abi.ts.
export {
  describeNativeAbiFailure,
  parseAbiMismatch,
  probeNativeSqlite,
  type NativeAbiMismatch,
  type NativeSqliteProbe,
} from './native-abi';
export { probeBundledSqlite } from './native-abi-probe';

// The single source of truth for "is this email waiting for AI
// categorization" — every counter, tile and worker query builds on these.
export {
  AGENT_EXCLUDED_TAGS,
  agentEligibleClause,
  agentStuckClause,
  excludedByTagsClause,
  type EligibilityOptions,
  extractionEligibleClause,
  extractionStuckClause,
  hasBodyClause,
  missingBodyClause,
  notExcludedByTagsClause,
  recentWindowClause,
  processingBreakdown,
  type ProcessingBreakdown,
} from './repositories/agent-eligibility';

// Body-size metrics: the length columns that let a has-body test be answered
// from an index, plus the per-database readiness flag every caller of the
// clauses above must pass rather than assume.
export {
  areBodyLengthsReady,
  bodyLengthFromParam,
  fastHasBodyExpression,
  legacyHasBodyExpression,
  rawBodyLengthExpression,
} from './repositories/body-metrics';

// Where bodies live. Anything outside this package that writes or reads a body
// in raw SQL MUST go through these — the inline `emails.clean_body` /
// `emails.raw_body` columns are emptied once migration 73's move has run, and
// reading them directly is silently wrong rather than an error.
export {
  BODIES_RELOCATED_KEY,
  EMAIL_BODIES_TABLE,
  UPSERT_BODY_SQL,
  areBodiesRelocated,
  bodySelectColumns,
  cleanBodyExpression,
  cleanBodySnippetColumn,
  markBodiesRelocated,
  rawBodyExpression,
  upsertBodyPatchSql,
} from './repositories/body-storage';

// Which bodies an older build stored wrongly, and how far the one-time check of
// them is (v109). The background check itself is the desktop app's.
export {
  INLINE_FILES_KEY,
  SOURCE_BODIES_KEY,
  nextInlineFileRows,
  nextSourceBodyRows,
  readRecheckState,
  writeRecheckState,
  type InlineFileRow,
  type RecheckCursor,
  type SourceBodyRow,
} from './repositories/stored-body-recheck';

// Where inline images live. The same rule as bodies, one level down: anything
// outside this package that writes a body in raw SQL must relocate its images
// through these, or that body keeps its base64 forever — the background backfill
// marks itself complete once and never looks again.
export {
  EMAIL_INLINE_IMAGES_TABLE,
  INLINE_IMAGE_SIZE_SQL,
  INLINE_IMAGES_EXTRACTED_KEY,
  INLINE_IMAGES_TABLE,
  areInlineImagesExtracted,
  clearInlineImageCache,
  collectUnreferencedImages,
  hashImageBytes,
  inflateInlineImages,
  inlineImageStats,
  markInlineImagesExtracted,
  rawBodyForStorage,
  relocateBodyForInsert,
  relocateBodyImages,
  writeImageLinks,
} from './repositories/inline-image-store';

// The FTS5 index definition, so nothing recreates an older trigger shape that
// would index empty bodies. See fts-schema.ts.
export { FTS_BACKFILL_MISSING_SQL, FTS_REBUILD_SQL, applyFtsSchema } from './fts-schema';

export { BodyStorageBackfill } from './body-storage-backfill';
export { InlineImageBackfill } from './inline-image-backfill';

// Modular repositories for advanced usage
export {
  BaseRepository,
  EmailRepository,
  FolderRepository,
  ThreadRepository,
  ContactRepository,
  AIRepository,
  SearchRepository,
  AgentRepository,
  REPLY_HANDED_OVER_FEEDBACK,
  FirstSplitRepository,
  type ConversationLightRow,
  type DatabaseAccessor,
  type FirstSplitCandidate,
  type FirstSplitCandidateOptions,
  type FirstSplitCandidateReason,
  type SenderContext,
} from './repositories';

export const version = '0.1.0';
