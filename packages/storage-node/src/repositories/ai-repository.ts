// AI Repository - Tags-based (v2)
// All category queries use instr(tags, '|slug|') — zero JOINs, no junction tables

import type { EmailRecord } from '@sarvinbox/core';
import { automaticCategorizationDeferred, categoryLogLabel, categorySlug, generatedCategorySlug, createLogger, existingCategoryClassification, getLogLevel, independentImportance, isSpamProtectedEmail, parseCategorySelection, RESERVED_TAG_NAMES, setLogLevel } from '@sarvinbox/core';
import Database from 'better-sqlite3';

import { createMigrationManager } from '../migrations';
import { attachSharedContacts } from '../shared-contacts';
import type {
  EmailAICategory,
  AICategoryCounts,
  SpammerRecord,
  ThreadSummaryRecord,
  CategoryDefinition,
  DynamicCategoryCounts,
} from '../sqlite-storage';

import { automaticCategoryClause, bulkEligibleClause, hasBodyClause, notInExcludedFolderClause } from './agent-eligibility';
import { BaseRepository, type DatabaseAccessor } from './base-repository';
import { addTag, removeTag, parseTags, hasTag } from './email-repository';
import { hasTagClause } from './tag-membership';
import { conversationFoldersIn, listDateSql, notSnoozedSql, ownFoldersExclusion, threadMetaSharedSql } from './thread-sql';
const logger = createLogger('ai-repository');

type SpamFolderRecord = { id: string; path: string; specialUse: string | null };

function categoryWriteIsBlocked(row: { tags?: string | null; folder_id?: string; spam_user_verdict?: 'spam' | 'ham' | null; server_categories?: string | null; manual_categories?: string | null; gmail_categories_pending?: number; gmail_important?: number | null }, spamFolders: readonly SpamFolderRecord[]): boolean {
  const email = {
    serverCategories: parseCategorySelection(row.server_categories), manualCategories: parseCategorySelection(row.manual_categories),
    gmailCategoriesPending: row.gmail_categories_pending === 1,
    gmailImportant: row.gmail_important == null ? null : row.gmail_important === 1,
  };
  if (isSpamProtectedEmail({ tags: row.tags, spamUserVerdict: row.spam_user_verdict })) return true;
  const memberships = parseTags(row.tags || '');
  // Provider membership remains protected even after a local ham verdict. Use
  // exact folder paths so a similarly named custom label cannot masquerade as Spam.
  if (spamFolders.some((folder) => row.folder_id === folder.id || memberships.includes(folder.path))) return true;
  return !!existingCategoryClassification(email) || automaticCategorizationDeferred(email);
}

/**
 * Whether the AI's spam call may tag the row. Not when the user has said
 * "Not spam" — or trusts the sender, which stores the same verdict at ingest:
 * their word outranks the model's as it outranks the filter's, and a tag here
 * would pull the message back under the spam shield.
 */
export function aiMayTagSpam(isSpam: boolean, userVerdict: string | null | undefined): boolean {
  return isSpam && userVerdict !== 'ham';
}

/**
 * The categories of a new, empty mailbox. Read from one built for the purpose: their
 * texts live in schema.sql and in the migrations that changed them since, and a third
 * copy of them here would fall behind.
 */
function originalCategoryDefinitions(read: (row: any) => CategoryDefinition): CategoryDefinition[] {
  const db = new Database(':memory:');
  // Building it runs every migration there is, each of which reports itself: some two hundred
  // lines about a mailbox that does not exist. Nothing else runs until the level is back.
  const level = getLogLevel();
  if (level !== 'error') setLogLevel('warn');
  try {
    attachSharedContacts(db, '');
    createMigrationManager(db).migrate();
    return db.prepare('SELECT * FROM ai_category_definitions').all().map(read);
  } finally {
    setLogLevel(level);
    db.close();
  }
}

/** Mail that has any one of these tags. */
const memberOf = (tags: readonly string[]): { sql: string; params: readonly string[] } =>
  ({ sql: `(${tags.map(() => "instr(tags, '|' || ? || '|') > 0").join(' OR ')})`, params: tags });

/**
 * Repository for AI-related operations — tags-based
 */
export class AIRepository extends BaseRepository {
  constructor(
    getDb: DatabaseAccessor,
    private rowToEmailRecord: (row: any) => EmailRecord
  ) {
    super(getDb);
  }

  /**
   * SQL fragment excluding the never-categorized folders, as a run of `AND`
   * terms ready to drop into an existing WHERE.
   *
   * Built from the SHARED list rather than a second hand-written copy: this one
   * decides what the category chips and views SHOW, while the pipeline's
   * selector decides what the AI SPENDS A CALL ON. When the two lists drifted,
   * the AI categorised drafts and sent mail that these queries then filtered
   * straight back out — work paid for and never seen.
   *
   * What is shown also leaves out the account's own Trash, Spam and Drafts
   * folders by their role, and mail that is snoozed: the lists and their counts
   * take both from here.
   */
  private get excludeSpecialFolders(): string {
    return `AND ${notInExcludedFolderClause().split(' AND ').join('\n      AND ')}
      ${ownFoldersExclusion('tags', conversationFoldersIn(this.db))} AND ${notSnoozedSql()}`;
  }

  /** Small role snapshot per transaction, never an extra folder query per email in a batch. */
  private spamFolders(): SpamFolderRecord[] {
    return (this.db.prepare('SELECT id, path, special_use AS specialUse FROM folders').all() as SpamFolderRecord[])
      .filter((folder) => isSpamProtectedEmail({}, folder));
  }

