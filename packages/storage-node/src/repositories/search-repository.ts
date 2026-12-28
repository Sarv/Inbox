// Search Repository — FTS5-powered full-text search with relevance ranking

import {
  classifyFolder, createLogger, errorDiagnostic, sanitizeTagName, type EmailRecord, type SearchQuery, type StandardFolderType,
} from '@sarvinbox/core';

import { applyFtsSchema, FTS_REBUILD_SQL } from '../fts-schema';

import { BaseRepository, type DatabaseAccessor } from './base-repository';
import { attachmentBytesExpression, cleanBodyLengthExpression, rawBodyLengthExpression } from './body-metrics';
import { cleanBodyExpression } from './body-storage';
import {
  conversationFoldersIn, listDateSql, listingExclusion, notSnoozedSql, otherSpecialFoldersExclusion, ownFoldersExclusion, threadMetaSharedSql,
} from './thread-sql';

const logger = createLogger('search-repository');

/** Whitelisted sort columns (snake_case) — sortBy is interpolated into SQL */
const SEARCH_SORT_COLUMNS = new Set([
  'date', 'received_date', 'subject', 'from_address',
  'importance_score', 'priority_score', 'created_at', 'updated_at',
]);

// Match the renderer's threadId || id grouping, including legacy empty keys.
const SEARCH_THREAD_KEY = `COALESCE(NULLIF(emails.thread_id, ''), emails.id)`;

/**
 * How a search index row reaches its email: by rowid, which the index holds
 * equal to the `emails` rowid it mirrors (the ROWID CONTRACT in fts-schema.ts).
 *
 * Never through the stored `email_id` column. fts5 cannot hand out a stored
 * column without loading that row's whole stored text — subject, addresses and
 * the full body, decrypted page by page — so a join on it read the complete
 * text of EVERY match just to learn its id. Reading the rowid reads nothing.
 */
const FTS_JOIN = 'emails.rowid = emails_fts.rowid';

// bm25 weights: email_id(0) > subject(10) > from_address(5) > from_name(3) > to(3) > cc(2) > attachments(2) > body(1)
const FTS_RELEVANCE = 'bm25(emails_fts, 0, 10, 5, 3, 3, 2, 2, 1)';

/**
 * Scripts written without spaces between words (or, for Korean, with endings
 * glued to them). The index holds a whole run of such text as ONE token, so an
 * index lookup finds a word only where a run happens to start with it. Words in
 * these scripts are looked for as text (LIKE) instead.
 */
const UNSPACED_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** Typed boolean words are dropped, not honoured (see SearchRepository tests). */
const OPERATOR_WORDS = new Set(['and', 'or', 'not', 'near']);

/** What a typed text asks for: an index query, and the words the index cannot look up. */
interface TextMatch {
  /** FTS5 MATCH expression; '' when no word can use the index. */
  fts: string;
  /** Words matched as text in the indexed fields; every one is required. */
  like: string[];
}

/**
 * The words of a typed text: letters, combining marks and digits of EVERY
 * script; everything else (punctuation, FTS5 operators) separates words. Marks
 * belong to their word: Hindi vowel signs are marks, and dropping them broke
 * every Hindi word apart. Composed form (NFC), as mail is written.
 */
function searchWords(text: string): string[] {
  return text
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word) && !OPERATOR_WORDS.has(word.toLowerCase()));
}

/**
 * One word as an FTS5 term: always quoted, then prefixed (`"over"*` finds
 * "overtime"). Quoted so that no typed word is ever read as FTS5 syntax; a word
 * holds letters, marks and digits only ({@link searchWords}), so it cannot close
 * the quotes. The tokenizer splits a Hindi word at its vowel signs, and the
 * pieces stay one phrase.
 *
 * EXCEPT a single letter, which is never prefixed. `a*` matches nearly every
 * token in the vocabulary, so at 100k emails FTS hands back a candidate set of
 * essentially the whole mailbox, which then has to be sorted and have a page of
 * bodies read off it: the one query shape here that scales with mailbox size
 * instead of with match count. A one-letter prefix cannot narrow anything
 * either. Marks do not count: the tokenizer drops them.
 */
function ftsTerm(word: string): string {
  const letters = [...word.replace(/\p{M}/gu, '')].length;
  return letters > 1 ? `"${word}"*` : `"${word}"`;
}

