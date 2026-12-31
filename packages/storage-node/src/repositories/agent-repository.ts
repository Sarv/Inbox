// Agent Repository — behavior tracking, decisions, sender metrics, pipeline events

import type {
  IAgentStorage,
  UserActionLog,
  UserActionType,
  AgentDecision,
  AgentDecisionStatus,
  SenderDailyMetrics,
  PipelineEventLog,
  ActionStats,
  ContactType,
  ContactTypeSource,
  ClassifiedContact,
  ConversationFolders,
  AiAction,
  AiActionKind,
  LearnedHabit,
} from '@sarvinbox/core';
import { AI_ACTION_KINDS, appendAiAction, AUTO_MAYBE_SENT_ACTION, AUTO_SENT_ACTION, greetingOf, isLearnableAction, isDraftRow, isSentMailFolder, isLiveDraft, messageIdKey, MIN_LEARNED_EMAILS, parseAddresses, parseCategorySelection, parseTags, removeLatestAiAction, signOffOf, stripHtmlTags } from '@sarvinbox/core';

import { SHARED } from '../shared-contacts';

import {
  agentEligibleClause,
  agentStuckClause,
  AI_VERDICT_CLAUSE,
  aiVerdictCount,
  automaticCategoryClause,
  excludedByTagsClause,
  extractionEligibleClause,
  extractionStuckClause,
  hasBodyClause,
  missingBodyClause,
  notExcludedByTagsClause,
  notInExcludedFolderClause,
  recentWindowClause,
} from './agent-eligibility';
import { BaseRepository } from './base-repository';
import { cleanBodyExpression } from './body-storage';
import {
  addRelationshipEvidence,
  canReclassifyContact,
  classificationAddress,
  classificationDomains,
  classifyContactRelationship,
  CONTACT_TYPES,
  CONTACT_TYPE_SOURCES,
  emptyRelationshipEvidence,
  isAutomatedContact,
  SQL_LISTED_CONTACT,
  type ContactClassificationRow,
  type RelationshipEvidence,
} from './contact-classification';
import { readMailRoles } from './mail-people';
import { EMAIL_TAGS_TABLE } from './tag-membership';
import { conversationFoldersIn, ownFoldersExclusion, threadFolderExclusion } from './thread-sql';

/*
 * Contacts and their notes live in the SHARED directory (see shared-contacts.ts),
 * reached through the ATTACHed `shared` schema. Naming the schema is not
 * optional: an unqualified `contacts` resolves against `main` first, so a stray
 * local table would silently shadow the directory and every classification
 * below would write to a table nothing reads. `sender_stats`, `emails` and the
 * agent tables stay unqualified -- they are genuinely per-account.
 */
const CONTACTS = SHARED('contacts');
const CONTACT_NOTES = SHARED('contact_notes');

/** Bounded, account-local evidence for an unread review; never action authority. */
export interface UnreadReviewSenderContext {
  received90d: number;
  opened90d: number;
  markedRead90d: number;
  deleted90d: number;
  archived90d: number;
  replied90d: number;
  keptUnread90d: number;
  starred90d: number;
  important90d: number;
  /** Latest read/open followed by a delete, counted once per message. */
  readThenDeleted90d?: number;
  /** The latest read/open was at most ten seconds before the delete. */
  readThenDeletedFast90d?: number;
  /** Read/open at least three days ago; no later delete, archive or mark-unread. */
  readAndKept90d?: number;
  /** Delete with no preceding user read/open in the tracked 90-day window. */
  deletedWithoutRead90d?: number;
  recentDeleted30d?: number;
  recentReceived30d?: number;
  lastUserActionAt?: number | null;
  lastUserAction?: string | null;
  sentLifetime: number;
  lastSentAt: number | null;
  isVip: boolean;
  isBlocked: boolean;
}

/**
 * One candidate for category-label mirroring; `date` is the merge key only.
 *
 * `aiCategories` is the AI's OWN verdict and is what the mirror acts on. `tags`
 * still comes along because the caller needs it for the Spam/Trash and folder
 * checks — it must never be read back as a category list again (a Gmail
 * `\Important` label in there is not something the AI said).
 */
type PendingLabelRow = {
  id: string; uid: number; folderId: string; tags: string;
  aiCategories: string | null; manualCategories: string | null; serverCategories: string | null; gmailCategoriesPending: number; gmailImportant: number | null; manualImportant: number | null; date: number;
};

/** What the user did, themselves or by approving it: not what the background AI did on its own. */
const NOT_BY_THE_AGENT = "source != 'agent_auto'";
/** How far the date of an answer the agent sent by itself and its entry in the log are apart at most, in seconds: the time sending takes. */
const AUTO_SENT_WITHIN_SEC = 600;
/** What an answer the agent sent by itself is logged with, sure or not: for `action_value IN (…)`. */
const AUTO_SENT_VALUES = [AUTO_SENT_ACTION, AUTO_MAYBE_SENT_ACTION].map((value) => `'${value}'`).join(', ');

/**
 * `agent_decisions.user_feedback` of a reply Auto-send handed to the mail server and
 * nothing has confirmed yet ({@link AgentRepository.markReplyHandedOver}). Still there at
 * the next start, it says that the reply may have been sent.
 */
export const REPLY_HANDED_OVER_FEEDBACK = 'reply-handed-over';
/** The Activity entry of such a reply; one per decision. */
const handedOverLogId = (decisionId: string): string => `handed-over-${decisionId}`;
/** Counted in a category's total, but never reported as what the user DOES with it. */
const PASSIVE_ACTIONS: ReadonlySet<string> = new Set(['open', 'unread', 'unstar', 'unimportant']);

/** What the user did with the mail in one category: how many different emails, and how many of them each action was taken on (`of`: when fewer emails than all can tell). */
interface CategoryActions { emails: number; actions: Array<{ action: string; count: number; of?: number }> }

/** One category's emails as their number and each real action's share of them, most frequent first. */
function actionRates({ emails, actions }: CategoryActions = { emails: 0, actions: [] }): {
  total: number;
  rates: Array<{ action: string; count: number; rate: number }>;
} {
  const rates = actions
    .filter((row) => row.count > 0 && !PASSIVE_ACTIONS.has(row.action))
    .map(({ action, count, of = emails }) => ({ action, count, rate: Math.round((count / of) * 100) / 100 }));
  return { total: emails, rates };
}

/** The user's own actions a habit can be read from, besides 'read' (see categoryActionCounts). */
const HABIT_ACTIONS = ['reply', 'reply_all', 'forward', 'archive', 'delete', 'star', 'important', 'spam', 'label_add', 'move', 'snooze', 'mute'] as const;

const PENDING_LABEL_COLUMNS =
  `e.id, e.uid, e.folder_id AS folderId, e.tags, e.ai_categories AS aiCategories,
   e.manual_categories AS manualCategories, e.server_categories AS serverCategories, e.gmail_categories_pending AS gmailCategoriesPending, e.gmail_important AS gmailImportant, e.manual_important AS manualImportant, e.date`;

/**
 * The recent-window floor, as a value rather than a correlated subquery — the
 * legacy branch needs it as a plain bound on `date` so the planner can turn it
 * into a range seek. Reads only the date index, never a record.
 */
export const SQL_LABEL_RECENT_CUTOFF = `
  SELECT MIN(date) AS cutoff FROM (SELECT date FROM emails ORDER BY date DESC LIMIT ?)
`;

/**
 * Deferred applies: seeks idx_emails_label_status, which is empty once drained.
 * Never the copy in Trash or Spam (`folders`: this account's own too), here and
 * below: labelling it is what made categories reappear on deleted mail.
 */
export const labelPendingExplicitSql = (folders?: ConversationFolders): string => `
  SELECT ${PENDING_LABEL_COLUMNS}
  FROM emails e
  WHERE e.label_status = 'pending'
    AND e.agent_status = 'done'
    ${threadFolderExclusion('e', folders)}
  ORDER BY e.date DESC
  LIMIT ?
`;

/**
 * The pre-tracking backlog. Driven by idx_emails_date DESC and stopped by the
 * cutoff, so it visits the newest `recentCount` rows at most — never the whole
 * table. A cutoff of 0 means "no window" (the default-argument path).
 */
export const labelPendingLegacySql = (folders?: ConversationFolders): string => `
  SELECT ${PENDING_LABEL_COLUMNS}
  FROM emails e
  WHERE e.date >= ?
    AND e.label_status IS NULL
    AND e.agent_status = 'done'
    ${threadFolderExclusion('e', folders)}
    AND EXISTS (
      SELECT 1 FROM folders f
      WHERE f.id = e.folder_id
        AND (f.special_use = '\\Inbox' OR LOWER(f.path) = 'inbox')
    )
  ORDER BY e.date DESC
  LIMIT ?
`;

/**
 * Newest-first merge of two already-sorted branches, capped at `limit`. Pure so
 * the ordering contract is unit-testable: the drain relies on newest-first, and
 * the same email can appear in only one branch (the predicates are disjoint).
 */
export function mergeNewestFirst<T extends { date: number }>(left: T[], right: T[], limit: number): T[] {
  return [...left, ...right].sort((a, b) => b.date - a.date).slice(0, Math.max(0, limit));
}

/** Messages, and contacts, handled per step of a classification pass. */
const EVIDENCE_PAGE = 250;
const CLASSIFY_PAGE = 250;

/** What a message tells about the people in it. `counts` is 0 for spam, junk, trash and drafts. */
const evidenceColumns = (folders: ConversationFolders): string => `rowid AS rid, from_address, to_address, subject,
  (instr(tags, '|spam|') = 0 AND instr(tags, '|Spam|') = 0
    AND instr(tags, '|Trash|') = 0 AND instr(tags, '|[Gmail]/Spam|') = 0
    AND instr(tags, '|[Gmail]/Trash|') = 0 AND instr(tags, '|draft|') = 0
    AND instr(tags, '|Junk|') = 0 AND instr(tags, '|Junk Email|') = 0
    AND instr(tags, '|Deleted Items|') = 0 AND instr(tags, '|\\Deleted|') = 0
    AND instr(tags, '|Drafts|') = 0 AND instr(tags, '|[Gmail]/Drafts|') = 0
    ${ownFoldersExclusion('tags', { ...folders, sentPaths: [] })}
    AND folder_id NOT IN (SELECT id FROM folders WHERE special_use IN ('\\Drafts', '\\Junk', '\\Trash'))) AS counts`;

interface EvidenceRow {
  rid: number;
  from_address: string | null;
  to_address: string | null;
  subject: string | null;
  counts: number | null;
}

/** Messages handled per step while learning from stored mail. */
const HISTORY_PAGE = 250;
/** How many of the user's latest messages to a person tell how they write to them. */
const STYLE_MAILS = 10;
const TRASH_TAGS = ['Trash', '[Gmail]/Trash', 'Deleted Items'];
const SPAM_TAGS = ['Spam', '[Gmail]/Spam', 'Junk', 'Junk Email'];
const ARCHIVE_TAGS = ['[Gmail]/All Mail', 'Archive'];

interface StoredMail {
  rid: number;
  id: string;
  thread_id: string;
  folder_id: string | null;
  tags: string;
  from_address: string;
  to_address: string | null;
  date: number;
}

interface WrittenMail { id: string; date: number; changedAt: number }
/** Mail the user wrote, by lowercased recipient. */
export type WrittenMailByPerson = Map<string, WrittenMail[]>;

export interface WritingStyle { greeting: string | null; closing: string | null; tone: string | null }
export interface HistoryLearned { totalEmails: number; actionsCreated: number; sendersProcessed: number }

const latestWritten = (mail: readonly WrittenMail[]): WrittenMail[] => [...mail].sort((a, b) => b.date - a.date).slice(0, STYLE_MAILS);

const ownAddressSet = (userEmail: string | readonly string[]): Set<string> => new Set(
  (typeof userEmail === 'string' ? [userEmail] : userEmail).map(classificationAddress).filter((email): email is string => email !== null),
);