  // ========== AI Categories (via tags) ==========

  /**
   * Save email categories by updating tags on the emails table
   */
  saveEmailCategories(
    emailId: string,
    categories: { slug: string; confidence: number }[],
    isSpam: boolean,
    reasoning: string,
    processedAt: number,
    confidence: number,
  ): void {
    const txn = this.db.transaction(() => {
      // Get current tags
      const row = this.db.prepare('SELECT tags, folder_id, spam_user_verdict, server_categories, manual_categories, gmail_categories_pending, gmail_important, manual_important FROM emails WHERE id = ?').get(emailId) as any;
      if (!row || categoryWriteIsBlocked(row, this.spamFolders())) return;

      let tags = row.tags || '||';

      // Get all known category slugs to remove old ones first
      const allCats = this.db.prepare('SELECT slug FROM ai_category_definitions').all() as { slug: string }[];
      for (const cat of allCats) {
        tags = removeTag(tags, cat.slug);
      }
      tags = removeTag(tags, 'spam');

      // Add new category tags
      for (const cat of categories) {
        tags = addTag(tags, cat.slug);
      }
      if (aiMayTagSpam(isSpam, row.spam_user_verdict)) {
        tags = addTag(tags, 'spam');
      }

      const marker = independentImportance({ gmailImportant: row.gmail_important == null ? null : row.gmail_important === 1,
        manualImportant: row.manual_important == null ? null : row.manual_important === 1 });
      if (marker !== null) tags = marker ? addTag(tags, 'important') : removeTag(tags, 'important');

      // Update email: tags + AI metadata
      this.db.prepare(`
        UPDATE emails SET
          tags = ?,
          ai_reasoning = ?,
          ai_confidence = ?,
          ai_processed_at = ?
        WHERE id = ?
      `).run(tags, reasoning || null, confidence, processedAt, emailId);
    });
    txn();
  }

  /**
   * Batch version of saveEmailCategories
   */
  saveEmailCategoriesBatch(batch: Array<{
    emailId: string;
    categories: { slug: string; confidence: number }[];
    isSpam: boolean;
    reasoning: string;
    processedAt: number;
    confidence: number;
  }>): number {
    const allCats = this.db.prepare('SELECT slug FROM ai_category_definitions').all() as { slug: string }[];
    const catSlugs = allCats.map(c => c.slug);

    const txn = this.db.transaction((items: typeof batch) => {
      const selectStmt = this.db.prepare('SELECT tags, folder_id, spam_user_verdict, server_categories, manual_categories, gmail_categories_pending, gmail_important, manual_important FROM emails WHERE id = ?');
      // Also stamp agent_status='done' + agent_at (mirroring markAgentDone) so
      // the unified pipeline's poll — which selects agent_status='pending' —
      // treats bulk/propagated categorization as complete and does NOT re-send
      // these emails to the LLM within 30s (double cost).
      // label_status='pending' so the category-label drain mirrors these to the
      // connected account. Bulk + propagation categorization flow through here and
      // previously never set it, so those mails were only ever labeled if they
      // happened to fall in the legacy INBOX+recent NULL window — the coverage gap.
      // Failure counts back to 0: a count on a finished email means it was closed without
      // a verdict, and requeueGivenUpForAgent would send it to the AI again.
      const updateStmt = this.db.prepare(`
        UPDATE emails SET tags = ?, ai_reasoning = ?, ai_confidence = ?, ai_processed_at = ?,
          agent_status = 'done', agent_at = ?, label_status = 'pending',
          ai_agent_failure_count = 0, ai_parse_failure_count = 0 WHERE id = ?
      `);

      const spamFolders = this.spamFolders();
      let updated = 0;
      for (const item of items) {
        const row = selectStmt.get(item.emailId) as any;
        // Recheck inside the write transaction: sync/user edits may arrive while
        // a provider call is in flight, or a linked account may propagate later.
        if (!row || categoryWriteIsBlocked(row, spamFolders)) continue;

        let tags = row.tags || '||';

        // Remove all existing category tags
        for (const slug of catSlugs) {
          tags = removeTag(tags, slug);
        }
        tags = removeTag(tags, 'spam');

        // Add new
        for (const cat of item.categories) {
          tags = addTag(tags, cat.slug);
        }
        if (aiMayTagSpam(item.isSpam, row.spam_user_verdict)) {
          tags = addTag(tags, 'spam');
        }

        const marker = independentImportance({ gmailImportant: row.gmail_important == null ? null : row.gmail_important === 1,
          manualImportant: row.manual_important == null ? null : row.manual_important === 1 });
        if (marker !== null) tags = marker ? addTag(tags, 'important') : removeTag(tags, 'important');
        const result = updateStmt.run(tags, item.reasoning || null, item.confidence, item.processedAt, item.processedAt, item.emailId);
        updated += result.changes;
      }
      return updated;
    });
    return txn(batch);
  }

  /**
   * Upsert email AI category (legacy compat — converts to tags)
   */
  async upsertCategory(category: EmailAICategory): Promise<void> {
    const slugMap: Record<string, boolean> = {
      important: category.isImportant,
      spam: category.isSpam,
      reminders: category.isReminder,
      waiting_reply: category.isWaitingReply,
      needs_response: category.isNeedsResponse,
      meeting: category.isMeetingRelated,
      invoice: category.isInvoiceBilling,
    };

    const cats = Object.entries(slugMap)
      .filter(([, v]) => v)
      .map(([slug]) => ({ slug, confidence: category.confidence }));

    this.saveEmailCategories(
      category.emailId,
      cats,
      category.isSpam,
      category.reasoning || '',
      category.processedAt,
      category.confidence,
    );
  }