/** Split a typed text into what the index can answer and what has to be matched as text. */
function textMatch(text: string): TextMatch {
  const words = searchWords(text);
  return {
    // Joined with a space: FTS5's implicit AND.
    fts: words.filter((word) => !UNSPACED_SCRIPT.test(word)).map(ftsTerm).join(' '),
    like: words.filter((word) => UNSPACED_SCRIPT.test(word)),
  };
}

/**
 * The words for a search that cannot use the index at all (it is missing, or no
 * word can be looked up in it). A text of punctuation only ("###") has no words;
 * it is then looked for as typed.
 */
function likeWords(text: string): string[] {
  const words = searchWords(text);
  return words.length > 0 ? words : text.split(/\s+/).filter(Boolean);
}

/** Scripts whose index tokens are whole words (Hindi tokens are pieces of one). */
const WHOLE_WORD_SCRIPTS =
  /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Armenian}\p{Script=Georgian}]+$/u;

/** What a search of all mail leaves out, by what the folder is for and not by its name. */
const NOT_SEARCHED: readonly StandardFolderType[] = ['trash', 'spam', 'drafts'];

/** Whether an index token looks like a word a person types, not an id: letters only, and pronounceable in Latin. */
const isTypedWord = (term: string): boolean =>
  WHOLE_WORD_SCRIPTS.test(term) && (!/^[a-z]+$/.test(term) || /[aeiouy]/.test(term));

/**
 * Repository for FTS5-powered search
 */
export class SearchRepository extends BaseRepository {
  private rowToRecord: (row: any) => EmailRecord;

  constructor(getDb: DatabaseAccessor, rowToRecord: (row: any) => EmailRecord) {
    super(getDb);
    this.rowToRecord = rowToRecord;
  }

  /**
   * Thread metadata subqueries — shared with email-repository via thread-sql,
   * built for THIS database's Drafts and Sent folders so a search row's "(N)"
   * is the same conversation-member count the list row shows.
   */
  private threadMeta(folderPath?: string): string {
    return threadMetaSharedSql(conversationFoldersIn(this.db), folderPath);
  }

  /**
   * Initialize FTS5 table and triggers. Called during migration.
   *
   * The DDL lives in `fts-schema.ts`, not here. This method used to carry its
   * own copy created with `CREATE TRIGGER IF NOT EXISTS`, which meant a database
   * missing one trigger got the PRE-relocation shape recreated at runtime,
   * behind migration 73's back — reading `emails.clean_body`, which is NULL once
   * a row's body has moved. Mail would keep arriving and quietly stop being
   * findable.
   */
  initializeFTS(): void {
    applyFtsSchema(this.db);
  }

  /**
   * Backfill FTS index from existing emails.
   *
   * Reads bodies through `email_bodies` (see FTS_REBUILD_SQL) — a rebuild off the
   * inline column would replace a working index with a body-less one on any
   * relocated database, which is the most destructive version of this bug: it
   * discards the index that was still correct.
   */
  rebuildIndex(): void {
    logger.info('[SearchRepo] Rebuilding FTS index...');
    // Delete all FTS data first
    try {
      this.db.exec(`DELETE FROM emails_fts;`);
    } catch {
      // Table may not exist yet
    }

    this.db.exec(FTS_REBUILD_SQL);

    const count = (this.db.prepare('SELECT COUNT(*) as cnt FROM emails_fts').get() as any).cnt;
    logger.info(`[SearchRepo] FTS index rebuilt with ${count} entries`);
  }

  /**
   * Check if FTS index is populated
   */
  isFTSPopulated(): boolean {
    try {
      const result = this.db.prepare('SELECT COUNT(*) as cnt FROM emails_fts').get() as any;
      return result.cnt > 0;
    } catch {
      return false;
    }
  }

  /**
   * This mailbox's folders of the given roles, whatever its server calls them:
   * `INBOX.Trash`, `Papierkorb` with the Trash attribute, `Clients/Sent`. A list
   * of names knows only the names on it. `INBOX.Sent` is judged by its own name
   * too, because its path has no `/` to take the last part of.
   */
  private foldersOfRole(roles: readonly StandardFolderType[]): Array<{ id: string; path: string }> {
    const folders = this.db.prepare('SELECT id, name, path, special_use AS specialUse FROM folders').all() as
      Array<{ id: string; name: string; path: string; specialUse: string | null }>;
    return folders.filter((folder) => {
      const role = classifyFolder(folder) ?? classifyFolder({ path: folder.name });
      return role !== null && roles.includes(role);
    });
  }