/** Run a stepwise pass to its end without a pause. */
function drain<T>(steps: Generator<void, T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Rows closed in one go by {@link AgentRepository.healStuckPipelineRowSteps}: about 10 ms of work. */
const HEAL_PIECE_ROWS = 500;

/** How many rows {@link AgentRepository.healStuckPipelineRows} closed, by reason. */
export interface HealedPipelineRows {
  disqualified: number;
  abandoned: number;
  extractionAbandoned: number;
}

/**
 * Repository for all email agent operations
 * Implements IAgentStorage for behavior tracking and learning
 */
export class AgentRepository extends BaseRepository implements IAgentStorage {

  // ========== What the AI did (emails.ai_actions) ==========

  /**
   * Add one AI action to each email's own record, in one transaction. Ids that
   * are no longer in this database are skipped. Returns the ids written, so the
   * caller can tell the open list which rows changed.
   */
  recordAiActions(emailIds: readonly string[], action: AiAction): string[] {
    const read = this.db.prepare('SELECT ai_actions FROM emails WHERE id = ?');
    const write = this.db.prepare('UPDATE emails SET ai_actions = ? WHERE id = ?');
    const written: string[] = [];
    this.db.transaction(() => {
      for (const id of new Set(emailIds)) {
        const row = read.get(id) as { ai_actions: string | null } | undefined;
        if (!row) continue;
        write.run(appendAiAction(row.ai_actions, action), id);
        written.push(id);
      }
    })();
    return written;
  }

  /** Take back the newest AI action of `kind` from each email (an Undo). Returns the ids changed. */
  forgetAiActions(emailIds: readonly string[], kind: AiActionKind): string[] {
    const read = this.db.prepare('SELECT ai_actions FROM emails WHERE id = ? AND ai_actions IS NOT NULL');
    const write = this.db.prepare('UPDATE emails SET ai_actions = ? WHERE id = ?');
    const changed: string[] = [];
    this.db.transaction(() => {
      for (const id of new Set(emailIds)) {
        const row = read.get(id) as { ai_actions: string } | undefined;
        if (!row) continue;
        const next = removeLatestAiAction(row.ai_actions, kind);
        if (next === row.ai_actions) continue;
        write.run(next, id);
        changed.push(id);
      }
    })();
    return changed;
  }

  /** One email's AI actions as stored, for the renderer to redraw its row. */
  getAiActionsRaw(emailId: string): string | null {
    return (this.db.prepare('SELECT ai_actions FROM emails WHERE id = ?').get(emailId) as { ai_actions: string | null } | undefined)?.ai_actions ?? null;
  }

  /**
   * How many times the AI did each kind of action, over every email that still
   * exists here, plus how many emails the AI has categorized (mail closed without a
   * verdict of the AI is not among them). Malformed records
   * are skipped by SQLite's json_valid, never thrown on.
   */
  getAiActionCounts(): { byKind: Record<AiActionKind, number>; emails: number; categorized: number } {
    const byKind = Object.fromEntries(AI_ACTION_KINDS.map(kind => [kind, 0])) as Record<AiActionKind, number>;
    const rows = this.db.prepare(`
      SELECT json_extract(item.value, '$.kind') AS kind, COUNT(*) AS count
      FROM emails, json_each(emails.ai_actions) AS item
      WHERE emails.ai_actions IS NOT NULL AND json_valid(emails.ai_actions)
      GROUP BY kind`).all() as Array<{ kind: string; count: number }>;
    for (const row of rows) if (row.kind in byKind) byKind[row.kind as AiActionKind] = row.count;
    const emails = (this.db.prepare('SELECT COUNT(*) AS n FROM emails WHERE ai_actions IS NOT NULL').get() as { n: number }).n;
    return { byKind, emails, categorized: aiVerdictCount(this.db as never) };
  }

  // ========== User Action Log ==========

  async logAction(action: UserActionLog): Promise<void> {
    this.db.prepare(`
      INSERT INTO user_action_log (id, email_id, thread_id, action_type, action_value, source, sender_address, timestamp)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      action.id,
      action.emailId,
      action.threadId || null,
      action.actionType,
      action.actionValue || null,
      action.source || 'user',
      action.senderAddress || null,
      action.timestamp,
    );

    // Update sender daily metrics incrementally
    if (action.senderAddress) {
      this.incrementSenderMetric(action.senderAddress, action.actionType, action.timestamp);
    }
  }

  async logActionBatch(actions: UserActionLog[]): Promise<void> {
    if (actions.length === 0) return;

    const txn = this.db.transaction((items: UserActionLog[]) => {
      const stmt = this.db.prepare(`
        INSERT INTO user_action_log (id, email_id, thread_id, action_type, action_value, source, sender_address, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const action of items) {
        stmt.run(
          action.id,
          action.emailId,
          action.threadId || null,
          action.actionType,
          action.actionValue || null,
          action.source || 'user',
          action.senderAddress || null,
          action.timestamp,
        );

        // Update sender daily metrics incrementally (same as logAction —
        // without this, bulk actions undercount engagement trends)
        if (action.senderAddress) {
          this.incrementSenderMetric(action.senderAddress, action.actionType, action.timestamp);
        }
      }
    });
    txn(actions);
  }

  async getActionsByEmail(emailId: string): Promise<UserActionLog[]> {
    const rows = this.db.prepare(
      'SELECT * FROM user_action_log WHERE email_id = ? ORDER BY timestamp DESC'
    ).all(emailId) as any[];
    return rows.map(row => this.rowToActionLog(row));
  }

  async getActionsByType(actionType: UserActionType, limit = 100, offset = 0): Promise<UserActionLog[]> {
    const rows = this.db.prepare(
      'SELECT * FROM user_action_log WHERE action_type = ? ORDER BY timestamp DESC LIMIT ? OFFSET ?'
    ).all(actionType, limit, offset) as any[];
    return rows.map(row => this.rowToActionLog(row));
  }

  async getActionsBySender(senderAddress: string, limit = 100): Promise<UserActionLog[]> {
    const rows = this.db.prepare(
      'SELECT * FROM user_action_log WHERE sender_address = ? ORDER BY timestamp DESC LIMIT ?'
    ).all(this.normalizeEmailKey(senderAddress), limit) as any[];
    return rows.map(row => this.rowToActionLog(row));
  }

  async getRecentActions(limit = 100, since?: number): Promise<UserActionLog[]> {
    if (since) {
      const rows = this.db.prepare(
        'SELECT * FROM user_action_log WHERE timestamp >= ? ORDER BY timestamp DESC LIMIT ?'
      ).all(since, limit) as any[];
      return rows.map(row => this.rowToActionLog(row));
    }
    const rows = this.db.prepare(
      'SELECT * FROM user_action_log ORDER BY timestamp DESC LIMIT ?'
    ).all(limit) as any[];
    return rows.map(row => this.rowToActionLog(row));
  }

  async getActionStats(since?: number, own: ReadonlySet<string> = new Set()): Promise<ActionStats> {
    const timeFilter = since ? 'WHERE timestamp >= ?' : '';
    const params = since ? [since] : [];

    // Total actions
    const totalRow = this.db.prepare(
      `SELECT COUNT(*) as count FROM user_action_log ${timeFilter}`
    ).get(...params) as { count: number };

    // Action counts by type
    const countRows = this.db.prepare(
      `SELECT action_type, COUNT(*) as count FROM user_action_log ${timeFilter} GROUP BY action_type`
    ).all(...params) as { action_type: string; count: number }[];

    const actionCounts: Record<string, number> = {};
    for (const row of countRows) {
      actionCounts[row.action_type] = row.count;
    }

    // Top senders
    const senderRows = this.db.prepare(
      `SELECT sender_address as email, COUNT(*) as action_count
       FROM user_action_log
       ${timeFilter ? timeFilter + ' AND' : 'WHERE'} sender_address IS NOT NULL AND ${NOT_BY_THE_AGENT}
         AND LOWER(sender_address) NOT IN (${[...own].map(() => '?').join(', ')})
       GROUP BY sender_address ORDER BY action_count DESC LIMIT 20`
    ).all(...params, ...[...own].map((address) => address.toLowerCase())) as { email: string; action_count: number }[];

    // Most active hour
    const hourRow = this.db.prepare(
      `SELECT CAST(strftime('%H', timestamp, 'unixepoch', 'localtime') AS INTEGER) as hour, COUNT(*) as count
       FROM user_action_log ${timeFilter ? timeFilter + ' AND' : 'WHERE'} ${NOT_BY_THE_AGENT}
       GROUP BY hour ORDER BY count DESC LIMIT 1`
    ).get(...params) as { hour: number; count: number } | undefined;

    // Avg actions per day
    const dayRange = this.db.prepare(
      `SELECT MIN(timestamp) as min_ts, MAX(timestamp) as max_ts FROM user_action_log ${timeFilter}`
    ).get(...params) as { min_ts: number | null; max_ts: number | null };

    let avgActionsPerDay = 0;
    if (dayRange.min_ts && dayRange.max_ts) {
      const days = Math.max(1, (dayRange.max_ts - dayRange.min_ts) / 86400);
      avgActionsPerDay = Math.round(totalRow.count / days * 10) / 10;
    }

    return {
      totalActions: totalRow.count,
      actionCounts: actionCounts as Record<UserActionType, number>,
      topSenders: senderRows.map(r => ({ email: r.email, actionCount: r.action_count })),
      avgActionsPerDay,
      mostActiveHour: hourRow?.hour ?? 9,
    };
  }

  // ========== Agent Decisions ==========

  async saveDecision(decision: AgentDecision): Promise<void> {
    this.db.prepare(`
      INSERT INTO agent_decisions (
        id, email_id, thread_id, sender_address,
        proposed_action, proposed_value, confidence, reasoning,
        status, actual_action, user_feedback,
        proposed_at, resolved_at,
        draft_body, draft_subject, draft_reasoning
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      decision.id,
      decision.emailId,
      decision.threadId || null,
      decision.senderAddress || null,
      decision.proposedAction,
      decision.proposedValue || null,
      decision.confidence,
      decision.reasoning || null,
      decision.status,
      decision.actualAction || null,
      decision.userFeedback || null,
      decision.proposedAt,
      decision.resolvedAt || null,
      (decision as any).draftBody || null,
      (decision as any).draftSubject || null,
      (decision as any).draftReasoning || null,
    );
  }

  /** Save auto-drafted reply body to an existing decision */
  updateDecisionDraft(decisionId: string, draft: { body: string; subject?: string; reasoning?: string }): void {
    this.db.prepare(`
      UPDATE agent_decisions SET draft_body = ?, draft_subject = ?, draft_reasoning = ? WHERE id = ?
    `).run(draft.body, draft.subject || null, draft.reasoning || null, decisionId);
  }

  /**
   * Record the Message-ID of the draft the auto-drafter saved for a decision,
   * in lookup form ({@link messageIdKey}), so the live-draft gate can tell the
   * agent's own draft from one the user is writing. Without it, one auto-draft
   * would block every later auto-draft in the thread. Returns false when
   * there is nothing to record (no Message-ID) or no such decision.
   */
  recordDecisionDraftMessageId(decisionId: string, messageId: string | null | undefined): boolean {
    const key = messageIdKey(messageId);
    if (!key) return false;
    return this.db
      .prepare('UPDATE agent_decisions SET draft_message_id = ? WHERE id = ?')
      .run(key, decisionId).changes > 0;
  }

  /**
   * Forget a draft Message-ID recorded ahead of a save that then failed (the
   * auto-drafter records the id BEFORE saving, so the draft is known to be the
   * agent's from the moment its local row exists). Only clears that exact key:
   * a different id recorded since is left alone. True when a key was cleared.
   */
  clearDecisionDraftMessageId(decisionId: string, messageId: string | null | undefined): boolean {
    const key = messageIdKey(messageId);
    if (!key) return false;
    return this.db
      .prepare('UPDATE agent_decisions SET draft_message_id = NULL WHERE id = ? AND draft_message_id = ?')
      .run(decisionId, key).changes > 0;
  }

  /**
   * The Message-ID keys of every draft the agent saved in this thread. A
   * decision belongs to the thread through its own `thread_id` OR through the
   * email it answered (a repair that re-threads the email does not rewrite the
   * decision row).
   */
  agentDraftKeysForThread(threadId: string): string[] {
    const rows = this.db.prepare(`
      SELECT DISTINCT d.draft_message_id AS k
        FROM agent_decisions d
       WHERE d.draft_message_id IS NOT NULL
         AND (d.thread_id = ? OR d.email_id IN (SELECT id FROM emails WHERE thread_id = ?))
    `).all(threadId, threadId) as Array<{ k: string }>;
    return rows.map((row) => row.k);
  }

  /**
   * Auto-send is about to hand this reply to the mail server. Written down BEFORE it
   * does, whole or not at all, and in the caller's own tick: whatever happens to the app
   * from here, the reply is not among those that wait any more, so it is never offered as
   * a draft or sent a second time, and Activity says that it may have been sent.
   * {@link settleHandedOverReply} takes that back once it is known. `messageId` is the
   * one the reply goes out with.
   *
   * False when the decision no longer waits (settled meanwhile): do not send it.
   */
  markReplyHandedOver(decisionId: string, messageId: string): boolean {
    return this.db.transaction(() => {
      const marked = this.db.prepare(`
        UPDATE agent_decisions
           SET status = 'auto', actual_action = proposed_action, user_feedback = ?, draft_message_id = ?, resolved_at = ?
         WHERE id = ? AND status = 'pending'
      `).run(REPLY_HANDED_OVER_FEEDBACK, messageIdKey(messageId), this.now(), decisionId).changes > 0;
      if (!marked) return false;
      this.db.prepare(`
        INSERT OR REPLACE INTO user_action_log (id, email_id, thread_id, action_type, action_value, source, sender_address, timestamp)
        SELECT ?, d.email_id, COALESCE(e.thread_id, d.thread_id), d.proposed_action, ?, 'agent_auto', LOWER(COALESCE(e.from_address, d.sender_address)), ?
          FROM agent_decisions d LEFT JOIN emails e ON e.id = d.email_id WHERE d.id = ?
      `).run(handedOverLogId(decisionId), AUTO_MAYBE_SENT_ACTION, this.now(), decisionId);
      return true;
    })();
  }

  /**
   * What became of a reply marked by {@link markReplyHandedOver} is known. Sent: the caller
   * records that as it always did. Not sent: it waits again, exactly as before.
   */
  settleHandedOverReply(decisionId: string, sent: boolean): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM user_action_log WHERE id = ?').run(handedOverLogId(decisionId));
      if (sent) return;
      this.db.prepare(`
        UPDATE agent_decisions
           SET status = 'pending', actual_action = NULL, user_feedback = NULL, draft_message_id = NULL, resolved_at = NULL
         WHERE id = ? AND user_feedback = ?
      `).run(decisionId, REPLY_HANDED_OVER_FEEDBACK);
    })();
  }

  /**
   * When Auto-send last answered in this conversation (unix seconds), or may have; null when
   * it never did, or the user has answered in it from this app since.
   */
  lastAutomaticAnswerAt(threadId: string): number | null {
    const { automatic, own } = this.db.prepare(`
      SELECT MAX(CASE WHEN source = 'agent_auto' AND action_value IN (${AUTO_SENT_VALUES}) THEN timestamp END) AS automatic,
             MAX(CASE WHEN source = 'user' AND action_type IN ('reply', 'reply_all') THEN timestamp END) AS own
        FROM user_action_log
       WHERE thread_id = @threadId OR email_id IN (SELECT id FROM emails WHERE thread_id = @threadId)
    `).get({ threadId }) as { automatic: number | null; own: number | null };
    return automatic !== null && (own ?? 0) > automatic ? null : automatic;
  }

  async updateDecisionStatus(
    id: string,
    status: AgentDecisionStatus,
    actualAction?: UserActionType | null,
    userFeedback?: string | null,
  ): Promise<void> {
    this.db.prepare(`
      UPDATE agent_decisions
      SET status = ?, actual_action = COALESCE(?, actual_action), user_feedback = COALESCE(?, user_feedback), resolved_at = ?
      WHERE id = ?
    `).run(status, actualAction ?? null, userFeedback ?? null, this.now(), id);
  }

  async getPendingDecisions(): Promise<AgentDecision[]> {
    const rows = this.db.prepare(
      "SELECT * FROM agent_decisions WHERE status = 'pending' ORDER BY proposed_at DESC"
    ).all() as any[];
    return rows.map(row => this.rowToDecision(row));
  }

  async getDecisionHistory(limit = 100, offset = 0): Promise<AgentDecision[]> {
    const rows = this.db.prepare(
      'SELECT * FROM agent_decisions ORDER BY proposed_at DESC LIMIT ? OFFSET ?'
    ).all(limit, offset) as any[];
    return rows.map(row => this.rowToDecision(row));
  }

  /**
   * The replies the agent wrote that still wait in Drafts, newest first, and how many there
   * are. The draft is looked up by the Message-ID recorded with the decision: one that was
   * sent, deleted or rewritten since is not waiting any more.
   */
  getWaitingDrafts(limit: number): { total: number; drafts: AgentDecision[] } {
    const folders = conversationFoldersIn(this.db);
    // The answered email's own conversation first: a repair re-threads it, not the decision.
    const rows = this.db.prepare(`
      SELECT d.*, e.message_id AS copyMessageId, e.tags AS copyTags
        FROM agent_decisions d
        LEFT JOIN emails a ON a.id = d.email_id
        JOIN emails e ON e.thread_id = COALESCE(a.thread_id, d.thread_id)
       WHERE d.status = 'auto' AND d.draft_message_id IS NOT NULL
         AND instr(LOWER(e.message_id), d.draft_message_id) > 0
       ORDER BY COALESCE(d.resolved_at, d.proposed_at) DESC
    `).all() as Array<{ id: string; draft_message_id: string; copyMessageId: string; copyTags: string }>;
    const waiting = new Map<string, AgentDecision>();
    for (const row of rows) {
      if (messageIdKey(row.copyMessageId) === row.draft_message_id && isLiveDraft(row.copyTags, folders)) waiting.set(row.id, this.rowToDecision(row));
    }
    return { total: waiting.size, drafts: [...waiting.values()].slice(0, limit) };
  }

  /**
   * How often the user agreed with the agent. Only what the user decided counts: neither a
   * draft nobody has looked at ('auto'), nor a proposal the app closed itself, which carries
   * one of `notTheUser` as its feedback.
   */
  async getDecisionAccuracy(since?: number, notTheUser: readonly string[] = []): Promise<{ total: number; approved: number; rejected: number; accuracy: number }> {
    const timeFilter = since ? 'AND proposed_at >= ?' : '';
    const params = [...notTheUser, ...(since ? [since] : [])];

    const row = this.db.prepare(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) as approved,
        SUM(CASE WHEN status = 'rejected' OR status = 'overridden' THEN 1 ELSE 0 END) as rejected
      FROM agent_decisions
      WHERE status IN ('approved', 'rejected', 'overridden')
        AND COALESCE(user_feedback, '') NOT IN (${notTheUser.map(() => '?').join(', ')}) ${timeFilter}
    `).get(...params) as { total: number; approved: number; rejected: number };

    return {
      total: row.total || 0,
      approved: row.approved || 0,
      rejected: row.rejected || 0,
      accuracy: row.total > 0 ? (row.approved / row.total) : 0,
    };
  }

  // ========== Sender Daily Metrics ==========

  async upsertSenderDailyMetrics(metrics: SenderDailyMetrics): Promise<void> {
    this.db.prepare(`
      INSERT INTO sender_daily_metrics (id, sender_email, date, received_count, read_count, replied_count, deleted_count, archived_count, avg_response_time_sec)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(sender_email, date) DO UPDATE SET
        received_count = excluded.received_count,
        read_count = excluded.read_count,
        replied_count = excluded.replied_count,
        deleted_count = excluded.deleted_count,
        archived_count = excluded.archived_count,
        avg_response_time_sec = excluded.avg_response_time_sec
    `).run(
      metrics.id,
      this.normalizeEmailKey(metrics.senderEmail),
      metrics.date,
      metrics.receivedCount,
      metrics.readCount,
      metrics.repliedCount,
      metrics.deletedCount,
      metrics.archivedCount,
      metrics.avgResponseTimeSec ?? null,
    );
  }

  async getSenderMetrics(senderEmail: string, days = 30): Promise<SenderDailyMetrics[]> {
    const since = this.now() - (days * 86400);
    const rows = this.db.prepare(
      'SELECT * FROM sender_daily_metrics WHERE sender_email = ? AND date >= ? ORDER BY date DESC'
    ).all(this.normalizeEmailKey(senderEmail), since) as any[];
    return rows.map(row => this.rowToSenderMetrics(row));
  }

  async getTopSendersByAction(actionType: UserActionType, limit = 20, since?: number): Promise<{ email: string; count: number }[]> {
    const timeFilter = since ? 'AND timestamp >= ?' : '';
    const params: any[] = [actionType];
    if (since) params.push(since);
    params.push(limit);

    return this.db.prepare(`
      SELECT sender_address as email, COUNT(*) as count
      FROM user_action_log
      WHERE action_type = ? AND sender_address IS NOT NULL ${timeFilter}
      GROUP BY sender_address
      ORDER BY count DESC
      LIMIT ?
    `).all(...params) as { email: string; count: number }[];
  }

  // ========== Pipeline Event Persistence ==========

  async logPipelineEvent(event: PipelineEventLog): Promise<void> {
    this.db.prepare(`
      INSERT INTO pipeline_event_log (id, event_type, email_id, thread_id, data, timestamp)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      event.id,
      event.eventType,
      event.emailId || null,
      event.threadId || null,
      event.data || null,
      event.timestamp,
    );
  }

  async logPipelineEventBatch(events: PipelineEventLog[]): Promise<void> {
    if (events.length === 0) return;

    const txn = this.db.transaction((items: PipelineEventLog[]) => {
      const stmt = this.db.prepare(`
        INSERT INTO pipeline_event_log (id, event_type, email_id, thread_id, data, timestamp)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const event of items) {
        stmt.run(event.id, event.eventType, event.emailId || null, event.threadId || null, event.data || null, event.timestamp);
      }
    });
    txn(events);
  }

  async getPipelineEvents(eventType?: string, limit = 100, since?: number): Promise<PipelineEventLog[]> {
    let sql = 'SELECT * FROM pipeline_event_log WHERE 1=1';
    const params: any[] = [];

    if (eventType) {
      sql += ' AND event_type = ?';
      params.push(eventType);
    }
    if (since) {
      sql += ' AND timestamp >= ?';
      params.push(since);
    }

    sql += ' ORDER BY timestamp DESC LIMIT ?';
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params) as any[];
    return rows.map(row => this.rowToPipelineEvent(row));
  }

  async cleanupOldEvents(olderThan: number): Promise<number> {
    const result = this.db.prepare(
      'DELETE FROM pipeline_event_log WHERE timestamp < ?'
    ).run(olderThan);
    return result.changes;
  }

  // ========== Behavior Analysis Queries ==========

  /**
   * Get user's response pattern for a specific sender
   */
  getSenderResponsePattern(senderEmail: string): {
    totalReceived: number;
    readRate: number;
    replyRate: number;
    deleteRate: number;
    archiveRate: number;
    avgResponseTimeSec: number | null;
  } {
    const received = this.db.prepare(
      "SELECT COUNT(*) as count FROM user_action_log WHERE sender_address = ? AND action_type = 'read'"
    ).get(this.normalizeEmailKey(senderEmail)) as { count: number };

    const actions = this.db.prepare(`
      SELECT action_type, COUNT(*) as count
      FROM user_action_log
      WHERE sender_address = ?
      GROUP BY action_type
    `).all(this.normalizeEmailKey(senderEmail)) as { action_type: string; count: number }[];

    const actionMap: Record<string, number> = {};
    for (const a of actions) {
      actionMap[a.action_type] = a.count;
    }

    // Calculate avg response time (time between email received and first user action)
    const avgTime = this.db.prepare(`
      SELECT AVG(a.timestamp - e.date) as avg_time
      FROM user_action_log a
      JOIN emails e ON a.email_id = e.id
      WHERE a.sender_address = ?
        AND a.action_type IN ('read', 'reply', 'reply_all')
        AND a.timestamp > e.date
        AND (a.timestamp - e.date) < 604800
    `).get(this.normalizeEmailKey(senderEmail)) as { avg_time: number | null };

    const totalReceived = actionMap['read'] || received.count || 1;
    return {
      totalReceived,
      readRate: Math.min(1, (actionMap['read'] || 0) / Math.max(1, totalReceived)),
      replyRate: Math.min(1, ((actionMap['reply'] || 0) + (actionMap['reply_all'] || 0)) / Math.max(1, totalReceived)),
      deleteRate: Math.min(1, (actionMap['delete'] || 0) / Math.max(1, totalReceived)),
      archiveRate: Math.min(1, (actionMap['archive'] || 0) / Math.max(1, totalReceived)),
      avgResponseTimeSec: avgTime.avg_time ? Math.round(avgTime.avg_time) : null,
    };
  }

  /**
   * Get user's peak activity hours (top 5)
   */
  getPeakActivityHours(): number[] {
    const rows = this.db.prepare(`
      SELECT CAST(strftime('%H', timestamp, 'unixepoch', 'localtime') AS INTEGER) as hour,
             COUNT(*) as count
      FROM user_action_log
      WHERE ${NOT_BY_THE_AGENT}
      GROUP BY hour
      ORDER BY count DESC
      LIMIT 5
    `).all() as { hour: number; count: number }[];
    return rows.map(r => r.hour);
  }

  /**
   * Get sender tiers based on interaction patterns
   */
  getSenderTiers(): { vip: string[]; noise: string[]; regular: string[] } {
    // VIP: High reply rate, fast response
    const vip = this.db.prepare(`
      SELECT sender_address
      FROM user_action_log
      WHERE sender_address IS NOT NULL AND action_type IN ('reply', 'reply_all') AND ${NOT_BY_THE_AGENT}
      GROUP BY sender_address
      HAVING COUNT(*) >= 3
      ORDER BY COUNT(*) DESC
      LIMIT 50
    `).all() as { sender_address: string }[];

    // Noise: High delete/archive rate, never replied
    const noise = this.db.prepare(`
      SELECT sender_address
      FROM user_action_log
      WHERE sender_address IS NOT NULL AND action_type IN ('delete', 'archive', 'spam') AND ${NOT_BY_THE_AGENT}
      GROUP BY sender_address
      HAVING COUNT(*) >= 5
        AND sender_address NOT IN (
          SELECT sender_address FROM user_action_log
          WHERE action_type IN ('reply', 'reply_all') AND sender_address IS NOT NULL
        )
      ORDER BY COUNT(*) DESC
      LIMIT 100
    `).all() as { sender_address: string }[];

    return {
      vip: vip.map(r => r.sender_address),
      noise: noise.map(r => r.sender_address),
      regular: [], // Everything else
    };
  }

  /**
   * Predict likely action for an email based on sender history
   */
  predictAction(senderAddress: string): { action: UserActionType; confidence: number } | null {
    const pattern = this.getSenderResponsePattern(senderAddress);
    if (pattern.totalReceived < 3) return null; // Not enough data

    // Find dominant action
    const rates: { action: UserActionType; rate: number }[] = [
      { action: 'reply', rate: pattern.replyRate },
      { action: 'archive', rate: pattern.archiveRate },
      { action: 'delete', rate: pattern.deleteRate },
      { action: 'read', rate: pattern.readRate * 0.5 }, // Lower weight for just reading
    ];

    rates.sort((a, b) => b.rate - a.rate);
    const top = rates[0];

    if (top.rate < 0.3) return null; // No strong pattern

    // Confidence scales with data volume and pattern strength
    const volumeFactor = Math.min(1, pattern.totalReceived / 20);
    const confidence = top.rate * volumeFactor;

    return { action: top.action, confidence: Math.round(confidence * 100) / 100 };
  }

  // ========== Pipeline Status Tracking ==========

  /**
   * Get emails pending Pipeline 1 (conversation extraction).
   */
  getEmailsPendingExtraction(limit: number = 20, recentWindow = 0): Array<{ id: string; threadId: string; date: number }> {
    // `recentWindow` (>0) bounds eligibility to the N most-recent emails by
    // date, so auto-processing never reaches deep into historical backlog —
    // see getEmailsPendingAgent for the rationale. It is passed INTO the clause
    // rather than appended after it so the cheap date bound is evaluated before
    // the expensive body test; see agent-eligibility.ts.
    const params = recentWindow > 0 ? [recentWindow, limit] : [limit];
    return this.db.prepare(`
      SELECT id, thread_id as threadId, date FROM emails
      WHERE ${extractionEligibleClause('', { recentWindow: recentWindow > 0, bodyLengthsReady: this.bodyLengthsReady() })}
      ORDER BY date DESC LIMIT ?
    `).all(...params) as any[];
  }

  /**
   * How many emails phase 1 can actually pick up right now — the extraction
   * twin of {@link countAgentEligible}, built from the same clause the phase-1
   * selector uses. The poll used to count a bare `extraction_status='pending'`
   * here, which included every body-less row phase 1 skips, so the extraction
   * backlog shown to the user could never reach zero.
   */
  countExtractionEligible(recentWindow = 0): number {
    const params = recentWindow > 0 ? [recentWindow] : [];
    const row = this.db.prepare(`
      SELECT COUNT(*) AS n FROM emails
      WHERE ${extractionEligibleClause('', { recentWindow: recentWindow > 0, bodyLengthsReady: this.bodyLengthsReady() })}
    `).get(...params) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /**
   * Mark email extraction done.
   */
  markExtractionDone(emailId: string): void {
    this.db.prepare(
      "UPDATE emails SET extraction_status = 'done', extraction_at = ? WHERE id = ?"
    ).run(Math.floor(Date.now() / 1000), emailId);
  }

  /**
   * Get emails pending Pipeline 2 (agent intelligence).
   * Only returns emails where extraction is already done.
   */
  getEmailsPendingAgent(limit: number = 10, recentWindow = 0): Array<{ id: string; threadId: string; fromAddress: string; date: number }> {
    // Only process emails that the user has NOT yet read. Read emails have
    // already been triaged by the user and don't need AI attention — this is
    // a per-email gate, not per-thread, so on first sync we never waste tokens
    // on backlog mail that arrived into the mailbox already marked \Seen.
    // If the user later marks an email unread, it becomes eligible again.
    //
    // `recentWindow` (>0) additionally caps auto-categorization to the N
    // most-recent emails by date. New mail is always within that window (so it
    // always gets categorized in real time), but a large historical backlog is
    // left for the manual, user-triggered bulk run — we never spend LLM calls
    // on more than the recent N in the background. Matches the manual bulk cap
    // (maxAIProcessingEmails, default 500).
    // The eligibility predicate itself lives in agent-eligibility.ts so this
    // selector, the poll's backlog counter and the dashboard tile can never
    // drift apart again — see that file's header for what the drift cost.
    const params = recentWindow > 0 ? [recentWindow, limit] : [limit];
    return this.db.prepare(`
      SELECT e.id, e.thread_id as threadId, e.from_address as fromAddress, e.date FROM emails e
      WHERE ${agentEligibleClause('e', { recentWindow: recentWindow > 0, bodyLengthsReady: this.bodyLengthsReady(), folders: conversationFoldersIn(this.db) })}
      ORDER BY e.date DESC LIMIT ?
    `).all(...params) as any[];
  }

  /**
   * How many emails the agent can actually pick up right now.
   *
   * This is THE number the progress UI must show. It is built from the same
   * clause as {@link getEmailsPendingAgent}, so "N pending" always means "N
   * rows the worker will process" — never a phantom the worker cannot see.
   */
  countAgentEligible(recentWindow = 0): number {
    const params = recentWindow > 0 ? [recentWindow] : [];
    const row = this.db.prepare(`
      SELECT COUNT(*) AS n FROM emails
      WHERE ${agentEligibleClause('', { recentWindow: recentWindow > 0, bodyLengthsReady: this.bodyLengthsReady(), folders: conversationFoldersIn(this.db) })}
    `).get(...params) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /**
   * Rows stuck in pipeline limbo: counted 'pending' by a phase but unselectable
   * by it, so nothing ever advances them. Covers BOTH phases — a row wedged in
   * extraction never reaches categorization, so leaving phase 1 out would just
   * move the stall one step earlier. Diagnostic only; {@link healStuckPipelineRows}
   * is what clears them. Returns the reason per row so the log can name it.
   */
  getStuckPipelineRows(limit = 20, recentWindow = 0): Array<{
    id: string;
    date: number;
    reason: 'disqualified' | 'no-body' | 'extraction-no-body';
  }> {
    // The window goes FIRST, not appended: both stuck clauses end in a body
    // test, and a term after them is a term evaluated after the expensive read.
    // It stays outside the OR so it still costs exactly one bound parameter.
    const windowClause = recentWindow > 0 ? `${recentWindowClause()} AND ` : '';
    const params = recentWindow > 0 ? [recentWindow, limit] : [limit];
    const opts = { bodyLengthsReady: this.bodyLengthsReady(), folders: conversationFoldersIn(this.db) };
    return this.db.prepare(`
      SELECT id, date,
        CASE
          WHEN ${agentStuckClause('', opts)} AND (${excludedByTagsClause('', opts.folders)}) THEN 'disqualified'
          WHEN ${agentStuckClause('', opts)} THEN 'no-body'
          ELSE 'extraction-no-body'
        END AS reason
      FROM emails
      WHERE ${windowClause}((${agentStuckClause('', opts)}) OR (${extractionStuckClause('', opts)}))
      ORDER BY date DESC LIMIT ?
    `).all(...params) as any[];
  }

  /**
   * Self-heal the limbo, for both phases. Runs on the pipeline's maintenance
   * tick. This is the mechanism that makes the progress bar able to reach 100%
   * rather than parking on rows no phase will ever touch.
   *
   * `disqualified` rows (read/spam/junk/trash) are finalized at once — they
   * were never going to be categorized, and leaving them 'pending' is what
   * inflated the backlog forever.
   *
   * `abandoned` / `extractionAbandoned` rows are body-less ones older than
   * `maxAgeSeconds`, in phase 2 and phase 1 respectively. A recent body-less
   * mail is left alone on purpose: its body is probably still downloading, and
   * the phase will pick it up the moment it lands. Only once it is old enough
   * that the body is never coming do we finalize it.
   *
   * Extraction is finalized rather than skipped so the row can flow on to the
   * phase-2 gate, where the normal rules (and, if it is still body-less, the
   * phase-2 give-up) apply — a row is never left half-advanced.
   *
   * Every path is idempotent: a finalized row no longer matches, so re-running
   * on each tick is a no-op.
   */
  healStuckPipelineRows(maxAgeSeconds: number, nowSeconds?: number): HealedPipelineRows {
    const steps = this.healStuckPipelineRowSteps(maxAgeSeconds, nowSeconds);
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
    }
  }

  /**
   * {@link healStuckPipelineRows} in pieces, for a caller that lets other work run between
   * them (`runSteps`): on the first sync of a large mailbox it closes tens of thousands of
   * rows, and in one statement that held the main process for half a second.
   */
  * healStuckPipelineRowSteps(maxAgeSeconds: number, nowSeconds: number = Math.floor(Date.now() / 1000)): Generator<void, HealedPipelineRows> {
    const cutoff = nowSeconds - maxAgeSeconds;
    // `ai_processed_at` is stamped alongside `agent_status` for the same reason
    // as {@link markAgentGaveUp}: the dashboard's percentage counts rows with a
    // NULL `ai_processed_at` as outstanding work. Healing `agent_status` alone
    // would silence the poll's backlog count while leaving the user's progress
    // bar stuck at the same 98% — fixing the log and not the symptom.
    const agentDone = "agent_status = 'done', agent_at = @now, ai_processed_at = COALESCE(ai_processed_at, @now)";

    const bodyLengthsReady = this.bodyLengthsReady();
    const disqualified = yield* this.updateInPieces(agentDone,
      `agent_status = 'pending' AND (${excludedByTagsClause('', conversationFoldersIn(this.db))})`, { now: nowSeconds });
    const abandoned = yield* this.updateInPieces(agentDone,
      `agent_status = 'pending' AND ${missingBodyClause('', bodyLengthsReady)} AND date < @cutoff`, { now: nowSeconds, cutoff });
    const extractionAbandoned = yield* this.updateInPieces("extraction_status = 'done', extraction_at = @now",
      `${extractionStuckClause('', { bodyLengthsReady })} AND date < @cutoff`, { now: nowSeconds, cutoff });

    return { disqualified, abandoned, extractionAbandoned };
  }

  /**
   * One UPDATE of `emails`, a bounded number of rows at a time, answering how many changed.
   * The rows are found once, from an index; each piece asks for the condition again, since a
   * text can arrive or the user can move the mail between two pieces.
   */
  private* updateInPieces(assignments: string, where: string, params: Record<string, number>): Generator<void, number> {
    const rows = this.db.prepare(`SELECT rowid FROM emails WHERE ${where}`).pluck().all(params) as number[];
    // NOT INDEXED: by row number, or every piece walks the whole index of waiting rows again.
    const update = this.db.prepare(`UPDATE emails NOT INDEXED SET ${assignments} WHERE rowid IN (SELECT value FROM json_each(@rows)) AND ${where}`);
    let changed = 0;
    for (let i = 0; i < rows.length; i += HEAL_PIECE_ROWS) {
      if (i > 0) yield;
      changed += update.run({ ...params, rows: JSON.stringify(rows.slice(i, i + HEAL_PIECE_ROWS)) }).changes;
    }
    return changed;
  }

  /**
   * Re-queue the recent Inbox window back to agent_status='pending' so the
   * auto-pipeline categorizes existing mail. Needed because mail "processed"
   * while AI Assist was OFF is marked 'done' with no categories, and the poll
   * only ever revisits 'pending' — so without this, enabling AI would never
   * touch existing mail. Bounded to the newest `limit` unread, non-spam/trash
   * Inbox emails with a real body (mirrors the getEmailsPendingAgent gate).
   * Returns how many rows were re-queued.
   */
  requeueRecentInboxForAgent(limit: number = 500): number {
    // Built from the shared clauses, so a re-queued row is guaranteed to be
    // one getEmailsPendingAgent can then select. The old hand-written copy here
    // omitted `|Junk|` (the non-Gmail spelling of spam), so re-enabling AI put
    // junk mail back to 'pending' that the worker's list then refused — counted
    // forever, categorized never. That is the drift this now cannot express.
    //
    // The failure counters are cleared too: a row that gave up under a broken
    // provider must get a genuine fresh set of attempts once AI is working
    // again, not resume at its old strike count and give up immediately.
    const res = this.db.prepare(`
      UPDATE emails
      SET agent_status = 'pending', ai_parse_failure_count = 0, ai_agent_failure_count = 0,
          ai_processed_at = CASE WHEN ${AI_VERDICT_CLAUSE} THEN ai_processed_at END
      WHERE id IN (
        SELECT id FROM emails
        WHERE agent_status = 'done'
          AND instr(tags, '|INBOX|') > 0
          AND ${notExcludedByTagsClause('', conversationFoldersIn(this.db))}
          AND ${hasBodyClause('', this.bodyLengthsReady())}
        ORDER BY date DESC
        LIMIT ?
      )
    `).run(limit);
    return res.changes;
  }

  /**
   * Queue again the Inbox mail the pipeline closed because the provider call failed or no
   * provider was set up, now that one works. Only the newest `recent` emails, the window the pipeline
   * sorts; never mail that has a verdict, nor mail closed because AI was off or a filter
   * skips it (neither counts a failure). It is open again in both ways, so "Process More"
   * finds it too. Returns how many were queued.
   */
  requeueGivenUpForAgent(recent: number): number {
    return this.db.prepare(`
      UPDATE emails SET agent_status = 'pending', ai_agent_failure_count = 0, ai_processed_at = NULL
      WHERE id IN (SELECT id FROM emails ORDER BY date DESC LIMIT ?)
        AND agent_status = 'done' AND ai_agent_failure_count > 0 AND ai_categories IS NULL
        AND instr(tags, '|INBOX|') > 0 AND ${notExcludedByTagsClause('', conversationFoldersIn(this.db))} AND ${hasBodyClause('', this.bodyLengthsReady())}
    `).run(recent).changes;
  }

  /**
   * Inbox mail that was closed without the AI ever being asked: AI Assist was off, or a
   * filter keeps the mail from the AI (that is for the caller to leave out). Unread mail
   * among the newest `recent` only, the window the pipeline sorts, and never mail whose
   * category is settled or whose tries are used up.
   */
  listClosedUnasked(recent: number): string[] {
    const rows = this.db.prepare(`
      SELECT id FROM emails
      WHERE ${recentWindowClause()}
        AND agent_status = 'done' AND ai_processed_at IS NOT NULL AND NOT ${AI_VERDICT_CLAUSE}
        AND COALESCE(ai_agent_failure_count, 0) = 0 AND COALESCE(ai_parse_failure_count, 0) = 0
        AND ${automaticCategoryClause()}
        AND instr(tags, '|INBOX|') > 0 AND ${notExcludedByTagsClause('', conversationFoldersIn(this.db))} AND ${hasBodyClause('', this.bodyLengthsReady())}
    `).all(recent) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  /** Open such mail again, for the pipeline and for "Process More". Returns how many were. */
  queueClosedUnasked(ids: readonly string[]): number {
    const open = this.db.prepare(`UPDATE emails SET agent_status = 'pending', ai_processed_at = NULL WHERE id = ? AND agent_status = 'done' AND NOT ${AI_VERDICT_CLAUSE}`);
    return this.db.transaction(() => ids.reduce((queued, id) => queued + open.run(id).changes, 0)).immediate();
  }

  /**
   * Mark email agent processing done with results.
   */
  markAgentDone(emailId: string, result: {
    priorityScore?: number;
    priorityTier?: string;
    priorityReasoning?: string;
    recommendedAction?: string;
  }): void {
    this.db.prepare(`
      UPDATE emails SET
        agent_status = 'done',
        agent_at = ?,
        priority_score = COALESCE(?, priority_score),
        priority_tier = COALESCE(?, priority_tier),
        priority_reasoning = COALESCE(?, priority_reasoning),
        recommended_action = COALESCE(?, recommended_action)
      WHERE id = ?
    `).run(
      Math.floor(Date.now() / 1000),
      result.priorityScore ?? null,
      result.priorityTier ?? null,
      result.priorityReasoning ?? null,
      result.recommendedAction ?? null,
      emailId,
    );
  }

  /**
   * Finalize an email the pipeline has GIVEN UP on: keep the local behaviour
   * score, record no categories, and stamp `ai_processed_at` so every "is this
   * finished?" reader agrees.
   *
   * That stamp is the fix for the progress bar parking just short of 100%. The
   * dashboard's percentage is `categorized / (categorized + unprocessed)`, and
   * `unprocessed` means `ai_processed_at IS NULL` — a different column from the
   * `agent_status` the background pipeline finalizes on. So a row we had
   * deliberately stopped retrying sat in the denominator forever while never
   * being able to reach the numerator: 98%, no error, nothing still running.
   * The bulk categorization path already stamped it on give-up; the background
   * pipeline did not, and that asymmetry is the bug.
   *
   * COALESCE rather than an overwrite: if the email was genuinely processed
   * earlier, keep that timestamp instead of back-dating the give-up over it.
   */
  markAgentGaveUp(emailId: string, result: {
    priorityScore?: number;
    priorityTier?: string;
    priorityReasoning?: string;
    recommendedAction?: string;
  }): void {
    // ONE statement, not markAgentDone() plus a second UPDATE. Both touched the
    // same row, and with bodies stored inline a row averages ~250 KB — SQLite
    // cannot update a field of a spilled record in place, so each UPDATE rewrote
    // the whole record and its overflow chain. Two statements meant paying that
    // twice for one logical event, on the AI pipeline's per-email hot path.
    this.db.prepare(`
      UPDATE emails SET
        agent_status = 'done',
        agent_at = ?,
        priority_score = COALESCE(?, priority_score),
        priority_tier = COALESCE(?, priority_tier),
        priority_reasoning = COALESCE(?, priority_reasoning),
        recommended_action = COALESCE(?, recommended_action),
        ai_processed_at = COALESCE(ai_processed_at, ?)
      WHERE id = ?
    `).run(
      Math.floor(Date.now() / 1000),
      result.priorityScore ?? null,
      result.priorityTier ?? null,
      result.priorityReasoning ?? null,
      result.recommendedAction ?? null,
      Math.floor(Date.now() / 1000),
      emailId,
    );
  }

  /**
   * Mark that an email's AI category still needs mirroring to the connected
   * account as a label. Set at categorization time so the intent survives a
   * disconnect / restart / burst — the poll's label drain (getEmailsPendingLabel)
   * picks it up until it's actually applied. Idempotent; a re-categorization
   * re-sets 'pending' so a changed category re-mirrors.
   */
  markLabelPending(emailId: string): void {
    this.db.prepare(`UPDATE emails SET label_status = 'pending' WHERE id = ?`).run(emailId);
  }

  /**
   * Record what the categorizer ACTUALLY decided, as the `|a|b|` encoding
   * (`'||'` when it chose nothing — see encodeAiCategories).
   *
   * This is the only writer of `ai_categories`, and nothing but the pipeline's
   * own result may reach it. In particular it must never be seeded from the tag
   * string: `important` is both an AI category and a tag that Gmail's
   * `\Important` label, the rule scorer and the user's manual mark all write, so
   * copying tags in here would relabel Gmail's guess as an AI verdict — the
   * exact laundering this column exists to stop.
   */
  recordAiCategories(emailId: string, encoded: string): void {
    this.db.prepare('UPDATE emails SET ai_categories = ? WHERE id = ?').run(encoded, emailId);
  }

  /** Mark the connected-account label as durably applied (op enqueued). */
  markLabelDone(emailId: string): void {
    this.db.prepare(`UPDATE emails SET label_status = 'done' WHERE id = ?`).run(emailId);
  }

  /**
   * Emails whose AI category has NOT yet been mirrored to the connected account.
   * Two sources, newest-first, bounded:
   *   - label_status = 'pending' (any folder): categorized but the label apply was
   *     deferred (engine disconnected) — always drained so bursts/restarts recover.
   *   - label_status IS NULL (legacy, INBOX + recent window only): the pre-tracking
   *     backlog, caught up GRADUALLY within the recent window so we never re-label
   *     the entire history at once (Gmail rate safety).
   * Spam/Trash copies are excluded. Returns just what mirrorCategoryLabels needs.
   *
   * TWO QUERIES, NOT ONE `OR` — this is a performance requirement, not a style
   * choice. `label_status` and `agent_status` were both added by late ALTERs, so
   * they sit AFTER `clean_body`/`raw_body` in the record; on a mailbox whose
   * bodies are stored inline (6.5 GB for 26k rows) reading either one means
   * traversing that row's overflow chain. Under a single `OR` SQLite could use
   * neither the `label_status = 'pending'` partial index nor the recent-window
   * date bound, so every poll tick — forever, even with nothing to do — walked
   * all 26,184 records to answer a question about the newest 500. Measured with
   * the V8 CPU profiler: 82.9% of ALL main-thread JS time in this one statement.
   * Split, each branch is index-driven and bounded: 'pending' seeks its partial
   * index (empty in steady state = instant), and the legacy branch walks
   * `idx_emails_date` DESC only as far as the recent-window cutoff.
   *
   * Splitting is result-identical: any row in the newest `limit` of the union is
   * necessarily in the newest `limit` of the branch it came from.
   */
  getEmailsPendingLabel(
    limit = 12,
    recentCount = 0,
  ): Array<{ id: string; uid: number; folderId: string; tags: string; aiCategories: string | null; manualCategories: string[] | null; serverCategories: string[] | null; gmailCategoriesPending: boolean; gmailImportant: boolean | null; manualImportant: boolean | null }> {
    // Index-only over idx_emails_date (LIMIT bounds it), so the window costs a
    // page-cache walk of the date index, never a record read.
    const cutoff = recentCount > 0
      ? ((this.db.prepare(SQL_LABEL_RECENT_CUTOFF).get(recentCount) as { cutoff: number | null }).cutoff ?? 0)
      : 0;

    const folders = conversationFoldersIn(this.db);
    const explicit = this.db.prepare(labelPendingExplicitSql(folders)).all(limit) as PendingLabelRow[];
    const legacy = this.db.prepare(labelPendingLegacySql(folders)).all(cutoff, limit) as PendingLabelRow[];

    return mergeNewestFirst(explicit, legacy, limit)
      .map(({ id, uid, folderId, tags, aiCategories, manualCategories, serverCategories, gmailCategoriesPending, gmailImportant, manualImportant }) => ({
        id, uid, folderId, tags, aiCategories,
        manualCategories: parseCategorySelection(manualCategories), serverCategories: parseCategorySelection(serverCategories),
        gmailCategoriesPending: gmailCategoriesPending === 1,
        gmailImportant: gmailImportant === null ? null : gmailImportant === 1,
        manualImportant: manualImportant === null ? null : manualImportant === 1,
      }));
  }

  /**
   * Get pipeline processing counts for dashboard.
   */
  getPipelineStats(): {
    totalEmails: number;
    extractionPending: number;
    extractionDone: number;
    agentPending: number;
    agentDone: number;
  } {
    // The pending figures are the ELIGIBLE ones, not raw status counts. This
    // line is what the poll logs as `ext_pend=/agent_pend=`, and a bare
    // `agent_status='pending'` here is how a single disqualified row made the
    // log report work outstanding forever while the worker sat idle. The done
    // figures stay raw status counts — "finished" includes rows finalized by
    // the heal, which is exactly what the progress bar should treat as done.
    //
    // The old row filter was `clean_body != '' OR raw_body != ''`, which is not
    // NULL-safe: for a never-downloaded body both comparisons yield NULL and
    // the row silently vanished from `total`, so the denominator disagreed with
    // the mailbox. hasBodyClause is NULL- and whitespace-aware.
    //
    // This is the single most expensive statement in the app while the length
    // columns are unavailable — it aggregates over every row, so the WHERE and
    // both eligible clauses read every body (13s cold on a multi-GB mailbox).
    // Once the backfill has run, every column this touches (`extraction_status`,
    // `agent_status`, `date`, the two lengths, `tags`) lives in
    // `idx_emails_agent_pipeline`, so the aggregate is served by a covering
    // index and no row is visited at all.
    const bodyLengthsReady = this.bodyLengthsReady();
    const row = this.db.prepare(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN ${extractionEligibleClause('', { bodyLengthsReady })} THEN 1 ELSE 0 END) as ext_pending,
        SUM(CASE WHEN extraction_status = 'done' THEN 1 ELSE 0 END) as ext_done,
        SUM(CASE WHEN ${agentEligibleClause('', { bodyLengthsReady, folders: conversationFoldersIn(this.db) })} THEN 1 ELSE 0 END) as agent_pending,
        SUM(CASE WHEN agent_status = 'done' THEN 1 ELSE 0 END) as agent_done
      FROM emails
      WHERE ${hasBodyClause('', bodyLengthsReady)}
    `).get() as any;

    return {
      totalEmails: row.total || 0,
      extractionPending: row.ext_pending || 0,
      extractionDone: row.ext_done || 0,
      agentPending: row.agent_pending || 0,
      agentDone: row.agent_done || 0,
    };
  }

  /**
   * Cheap, boot-safe counterpart to {@link getPipelineStats}.
   *
   * getPipelineStats filters `WHERE hasBodyClause()` — `LENGTH(TRIM(clean_body))`
   * / `LENGTH(TRIM(raw_body))` over EVERY row — which forces SQLite to read every
   * body (multi-GB on a large mailbox, ~13s of cold-cache disk I/O). That is fine
   * for the 2-min dashboard cadence but NOT on the synchronous startup path, where
   * it blocked window creation. This variant touches only the indexed status
   * columns: `COUNT(*)` (served by a covering index) plus the partial indexes on
   * `extraction_status='pending'` / `agent_status='pending'`. It reads no body
   * content, so it returns in milliseconds regardless of mailbox size.
   *
   * These are RAW status counts, deliberately not the body-eligible figures
   * getPipelineStats reports: they may include body-less rows the eligible clauses
   * skip. They exist to give startup a fast, honest sanity line; the precise
   * eligible/done counts follow a moment later from the first poll tick.
   */
  getPipelineStatsLite(): {
    totalEmails: number;
    extractionStatusPending: number;
    agentStatusPending: number;
  } {
    const total =
      (this.db.prepare('SELECT COUNT(*) AS n FROM emails').get() as { n: number } | undefined)?.n ?? 0;
    const extractionStatusPending =
      (this.db
        .prepare("SELECT COUNT(*) AS n FROM emails WHERE extraction_status = 'pending'")
        .get() as { n: number } | undefined)?.n ?? 0;
    const agentStatusPending =
      (this.db
        .prepare("SELECT COUNT(*) AS n FROM emails WHERE agent_status = 'pending'")
        .get() as { n: number } | undefined)?.n ?? 0;
    return { totalEmails: total, extractionStatusPending, agentStatusPending };
  }

  /**
   * Get emails sorted by priority score (for dashboard).
   */
  getEmailsByPriority(limit: number = 50, minScore?: number): Array<{
    id: string; subject: string; fromAddress: string; fromName: string | null;
    date: number; priorityScore: number; priorityTier: string;
    priorityReasoning: string; recommendedAction: string | null;
    tags: string;
  }> {
    const scoreFilter = minScore ? 'AND priority_score >= ?' : '';
    const params: any[] = [];
    if (minScore) params.push(minScore);
    params.push(limit);

    return this.db.prepare(`
      SELECT id, subject, from_address as fromAddress, from_name as fromName,
             date, priority_score as priorityScore, priority_tier as priorityTier,
             priority_reasoning as priorityReasoning, recommended_action as recommendedAction,
             tags
      FROM emails
      WHERE priority_score IS NOT NULL
        AND instr(tags, '|read|') = 0
        ${threadFolderExclusion('emails', conversationFoldersIn(this.db))}
        ${scoreFilter}
      ORDER BY priority_score DESC, date DESC
      LIMIT ?
    `).all(...params) as any[];
  }

  // ========== Behavior Intelligence Queries ==========

  /**
   * Count emails from sender that were read then deleted within N seconds.
   * High count = "curiosity noise" — user opens but doesn't care.
   */
  getReadThenDeletedFast(senderEmail: string, maxGapSec: number = 10, since?: number): number {
    const timeFilter = since ? 'AND a1.timestamp >= ?' : '';
    const params: any[] = [this.normalizeEmailKey(senderEmail), maxGapSec];
    if (since) params.push(since);

    const row = this.db.prepare(`
      SELECT COUNT(DISTINCT a1.email_id) as count
      FROM user_action_log a1
      JOIN user_action_log a2 ON a1.email_id = a2.email_id
      WHERE a1.sender_address = ? AND a1.action_type = 'read'
        AND a2.action_type IN ('delete', 'spam')
        AND (a2.timestamp - a1.timestamp) BETWEEN 0 AND ?
        ${timeFilter}
    `).get(...params) as { count: number };
    return row.count;
  }

  /**
   * Count emails from sender that were read and kept (no delete/archive).
   * Still in inbox after minAgeSec seconds.
   */
  getReadAndKeptCount(senderEmail: string, minAgeSec: number = 259200, since?: number): number {
    const now = Math.floor(Date.now() / 1000);
    const timeFilter = since ? 'AND a.timestamp >= ?' : '';
    const params: any[] = [this.normalizeEmailKey(senderEmail), now, minAgeSec];
    if (since) params.push(since);

    const row = this.db.prepare(`
      SELECT COUNT(DISTINCT a.email_id) as count
      FROM user_action_log a
      JOIN emails e ON a.email_id = e.id
      WHERE a.sender_address = ? AND a.action_type = 'read'
        AND instr(e.tags, '|INBOX|') > 0
        AND NOT EXISTS (
          SELECT 1 FROM user_action_log a2
          WHERE a2.email_id = a.email_id AND a2.action_type IN ('delete', 'archive', 'spam')
        )
        AND (? - a.timestamp) > ?
        ${timeFilter}
    `).get(...params) as { count: number };
    return row.count;
  }

  /**
   * Get sender directionality — who initiates more.
   * Returns inbound (they→us) and outbound (us→them) counts.
   */
  getSenderDirectionality(senderEmail: string, userEmail: string): {
    inbound: number; outbound: number;
    avgInboundReplyTimeSec: number | null;
  } {
    const sender = this.normalizeEmailKey(senderEmail);
    const user = this.normalizeEmailKey(userEmail);

    const row = this.db.prepare(`
      SELECT
        SUM(CASE WHEN LOWER(from_address) = ? THEN 1 ELSE 0 END) as inbound,
        SUM(CASE WHEN LOWER(from_address) = ? THEN 1 ELSE 0 END) as outbound
      FROM emails
      WHERE LOWER(from_address) IN (?, ?)
        AND (LOWER(to_address) LIKE ? OR LOWER(to_address) LIKE ?)
    `).get(sender, user, sender, user, `%${sender}%`, `%${user}%`) as { inbound: number; outbound: number };

    // Average reply time (user replying to this sender)
    const replyTime = this.db.prepare(`
      SELECT AVG(a.timestamp - e.date) as avg_time
      FROM user_action_log a
      JOIN emails e ON a.email_id = e.id
      WHERE a.sender_address = ? AND a.action_type IN ('reply', 'reply_all')
        AND a.timestamp > e.date AND (a.timestamp - e.date) < 604800
    `).get(sender) as { avg_time: number | null };

    return {
      inbound: row?.inbound || 0,
      outbound: row?.outbound || 0,
      avgInboundReplyTimeSec: replyTime?.avg_time ? Math.round(replyTime.avg_time) : null,
    };
  }

  /**
   * Analyze thread participation — user's role in a thread.
   */
  getThreadParticipation(threadId: string, userEmail: string): {
    participantCount: number;
    userMessageCount: number;
    totalMessages: number;
    userStarted: boolean;
    lastActivityAt: number;
  } {
    const user = this.normalizeEmailKey(userEmail);

    const row = this.db.prepare(`
      SELECT
        COUNT(DISTINCT LOWER(from_address)) as participant_count,
        SUM(CASE WHEN LOWER(from_address) = ? THEN 1 ELSE 0 END) as user_message_count,
        COUNT(*) as total_messages,
        MAX(date) as last_activity
      FROM emails WHERE thread_id = ?
    `).get(user, threadId) as any;

    // Did user start the thread?
    const firstMsg = this.db.prepare(
      'SELECT LOWER(from_address) as sender FROM emails WHERE thread_id = ? ORDER BY date ASC LIMIT 1'
    ).get(threadId) as { sender: string } | undefined;

    return {
      participantCount: row?.participant_count || 0,
      userMessageCount: row?.user_message_count || 0,
      totalMessages: row?.total_messages || 0,
      userStarted: firstMsg?.sender === user,
      lastActivityAt: row?.last_activity || 0,
    };
  }

  /**
   * Count emails from sender in a time window (burst detection).
   * 3+ emails in 1 hour = escalation.
   */
  getSenderBurstCount(senderEmail: string, windowSec: number = 3600): number {
    const now = Math.floor(Date.now() / 1000);
    const row = this.db.prepare(`
      SELECT COUNT(*) as count FROM emails
      WHERE LOWER(from_address) = ? AND date BETWEEN ? AND ?
    `).get(this.normalizeEmailKey(senderEmail), now - windowSec, now) as { count: number };
    return row.count;
  }

  /**
   * Detect if sender is a routine sender (daily reports at consistent times).
   * Returns true if standard deviation of send hour is < 2.
   */
  getSenderRoutinePattern(senderEmail: string): { isRoutine: boolean; avgHour: number | null } {
    const thirtyDaysAgo = Math.floor(Date.now() / 1000) - (30 * 86400);
    const rows = this.db.prepare(`
      SELECT CAST(strftime('%H', date, 'unixepoch', 'localtime') AS INTEGER) as hour
      FROM emails WHERE LOWER(from_address) = ? AND date >= ?
    `).all(this.normalizeEmailKey(senderEmail), thirtyDaysAgo) as { hour: number }[];

    if (rows.length < 5) return { isRoutine: false, avgHour: null };

    const hours = rows.map(r => r.hour);
    const avg = hours.reduce((a, b) => a + b, 0) / hours.length;
    const variance = hours.reduce((sum, h) => sum + (h - avg) ** 2, 0) / hours.length;
    const stdDev = Math.sqrt(variance);

    return {
      isRoutine: stdDev < 2,
      avgHour: Math.round(avg),
    };
  }

  /**
   * How the user writes to this person, from their last ten sent emails to them:
   * greeting, closing, tone — latest pattern wins.
   */
  buildSenderMemory(senderEmail: string, userEmail: string): WritingStyle {
    const mail = this.writtenMail(userEmail).get(this.normalizeEmailKey(senderEmail)) ?? [];
    return this.writingStyle(this.bodiesOf(latestWritten(mail)));
  }

  /** The text of these messages, tags out, lines intact: a greeting and a closing are read line by line. */
  private bodiesOf(mail: readonly WrittenMail[]): string[] {
    const read = this.db.prepare(`SELECT ${cleanBodyExpression()} AS clean_body FROM emails WHERE id = ?`).pluck();
    return mail.map(({ id }) => stripHtmlTags((read.get(id) as string | undefined) || '', { isText: true }).trim());
  }

  /** `bodies` newest first. */
  private writingStyle(bodies: readonly string[]): WritingStyle {
    if (bodies.length === 0) return { greeting: null, closing: null, tone: null };

    // Extract greeting from first line of most recent email
    let greeting: string | null = null;
    let closing: string | null = null;
    let formalCount = 0;
    let casualCount = 0;

    for (const body of bodies) {
      if (!body) continue;

      const lines = body.split('\n').filter(l => l.trim());
      if (lines.length === 0) continue;

      greeting ??= greetingOf(lines[0]);
      for (const line of lines.slice(-3)) closing ??= signOffOf(line);

      // Tone detection
      const lower = body.toLowerCase();
      if (/dear\s|sincerely|regards|would you|could you/i.test(lower)) formalCount++;
      if (/hey|hi\s|!|lol|haha|gonna|wanna|cheers/i.test(lower)) casualCount++;
    }

    const tone = formalCount > casualCount ? 'formal' : casualCount > formalCount ? 'casual' : 'brief';

    return { greeting, closing, tone };
  }

  /**
   * Save sender memory to sender_stats table.
   */
  saveSenderMemory(senderEmail: string, memory: { greeting: string | null; closing: string | null; tone: string | null; keyContext?: string }): void {
    const now = Math.floor(Date.now() / 1000);
    this.db.prepare(`
      UPDATE sender_stats
      SET greeting = ?, closing = ?, tone = ?, key_context = COALESCE(?, key_context), memory_updated_at = ?
      WHERE email = ?
    `).run(memory.greeting, memory.closing, memory.tone, memory.keyContext || null, now, this.normalizeEmailKey(senderEmail));
  }

  /**
   * Remember how the user writes to each person in `written`, one person per
   * step. Somebody the user has not written to since (no message to them is new
   * or has changed, which is also how a body that arrived late shows) keeps what
   * is remembered. A message whose text is not downloaded yet teaches nothing.
   * Returns how many people were remembered anew.
   */
  *senderMemorySteps(written: WrittenMailByPerson): Generator<void, number> {
    const remembered = this.db.prepare('SELECT memory_updated_at FROM sender_stats WHERE email = ?');
    let built = 0;
    for (const [person, all] of written) {
      const known = remembered.get(person) as { memory_updated_at: number | null } | undefined;
      if (!known) continue; // nowhere to remember it
      const mail = latestWritten(all);
      if (known.memory_updated_at !== null && mail.every(({ changedAt }) => changedAt < known.memory_updated_at!)) continue;
      const bodies = this.bodiesOf(mail);
      if (bodies.some(Boolean)) {
        this.saveSenderMemory(person, this.writingStyle(bodies));
        built++;
      }
      yield;
    }
    return built;
  }

  /** All of {@link senderMemorySteps} at once, without a pause. */
  buildAllSenderMemories(userEmail: string): number {
    return drain(this.senderMemorySteps(this.writtenMail(userEmail)));
  }

  /**
   * Get all signal data for a sender in one call (batch-optimized).
   */
  getSenderSignalData(senderEmail: string, userEmail: string): {
    readThenDeletedFast: number;
    readThenReplied: number;
    readAndKept: number;
    readAndArchived: number;
    unreadOld: number;
    totalFromSender: number;
    replyCount: number;
    avgReplyTimeSec: number | null;
    inbound: number;
    outbound: number;
    isRoutine: boolean;
    burstCount: number;
    lastInteractionAt: number | null;
  } {
    const sender = this.normalizeEmailKey(senderEmail);
    const ninetyDaysAgo = Math.floor(Date.now() / 1000) - (90 * 86400);

    const readDeletedFast = this.getReadThenDeletedFast(sender, 10, ninetyDaysAgo);
    const readKept = this.getReadAndKeptCount(sender, 259200, ninetyDaysAgo);
    const dir = this.getSenderDirectionality(sender, userEmail);
    const routine = this.getSenderRoutinePattern(sender);
    const burst = this.getSenderBurstCount(sender, 3600);

    // Aggregate counts from action log
    const counts = this.db.prepare(`
      SELECT action_type, COUNT(*) as count FROM user_action_log
      WHERE sender_address = ? AND timestamp >= ?
      GROUP BY action_type
    `).all(sender, ninetyDaysAgo) as { action_type: string; count: number }[];

    const countMap: Record<string, number> = {};
    for (const c of counts) countMap[c.action_type] = c.count;

    const totalFromSender = this.db.prepare(
      'SELECT COUNT(*) as count FROM emails WHERE LOWER(from_address) = ? AND date >= ?'
    ).get(sender, ninetyDaysAgo) as { count: number };

    const lastInteraction = this.db.prepare(
      'SELECT MAX(timestamp) as ts FROM user_action_log WHERE sender_address = ?'
    ).get(sender) as { ts: number | null };

    return {
      readThenDeletedFast: readDeletedFast,
      readThenReplied: (countMap['reply'] || 0) + (countMap['reply_all'] || 0),
      readAndKept: readKept,
      readAndArchived: countMap['archive'] || 0,
      unreadOld: 0, // computed per-email, not per-sender
      totalFromSender: totalFromSender.count,
      replyCount: (countMap['reply'] || 0) + (countMap['reply_all'] || 0),
      avgReplyTimeSec: dir.avgInboundReplyTimeSec,
      inbound: dir.inbound,
      outbound: dir.outbound,
      isRoutine: routine.isRoutine,
      burstCount: burst,
      lastInteractionAt: lastInteraction.ts,
    };
  }

  /**
   * Uses durable human action evidence without categorization's shared
   * directory counters or automatic actions. Otherwise an agent's previous
   * mark-read decision would become evidence that the user values that mail
   * less. Read/keep/reply counts describe distinct messages, not repeated clicks.
   * This connection is the named mailbox's DB; no shared tables are consulted.
   * Receipt windows use message dates; action windows use user-action dates.
   * Deleting older mail can therefore exceed the recent received-message count.
   * Missing read evidence is not proof the user never read it in another client.
   */
  getUnreadReviewSenderContextBatch(senderEmails: string[], nowSec = Math.floor(Date.now() / 1000)): Record<string, UnreadReviewSenderContext> {
    if (!Array.isArray(senderEmails) || senderEmails.length > 100 || !Number.isSafeInteger(nowSec) || nowSec <= 0
      || senderEmails.some(email => typeof email !== 'string' || email.length > 254 || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/u.test(email.trim()))) {
      throw new Error('Invalid unread-review sender scope.');
    }
    const senders = [...new Set(senderEmails.map(email => email.trim().toLowerCase()))];
    if (!senders.length) return {};
    const placeholders = senders.map(() => '?').join(',');
    const since = nowSec - 90 * 86400;
    const received = this.db.prepare(`
      WITH receipts AS (
        SELECT LOWER(TRIM(from_address)) AS sender,
          CASE WHEN TRIM(REPLACE(REPLACE(message_id, '<', ''), '>', '')) != ''
            THEN 'mid:' || LOWER(TRIM(REPLACE(REPLACE(message_id, '<', ''), '>', '')))
            ELSE 'id:' || id END AS message_key, date AS received_at
        FROM emails WHERE LOWER(from_address) IN (${placeholders}) AND date BETWEEN ? AND ?
        UNION
        SELECT sender_address AS sender, message_key, received_at
        FROM sender_behavior_events WHERE sender_address IN (${placeholders})
          AND received_at BETWEEN ? AND ? AND timestamp BETWEEN ? AND ?
      )
      SELECT sender, COUNT(DISTINCT message_key) AS count,
        COUNT(DISTINCT CASE WHEN received_at >= ? THEN message_key END) AS recentCount
      FROM receipts GROUP BY sender
    `).all(...senders, since, nowSec, ...senders, since, nowSec, since, nowSec, nowSec - 30 * 86400) as Array<{ sender: string; count: number; recentCount: number }>;
    const actions = this.db.prepare(`
      WITH scoped AS (
        SELECT * FROM sender_behavior_events WHERE sender_address IN (${placeholders})
          AND timestamp BETWEEN ? AND ?
      ), messages AS (
        SELECT sender_address AS sender, message_key,
          MAX(CASE WHEN action_type = 'open' THEN 1 ELSE 0 END) AS opened,
          MAX(CASE WHEN action_type = 'read' THEN 1 ELSE 0 END) AS markedRead,
          MAX(CASE WHEN action_type IN ('reply','reply_all') THEN 1 ELSE 0 END) AS replied,
          MAX(CASE WHEN action_type = 'unread' THEN 1 ELSE 0 END) AS keptUnread,
          MAX(CASE WHEN action_type = 'star' THEN 1 ELSE 0 END) AS starred,
          MAX(CASE WHEN action_type = 'important' THEN 1 ELSE 0 END) AS important,
          MIN(CASE WHEN action_type IN ('open','read') THEN timestamp END) AS firstReadAt,
          MAX(CASE WHEN action_type IN ('open','read') THEN timestamp END) AS readAt,
          MAX(CASE WHEN action_type = 'delete' THEN timestamp END) AS deleteAt,
          MAX(CASE WHEN action_type = 'archive' THEN timestamp END) AS archiveAt,
          MAX(CASE WHEN action_type = 'unread' THEN timestamp END) AS unreadAt
        FROM scoped GROUP BY sender_address, message_key
      ), latest AS (
        SELECT sender_address AS sender, action_type, timestamp,
          ROW_NUMBER() OVER (PARTITION BY sender_address ORDER BY timestamp DESC, id DESC) AS rank
        FROM scoped
      )
      SELECT m.sender,
        SUM(opened) AS opened90d, SUM(markedRead) AS markedRead90d,
        SUM(deleteAt IS NOT NULL) AS deleted90d, SUM(archiveAt IS NOT NULL) AS archived90d,
        SUM(replied) AS replied90d, SUM(keptUnread) AS keptUnread90d,
        SUM(starred) AS starred90d, SUM(important) AS important90d,
        SUM(CASE WHEN deleteAt >= readAt THEN 1 ELSE 0 END) AS readThenDeleted90d,
        SUM(CASE WHEN deleteAt >= readAt AND deleteAt - readAt <= 10 THEN 1 ELSE 0 END) AS readThenDeletedFast90d,
        SUM(CASE WHEN readAt <= ? AND COALESCE(deleteAt, 0) < readAt
          AND COALESCE(archiveAt, 0) < readAt AND COALESCE(unreadAt, 0) < readAt
          THEN 1 ELSE 0 END) AS readAndKept90d,
        SUM(CASE WHEN deleteAt IS NOT NULL AND (firstReadAt IS NULL OR firstReadAt > deleteAt)
          THEN 1 ELSE 0 END) AS deletedWithoutRead90d,
        SUM(CASE WHEN deleteAt >= ? THEN 1 ELSE 0 END) AS recentDeleted30d,
        l.timestamp AS lastUserActionAt, l.action_type AS lastUserAction
      FROM messages m JOIN latest l ON l.sender = m.sender AND l.rank = 1 GROUP BY m.sender
    `).all(...senders, since, nowSec, nowSec - 3 * 86400, nowSec - 30 * 86400) as Array<Partial<UnreadReviewSenderContext> & { sender: string }>;
    const stats = this.db.prepare(`
      SELECT LOWER(email) AS sender, sent_to_count AS sentLifetime, last_sent_to AS lastSentAt,
        is_vip AS isVip, is_blocked AS isBlocked
      FROM sender_stats WHERE LOWER(email) IN (${placeholders})
    `).all(...senders) as Array<{ sender: string; sentLifetime: number; lastSentAt: number | null; isVip: number; isBlocked: number }>;
    const result: Record<string, UnreadReviewSenderContext> = Object.fromEntries(senders.map(sender => [sender, {
      received90d: 0, opened90d: 0, markedRead90d: 0, deleted90d: 0, archived90d: 0,
      replied90d: 0, keptUnread90d: 0, starred90d: 0, important90d: 0,
      readThenDeleted90d: 0, readThenDeletedFast90d: 0, readAndKept90d: 0,
      deletedWithoutRead90d: 0, recentDeleted30d: 0, recentReceived30d: 0,
      lastUserActionAt: null, lastUserAction: null,
      sentLifetime: 0, lastSentAt: null, isVip: false, isBlocked: false,
    }]));
    for (const row of received) {
      Object.assign(result[row.sender]!, { received90d: row.count, recentReceived30d: row.recentCount });
    }
    for (const { sender, ...counts } of actions) {
      if (result[sender]) Object.assign(result[sender]!, counts);
    }
    for (const row of stats) {
      const target = result[row.sender];
      if (target) Object.assign(target, { sentLifetime: row.sentLifetime, lastSentAt: row.lastSentAt,
        isVip: row.isVip === 1, isBlocked: row.isBlocked === 1 });
    }
    return result;
  }

  // ========== Contact Notes (Knowledge Base) ==========

  addNote(email: string, note: string, category: string, sourceEmailId?: string, confidence?: number): number {
    const result = this.db.prepare(`
      INSERT INTO ${CONTACT_NOTES} (email, note, category, source_email_id, confidence)
      VALUES (?, ?, ?, ?, ?)
    `).run(this.normalizeEmailKey(email), note, category, sourceEmailId || null, confidence ?? 0.8);
    return result.lastInsertRowid as number;
  }

  addNotesBatch(notes: Array<{ email: string; note: string; category: string; sourceEmailId?: string; confidence?: number }>): number {
    if (notes.length === 0) return 0;
    const stmt = this.db.prepare(`
      INSERT INTO ${CONTACT_NOTES} (email, note, category, source_email_id, confidence)
      VALUES (?, ?, ?, ?, ?)
    `);
    const txn = this.db.transaction((items: typeof notes) => {
      let count = 0;
      for (const n of items) {
        // Skip duplicates: same email + same note text
        const existing = this.db.prepare(
          `SELECT 1 FROM ${CONTACT_NOTES} WHERE email = ? AND note = ? AND is_active = 1`
        ).get(this.normalizeEmailKey(n.email), n.note);
        if (existing) continue;

        stmt.run(this.normalizeEmailKey(n.email), n.note, n.category, n.sourceEmailId || null, n.confidence ?? 0.8);
        count++;
      }
      return count;
    });
    return txn(notes);
  }

  getNotes(email: string, limit: number = 50): Array<{ id: number; note: string; category: string; sourceEmailId: string | null; confidence: number; createdAt: number; updatedAt: number }> {
    return this.db.prepare(`
      SELECT id, note, category, source_email_id as sourceEmailId, confidence, created_at as createdAt, updated_at as updatedAt
      FROM ${CONTACT_NOTES} WHERE email = ? AND is_active = 1
      ORDER BY created_at DESC LIMIT ?
    `).all(this.normalizeEmailKey(email), limit) as any[];
  }

  /**
   * Get notes formatted as text for LLM prompt injection.
   * Returns compact string like:
   *   - Role: Project Manager, Infosys
   *   - Working on VAPT project
   *   - Deadline: report due end of April
   */
  getNotesForPrompt(email: string, limit: number = 15): string {
    const notes = this.getNotes(email, limit);
    if (notes.length === 0) return '';
    return notes.map(n => `- ${n.note}`).join('\n');
  }

  updateNote(id: number, note: string): void {
    this.db.prepare(
      `UPDATE ${CONTACT_NOTES} SET note = ?, updated_at = ? WHERE id = ?`
    ).run(note, Math.floor(Date.now() / 1000), id);
  }

  deactivateNote(id: number): void {
    this.db.prepare(
      `UPDATE ${CONTACT_NOTES} SET is_active = 0, updated_at = ? WHERE id = ?`
    ).run(Math.floor(Date.now() / 1000), id);
  }

  getNotesCount(email: string): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) as count FROM ${CONTACT_NOTES} WHERE email = ? AND is_active = 1`
    ).get(this.normalizeEmailKey(email)) as { count: number };
    return row.count;
  }

  searchNotes(query: string, limit: number = 20): Array<{ email: string; note: string; category: string }> {
    return this.db.prepare(`
      SELECT email, note, category FROM ${CONTACT_NOTES}
      WHERE is_active = 1 AND note LIKE ?
      ORDER BY created_at DESC LIMIT ?
    `).all(`%${query}%`, limit) as any[];
  }

  // ========== Category-Action Correlations ==========

  /**
   * How many different emails in each of these categories the USER acted on, and
   * how many of those each action was taken on. A second action of the same kind on
   * one email does not count again, and the agent's own actions never do (it would
   * learn from itself). That holds after a restart too: backfillFromHistory reads the
   * state the agent left the email in and logs it as 'history', so a history row
   * counts only for what the agent did not do to that email.
   *
   * `read` means "cleared without opening": archived or deleted, and no sign that the
   * user looked at it: no action of theirs that says so, and it is not marked read
   * (they may have read it on another device). A logged 'read' says the user opened the
   * mail or marked it, which nobody can tell apart afterwards, and learning from it
   * hid exactly the mail the user reads most: it counts in the total only. Once the
   * AGENT marked a mail read, nothing tells whether the user opened it as well, so
   * `read` is measured without that mail, neither for the habit nor against it.
   *
   * ONE statement for any number of categories, driven off the `email_tags` index
   * (its order is the grouping's order), so it reads only the mail in those
   * categories. It runs on the main thread for every email the AI sorts. It used to
   * be two statements PER category, each `instr(emails.tags, ...)` over every row of
   * `emails`: 16 passes over the mailbox per sorted email. Once that table
   * outgrew the connection's page cache (8 MB) every pass decrypted it again,
   * and the whole app froze for 0.4-1.0 s each time (1.5.4).
   */
  private categoryActionCounts(slugs: readonly string[]): Map<string, CategoryActions> {
    const bySlug = new Map<string, CategoryActions>();
    if (slugs.length === 0) return bySlug;
    // Who did it: 3 the user, 2 the agent (whatever history says), 1 only history knows.
    // The lowest bit is "this counts as the user's".
    const by = (action: string) => `MAX(CASE WHEN a.action_type = '${action}' THEN CASE a.source WHEN 'user' THEN 3 WHEN 'history' THEN 1 ELSE 2 END ELSE 0 END) AS "by_${action}"`;
    const actions = [...HABIT_ACTIONS, 'read'];
    const rows = this.db.prepare(`
      SELECT slug, COUNT(*) AS total, SUM(by_read = 2 AND NOT looked_at) AS untold,
        SUM(CASE WHEN ((by_archive | by_delete) & 1) AND by_read = 0 AND NOT looked_at AND NOT (by_star & 1)
          THEN NOT EXISTS (SELECT 1 FROM ${EMAIL_TAGS_TABLE} r WHERE r.email_id = id AND r.tag = 'read') ELSE 0 END) AS "read",
        ${HABIT_ACTIONS.map((action) => `SUM("by_${action}" & 1) AS "${action}"`).join(', ')}
      FROM (
        SELECT t.tag AS slug, t.email_id AS id, MAX(a.source = 'user') AS by_user,
          MAX(a.source = 'user' AND a.action_type IN ('read', 'open', 'unread', 'reply', 'reply_all', 'forward', 'star', 'important')) AS looked_at,
          ${actions.map(by).join(', ')}
        FROM ${EMAIL_TAGS_TABLE} t
        JOIN user_action_log a ON a.email_id = t.email_id
        WHERE t.tag IN (${slugs.map(() => '?').join(',')})
        GROUP BY t.tag, t.email_id
      )
      WHERE by_user OR ((${actions.map((action) => `"by_${action}"`).join(' | ')}) & 1)
      GROUP BY slug
    `).all(...slugs) as Array<Record<string, number> & { slug: string }>;
    for (const row of rows) {
      bySlug.set(row.slug, {
        emails: row.total!,
        actions: actions.map((action) => ({ action, count: row[action]!, of: action === 'read' ? row.total! - row.untold! : row.total! })).sort((x, y) => y.count - x.count),
      });
    }
    return bySlug;
  }

  /**
   * Learn which user actions correlate with which AI categories.
   * e.g., "80% of needs_response emails get a reply action"
   */
  getCategoryActionCorrelation(categorySlug: string): Array<{ action: string; count: number; rate: number }> {
    return actionRates(this.categoryActionCounts([categorySlug]).get(categorySlug)).rates;
  }

  /**
   * Category-action correlations: categorySlug → what the user does with that mail,
   * most frequent first, for every enabled category or only for those named in
   * `slugs`. `samples` is the number of different emails each rate comes from; the
   * caller decides how many it needs (UnifiedPipeline: five).
   */
  getAllCategoryCorrelations(slugs?: readonly string[]): Record<string, LearnedHabit[]> {
    const enabled = (this.db.prepare('SELECT slug FROM ai_category_definitions WHERE is_enabled = 1').all() as { slug: string }[])
      .map((cat) => cat.slug)
      .filter((slug) => !slugs || slugs.includes(slug));
    const counts = this.categoryActionCounts(enabled);
    const result: Record<string, LearnedHabit[]> = {};

    for (const slug of enabled) {
      const habits = actionRates(counts.get(slug)).rates
        .filter((row) => row.rate >= 0.3)
        .map(({ action, rate, count }) => ({ action, rate, samples: count }));
      if (habits.length > 0) result[slug] = habits;
    }

    return result;
  }

  /**
   * Per-category readiness for the Agent Dashboard.
   *
   * Reports, for every enabled category, the dominant action the user
   * takes on it, the strength of that pattern, and whether the pattern
   * is strong enough to auto-act given a threshold (default 0.85).
   *
   * The UI uses this to show the user why auto-actions haven't fired
   * yet ("Newsletters: 3 actions, too few to lock in") instead of just
   * a global "Learning (40/50)" badge.
   */
  getCategoryReadiness(autoActThreshold: number = 0.85): Array<{
    slug: string;
    name: string;
    totalActions: number;
    dominantAction: string | null;
    rate: number;
    ready: boolean;
  }> {
    const cats = this.db.prepare(
      'SELECT slug, name FROM ai_category_definitions WHERE is_enabled = 1 ORDER BY slug',
    ).all() as { slug: string; name: string }[];

    const out: Array<{
      slug: string;
      name: string;
      totalActions: number;
      dominantAction: string | null;
      rate: number;
      ready: boolean;
    }> = [];

    const counts = this.categoryActionCounts(cats.map((cat) => cat.slug));
    for (const cat of cats) {
      const { total, rates } = actionRates(counts.get(cat.slug));
      const top = rates[0];
      out.push({
        slug: cat.slug,
        name: cat.name || cat.slug,
        totalActions: total,
        dominantAction: top?.action ?? null,
        rate: top?.rate ?? 0,
        ready: !!top && isLearnableAction(top.action) && top.count >= MIN_LEARNED_EMAILS && top.rate >= autoActThreshold,
      });
    }

    return out;
  }

  // ========== Historical Learning (Backfill from existing emails) ==========

  /**
   * Learn from the mail already stored what the user did with it, a page per
   * step, so the caller can pause in between:
   *   - read, starred
   *   - in Trash or Spam → deleted, reported
   *   - in a Sent folder and an answer → replied to its first recipient, unless the agent sent it by itself
   *   - in the archive and out of the Inbox → archived
   * A draft says nothing, whoever wrote it: it is nobody's mail yet.
   *
   * The same pass collects the mail the user wrote, by person, into `written`
   * (for {@link senderMemorySteps}), so the mailbox is read once for both.
   *
   * Idempotent: the keys are derived from the message, so running again after
   * more folders have synced adds only what is new. An early exit once ANY row
   * existed left people whose Inbox synced first with a training set of nothing
   * but 'read', for ever.
   *
   * The 'read' rows stay although nothing should be learned from reading itself:
   * the shares that decide an automatic archive or delete are taken over them.
   * Without them, five deleted newsletters out of fifty read ones would be
   * "always deleted".
   */
  *historySteps(userEmail: string | readonly string[] = [], written?: WrittenMailByPerson): Generator<void, HistoryLearned> {
    const roles = readMailRoles(this.db);
    const conversationFolders = conversationFoldersIn(this.db);
    const isAgents = this.autoSentAnswers();
    const note = written && this.writtenMailReader(userEmail, written, isAgents);
    const senders = new Set<string>();
    let totalEmails = 0;
    let actionsCreated = 0;
    const learnFrom = this.db.transaction((page: StoredMail[]) => {
      const insert = this.db.prepare(`
        INSERT OR IGNORE INTO user_action_log (id, email_id, thread_id, action_type, action_value, source, sender_address, timestamp)
        VALUES (?, ?, ?, ?, NULL, 'history', ?, ?)
      `);
      const answers = this.db.prepare('SELECT in_reply_to IS NOT NULL FROM emails WHERE id = ?').pluck();
      const forget = this.db.prepare("DELETE FROM user_action_log WHERE id = ? AND source = 'history'");
      for (const mail of page) {
        if (isDraftRow(mail.tags, conversationFolders)) {
          for (const prefix of ['hist-r', 'hist-s', 'hist-d']) forget.run(`${prefix}-${mail.id}`); // learned by an earlier version
          continue;
        }
        const add = (prefix: string, action: UserActionType, person: string): void => {
          if (insert.run(`${prefix}-${mail.id}`, mail.id, mail.thread_id, action, person, mail.date).changes === 0) return;
          senders.add(person);
          actionsCreated++;
        };
        const tags = new Set(parseTags(mail.tags));
        const isIn = (folders: readonly string[]): boolean => folders.some((folder) => tags.has(folder));
        const from = this.normalizeEmailKey(mail.from_address);
        const isSent = roles.isSent(mail.tags, mail.folder_id);
        if (tags.has('read')) add('hist-r', 'read', from);
        if (tags.has('starred')) add('hist-s', 'star', from);
        if (isIn(TRASH_TAGS)) add('hist-d', 'delete', from);
        if (isIn(SPAM_TAGS)) add('hist-sp', 'spam', from);
        if (isSent && mail.to_address && answers.get(mail.id)) {
          const recipient = parseAddresses(mail.to_address)[0]?.toLowerCase();
          if (isAgents(mail)) forget.run(`hist-rp-${mail.id}`); // learned as the user's by an earlier version
          else if (recipient) add('hist-rp', 'reply', recipient);
        }
        if (isIn(ARCHIVE_TAGS) && !tags.has('INBOX') && !isIn(TRASH_TAGS) && !isIn(SPAM_TAGS) && !isSent) add('hist-a', 'archive', from);
      }
    });
    for (const page of this.storedMailPages()) {
      if (totalEmails > 0) yield;
      learnFrom(page);
      if (note) page.forEach((mail) => note(mail, roles.isSent(mail.tags, mail.folder_id)));
      totalEmails += page.length;
    }
    return { totalEmails, actionsCreated, sendersProcessed: senders.size };
  }

  /** All of {@link historySteps} at once, without a pause. */
  backfillFromHistory(): HistoryLearned {
    return drain(this.historySteps());
  }

  /**
   * Whether the mail to learn from is here: 'waiting' while nothing is stored,
   * or while the account has a Sent folder that was never synced.
   */
  learningState(): 'waiting' | 'ready' {
    if (!this.db.prepare('SELECT 1 FROM emails LIMIT 1').get()) return 'waiting';
    const sent = (this.db.prepare('SELECT path, name, special_use AS specialUse, last_sync_time AS syncedAt FROM folders').all() as Array<{
      path: string; name: string; specialUse: string | null; syncedAt: number | null;
    }>).filter((folder) => isSentMailFolder(folder));
    return sent.length === 0 || sent.some(({ syncedAt }) => syncedAt) ? 'ready' : 'waiting';
  }

  /** Every stored message, a page at a time, with what the folders and headers say about it. */
  private *storedMailPages(): Generator<StoredMail[], void> {
    for (let after = -1; ;) {
      const page = this.db.prepare(`
        SELECT rowid AS rid, id, thread_id, folder_id, tags, from_address, to_address, date
        FROM emails WHERE rowid > ? ORDER BY rowid LIMIT ${HISTORY_PAGE}
      `).all(after) as StoredMail[];
      if (page.length > 0) yield page;
      if (page.length < HISTORY_PAGE) return;
      after = page[page.length - 1].rid;
    }
  }

  /**
   * Tells the Sent answers the agent sent by itself from the user's own: in the conversation
   * of a mail it answered, or an answer to that mail, dated when it did.
   */
  private autoSentAnswers(): (mail: StoredMail) => boolean {
    const sentAt = new Map<string, number[]>();
    const at = (key: string, seconds: number) => sentAt.set(key, [...sentAt.get(key) ?? [], seconds]);
    for (const { thread, messageId, seconds } of this.db.prepare(`
      SELECT l.thread_id AS thread, e.message_id AS messageId, l.timestamp AS seconds
      FROM user_action_log l LEFT JOIN emails e ON e.id = l.email_id
      WHERE l.source = 'agent_auto' AND l.action_value IN (${AUTO_SENT_VALUES})
    `).all() as Array<{ thread: string | null; messageId: string | null; seconds: number }>) {
      if (thread) at(`thread ${thread}`, seconds);
      if (messageId) at(`answer ${messageIdKey(messageId)}`, seconds);
    }
    if (sentAt.size === 0) return () => false;
    const answered = this.db.prepare('SELECT in_reply_to FROM emails WHERE id = ?').pluck();
    return (mail) => [`thread ${mail.thread_id}`, `answer ${messageIdKey(String(answered.get(mail.id) ?? ''))}`]
      .some((key) => sentAt.get(key)?.some((seconds) => Math.abs(seconds - mail.date) <= AUTO_SENT_WITHIN_SEC));
  }

  /** Files one stored message under each person it went to, when the user wrote it. */
  private writtenMailReader(
    userEmail: string | readonly string[], written: WrittenMailByPerson, isAgents = this.autoSentAnswers(),
  ): (mail: StoredMail, isSent: boolean) => void {
    const own = new Set((typeof userEmail === 'string' ? [userEmail] : userEmail).map((email) => this.normalizeEmailKey(email)));
    const changed = this.db.prepare('SELECT updated_at FROM emails WHERE id = ?').pluck();
    return (mail, isSent) => {
      // Somebody else's mail in a shared Sent folder is not the user's style.
      if (!isSent || !mail.to_address || !own.has(this.normalizeEmailKey(mail.from_address)) || isAgents(mail)) return;
      const people = new Set(parseAddresses(mail.to_address).map((address) => this.normalizeEmailKey(address)));
      if (people.size === 0) return;
      const entry: WrittenMail = { id: mail.id, date: mail.date, changedAt: changed.get(mail.id) as number };
      for (const person of people) {
        const mails = written.get(person);
        if (!mails) written.set(person, [entry]);
        else if (mails.push(entry) >= STYLE_MAILS * 4) written.set(person, latestWritten(mails));
      }
    };
  }

  private writtenMail(userEmail: string): WrittenMailByPerson {
    const written: WrittenMailByPerson = new Map();
    const roles = readMailRoles(this.db);
    const note = this.writtenMailReader(userEmail, written);
    for (const page of this.storedMailPages()) for (const mail of page) note(mail, roles.isSent(mail.tags, mail.folder_id));
    return written;
  }

  /**
   * Check if historical backfill has been done
   */
  isBackfilled(): boolean {
    const row = this.db.prepare("SELECT COUNT(*) as count FROM user_action_log WHERE source = 'history'").get() as { count: number };
    return row.count > 0;
  }

  /**
   * Get summary of learned behavior from history
   */
  getLearningSummary(): {
    totalActions: number;
    fromHistory: number;
    fromLive: number;
    uniqueSenders: number;
    topActions: Array<{ action: string; count: number }>;
  } {
    const total = this.db.prepare(`SELECT COUNT(*) as count FROM user_action_log WHERE ${NOT_BY_THE_AGENT}`).get() as { count: number };
    const history = this.db.prepare("SELECT COUNT(*) as count FROM user_action_log WHERE source = 'history'").get() as { count: number };
    const senders = this.db.prepare(`SELECT COUNT(DISTINCT sender_address) as count FROM user_action_log WHERE sender_address IS NOT NULL AND ${NOT_BY_THE_AGENT}`).get() as { count: number };
    const topActions = this.db.prepare(`
      SELECT action_type as action, COUNT(*) as count
      FROM user_action_log
      WHERE ${NOT_BY_THE_AGENT}
      GROUP BY action_type
      ORDER BY count DESC
      LIMIT 10
    `).all() as Array<{ action: string; count: number }>;

    return {
      totalActions: total.count,
      fromHistory: history.count,
      fromLive: total.count - history.count,
      uniqueSenders: senders.count,
      topActions,
    };
  }

  // ========== Contact Classification ==========

  /**
   * Set contact type for an email address
   */
  setContactType(
    email: string,
    contactType: ContactType,
    confidence: number,
    source: ContactTypeSource,
  ): void {
    if (!CONTACT_TYPES.has(contactType)) throw new Error('Invalid contact type');
    if (!CONTACT_TYPE_SOURCES.has(source)) throw new Error('Invalid contact type source');
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error('Invalid contact type confidence');
    const key = this.normalizeEmailKey(email);
    this.db.transaction(() => {
      const existing = this.db.prepare(`SELECT contact_type_source FROM ${CONTACTS} WHERE email = ?`).get(key) as { contact_type_source: string | null } | undefined;
      if (existing?.contact_type_source === 'user' && source !== 'user') return;
      this.db.prepare(`
        UPDATE ${CONTACTS}
        SET contact_type = ?, contact_type_confidence = ?, contact_type_source = ?, updated_at = ?
        WHERE email = ?
      `).run(contactType, confidence, source, this.now(), key);
      this.db.prepare('UPDATE sender_stats SET contact_type = ? WHERE email = ?').run(contactType, key);
    })();
  }

  /**
   * Add what every stored message of this account says about the people in it
   * to `evidence`, a page per step, so the caller can pause in between. Main
   * passes one map through all accounts before it applies any of it.
   *
   * Reads headers only. The unsubscribe header is stored behind the message's
   * body, so it is read only while its answer can still change something.
   */
  *contactEvidenceSteps(
    userEmail: string | readonly string[], evidence: Map<string, RelationshipEvidence>,
  ): Generator<void, void> {
    const add = this.evidenceReader(userEmail, evidence);
    for (let after = -1; ;) {
      const page = this.db.prepare(`SELECT ${evidenceColumns(conversationFoldersIn(this.db))} FROM emails WHERE rowid > ? ORDER BY rowid LIMIT ${EVIDENCE_PAGE}`)
        .all(after) as EvidenceRow[];
      page.forEach((message) => add(message));
      if (page.length < EVIDENCE_PAGE) return;
      after = page[page.length - 1].rid;
      yield;
    }
  }

  /** The same for a few messages, by id. Returns the people in them, whose category may now differ. */
  addContactEvidence(
    emailIds: readonly string[], userEmail: string | readonly string[], evidence: Map<string, RelationshipEvidence>,
  ): Set<string> {
    const people = new Set<string>();
    const add = this.evidenceReader(userEmail, evidence, people);
    const find = this.db.prepare(`SELECT ${evidenceColumns(conversationFoldersIn(this.db))} FROM emails WHERE id = ?`);
    for (const id of emailIds) {
      const message = find.get(id) as EvidenceRow | undefined;
      if (message) add(message);
    }
    return people;
  }

  private evidenceReader(
    userEmail: string | readonly string[], evidence: Map<string, RelationshipEvidence>, people?: Set<string>,
  ): (message: EvidenceRow) => void {
    const ownAddresses = ownAddressSet(userEmail);
    // A mailbox has far fewer senders than messages: read each spelling once.
    const senders = new Map<string, string | null>();
    const unsubscribe = this.db.prepare('SELECT list_unsubscribe FROM emails WHERE rowid = ?').pluck();
    const about = (email: string): RelationshipEvidence => {
      people?.add(email);
      let known = evidence.get(email);
      if (!known) evidence.set(email, known = emptyRelationshipEvidence());
      return known;
    };
    return (message) => {
      if (!message.counts || !message.from_address) return;
      let sender = senders.get(message.from_address);
      if (sender === undefined) senders.set(message.from_address, sender = classificationAddress(message.from_address));
      if (!sender) return;
      // A forwarded subject is ignored by addRelationshipEvidence.
      if (ownAddresses.has(sender)) {
        for (const recipient of parseAddresses(message.to_address)) {
          addRelationshipEvidence(about(recipient.trim().toLowerCase()), message, true);
        }
        return;
      }
      const known = about(sender);
      addRelationshipEvidence(known, {
        subject: message.subject,
        list_unsubscribe: known.newsletter ? null : unsubscribe.get(message.rid) as string | null,
      }, false);
    };
  }

  /** All of {@link contactEvidenceSteps} at once, without a pause. */
  getContactClassificationEvidence(userEmail: string | readonly string[]): Map<string, RelationshipEvidence> {
    const evidence = new Map<string, RelationshipEvidence>();
    drain(this.contactEvidenceSteps(userEmail, evidence));
    return evidence;
  }

  /**
   * Classify contacts from complete mailbox evidence, keeping user edits
   * authoritative: a group per step, each written whole, so the caller can
   * pause in between. `only` limits it to these addresses. Returns how many
   * categories changed.
   */
  *classifyContactSteps(
    userEmail: string | readonly string[],
    evidence: ReadonlyMap<string, RelationshipEvidence>,
    only?: Iterable<string>,
  ): Generator<void, number> {
    const ownAddresses = ownAddressSet(userEmail);
    const ownDomains = classificationDomains(ownAddresses);
    const classifySome = this.db.transaction((contacts: ContactClassificationRow[]): number => {
      const update = this.db.prepare(`UPDATE ${CONTACTS} SET contact_type = ?, contact_type_confidence = ?,
        contact_type_source = ?, updated_at = ? WHERE email = ? AND COALESCE(contact_type_source, '') != 'user'`);
      // Sync resets too: stale sender classifications must not survive a move
      // back to Unknown in the shared directory.
      const sync = this.db.prepare('UPDATE sender_stats SET contact_type = @type WHERE email = @email AND contact_type IS NOT @type');
      let changed = 0;
      for (const contact of contacts) {
        let type = contact.contact_type ?? 'unknown';
        if (canReclassifyContact(contact)
          && (ownAddresses.size > 0 || contact.contact_type !== 'colleague' || isAutomatedContact(contact.email))) {
          const next = classifyContactRelationship(contact, ownAddresses, ownDomains,
            evidence.get(contact.email.toLowerCase()) ?? emptyRelationshipEvidence());
          if ((contact.contact_type || 'unknown') !== next.type || (contact.contact_type_confidence || 0) !== next.confidence
            || (contact.contact_type_source || 'unset') !== next.source) {
            changed += update.run(next.type, next.confidence, next.source, this.now(), contact.email).changes;
            type = next.type;
          }
        }
        sync.run({ type, email: contact.email });
      }
      return changed;
    });

    const columns = 'email, kind, contact_type, contact_type_source, contact_type_confidence, received_count, sent_count';
    let classified = 0;
    if (only) {
      const addresses = [...only];
      for (let i = 0; i < addresses.length; i += CLASSIFY_PAGE) {
        if (i > 0) yield;
        const some = addresses.slice(i, i + CLASSIFY_PAGE);
        classified += classifySome(this.db.prepare(
          `SELECT ${columns} FROM ${CONTACTS} WHERE email IN (${some.map(() => '?').join(', ')})`,
        ).all(...some) as ContactClassificationRow[]);
      }
      return classified;
    }
    for (let after = ''; ;) {
      const page = this.db.prepare(`SELECT ${columns} FROM ${CONTACTS} WHERE email > ? ORDER BY email LIMIT ${CLASSIFY_PAGE}`)
        .all(after) as ContactClassificationRow[];
      classified += classifySome(page);
      if (page.length < CLASSIFY_PAGE) return classified;
      after = page[page.length - 1].email;
      yield;
    }
  }

  /** All of {@link classifyContactSteps} at once, without a pause. */
  autoClassifyContacts(
    userEmail: string | readonly string[],
    evidence: ReadonlyMap<string, RelationshipEvidence> = this.getContactClassificationEvidence(userEmail),
  ): number {
    return drain(this.classifyContactSteps(userEmail, evidence));
  }

  /**
   * Get contacts by classification type
   */
  getContactsByType(
    contactType: ContactType,
    options: { limit?: number; offset?: number; search?: string } = {},
  ): ClassifiedContact[] {
    const limit = options.limit || 50;
    const offset = options.offset || 0;

    let sql = `
      SELECT c.email, c.name, c.company, c.contact_type, c.contact_type_confidence,
             c.contact_type_source, c.received_count, c.sent_count,
             c.last_inbound_at, c.last_outbound_at, c.avg_response_time_sec,
             c.thread_count, c.needs_response, c.is_favorite
      FROM ${CONTACTS} c
      WHERE c.contact_type = ?
    `;
    const params: any[] = [contactType];

    if (options.search) {
      sql += ` AND (c.email LIKE ? OR c.name LIKE ? OR c.company LIKE ?)`;
      const s = `%${options.search}%`;
      params.push(s, s, s);
    }

    sql += ` ORDER BY c.last_seen DESC LIMIT ? OFFSET ?`;
    params.push(limit, offset);

    const rows = this.db.prepare(sql).all(...params) as any[];
    return rows.map(r => this.rowToClassifiedContact(r));
  }

  /**
   * Get contact type counts
   */
  getContactTypeCounts(): Record<ContactType, number> {
    const rows = this.db.prepare(`
      SELECT COALESCE(NULLIF(contact_type, ''), 'unknown') AS contact_type, COUNT(*) as count
      FROM ${CONTACTS}
      WHERE ${SQL_LISTED_CONTACT}
      GROUP BY COALESCE(NULLIF(contact_type, ''), 'unknown')
    `).all() as { contact_type: string; count: number }[];

    const counts: Record<string, number> = {};
    for (const r of rows) {
      counts[r.contact_type || 'unknown'] = r.count;
    }
    return counts as Record<ContactType, number>;
  }

  /**
   * Get contacts awaiting user response
   */
  getContactsNeedingResponse(limit = 50): ClassifiedContact[] {
    const rows = this.db.prepare(`
      SELECT c.email, c.name, c.company, c.contact_type, c.contact_type_confidence,
             c.contact_type_source, c.received_count, c.sent_count,
             c.last_inbound_at, c.last_outbound_at, c.avg_response_time_sec,
             c.thread_count, c.needs_response, c.is_favorite
      FROM ${CONTACTS} c
      WHERE c.needs_response = 1
      ORDER BY c.last_inbound_at DESC
      LIMIT ?
    `).all(limit) as any[];
    return rows.map(r => this.rowToClassifiedContact(r));
  }

  /**
   * Update needs_response flag based on latest action log
   * A contact needs response if their last email to us has no reply from us after it
   */
  refreshNeedsResponse(): number {
    // Mark contacts as needing response where their latest inbound has no subsequent outbound
    const result = this.db.prepare(`
      UPDATE ${CONTACTS} SET needs_response = 1, last_inbound_at = (
        SELECT MAX(a.timestamp) FROM user_action_log a
        WHERE a.sender_address = contacts.email AND a.action_type = 'read'
      )
      WHERE email IN (
        SELECT DISTINCT a.sender_address FROM user_action_log a
        WHERE a.action_type = 'read' AND a.sender_address IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM user_action_log b
            WHERE b.sender_address = a.sender_address
              AND b.action_type IN ('reply', 'reply_all')
              AND b.timestamp > a.timestamp
          )
          AND a.timestamp > (CAST(strftime('%s', 'now') AS INTEGER) - 604800)
      ) AND contact_type NOT IN ('automated', 'newsletter')
    `).run();

    // Clear needs_response for contacts we've replied to
    this.db.prepare(`
      UPDATE ${CONTACTS} SET needs_response = 0
      WHERE needs_response = 1 AND email IN (
        SELECT DISTINCT sender_address FROM user_action_log
        WHERE action_type IN ('reply', 'reply_all')
          AND timestamp > (CAST(strftime('%s', 'now') AS INTEGER) - 604800)
      )
    `).run();

    return result.changes;
  }

  /**
   * Get waiting actions — emails where user was the last to receive and hasn't acted
   */
  getWaitingUserActions(limit = 50): Array<{
    emailId: string;
    subject: string;
    fromAddress: string;
    fromName: string | null;
    contactType: ContactType;
    receivedAt: number;
    waitingSeconds: number;
  }> {
    const now = Math.floor(Date.now() / 1000);
    const rows = this.db.prepare(`
      SELECT e.id as email_id, e.subject, e.from_address, e.from_name,
             COALESCE(c.contact_type, 'unknown') as contact_type,
             e.date as received_at,
             (? - e.date) as waiting_seconds
      FROM emails e
      LEFT JOIN ${CONTACTS} c ON LOWER(e.from_address) = c.email
      WHERE instr(e.tags, '|read|') = 0
        AND e.date > (? - 604800)
        AND ${notInExcludedFolderClause('e', conversationFoldersIn(this.db))}
        AND COALESCE(c.contact_type, 'unknown') NOT IN ('automated', 'newsletter')
      ORDER BY
        CASE COALESCE(c.contact_type, 'unknown')
          WHEN 'existing_customer' THEN 0
          WHEN 'potential_customer' THEN 1
          WHEN 'colleague' THEN 2
          WHEN 'vendor' THEN 3
          WHEN 'personal' THEN 4
          ELSE 5
        END,
        e.date DESC
      LIMIT ?
    `).all(now, now, limit) as any[];

    return rows.map(r => ({
      emailId: r.email_id,
      subject: r.subject || '(No subject)',
      fromAddress: r.from_address,
      fromName: r.from_name,
      contactType: r.contact_type as ContactType,
      receivedAt: r.received_at,
      waitingSeconds: r.waiting_seconds,
    }));
  }

  // ========== Private Helpers ==========

  private incrementSenderMetric(senderEmail: string, actionType: UserActionType, timestamp: number): void {
    const dayStart = Math.floor(timestamp / 86400) * 86400;
    const id = `sdm-${this.normalizeEmailKey(senderEmail)}-${dayStart}`;

    const columnMap: Record<string, string> = {
      read: 'read_count',
      reply: 'replied_count',
      reply_all: 'replied_count',
      delete: 'deleted_count',
      archive: 'archived_count',
    };

    const column = columnMap[actionType];
    if (!column) return;

    // Upsert with increment
    this.db.prepare(`
      INSERT INTO sender_daily_metrics (id, sender_email, date, ${column})
      VALUES (?, ?, ?, 1)
      ON CONFLICT(sender_email, date) DO UPDATE SET
        ${column} = ${column} + 1
    `).run(id, this.normalizeEmailKey(senderEmail), dayStart);
  }

  private rowToActionLog(row: any): UserActionLog {
    return {
      id: row.id,
      emailId: row.email_id,
      threadId: row.thread_id,
      actionType: row.action_type,
      actionValue: row.action_value,
      source: row.source,
      senderAddress: row.sender_address,
      timestamp: row.timestamp,
      createdAt: row.created_at,
    };
  }

  private rowToDecision(row: any): AgentDecision {
    return {
      id: row.id,
      emailId: row.email_id,
      threadId: row.thread_id,
      senderAddress: row.sender_address,
      proposedAction: row.proposed_action,
      proposedValue: row.proposed_value,
      confidence: row.confidence,
      reasoning: row.reasoning,
      status: row.status,
      actualAction: row.actual_action,
      userFeedback: row.user_feedback,
      proposedAt: row.proposed_at,
      resolvedAt: row.resolved_at,
      createdAt: row.created_at,
      draftBody: row.draft_body || undefined,
      draftSubject: row.draft_subject || undefined,
      draftReasoning: row.draft_reasoning || undefined,
    };
  }

  private rowToSenderMetrics(row: any): SenderDailyMetrics {
    return {
      id: row.id,
      senderEmail: row.sender_email,
      date: row.date,
      receivedCount: row.received_count,
      readCount: row.read_count,
      repliedCount: row.replied_count,
      deletedCount: row.deleted_count,
      archivedCount: row.archived_count,
      avgResponseTimeSec: row.avg_response_time_sec,
      createdAt: row.created_at,
    };
  }

  private rowToPipelineEvent(row: any): PipelineEventLog {
    return {
      id: row.id,
      eventType: row.event_type,
      emailId: row.email_id,
      threadId: row.thread_id,
      data: row.data,
      timestamp: row.timestamp,
      createdAt: row.created_at,
    };
  }

  private rowToClassifiedContact(row: any): ClassifiedContact {
    return {
      email: row.email,
      name: row.name,
      company: row.company,
      contactType: row.contact_type || 'unknown',
      contactTypeConfidence: row.contact_type_confidence || 0,
      contactTypeSource: row.contact_type_source || 'unset',
      receivedCount: row.received_count || 0,
      sentCount: row.sent_count || 0,
      lastInboundAt: row.last_inbound_at,
      lastOutboundAt: row.last_outbound_at,
      avgResponseTimeSec: row.avg_response_time_sec,
      threadCount: row.thread_count || 0,
      needsResponse: row.needs_response === 1,
      isFavorite: row.is_favorite === 1,
    };
  }
}