  /**
   * Get AI category for an email (reconstructed from tags)
   */
  async getCategory(emailId: string): Promise<EmailAICategory | null> {
    const row = this.db
      .prepare('SELECT id, thread_id, tags, ai_reasoning, ai_confidence, ai_processed_at FROM emails WHERE id = ?')
      .get(emailId) as any;

    if (!row || !row.ai_processed_at) return null;

    const tags = row.tags || '||';
    return {
      id: `ai-cat-${row.id}`,
      emailId: row.id,
      threadId: row.thread_id,
      isImportant: hasTag(tags, 'important'),
      isSpam: hasTag(tags, 'spam'),
      isReminder: hasTag(tags, 'reminders'),
      isWaitingReply: hasTag(tags, 'waiting_reply'),
      isNeedsResponse: hasTag(tags, 'needs_response'),
      isMeetingRelated: hasTag(tags, 'meeting'),
      isInvoiceBilling: hasTag(tags, 'invoice'),
      reasoning: row.ai_reasoning,
      confidence: row.ai_confidence,
      processedAt: row.ai_processed_at,
    };
  }

  /**
   * Remove AI category tags from email
   */
  async removeCategory(emailId: string): Promise<void> {
    const row = this.db.prepare('SELECT tags FROM emails WHERE id = ?').get(emailId) as any;
    if (!row) return;

    let tags = row.tags || '||';
    const allCats = this.db.prepare('SELECT slug FROM ai_category_definitions').all() as { slug: string }[];
    for (const cat of allCats) {
      tags = removeTag(tags, cat.slug);
    }
    tags = removeTag(tags, 'spam');

    // label_status='pending' so the drain reconciles the account labels — i.e.
    // strips the category label(s) we just removed. Without this, removing a
    // category in the app left the Gmail/IMAP label behind forever.
    this.db.prepare('UPDATE emails SET tags = ?, ai_reasoning = NULL, ai_confidence = 0, ai_processed_at = NULL, label_status = \'pending\' WHERE id = ?')
      .run(tags, emailId);
  }

  /**
   * Get emails by AI category (via tags)
   */
  async getEmailsByCategory(
    categorySlug: string,
    options: { limit?: number; offset?: number } = {}
  ): Promise<EmailRecord[]> {
    const limit = options.limit || 50;
    const offset = options.offset || 0;

    const rows = this.db
      .prepare(`
        SELECT ${this.emailSelect()} FROM emails
        WHERE instr(tags, '|' || ? || '|') > 0
          ${this.excludeSpecialFolders}
        ORDER BY date DESC
        LIMIT ? OFFSET ?
      `)
      .all(categorySlug, limit, offset) as any[];

    return rows.map(row => this.rowToEmailRecord(row));
  }

  /**
   * Get AI category counts (unread emails only) — tags-based
   */
  async getCategoryCounts(): Promise<AICategoryCounts> {
    const row = this.db
      .prepare(`
        SELECT
          SUM(CASE WHEN instr(tags, '|important|') > 0 AND instr(tags, '|read|') = 0 THEN 1 ELSE 0 END) as important,
          SUM(CASE WHEN instr(tags, '|reminders|') > 0 AND instr(tags, '|read|') = 0 THEN 1 ELSE 0 END) as reminders,
          SUM(CASE WHEN instr(tags, '|waiting_reply|') > 0 AND instr(tags, '|read|') = 0 THEN 1 ELSE 0 END) as waiting_reply,
          SUM(CASE WHEN instr(tags, '|needs_response|') > 0 AND instr(tags, '|read|') = 0 THEN 1 ELSE 0 END) as needs_response,
          SUM(CASE WHEN instr(tags, '|meeting|') > 0 AND instr(tags, '|read|') = 0 THEN 1 ELSE 0 END) as meeting,
          SUM(CASE WHEN instr(tags, '|invoice|') > 0 AND instr(tags, '|read|') = 0 THEN 1 ELSE 0 END) as invoice
        FROM emails
        WHERE 1=1
          ${this.excludeSpecialFolders}
      `)
      .get() as any;

    return {
      important: row?.important || 0,
      reminders: row?.reminders || 0,
      waitingReply: row?.waiting_reply || 0,
      needsResponse: row?.needs_response || 0,
      meeting: row?.meeting || 0,
      invoice: row?.invoice || 0,
    };
  }

  /**
   * Get emails without AI processing
   */
  async getEmailsWithoutCategory(limit: number = 100): Promise<EmailRecord[]> {
    const rows = this.db
      // `clean_body != '' OR raw_body != ''` used to be spelled out here. After
      // migration 73 those inline columns are NULL on a relocated row and `NULL != ''`
      // is NULL, not true — so this query would have returned NOTHING and the AI
      // pipeline would have gone quietly idle on a fully-synced mailbox. The shared
      // clause reads the lengths (or the relocated body) instead.
      .prepare(`
        SELECT ${this.emailSelect()} FROM emails
        WHERE ai_processed_at IS NULL
          AND ${automaticCategoryClause()}
          AND ${hasBodyClause('', this.bodyLengthsReady())}
        ORDER BY date DESC LIMIT ?
      `)
      .all(limit) as any[];
    return rows.map(row => this.rowToEmailRecord(row));
  }