  /** SQL (leading `AND`) for mail that is in none of these folders. */
  private notInFolders(paths: Iterable<string>, params: unknown[]): string {
    return [...paths].map((path) => {
      params.push(`|${path}|`);
      return ` AND instr(emails.tags, ?) = 0`;
    }).join('');
  }

  /** SQL condition (no leading `AND`) for mail that has all the words of a text, through the index where it can be used. */
  private textSql(match: TextMatch, params: unknown[]): string {
    // By rowid, as FTS_JOIN explains: naming the stored email_id here would
    // read the whole text of every message carrying the word.
    if (match.fts) params.push(match.fts);
    const inIndex = match.fts ? 'emails.rowid IN (SELECT rowid FROM emails_fts WHERE emails_fts MATCH ?)' : '1=1';
    return `(${inIndex}${this.likeSql(match.like, params)})`;
  }

  /**
   * SQL (leading `AND`) requiring every word in one of the fields the index
   * holds, for words that cannot use it. NULL fields are empty text, so the
   * fragment can be negated without dropping mail that lacks a subject.
   */
  private likeSql(words: readonly string[], params: unknown[]): string {
    const fields = ['emails.subject', cleanBodyExpression(), 'emails.from_name', 'emails.from_address',
      'emails.to_address', 'emails.cc_address', 'emails.attachment_names'];
    return words.map((word) => {
      params.push(...fields.map(() => this.likeContains(word)));
      return ` AND (${fields.map((field) => `COALESCE(${field}, '') LIKE ? ESCAPE '\\'`).join(' OR ')})`;
    }).join('');
  }

  /**
   * Search emails using FTS5 with relevance ranking
   */
  search(query: SearchQuery): EmailRecord[] {
    if (query.collapseThreads) return this.searchThreads(query);
    const text = query.query?.trim();
    // No word the index can look up: match the text itself.
    if (text && !textMatch(text).fts) return this.searchWithLike(query);
    try {
      return this.searchPage(query);
    } catch (error) {
      logger.error('[SearchRepo] FTS search failed, falling back to LIKE:', errorDiagnostic(error));
      return this.searchWithLike(query);
    }
  }

  /**
   * One page of matching messages, chosen BEFORE any of them is read in full.
   *
   * The page is picked from narrow rows (rowid, date, sort key, score) and only
   * its members are then hydrated (bodies, calendar data, thread metadata).
   * Selecting the whole record and letting `ORDER BY … LIMIT` trim it instead
   * made SQLite build every column of EVERY match before sorting: a body read
   * through `email_bodies`, and in the FTS path also each match's stored copy of
   * its own text, decrypted page by page. A common word ("meeting") matches
   * thousands of messages, so one 61-row search of a real mailbox froze the main
   * process for 25 seconds (2026-11-24, an Inbox Agent question that ran 48
   * such searches). Choosing the page first reads the bodies of 61, not 6,000.
   */
  private searchPage(query: SearchQuery, likeOnly = false): EmailRecord[] {
    const params: unknown[] = [];
    const { from, useFTS } = this.matchingRows(query, params, likeOnly);

    // Sorting
    const sortBy = query.sortBy || 'date';
    let key: string;
    let direction: 'ASC' | 'DESC';
    if (useFTS && sortBy === 'relevance') {
      // For relevance sort, blend the field-weighted bm25 score with lightweight
      // importance signals — a local-client take on Gmail's LTR re-rank
      // (Score = relevance + importance − time-decay), minus the neural net.
      // bm25 is negative and lower = more relevant, so SUBTRACTING a boost pulls
      // starred/important/unread matches UP without ever overriding a much stronger
      // keyword match. Recency is only a TIE-BREAKER (never demotes a better match,
      // so a "W2 2023"-style navigational search still surfaces the old mail).
      key = `${FTS_RELEVANCE}
          - (CASE WHEN instr(emails.tags, '|starred|')   > 0 THEN 4.0 ELSE 0 END)
          - (CASE WHEN instr(emails.tags, '|important|') > 0 THEN 2.0 ELSE 0 END)
          - (CASE WHEN instr(emails.tags, '|read|')      = 0 THEN 1.0 ELSE 0 END)`;
      direction = 'ASC';
    } else if (useFTS && sortBy === 'date') {
      key = 'emails.date';
      direction = 'DESC';
    } else {
      const safe = this.safeOrderBy(sortBy, query.sortOrder, SEARCH_SORT_COLUMNS, 'date');
      key = `emails.${safe.column}`;
      direction = safe.direction;
    }
    // Ties break on recency, then on rowid, so the page boundary is the same
    // row every time and the hydrating query can restore the exact order. On a
    // date sort, (date, rowid) is the order of the date index itself.
    const order = (prefix: string) => key === 'emails.date'
      ? `${prefix}search_key ${direction}, ${prefix}search_rowid ${direction}`
      : `${prefix}search_key ${direction}, ${prefix}search_date DESC, ${prefix}search_rowid DESC`;

    let page = `SELECT emails.rowid AS search_rowid, emails.date AS search_date, ${key} AS search_key`
      + `${useFTS ? `, ${FTS_RELEVANCE} AS relevance_score` : ''} ${from} ORDER BY ${order('')}`;
    // OFFSET without LIMIT is a SQLite syntax error, so an offset-only query threw
    // instead of paging. -1 is SQLite's "no limit".
    if (query.limit || query.offset) {
      page += ` LIMIT ?`;
      params.push(query.limit ?? -1);
    }
    if (query.offset) {
      page += ` OFFSET ?`;
      params.push(query.offset);
    }

    const sql = `WITH search_hits AS MATERIALIZED (${page})
      SELECT ${this.emailSelect('emails', query.headersOnly)}, ${this.threadMeta(query.folderPath)}${useFTS ? ', search_hits.relevance_score' : ''}
      FROM search_hits JOIN emails ON emails.rowid = search_hits.search_rowid
      ORDER BY ${order('search_hits.')}`;
    const rows = this.db.prepare(sql).all(...params) as unknown[];
    return rows.map(row => this.rowToRecord(row));
  }