  /**
   * Update email importance score
   */
  async updateImportance(emailId: string, score: number, source: 'rule' | 'ai' | 'user'): Promise<void> {
    this.db.prepare('UPDATE emails SET importance_score = ?, importance_source = ? WHERE id = ?')
      .run(score, source, emailId);
  }

  /**
   * Update email auth status
   */
  async updateAuthStatus(emailId: string, authStatus: string): Promise<void> {
    this.db.prepare('UPDATE emails SET auth_status = ? WHERE id = ?').run(authStatus, emailId);
  }

  /**
   * Get emails needing processing
   */
  async getEmailsNeedingProcessing(limit: number = 100): Promise<EmailRecord[]> {
    const rows = this.db
      // Same NULL-comparison trap as getEmailsWithoutCategory — see the note there.
      .prepare(`
        SELECT ${this.emailSelect()} FROM emails
        WHERE (importance_source = 'none' OR importance_source IS NULL)
          AND ${hasBodyClause('', this.bodyLengthsReady())}
        ORDER BY date DESC LIMIT ?
      `)
      .all(limit) as any[];
    return rows.map(row => this.rowToEmailRecord(row));
  }

  // ========== Dynamic Category Definitions ==========

  getCategoryDefinitions(): CategoryDefinition[] {
    const rows = this.db
      .prepare('SELECT * FROM ai_category_definitions ORDER BY sort_order ASC, slug ASC')
      .all() as any[];
    return rows.map(row => this.rowToCategoryDefinition(row));
  }

  getEnabledCategoryDefinitions(): CategoryDefinition[] {
    const rows = this.db
      .prepare('SELECT * FROM ai_category_definitions WHERE is_enabled = 1 ORDER BY sort_order ASC, slug ASC')
      .all() as any[];
    return rows.map(row => this.rowToCategoryDefinition(row));
  }

  upsertCategoryDefinition(def: Partial<CategoryDefinition> & { slug: string }): void {
    this.db.prepare(`
      INSERT INTO ai_category_definitions (slug, name, description, prompt, icon, color, sort_order, is_system, is_enabled, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%s', 'now'))
      ON CONFLICT(slug) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        prompt = excluded.prompt,
        icon = excluded.icon,
        color = excluded.color,
        sort_order = excluded.sort_order,
        is_enabled = excluded.is_enabled,
        updated_at = strftime('%s', 'now')
    `).run(
      def.slug,
      def.name || def.slug,
      def.description || null,
      def.prompt || '',
      def.icon || 'Tag',
      def.color || 'blue',
      def.sortOrder ?? 0,
      def.isSystem ? 1 : 0,
      def.isEnabled !== false ? 1 : 0,
    );
  }

  /**
   * Add a category of the user's own. Never touches one that exists: with a name that is
   * taken, or reads the same ("Needs response!"), it adds nothing and answers whose it is.
   * An added one gets the last place and a tag that nothing else uses.
   */
  createCategoryDefinition(input: Pick<CategoryDefinition, 'name' | 'prompt'> & Partial<Pick<CategoryDefinition, 'description' | 'icon' | 'color'>>):
    { created: CategoryDefinition } | { takenBy: string } {
    return this.db.transaction(() => {
      const name = input.name.normalize('NFC').trim();
      const wanted = categorySlug(name);
      const same = (text: string) => text.normalize('NFC').trim().toLowerCase();
      const existing = this.getCategoryDefinitions();
      const taken = existing.find((def) => same(def.name) === same(name) || (wanted !== '' && def.slug === wanted));
      if (taken) return { takenBy: taken.name };
      const slug = wanted && !this.tagIsUsed(wanted) ? wanted : generatedCategorySlug(name);
      this.upsertCategoryDefinition({ ...input, slug, name, isSystem: false, isEnabled: true,
        sortOrder: Math.max(0, ...existing.map((def) => def.sortOrder)) + 1 });
      return { created: this.getCategoryDefinitions().find((def) => def.slug === slug)! };
    })();
  }

  /** Whether a tag of this name says something else on a message: a flag, a folder, a label. */
  private tagIsTheApps(tag: string): boolean {
    return RESERVED_TAG_NAMES.includes(tag) || tag === 'uncategorized'
      || !!this.db.prepare('SELECT 1 FROM folders WHERE path = ? UNION ALL SELECT 1 FROM labels WHERE name = ?').get(tag, tag);
  }

  /** The above, or mail that carries it (a deleted category of an older version left its tag behind). */
  private tagIsUsed(tag: string): boolean {
    return this.tagIsTheApps(tag) || this.mailCarries(tag);
  }

  private mailCarries(tag: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM email_tags WHERE tag = ? LIMIT 1').get(tag);
  }

  /** Delete a category of the user's own and take it off all mail; a built-in one stays. */
  deleteCategoryDefinition(slug: string): boolean {
    return this.db.transaction(() => {
      const deleted = this.db.prepare('DELETE FROM ai_category_definitions WHERE slug = ? AND is_system = 0').run(slug).changes > 0;
      // An older version let a category be called "Read" or like a folder: that tag is not
      // the category's to take away.
      if (deleted && !this.tagIsTheApps(slug) && this.mailCarries(slug)) this.removeCategoryFromMail(slug);
      return deleted;
    })();
  }

  private removeCategoryFromMail(slug: string): void {
    const tag = `|${slug}|`;
    // `|a|x|b|` becomes `|a|b|`; a string that held nothing else becomes the empty `||`.
    const without = (column: string) => `CASE WHEN ${column} = @tag THEN '||' ELSE replace(${column}, @tag, '|') END`;
    this.db.prepare(`
      UPDATE emails SET
        tags = ${without('tags')},
        ai_categories = ${without('ai_categories')},
        manual_categories = CASE WHEN json_valid(manual_categories)
          THEN (SELECT json_group_array(value) FROM json_each(manual_categories) WHERE value <> @slug)
          ELSE manual_categories END
      WHERE ${hasTagClause().replace('?', '@slug')}
    `).run({ slug, tag });
  }

  /**
   * Put a built-in category's name, description, instructions and look back as this
   * version ships them. Whether it is switched on is the user's choice and stays. Null for
   * a category that is not built in.
   */
  restoreCategoryDefinition(slug: string): CategoryDefinition | null {
    const current = this.getCategoryDefinitions().find((def) => def.slug === slug);
    if (!current?.isSystem) return null;
    const original = originalCategoryDefinitions((row) => this.rowToCategoryDefinition(row)).find((def) => def.slug === slug);
    if (!original) return null;
    this.upsertCategoryDefinition({ ...original, isEnabled: current.isEnabled });
    return { ...original, isEnabled: current.isEnabled };
  }

  toggleCategoryDefinition(slug: string, enabled: boolean): void {
    this.db.prepare(
      'UPDATE ai_category_definitions SET is_enabled = ?, updated_at = strftime(\'%s\', \'now\') WHERE slug = ?'
    ).run(enabled ? 1 : 0, slug);
  }

  /**
   * Get category mail with LIMIT/OFFSET measured in conversations. Only matching
   * members are hydrated, so other folders or categories cannot leak into a tab.
   * `orTags`: mail with one of these is a member too (a label's folders on the server).
   */
  async getEmailsByDynamicCategory(
    categorySlug: string,
    options: { limit?: number; offset?: number; folderId?: string; orTags?: readonly string[] } = {}
  ): Promise<EmailRecord[]> {
    const limit = options.limit || 50;
    const offset = options.offset || 0;
    // A slug can be made from a name the user typed: logged as its label.
    logger.info(`[AIRepo] getEmailsByDynamicCategory(category=${categoryLogLabel(categorySlug, categorySlug === 'uncategorized')}, limit=${limit}, offset=${offset}, folderId=${options.folderId || 'all'})`);

    if (categorySlug === 'uncategorized') {
      // Category membership is independent of processing state: never-attempted,
      // skipped and valid empty verdicts all need a visible place in the list.
      // Exclude every defined category, including disabled but still-tagged ones.
      const allCats = this.db.prepare('SELECT slug FROM ai_category_definitions').all() as { slug: string }[];
      const excludeConditions = allCats
        .map(() => `AND instr(tags, '|' || ? || '|') = 0`)
        .join('\n        ');
      const params: any[] = [...allCats.map(c => c.slug)];

      let folderCondition = '';
      if (options.folderId) {
        const folder = this.db.prepare('SELECT path FROM folders WHERE id = ?').get(options.folderId) as any;
        if (!folder) return [];
        folderCondition = `AND instr(tags, '|' || ? || '|') > 0`;
        params.push(folder.path);
      }

      return this.pageCategoryThreads(`instr(tags, '|spam|') = 0
          ${this.excludeSpecialFolders}
          ${excludeConditions}
          ${folderCondition}`, params, limit, offset);
    }

    const member = memberOf([categorySlug, ...(options.orTags ?? [])]);
    const params: any[] = [...member.params];
    let folderCondition = '';

    if (options.folderId) {
      const folder = this.db.prepare('SELECT path FROM folders WHERE id = ?').get(options.folderId) as any;
      if (!folder) return [];
      folderCondition = `AND instr(tags, '|' || ? || '|') > 0`;
      params.push(folder.path);
    }

    return this.pageCategoryThreads(`${member.sql}
        ${this.excludeSpecialFolders}
        ${folderCondition}`, params, limit, offset);
  }

  /**
   * One page of a category tab, whole conversations at a time. The rows carry
   * the same conversation metadata as the folder list and search
   * ({@link threadMetaSharedSql}): the "(N)", the senders, and the "Draft"
   * label and star of the conversation. Without it, a conversation with a
   * draft reply showed "Draft" in the inbox and in search but not in its
   * category tab.
   */
  private pageCategoryThreads(where: string, params: any[], limit: number, offset: number): EmailRecord[] {
    const threadMeta = threadMetaSharedSql(conversationFoldersIn(this.db));
    const rows = this.db.prepare(`
      WITH matching AS (
        SELECT id, COALESCE(NULLIF(thread_id, ''), id) AS conversation_id, ${listDateSql('emails')} AS date
        FROM emails WHERE ${where}
      ), page AS (
        SELECT conversation_id, MAX(date) AS latest_date
        FROM matching GROUP BY conversation_id
        ORDER BY latest_date DESC, conversation_id DESC
        LIMIT ? OFFSET ?
      )
      SELECT ${this.emailSelect()}, ${threadMeta} FROM emails
      INNER JOIN matching ON matching.id = emails.id
      INNER JOIN page ON page.conversation_id = matching.conversation_id
      ORDER BY page.latest_date DESC, page.conversation_id DESC, emails.date DESC, emails.id DESC
    `).all(...params, limit, offset) as any[];
    return rows.map(row => this.rowToEmailRecord(row));
  }