  /**
   * `FROM … WHERE …` for everything a query matches: its text and all its
   * filters. The ONE place the page, the conversation page and the total get
   * their rows from, so none of them can count or show a different set.
   *
   * `likeOnly` matches the text without the index (it is missing or broken, or
   * holds nothing for these words) over the same fields, so a fallback result
   * looks like an index one.
   */
  private matchingRows(query: SearchQuery, params: unknown[], likeOnly: boolean): { from: string; useFTS: boolean } {
    const text = query.query?.trim() ?? '';
    const match: TextMatch = likeOnly ? { fts: '', like: likeWords(text) } : textMatch(text);
    const useFTS = !!match.fts;
    let from = 'FROM emails WHERE 1=1';
    if (useFTS) {
      from = `FROM emails_fts JOIN emails ON ${FTS_JOIN} WHERE emails_fts MATCH ?`;
      params.push(match.fts);
    }
    from += this.appendFilters(query, params, { likeOnly });
    from += this.likeSql(match.like, params);
    if (!query.serverMatchIds?.length) return { from, useFTS };

    // Both sets by rowid. A score from the index would compare the two sets by
    // something only one of them has, so the order is never by relevance here.
    params.push(JSON.stringify(query.serverMatchIds));
    const byServer = `FROM emails WHERE emails.id IN (SELECT value FROM json_each(?))${this.appendFilters(query, params, { likeOnly, wordsChecked: true })}`;
    return {
      from: `FROM emails WHERE emails.rowid IN (SELECT emails.rowid ${from} UNION SELECT emails.rowid ${byServer})`,
      useFTS: false,
    };
  }

  /**
   * Of the messages a mail server matched in one folder, the ones to take on the
   * server's word (`SearchQuery.serverMatchIds`), newest first: only their
   * headers are here, or the words are in them but the server knows more (the
   * real size). Mail whose whole text is here without the words is left out:
   * many servers match the middle of a word, and hidden headers.
   */
  serverMatches(folderId: string, uids: readonly number[], text: string | undefined): string[] {
    const typed = text?.trim() ?? '';
    const read = (likeOnly: boolean): string[] => {
      const params: unknown[] = [folderId, JSON.stringify(uids)];
      const words = likeOnly || (typed && !textMatch(typed).fts) ? { fts: '', like: likeWords(typed) } : textMatch(typed);
      const rows = this.db.prepare(`SELECT emails.id FROM emails
        WHERE emails.folder_id = ? AND emails.uid IN (SELECT value FROM json_each(?))
          AND (COALESCE(${cleanBodyLengthExpression('emails', this.bodyLengthsReady())}, 0) = 0 OR ${this.textSql(words, params)})
        ORDER BY emails.uid DESC`).all(...params) as Array<{ id: string }>;
      return rows.map((row) => row.id);
    };
    try {
      return read(false);
    } catch (error) {
      logger.error('[SearchRepo] server matches: the index failed, matching the text itself:', errorDiagnostic(error));
      return read(true);
    }
  }

  /** Select a page of matching conversation keys before hydrating its members.
   * Retain every matching member so list bulk actions can operate on all of
   * that conversation's visible matches, rather than just a representative. */
  private searchThreads(query: SearchQuery, likeOnly = false): EmailRecord[] {
    const text = query.query?.trim();
    if (!likeOnly && text && !textMatch(text).fts) return this.searchThreads(query, true);
    const params: unknown[] = [];
    const { column, direction } = this.safeOrderBy(query.sortBy, query.sortOrder, SEARCH_SORT_COLUMNS, 'date');
    const { from, useFTS } = this.matchingRows(query, params, likeOnly);

    const relevance = useFTS ? FTS_RELEVANCE : '0';
    // A list places mail that came back from a snooze by that moment; a search
    // somebody typed is read by the date mail was sent.
    const date = query.listed ? listDateSql('emails') : 'emails.date';
    const relevanceSort = useFTS && query.sortBy === 'relevance';
    const rank = relevanceSort ? `${relevance}
      - (CASE WHEN instr(emails.tags, '|starred|') > 0 THEN 4.0 ELSE 0 END)
      - (CASE WHEN instr(emails.tags, '|important|') > 0 THEN 2.0 ELSE 0 END)
      - (CASE WHEN instr(emails.tags, '|read|') = 0 THEN 1.0 ELSE 0 END)` : column === 'date' ? date : `emails.${column}`;
    const order = (alias: string, threads = false) => `${alias}.search_rank ${relevanceSort ? 'ASC' : direction}, ${alias}.search_date DESC, ${alias}.${threads ? 'search_thread' : 'search_id'} DESC`;
    let page = `SELECT * FROM search_ranked WHERE search_position = 1 ORDER BY ${order('search_ranked', true)}`;
    if (query.limit || query.offset) {
      page += ' LIMIT ?';
      params.push(query.limit ?? -1);
    }
    if (query.offset) {
      page += ' OFFSET ?';
      params.push(query.offset);
    }

    // FTS5 auxiliary functions cannot be evaluated inside window functions.
    // Materializing the narrow candidate rows evaluates bm25 against the FTS
    // cursor once; body hydration and thread metadata run only for page members.
    const sql = `WITH search_matches AS MATERIALIZED (
      SELECT emails.id AS search_id, ${SEARCH_THREAD_KEY} AS search_thread,
        ${date} AS search_date, ${rank} AS search_rank, ${relevance} AS relevance_score
      ${from}
    ), search_ranked AS (
      SELECT search_matches.*, ROW_NUMBER() OVER (
        PARTITION BY search_thread ORDER BY ${order('search_matches')}
      ) AS search_position FROM search_matches
    ), search_page AS (${page})
    SELECT ${this.emailSelect('emails', query.headersOnly)}, ${this.threadMeta(query.folderPath)}, search_matches.relevance_score
    FROM search_page JOIN search_matches ON search_matches.search_thread = search_page.search_thread
    JOIN emails ON emails.id = search_matches.search_id
    ORDER BY ${order('search_page', true)}, ${order('search_matches')}`;

    try {
      return (this.db.prepare(sql).all(...params) as any[]).map((row) => this.rowToRecord(row));
    } catch (error) {
      if (likeOnly) throw error;
      logger.error('[SearchRepo] Thread search failed, falling back to LIKE:', errorDiagnostic(error));
      return this.searchThreads(query, true);
    }
  }