  /** How many conversations {@link getEmailsByDynamicCategory} pages through for a label or a category: the same mail, counted. */
  countEmailsByDynamicCategory(slug: string, orTags: readonly string[] = []): number {
    const member = memberOf([slug, ...orTags]);
    const row = this.db.prepare(`
      SELECT COUNT(DISTINCT COALESCE(NULLIF(thread_id, ''), id)) AS count
      FROM emails WHERE ${member.sql} ${this.excludeSpecialFolders}
    `).get(...member.params) as { count: number };
    return row.count;
  }

  /**
   * Per-category conversation counts. TWO deliberately
   * different numbers share this one query, selected by `mode`:
   *   - `'unread'` (DEFAULT): the CHIP badge — conversations with matching UNREAD
   *     mail. Several unread replies in one conversation count once.
   *   - `'total'`: the category VIEW's "1–N of total" pagination denominator —
   *     ALL conversations (read + unread), the same set getEmailsByDynamicCategory pages
   *     over, so the pager can't point past the end.
   * Both share the SAME category-set, excludeSpecialFolders and folder scope, so
   * the only difference is the unread filter. Chip (unread) and pager (total) are
   * INTENTIONALLY distinct — do not "reconcile" them.
   */
  getDynamicCategoryCounts(folderId?: string, mode: 'unread' | 'total' = 'unread'): DynamicCategoryCounts {
    const definitions = this.db.prepare('SELECT slug, is_enabled FROM ai_category_definitions').all() as { slug: string; is_enabled: number }[];
    const counts: DynamicCategoryCounts = { uncategorized: 0 };
    for (const { slug, is_enabled } of definitions) if (is_enabled === 1) counts[slug] = 0;

    const params: Record<string, string> = {};
    let folderCondition = '';
    if (folderId) {
      const folder = this.db.prepare('SELECT path FROM folders WHERE id = ?').get(folderId) as { path: string } | undefined;
      if (!folder) return counts;
      folderCondition = 'AND instr(tags, @folder) > 0';
      params.folder = `|${folder.path}|`;
    }

    // ONE pass over the mailbox for all pills: a pass per category, every 30
    // seconds, was a visible hitch on a large mailbox. The same conversation key
    // as the page query keeps replies from inflating either the badge or the
    // pagination denominator. Unthreaded mail stands alone.
    const conversation = "COALESCE(NULLIF(thread_id, ''), id)";
    const inCategory = (index: number) => `instr(tags, @slug${index}) > 0`;
    const columns: string[] = [];
    definitions.forEach(({ slug, is_enabled }, index) => {
      params[`slug${index}`] = `|${slug}|`;
      if (is_enabled === 1) columns.push(`COUNT(DISTINCT CASE WHEN ${inCategory(index)} THEN ${conversation} END) AS c${index}`);
    });
    // Uncategorized excludes EVERY defined category slug (enabled or not), matching
    // getEmailsByDynamicCategory's uncategorized list exactly (it queries all
    // definitions). Using only enabled slugs would count a disabled category's mail
    // as uncategorized in the chip but not in the list.
    const categorized = ["instr(tags, '|spam|') > 0", ...definitions.map((_, index) => inCategory(index))].join(' OR ');
    columns.push(`COUNT(DISTINCT CASE WHEN NOT (${categorized}) THEN ${conversation} END) AS uncategorized`);

    const row = this.db.prepare(`
      SELECT ${columns.join(',\n        ')}
      FROM emails
      WHERE 1 = 1
        ${mode === 'unread' ? "AND instr(tags, '|read|') = 0" : ''}
        ${this.excludeSpecialFolders}
        ${folderCondition}
    `).get(params) as Record<string, number>;
    definitions.forEach(({ slug, is_enabled }, index) => { if (is_enabled === 1) counts[slug] = row[`c${index}`]; });
    counts.uncategorized = row.uncategorized;
    return counts;
  }

  /**
   * Get category tags for a batch of email IDs (from tags column — no junction table)
   */
  getEmailCategoriesBatch(emailIds: string[]): Record<string, string[]> {
    if (emailIds.length === 0) return {};

    const allCats = this.db.prepare('SELECT slug FROM ai_category_definitions').all() as { slug: string }[];
    const catSlugs = new Set(allCats.map(c => c.slug));

    const placeholders = emailIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT id, tags FROM emails WHERE id IN (${placeholders})`)
      .all(...emailIds) as { id: string; tags: string }[];

    const result: Record<string, string[]> = {};
    for (const row of rows) {
      const tagList = parseTags(row.tags);
      result[row.id] = tagList.filter(t => catSlugs.has(t));
    }
    return result;
  }

  private rowToCategoryDefinition(row: any): CategoryDefinition {
    return {
      slug: row.slug,
      name: row.name,
      description: row.description,
      prompt: row.prompt,
      icon: row.icon,
      color: row.color,
      sortOrder: row.sort_order,
      isSystem: row.is_system === 1,
      isEnabled: row.is_enabled === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // ========== Spammers Management ==========

  /**
   * Add spammer
   */
  async addSpammer(spammer: SpammerRecord): Promise<void> {
    const id = spammer.id || `spam-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const domain = spammer.email.split('@')[1] || null;

    this.db
      .prepare(`
        INSERT INTO spammers (id, email, domain, name, reason, reported_count, first_reported_at, last_reported_at)
        VALUES (?, ?, ?, ?, ?, 1, strftime('%s', 'now'), strftime('%s', 'now'))
        ON CONFLICT(email) DO UPDATE SET
          reported_count = reported_count + 1,
          last_reported_at = strftime('%s', 'now'),
          reason = COALESCE(excluded.reason, reason)
      `)
      .run(id, this.normalizeEmailKey(spammer.email), domain, spammer.name || null, spammer.reason || 'Marked as spam by user');
  }