  /**
   * The folder/category/field/date/size WHERE clause, shared by search(),
   * count() AND the LIKE fallback so all three agree on what a query means.
   * Appends to `params` and returns the SQL fragment (all conditions reference
   * the `emails` alias / FTS-joined `emails` table).
   *
   * The fallback used to hand-roll its own subset of these clauses and silently
   * dropped `cc`, `threadIds`, `noCategory` and `folderIds` — so the moment FTS
   * was unavailable, a scoped search quietly returned mail from outside its
   * scope. `likeOnly` is the only difference the fallback needs.
   *
   * `wordsChecked` is for mail the server matched: who it is from and to, its
   * subject and its size are the server's answer, not to be checked again.
   */
  private appendFilters(
    query: SearchQuery,
    params: any[],
    options: { likeOnly?: boolean; wordsChecked?: boolean } = {},
  ): string {
    let sql = '';

    // Folder scoping
    if (query.scope === 'mailbox') {
      // Assistant research includes Sent and Archive. Keep normal list/search
      // semantics unchanged, and honour provider-specific special-use folders.
      const excluded = this.foldersOfRole(NOT_SEARCHED);
      sql += this.notInFolders(new Set(['Trash', 'Spam', 'Drafts', '[Gmail]/Trash', '[Gmail]/Spam', '[Gmail]/Drafts', 'Junk', 'Junk Email', 'Deleted Items', ...excluded.map(folder => folder.path)]), params);
      for (const folder of excluded) {
        sql += ` AND emails.folder_id != ?`;
        params.push(folder.id);
      }
      for (const flag of ['draft', 'deleted', 'outbox', 'queued']) {
        sql += ` AND instr(emails.tags, ?) = 0`;
        params.push(`|${flag}|`);
      }
      if (query.folderPath) {
        sql += ` AND instr(emails.tags, '|' || ? || '|') > 0`;
        params.push(query.folderPath);
      }
      if (query.listed) sql += ` AND ${notSnoozedSql('emails.tags')}`;
    } else if (query.folderPath) {
      sql += ` AND instr(emails.tags, '|' || ? || '|') > 0`;
      params.push(query.folderPath);
      // The same exclusions as that folder's list; only a list leaves out snoozed mail.
      const exclusion = query.listed ? listingExclusion : otherSpecialFoldersExclusion;
      sql += ` ${exclusion(query.folderPath, 'emails.tags', conversationFoldersIn(this.db))}`;
    } else if (query.scope === 'all' || (!query.folderPath && !query.folderIds?.length)) {
      // What "All Email" leaves out: Trash, Spam, Drafts and Sent, under the
      // standard names and this account's own.
      sql += ` ${otherSpecialFoldersExclusion(undefined, 'emails.tags')} ${ownFoldersExclusion('emails.tags', conversationFoldersIn(this.db))}`;
      if (query.listed) sql += ` AND ${notSnoozedSql('emails.tags')}`;
      // Asked for by name, "all mail without Sent" leaves out mail that is in
      // Sent as well as in the inbox too.
      if (query.scope === 'all') sql += this.notInFolders(this.foldersOfRole([...NOT_SEARCHED, 'sent']).map((folder) => folder.path), params);
    }

    // Legacy folderIds support
    if (query.folderIds && query.folderIds.length > 0) {
      for (const folderId of query.folderIds) {
        const folder = this.db.prepare('SELECT path FROM folders WHERE id = ?').get(folderId) as any;
        if (folder) {
          sql += ` AND instr(emails.tags, '|' || ? || '|') > 0`;
          params.push(folder.path);
        }
      }
    }

    // AI category filter
    if (query.aiCategory) {
      sql += ` AND instr(emails.tags, '|' || ? || '|') > 0`;
      params.push(query.aiCategory);
    }

    // "Unlabelled" — mail carrying NONE of the defined AI categories. Exclude
    // EVERY category slug (not just is_enabled=1): a disabled-but-tagged category
    // still renders a badge (badges read all slugs), so it counts as labelled.
    if (query.noCategory) {
      const slugs = (this.db.prepare('SELECT slug FROM ai_category_definitions').all() as { slug: string }[]).map((r) => r.slug);
      for (const slug of slugs) {
        sql += ` AND instr(emails.tags, '|' || ? || '|') = 0`;
        params.push(slug);
      }
    }

    // Arbitrary tag filter (`tag:vip`, `tag:receipt`) — ANDed, so two tags
    // narrow rather than widen.
    //
    // This is the ONLY search surface for a tag an extension applied. Those are
    // written straight into `emails.tags` and never become a folder, an AI
    // category or an IMAP flag, so before this they sat in the database
    // unreachable from anywhere in the UI.
    //
    // Same `instr` shape as every other tag predicate in this method (folder
    // scoping, aiCategory, isUnread, isFlagged). `emails.tags` carries no index,
    // so this costs exactly what those already cost and introduces no new scan.
    //
    // Matched as typed AND lowercased because the two producers disagree:
    // extensions and AI categories write lowercase names ('vip', 'receipt')
    // while a reader types `tag:VIP`, but a Gmail label carried into tags keeps
    // its own case ('Work/Clients') and has to stay reachable exactly as typed.
    // Both probes run on a row the query is already reading, so the OR is free.
    for (const names of [...(query.tags ?? []).map((tag) => [tag]), ...(query.tagGroups ?? [])]) {
      // Sanitised the same way it was stored: a tag name containing the `|`
      // delimiter was written with it replaced, so probing for the raw name
      // would never match what is actually on the row.
      const typed = names.map((name) => sanitizeTagName(name).trim()).filter(Boolean);
      const probes = [...new Set(typed.flatMap((tag) => [tag, tag.toLowerCase()]))];
      if (probes.length === 0) continue;
      sql += ` AND (${probes.map(() => `instr(emails.tags, '|' || ? || '|') > 0`).join(' OR ')})`;
      params.push(...probes);
    }

    if (query.threadIds && query.threadIds.length > 0) {
      sql += ` AND emails.thread_id IN (${query.threadIds.map(() => '?').join(',')})`;
      params.push(...query.threadIds);
    }

    if (query.from && !options.wordsChecked) {
      sql += ` AND (emails.from_address LIKE ? ESCAPE '\\' OR emails.from_name LIKE ? ESCAPE '\\')`;
      params.push(this.likeContains(query.from), this.likeContains(query.from));
    }

    if (query.to && !options.wordsChecked) {
      sql += ` AND emails.to_address LIKE ? ESCAPE '\\'`;
      params.push(this.likeContains(query.to));
    }

    if (query.cc && !options.wordsChecked) {
      sql += ` AND emails.cc_address LIKE ? ESCAPE '\\'`;
      params.push(this.likeContains(query.cc));
    }

    // The user's own addresses (`from:me`, `to:me`), whole: me@x.example is not
    // some@x.example. The recipient columns hold a list, so there the address
    // must stand between characters no address has.
    if (query.fromAddresses) {
      sql += ` AND LOWER(emails.from_address) IN (${query.fromAddresses.map(() => '?').join(',')})`;
      params.push(...query.fromAddresses.map((address) => address.toLowerCase()));
    }
    if (query.toAddresses) {
      const recipients = `LOWER(',' || COALESCE(emails.to_address, '') || ',' || COALESCE(emails.cc_address, '') || ',')`;
      sql += ` AND (${query.toAddresses.map(() => `${recipients} GLOB ?`).join(' OR ') || '0'})`;
      for (const address of query.toAddresses) {
        params.push(`*[^a-z0-9._+-]${address.toLowerCase().replace(/[*?[]/g, '[$&]')}[^a-z0-9.-]*`);
      }
    }

    if (query.subject && !options.wordsChecked) {
      sql += ` AND emails.subject LIKE ? ESCAPE '\\'`;
      params.push(this.likeContains(query.subject));
    }

    if (query.hasAttachments !== undefined) {
      sql += ` AND emails.has_attachments = ?`;
      params.push(query.hasAttachments ? 1 : 0);
    }

    if (query.isUnread !== undefined) {
      sql += query.isUnread
        ? ` AND instr(emails.tags, '|read|') = 0`
        : ` AND instr(emails.tags, '|read|') > 0`;
    }

    if (query.isFlagged !== undefined) {
      sql += query.isFlagged
        ? ` AND instr(emails.tags, '|starred|') > 0`
        : ` AND instr(emails.tags, '|starred|') = 0`;
    }

    if (query.dateFrom) {
      sql += ` AND emails.date >= ?`;
      params.push(query.dateFrom);
    }

    if (query.dateTo) {
      sql += ` AND emails.date <= ?`;
      params.push(query.dateTo);
    }

    // doesntHave: exclude emails matching these terms. The LIKE fallback must not
    // reach into emails_fts — it exists for exactly the case where FTS is missing
    // or broken, and an exclusion that silently matches nothing would widen the
    // result set instead of narrowing it.
    if (query.doesntHave) {
      if (options.likeOnly) {
        for (const word of query.doesntHave.trim().split(/\s+/).filter(Boolean)) {
          sql += ` AND emails.subject NOT LIKE ? ESCAPE '\\' AND ${cleanBodyExpression()} NOT LIKE ? ESCAPE '\\'`;
          params.push(this.likeContains(word), this.likeContains(word));
        }
      } else {
        const excluded = textMatch(query.doesntHave);
        if (excluded.fts || excluded.like.length > 0) sql += ` AND NOT ${this.textSql(excluded, params)}`;
      }
    }

    // Size filters: the length of raw_body, and the attachments, which it does
    // not hold.
    //
    // `length(raw_body)` cannot use an index — a function on a column defeats
    // every one — so it reads the FULL body of every candidate row just to
    // compare a number. `raw_body_len` is that same number, stored, so once the
    // backfill has run this filter costs a single integer read. The expression
    // is chosen per database (never assumed) so results stay identical while
    // rows still have NULL lengths.
    if (options.wordsChecked) return sql;
    const sizeExpr = `${rawBodyLengthExpression('emails', this.bodyLengthsReady())} + ${attachmentBytesExpression('emails')}`;
    if (query.sizeMin) {
      sql += ` AND ${sizeExpr} >= ?`;
      params.push(query.sizeMin);
    }
    if (query.sizeMax) {
      sql += ` AND ${sizeExpr} <= ?`;
      params.push(query.sizeMax);
    }

    return sql;
  }