  /**
   * Remove spammer
   */
  async removeSpammer(email: string): Promise<void> {
    this.db.prepare('DELETE FROM spammers WHERE email = ?').run(this.normalizeEmailKey(email));
  }

  /**
   * Check if email is a spammer
   */
  async isSpammer(email: string): Promise<boolean> {
    const row = this.db.prepare('SELECT 1 FROM spammers WHERE email = ?').get(this.normalizeEmailKey(email));
    return !!row;
  }

  /**
   * Check if domain is mostly spammers
   */
  async isSpammerDomain(domain: string): Promise<boolean> {
    const row = this.db
      .prepare('SELECT COUNT(*) as count FROM spammers WHERE domain = ?')
      .get(domain.toLowerCase()) as { count: number };
    return row.count >= 3;
  }

  /**
   * Get all spammers
   */
  async getSpammers(options: { limit?: number; offset?: number; search?: string } = {}): Promise<SpammerRecord[]> {
    const limit = options.limit || 100;
    const offset = options.offset || 0;
    const search = options.search?.trim();

    const rows = search
      ? this.db.prepare(`
          SELECT * FROM spammers
          WHERE email LIKE ? OR name LIKE ? OR domain LIKE ?
          ORDER BY last_reported_at DESC
          LIMIT ? OFFSET ?
        `).all(`%${search}%`, `%${search}%`, `%${search}%`, limit, offset) as any[]
      : this.db.prepare(`
          SELECT * FROM spammers
          ORDER BY last_reported_at DESC
          LIMIT ? OFFSET ?
        `).all(limit, offset) as any[];

    return rows.map(row => ({
      id: row.id,
      email: row.email,
      domain: row.domain,
      name: row.name,
      reason: row.reason,
      reportedCount: row.reported_count,
      firstReportedAt: row.first_reported_at,
      lastReportedAt: row.last_reported_at,
      createdAt: row.created_at,
    }));
  }

  /**
   * Get spammer count, honoring the same search filter as getSpammers so
   * paginated totals stay correct while searching.
   */
  async getSpammerCount(search?: string): Promise<number> {
    const s = search?.trim();
    const row = s
      ? this.db.prepare('SELECT COUNT(*) as count FROM spammers WHERE email LIKE ? OR name LIKE ? OR domain LIKE ?').get(`%${s}%`, `%${s}%`, `%${s}%`) as { count: number }
      : this.db.prepare('SELECT COUNT(*) as count FROM spammers').get() as { count: number };
    return row.count;
  }

  // ========== Thread Summaries ==========

  /**
   * Upsert thread summary
   */
  async upsertSummary(summary: ThreadSummaryRecord): Promise<void> {
    const id = summary.id || `sum-${summary.threadId}`;
    this.db
      .prepare(`
        INSERT OR REPLACE INTO thread_summaries (
          id, thread_id, summary, key_points, participants,
          last_email_date, email_count, processed_at, model_used
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        summary.threadId,
        summary.summary,
        JSON.stringify(summary.keyPoints || []),
        JSON.stringify(summary.participants || []),
        summary.lastEmailDate,
        summary.emailCount,
        summary.processedAt || this.now(),
        summary.modelUsed || null
      );
  }

  /**
   * Get thread summary
   */
  async getSummary(threadId: string): Promise<ThreadSummaryRecord | null> {
    const row = this.db
      .prepare('SELECT * FROM thread_summaries WHERE thread_id = ?')
      .get(threadId) as any;

    return row ? this.rowToThreadSummary(row) : null;
  }

  /**
   * Delete thread summary
   */
  async deleteSummary(threadId: string): Promise<void> {
    this.db.prepare('DELETE FROM thread_summaries WHERE thread_id = ?').run(threadId);
  }

  // ========== Bulk Processing Methods ==========

  /**
   * Get count of unprocessed emails — must match the filter
   * `getEligibleEmailsForAI` uses, otherwise UI counts ("X pending") drift
   * from what the processor actually consumes. Specifically:
   *   • Excludes Spam / Junk / Trash (the processor never picks these up).
   *   • Always excludes read emails (matches the policy comment in
   *     getEligibleEmailsForAI — the skipRead flag is preserved for API
   *     compat but the processor ignores it).
   *   • Drops the LIMIT so the count reports the real backlog, not the
   *     batch cap. Caller passes a `limit` param historically; we accept
   *     it for compat but don't apply it (a count capped at 10k was
   *     causing "10000 pending" forever for big mailboxes).
   */
  async getUnprocessedEmailCount(_limit: number = 10000, _skipRead: boolean = true): Promise<number> {
    const row = this.db
      .prepare(`
        SELECT COUNT(*) as count FROM emails
        WHERE ${bulkEligibleClause('', { bodyLengthsReady: this.bodyLengthsReady(), folders: conversationFoldersIn(this.db) })}
      `)
      .get() as { count: number };
    return row.count;
  }

  /**
   * Transactional batch upsert of AI categories (legacy compat — converts to tags)
   */
  upsertCategoryBatch(categories: Array<{
    emailId: string;
    isImportant: boolean | number;
    isSpam: boolean | number;
    isReminder: boolean | number;
    isWaitingReply: boolean | number;
    isNeedsResponse: boolean | number;
    isMeetingRelated: boolean | number;
    isInvoiceBilling: boolean | number;
    reasoning?: string | null;
    confidence: number;
    processedAt: number;
  }>): number {
    const batch = categories.map(cat => {
      const slugMap: Record<string, boolean> = {
        important: !!cat.isImportant,
        reminders: !!cat.isReminder,
        waiting_reply: !!cat.isWaitingReply,
        needs_response: !!cat.isNeedsResponse,
        meeting: !!cat.isMeetingRelated,
        invoice: !!cat.isInvoiceBilling,
      };
      return {
        emailId: cat.emailId,
        categories: Object.entries(slugMap).filter(([, v]) => v).map(([slug]) => ({ slug, confidence: cat.confidence })),
        isSpam: !!cat.isSpam,
        reasoning: cat.reasoning || '',
        processedAt: cat.processedAt,
        confidence: cat.confidence,
      };
    });
    return this.saveEmailCategoriesBatch(batch);
  }

  /**
   * Increment the per-email parse-failure counter and return the new
   * value. Used by the AI categorization service when the LLM dropped
   * the email from its response or returned malformed JSON for it.
   * Persisting this in the DB (rather than in-memory) means the retry
   * decision survives app restarts — without it, a problematic email
   * would loop forever because the counter would reset every restart.
   */
  incrementParseFailureCount(emailId: string): number {
    const row = this.db
      .prepare(`
        UPDATE emails
        SET ai_parse_failure_count = ai_parse_failure_count + 1
        WHERE id = ?
        RETURNING ai_parse_failure_count
      `)
      .get(emailId) as { ai_parse_failure_count: number } | undefined;
    return row?.ai_parse_failure_count ?? 0;
  }

  /** Reset the parse-failure counter — call after a successful save. */
  resetParseFailureCount(emailId: string): void {
    this.db.prepare(`UPDATE emails SET ai_parse_failure_count = 0 WHERE id = ?`).run(emailId);
  }

  /**
   * Increment the per-email ATTEMPTED-categorization failure counter and return
   * the new value. Counts only passes where the call was actually made and
   * threw — never a pass that was skipped because AI was off or not ready yet
   * (mail closed because there is no provider at all gets one, as the mark that
   * brings it back once there is: requeueGivenUpForAgent).
   * That distinction is the whole point: a skip is a global state with its own
   * banner and must not burn an individual email's retry budget, whereas a call
   * that keeps throwing on the same message is a defect in that message.
   *
   * Without this counter the transient-failure branch had no give-up at all, so
   * such an email stayed 'pending' for the life of the mailbox.
   */
  incrementAgentFailureCount(emailId: string): number {
    const row = this.db
      .prepare(`
        UPDATE emails
        SET ai_agent_failure_count = ai_agent_failure_count + 1
        WHERE id = ?
        RETURNING ai_agent_failure_count
      `)
      .get(emailId) as { ai_agent_failure_count: number } | undefined;
    return row?.ai_agent_failure_count ?? 0;
  }

  /** Reset the attempted-categorization failure counter — call on success. */
  resetAgentFailureCount(emailId: string): void {
    this.db.prepare(`UPDATE emails SET ai_agent_failure_count = 0 WHERE id = ?`).run(emailId);
  }

  /**
   * Counts of emails the categorization pipeline failed on:
   *   • pendingRetry — unprocessed AND ai_parse_failure_count > 0.
   *     These will be retried on the next bulk run.
   *   • givenUp — processed (ai_processed_at NOT NULL) AND
   *     ai_parse_failure_count >= MAX. We hit the retry limit and
   *     marked them processed-with-no-categories. They won't retry.
   */
  getParseFailureCounts(maxRetries: number): { pendingRetry: number; givenUp: number } {
    const pendingRow = this.db
      .prepare(`
        SELECT COUNT(*) as n FROM emails
        WHERE ai_processed_at IS NULL
          AND ai_parse_failure_count > 0
      `)
      .get() as { n: number };
    const givenUpRow = this.db
      .prepare(`
        SELECT COUNT(*) as n FROM emails
        WHERE ai_processed_at IS NOT NULL
          AND ai_parse_failure_count >= ?
      `)
      .get(maxRetries) as { n: number };
    return { pendingRetry: pendingRow.n, givenUp: givenUpRow.n };
  }

  /**
   * Get emails eligible for AI categorization — direct query, no queue
   */
  getEligibleEmailsForAI(limit: number = 100, _skipRead: boolean = true): EmailRecord[] {
    // Policy: ALWAYS skip read emails — regardless of the caller's flag.
    // The user has already triaged read mail, so spending AI tokens on it is
    // waste. The skipRead parameter is preserved for API compatibility but
    // intentionally ignored here. (Prior versions allowed skipRead=false,
    // which let legacy code paths sneak read emails through the pipeline.)
    const rows = this.db.prepare(`
      SELECT ${this.emailSelect()} FROM emails
      WHERE ${bulkEligibleClause('', { bodyLengthsReady: this.bodyLengthsReady(), folders: conversationFoldersIn(this.db) })}
      ORDER BY date DESC LIMIT ?
    `).all(limit) as any[];
    return rows.map(row => this.rowToEmailRecord(row));
  }

  // ========== Helper Methods ==========

  private rowToThreadSummary(row: any): ThreadSummaryRecord {
    return {
      id: row.id,
      threadId: row.thread_id,
      summary: row.summary,
      keyPoints: this.parseJsonField(row.key_points, []),
      participants: this.parseJsonField(row.participants, []),
      lastEmailDate: row.last_email_date,
      emailCount: row.email_count,
      processedAt: row.processed_at,
      modelUsed: row.model_used,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