  /**
   * COUNT of ALL matching messages (or conversations when requested) — "of N"
   * total for the paginator, computed over the whole mailbox, not just the
   * loaded page. Uses the exact same WHERE as search() via appendFilters.
   */
  count(query: SearchQuery): number {
    const text = query.query?.trim();
    if (text && !textMatch(text).fts) return this.countRows(query, true);
    try {
      return this.countRows(query, false);
    } catch (error) {
      logger.error('[SearchRepo] count failed, falling back to LIKE:', errorDiagnostic(error));
      return this.countRows(query, true);
    }
  }

  /** Counted in SQL on both paths: the fallback used to load every match in full to count them. */
  private countRows(query: SearchQuery, likeOnly: boolean): number {
    const params: unknown[] = [];
    const counted = query.collapseThreads ? `COUNT(DISTINCT ${SEARCH_THREAD_KEY})` : 'COUNT(*)';
    const { from } = this.matchingRows(query, params, likeOnly);
    const row = this.db.prepare(`SELECT ${counted} as cnt ${from}`).get(...params) as { cnt: number } | undefined;
    return row?.cnt ?? 0;
  }

  /**
   * Fallback LIKE-based search, for when FTS5 is unavailable or its query is
   * empty after escaping. Same filters as the FTS path (one shared builder) —
   * only the free-text match differs: LIKE across the same fields FTS indexes.
   */
  private searchWithLike(query: SearchQuery): EmailRecord[] {
    if (query.collapseThreads) return this.searchThreads(query, true);
    return this.searchPage(query, true);
  }

  /**
   * Words of the user's own mail that start with `partial`, the most used first.
   *
   * The index also holds every tracking id, message id and base64 scrap that
   * was ever in a body, and in alphabetical order those come first ("2x5tbemh…").
   * So only {@link isTypedWord words a person would type} are offered, and only
   * ones that occur in more than one email.
   */
  suggestTerms(partial: string): string[] {
    // As the index stores its words: lower case, no diacritics.
    const prefix = (partial || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    if (prefix.length < 2) return [];
    try {
      // Nothing else creates the vocab vtable — ensure it lazily (cheap:
      // it's a zero-copy view over the emails_fts index, no backfill).
      this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS emails_fts_vocab USING fts5vocab('emails_fts', 'row')`);

      // fts5vocab doesn't support MATCH — prefix lookup uses the range
      // form, which the vtable optimizes via term >=/< constraints.
      const rows = this.db.prepare(`
        SELECT term FROM emails_fts_vocab
        WHERE term > ? AND term < ? AND doc >= 2
          AND length(term) BETWEEN 3 AND 24 AND term NOT GLOB '*[0-9]*'
        ORDER BY doc DESC, term
        LIMIT 100
      `).all(prefix, prefix + String.fromCharCode(0xffff)) as { term: string }[];
      return rows.map(r => r.term).filter(isTypedWord).slice(0, 10);
    } catch {
      // emails_fts may not exist yet or query may fail
      return [];
    }
  }
}
