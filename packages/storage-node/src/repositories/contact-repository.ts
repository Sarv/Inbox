// Contact Repository - Contact, sender stats, signature, and snooze operations

import { randomUUID } from 'crypto';

import {
  type ContactRecord,
  type ContactEnrichment,
  type ContactEnrichmentHistoryRecord,
  type PaginationOptions,
  type EmailRecord,
  type ContactEnrichmentReview,
  claimsOwnCompany,
  companyDomainsOf,
  failedAuthentication,
  foldText,
  isRoleAddress,
  normalizePhoneToE164,
  withoutForeignFacts,
  yieldToEventLoop,
  isPublicMailDomain,
  CONTACT_ENRICHMENT_REVIEW_VERSION,
  isIncompleteContactProfile,
} from '@sarvinbox/core';

import { SHARED } from '../shared-contacts';
import type { SenderStats, SignaturePattern } from '../sqlite-storage';

import { hasBodyClause } from './agent-eligibility';
import { BaseRepository, type DatabaseAccessor } from './base-repository';
import { SQL_LISTED_CONTACT } from './contact-classification';
import {
  findBetterNames, isAddressOfName, isSameFullName, nameFromSender, type NamedContact, type NameInMail, type NameRepair,
} from './contact-names';
import { withFoldText } from './fold-function';
import { isExcludedContactAddress, peopleInMail, type MailDirection } from './mail-people';

/*
 * The contact directory is SHARED across accounts and reached through the
 * ATTACHed `shared` schema, so every statement below names it explicitly.
 * A bare `contacts` would resolve against `main` first: if any account
 * database ever regained a local table of that name the query would silently
 * read it instead, and an empty address book looks exactly like a user who
 * has no contacts. Going through SHARED() keeps the schema name in one place
 * and makes every directory access greppable.
 *
 * `sender_stats`, `signature_patterns` and `emails` stay unqualified on
 * purpose -- those ARE per-account, and the joins below mix the two.
 */
const CONTACTS = SHARED('contacts');
const CONTACT_ACCOUNTS = SHARED('contact_accounts');
const CONTACT_SPAM_ONLY = SHARED('contact_spam_only');
const ENRICHMENT_HISTORY = SHARED('contact_enrichment_history');
const REVIEW_VERSION = `COALESCE(json_extract(CASE WHEN json_valid(c.metadata) THEN c.metadata ELSE '{}' END, '$.contactEnrichmentReview.version'), 0)`;
const REVIEW_FINGERPRINT = `json_extract(CASE WHEN json_valid(c.metadata) THEN c.metadata ELSE '{}' END, '$.contactEnrichmentReview.signatureFingerprint')`;
const REVIEW_THROUGH = `COALESCE(json_extract(CASE WHEN json_valid(c.metadata) THEN c.metadata ELSE '{}' END, '$.contactEnrichmentReview.throughEmailAt'), c.enriched_through_email_at)`;
const profileField = (field: string) => `TRIM(COALESCE(json_extract(CASE WHEN json_valid(c.enrichment) THEN c.enrichment ELSE '{}' END, '$.${field}'), ''))`;
const INCOMPLETE_PROFILE = `(${profileField('fullName')} = '' OR ${profileField('designation')} = '' OR ${profileField('companyName')} = '' OR (${profileField('linkedinUrl')} || ${profileField('companyLinkedinUrl')} || ${profileField('companyWebsite')}) = '')`;

/** Provenance account id used when a storage was opened with no account. */
const UNKNOWN_ACCOUNT = 'unknown-account';

/** Words of a contact search that are used; nobody types more, a pasted text can. */
const MAX_SEARCH_WORDS = 20;

/** One fact out of the profile, or '' when there is none or the profile is damaged. */
const profileText = (fact: keyof ContactEnrichment): string =>
  `COALESCE(json_extract(CASE WHEN json_valid(enrichment) THEN enrichment END, '$.${fact}'), '')`;
/** Fields side by side, a line each, so no word can match across two of them. */
const linesOf = (...fields: string[]): string => `(${fields.join(' || char(10) || ')})`;
const PHONE_FIELDS = ["COALESCE(phone, '')", profileText('personalPhone'), profileText('companyPhone')];

/** What a contact is known by. */
const NAME_TEXT = linesOf('email', "COALESCE(name, '')", "COALESCE(display_name, '')");
/** Everything the contact list shows of a contact, which is what its search promises to look at. */
const SEARCHED_TEXT = linesOf(
  'email', "COALESCE(name, '')", "COALESCE(display_name, '')",
  "COALESCE(organization, '')", profileText('companyName'), "COALESCE(title, '')", profileText('designation'), ...PHONE_FIELDS,
);
/** The phone numbers without the punctuation they are written with. */
const SEARCHED_DIGITS = [' ', '-', '(', ')', '.'].reduce((sql, mark) => `REPLACE(${sql}, '${mark}', '')`, linesOf(...PHONE_FIELDS));

/** Profile facts that identify one person, so two people never share a value. */
const PERSONAL_FACTS = ['fullName', 'linkedinUrl', 'twitterUrl', 'githubUrl', 'personalEmail'] as const;

/** The facts a contact can have from a signature in their mail. */
export const SIGNATURE_FACTS = [
  'fullName', 'designation', 'department', 'companyName', 'companyAddress', 'companyWebsite', 'linkedinUrl', 'twitterUrl', 'githubUrl',
  'personalEmail', 'companyPhone', 'personalPhone', 'whatsappNumber',
] as const;
export type SignatureFacts = Partial<Record<(typeof SIGNATURE_FACTS)[number], string | null>>;

/** One number however it was written, as phone mining keys it. */
const phoneKey = (phone: string | null | undefined): string => (phone ? normalizePhoneToE164(phone) || phone.replace(/\D/g, '') : '');

/** A storage opened with no account registry behind it (tests, tools) owns no address. */
const NO_ADDRESSES: ReadonlySet<string> = new Set();

/**
 * How many pages of a sender's mail {@link ContactRepository.getRecentInboundEmails}
 * reads past messages that failed authentication. A bound, so an address forged
 * thousands of times cannot make one contact's review read them all.
 */
const MAX_INBOUND_PAGES = 5;

/**
 * The ONLY fields {@link ContactRepository.update} may write (CASA 3.1.4).
 * `contacts:update` hands this repository a renderer-built object whose keys
 * become column names, so the set is fixed here, in code.
 *
 * Deliberately absent: `id` (the key the WHERE matches), `email` (the UNIQUE
 * directory key that `contact_accounts` provenance is joined on — rewriting it
 * orphans every account's counts), `createdAt`, and `enrichment` (an object
 * this builder does not serialise; the enrichment writers own it).
 */
export const CONTACT_UPDATE_FIELDS: ReadonlySet<string> = new Set<keyof ContactRecord>([
  'name', 'displayName', 'avatarUrl', 'avatarStatus', 'avatarCheckedAt',
  'organization', 'title', 'phone',
  'firstSeen', 'lastSeen', 'emailCount', 'sentCount', 'receivedCount',
  'isFavorite', 'notes', 'tags', 'metadata',
  'contactType', 'contactTypeConfidence', 'contactTypeSource',
  'kind', 'personId', 'companyContactId', 'mobileE164',
  'enrichedThroughEmailAt', 'enrichmentSource',
  'updatedAt',
]);

/** What one mailbox holds for one address, each message counted once. */
export interface MailCounts {
  sent: number;
  received: number;
  firstSeen: number;
  lastSeen: number;
  /** The first name the mail gives the address; only a new or nameless contact takes it. */
  name: string | null;
}

/** Contacts written per transaction by {@link ContactRepository.writeMailCounts}. */
const COUNT_WRITE_CHUNK = 200;

/** Best-effort platform label for a social URL (for the otherSocials blob). */
function socialPlatformOf(url: string): string {
  try {
    const h = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    if (h.includes('facebook') || h === 'fb.com') return 'facebook';
    if (h.includes('instagram')) return 'instagram';
    if (h.includes('youtube') || h === 'youtu.be') return 'youtube';
    if (h.includes('twitter') || h === 'x.com') return 'twitter';
    if (h.includes('threads')) return 'threads';
    if (h.includes('mastodon')) return 'mastodon';
    return h.split('.')[0] || 'web';
  } catch { return 'web'; }
}

/**
 * Candidate for enrichment: a contact that either has never been
 * enriched, or has received mail from the sender since the last run.
 * The scheduler iterates these one-by-one.
 */
export interface EnrichmentCandidate {
  id: string;
  email: string;
  kind: 'individual' | 'company';
  enrichedThroughEmailAt: number | null;
  newestEmailAt: number;
}

/**
 * The enrichment-candidate join. Exported so the query-plan regression test can
 * pin the REAL statement instead of a copy that could drift from it.
 *
 * `LOWER(e.from_address)` is written EXACTLY as `idx_emails_from_lower_date`
 * declares it — an expression index is only usable when the query's expression
 * matches the index's. Before that index existed this join scanned every email
 * once per contact: 2,222.9ms of blocked main thread on a 26k mailbox, re-run 3
 * seconds after every enrichment batch, i.e. a 2-second freeze every few
 * seconds for as long as a rotation ran. With the index: 3.4ms.
 *
 * Bound parameters, in order: the minimum re-enrich gap in seconds, then the
 * row limit.
 */
export const SQL_ENRICHMENT_CANDIDATES = `
      SELECT
        c.id AS id,
        c.email AS email,
        c.kind AS kind,
        c.enriched_through_email_at AS enriched_through_email_at,
        MAX(e.date) AS newest_email_at
      FROM ${CONTACTS} c
      INNER JOIN emails e ON LOWER(e.from_address) = LOWER(c.email)
      WHERE c.kind = 'individual' AND ${SQL_LISTED_CONTACT}
      GROUP BY c.id
      HAVING
        c.enriched_through_email_at IS NULL
        OR (${REVIEW_VERSION} < ${CONTACT_ENRICHMENT_REVIEW_VERSION} AND ${INCOMPLETE_PROFILE})
        OR (${REVIEW_VERSION} >= ${CONTACT_ENRICHMENT_REVIEW_VERSION} AND ${REVIEW_FINGERPRINT} IS NOT NULL AND MAX(e.date) > ${REVIEW_THROUGH})
        OR MAX(e.date) > c.enriched_through_email_at + ?
      ORDER BY newest_email_at DESC
      LIMIT ?
`;

/** Columns callers may sort contacts by — anything else falls back to last_seen. */
const CONTACT_SORT_COLUMNS: ReadonlySet<string> = new Set([
  'last_seen',
  'first_seen',
  'name',
  'email',
  'email_count',
  'sent_count',
  'received_count',
  'created_at',
  'updated_at',
]);

/**
 * Write payload for applying LLM-derived enrichment to a contact.
 * Matches the shape the renderer sends back via IPC.
 */
export interface ApplyEnrichmentInput {
  contactId: string;
  enrichment: ContactEnrichment;
  kind?: 'individual' | 'company';
  mobileE164?: string | null;
  enrichedThroughEmailAt: number; // max(scanned emails' date)
  sourceEmailId?: string | null;
  source?: 'llm' | 'user';
  review?: ContactEnrichmentReview;
}

export interface SenderContext {
  emailCount: number;      // total interactions
  sentCount: number;       // user sent to them (from contacts)
  receivedCount: number;   // received from them
  repliedCount: number;    // user replied to them (from sender_stats)
  sentToCount: number;     // user sent to them (from sender_stats)
  readCount: number;       // how many of their emails user actually opened
  deletedCount: number;    // how many of their emails user deleted
  lastReplied?: number;    // unix timestamp of last reply to this sender
  lastSentTo?: number;     // unix timestamp of last email sent to this sender
  isFavorite: boolean;
  isVip: boolean;
  isBlocked: boolean;
  tier: 'vip' | 'frequent' | 'known' | 'occasional' | 'first-time' | 'blocked';
  /**
   * Windowed stats for the last N days (default 90). Populated separately
   * from the lifetime counters so the categorization prompt can prefer
   * recent behavior over lifetime averages when there's enough signal.
   * A sender you corresponded with heavily 3 years ago but never since
   * should not be ranked the same as a current colleague.
   *
   * Absent when no per-window data exists (fresh sender or windowed
   * query disabled). Callers should fall back to the lifetime counters.
   */
  recent?: {
    windowDays: number;
    receivedCount: number;
    readCount: number;
    deletedCount: number;
    repliedCount: number;
  };
}

/**
 * Repository for contact-related operations
 */
export class ContactRepository extends BaseRepository {
  /**
   * @param getDb       the account's connection, with the directory attached.
   * @param accountKey  which mailbox this repository speaks for, recorded as
   *   contact provenance. A thunk rather than a value because the storage that
   *   owns this repository is constructed before its account is known, and a
   *   default rather than a required argument because a storage opened with no
   *   account behind it (the seeding script, the test fixtures) still has to
   *   work — it just cannot say whose contacts these are.
   * @param ownAddresses  the addresses of EVERY configured account (the
   *   directory is shared), lowercased. THROWS when they cannot be read: "I do
   *   not know which addresses are ours" must never read as "none of them are".
   */
  constructor(
    getDb: DatabaseAccessor,
    private readonly accountKey: () => string = () => UNKNOWN_ACCOUNT,
    private readonly ownAddresses: () => ReadonlySet<string> = () => NO_ADDRESSES,
  ) {
    super(getDb);
  }

  /**
   * Whether a name read out of mail (a From or To header, a signature) may name
   * `address`. Never one of the user's own addresses: anyone can write a From
   * naming it, and the first name seen for an address is the one kept, so one
   * forged message once showed the user to themselves as "American Express".
   * Their own name comes from {@link repairOwnNames}.
   *
   * Unknown ownership answers no as well. That costs nothing lasting: a contact
   * left nameless takes its name from the next message.
   */
  private mailMayName(address: string): boolean {
    try {
      return !this.ownAddresses().has(this.normalizeEmailKey(address));
    } catch {
      return false; // the registry's reader reports it: see own-contact-names.ts
    }
  }

  /**
   * The user's own company domains, or null when their accounts cannot be read:
   * then no employer is taken from mail, because it might be the user's own.
   */
  private ownCompanyDomains(): string[] | null {
    try {
      return companyDomainsOf(this.ownAddresses());
    } catch {
      return null; // the registry's reader reports it: see own-contact-names.ts
    }
  }

  /**
   * Record what THIS mailbox contributed to a directory row.
   *
   * The directory holds the union; this holds the parts. Without it the union
   * is a one-way door: disconnecting an account could only either leave its
   * counts fused into a total with no remaining source, or delete a shared
   * contact that another account still sees. It also answers "which of my
   * addresses does this person actually write to", which is the only way to
   * pick a from-address for a reply.
   *
   * Deltas, applied with the same arithmetic as the contact row itself, so the
   * two can never drift: a metadata-only upsert adds nothing.
   */
  private recordProvenanceSync(email: string, delta: {
    firstSeen: number; lastSeen: number;
    emailCount: number; sentCount: number; receivedCount: number;
  }): void {
    this.db.prepare(`
      INSERT INTO ${CONTACT_ACCOUNTS}
        (email, account_id, first_seen, last_seen, email_count, sent_count, received_count, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch())
      ON CONFLICT(email, account_id) DO UPDATE SET
        first_seen     = MIN(COALESCE(first_seen, excluded.first_seen), excluded.first_seen),
        last_seen      = MAX(COALESCE(last_seen, 0), excluded.last_seen),
        email_count    = COALESCE(email_count, 0)    + excluded.email_count,
        sent_count     = COALESCE(sent_count, 0)     + excluded.sent_count,
        received_count = COALESCE(received_count, 0) + excluded.received_count,
        updated_at     = unixepoch()
    `).run(
      this.normalizeEmailKey(email),
      this.accountKey(),
      delta.firstSeen,
      delta.lastSeen,
      delta.emailCount,
      delta.sentCount,
      delta.receivedCount,
    );
    if (delta.sentCount + delta.receivedCount > 0) this.noteSpamOnlySync(email, false);
  }

  /** Whether this mailbox has only mail in Spam from an address. See `contact_spam_only`. */
  noteSpamOnlySync(email: string, spamOnly: boolean): void {
    this.db.prepare(spamOnly
      ? `INSERT OR IGNORE INTO ${CONTACT_SPAM_ONLY} (email, account_id) VALUES (?, ?)`
      : `DELETE FROM ${CONTACT_SPAM_ONLY} WHERE email = ? AND account_id = ?`,
    ).run(this.normalizeEmailKey(email), this.accountKey());
  }

  // ========== Contact Operations ==========

  /**
   * Upsert contact - update if exists, create if new
   */
  async upsert(contact: Partial<ContactRecord> & { email: string }): Promise<ContactRecord> {
    return this.upsertSync(contact);
  }

  /**
   * Synchronous core of {@link upsert}. Contains only synchronous
   * better-sqlite3 calls so it can run inside a `db.transaction(() => …)`
   * (whose callback must not await). The async `upsert` just delegates here.
   */
  upsertSync(contact: Partial<ContactRecord> & { email: string }): ContactRecord {
    const now = this.now();
    const existing = this.getByEmailSync(contact.email);

    if (existing) {
      // MAX/MIN guards: older folders syncing later must not regress
      // lastSeen or leave firstSeen too new.
      const updates: Partial<ContactRecord> = {
        lastSeen: Math.max(existing.lastSeen || 0, contact.lastSeen || now),
      };
      if (contact.firstSeen && contact.firstSeen < (existing.firstSeen || Infinity)) {
        updates.firstSeen = contact.firstSeen;
      }
      // Only count an email when the caller is recording one —
      // metadata-only upserts must not inflate emailCount.
      if ((contact.sentCount || 0) + (contact.receivedCount || 0) > 0) {
        updates.emailCount = (existing.emailCount || 0) + 1;
      }

      if (contact.name && !existing.name && this.mailMayName(contact.email)) {
        updates.name = contact.name;
      }
      if (contact.sentCount !== undefined) {
        updates.sentCount = (existing.sentCount || 0) + contact.sentCount;
      }
      if (contact.receivedCount !== undefined) {
        updates.receivedCount = (existing.receivedCount || 0) + contact.receivedCount;
      }

      this.updateSync(existing.id, updates);
      this.recordProvenanceSync(contact.email, {
        firstSeen: updates.firstSeen ?? existing.firstSeen ?? now,
        lastSeen: updates.lastSeen ?? now,
        emailCount: updates.emailCount === undefined ? 0 : 1,
        sentCount: contact.sentCount || 0,
        receivedCount: contact.receivedCount || 0,
      });
      return { ...existing, ...updates };
    } else {
      const newContact: ContactRecord = {
        id: randomUUID(),
        email: this.normalizeEmailKey(contact.email),
        name: contact.name && this.mailMayName(contact.email) ? contact.name : null,
        displayName: contact.displayName || null,
        avatarUrl: contact.avatarUrl || null,
        avatarStatus: contact.avatarStatus ?? null,
        avatarCheckedAt: contact.avatarCheckedAt ?? null,
        organization: contact.organization || null,
        title: contact.title || null,
        phone: contact.phone || null,
        firstSeen: contact.firstSeen || now,
        lastSeen: contact.lastSeen || now,
        emailCount: 1,
        sentCount: contact.sentCount || 0,
        receivedCount: contact.receivedCount || 0,
        isFavorite: contact.isFavorite || false,
        notes: contact.notes || null,
        tags: contact.tags || [],
        metadata: contact.metadata || {},
        createdAt: now,
        updatedAt: now,
      };

      // Role/generic mailboxes (info@, no-reply@, sales@, hr@, accounts@…)
      // are an organization's functional mailbox, not a person. Type them
      // 'automated' up front so the UI/agent never treat them as humans
      // and the enrichment path never gives them a person identity. A
      // later agent/user classification can still override this.
      const roleType = isRoleAddress(newContact.email) ? 'automated' : null;

      this.db.prepare(`
        INSERT INTO ${CONTACTS} (
          id, email, name, display_name, avatar_url, organization, title, phone,
          first_seen, last_seen, email_count, sent_count, received_count,
          is_favorite, notes, tags, metadata, contact_type, contact_type_source
        ) VALUES (
          @id, @email, @name, @displayName, @avatarUrl, @organization, @title, @phone,
          @firstSeen, @lastSeen, @emailCount, @sentCount, @receivedCount,
          @isFavorite, @notes, @tags, @metadata, @contactType, @contactTypeSource
        )
      `).run({
        id: newContact.id,
        email: newContact.email,
        name: newContact.name,
        displayName: newContact.displayName,
        avatarUrl: newContact.avatarUrl,
        organization: newContact.organization,
        title: newContact.title,
        phone: newContact.phone,
        firstSeen: newContact.firstSeen,
        lastSeen: newContact.lastSeen,
        emailCount: newContact.emailCount,
        sentCount: newContact.sentCount,
        receivedCount: newContact.receivedCount,
        isFavorite: newContact.isFavorite ? 1 : 0,
        notes: newContact.notes,
        tags: JSON.stringify(newContact.tags),
        metadata: JSON.stringify(newContact.metadata),
        contactType: roleType,
        contactTypeSource: roleType ? 'heuristic' : null,
      });

      this.recordProvenanceSync(newContact.email, {
        firstSeen: newContact.firstSeen,
        lastSeen: newContact.lastSeen,
        emailCount: newContact.emailCount,
        sentCount: newContact.sentCount,
        receivedCount: newContact.receivedCount,
      });

      return newContact;
    }
  }

  /**
   * Get contact by email
   */
  async getByEmail(email: string): Promise<ContactRecord | null> {
    return this.getByEmailSync(email);
  }

  /** Synchronous core of {@link getByEmail} — callable inside a transaction. */
  getByEmailSync(email: string): ContactRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM ${CONTACTS} WHERE email = ?`)
      .get(this.normalizeEmailKey(email)) as any;

    return row ? this.rowToContactRecord(row) : null;
  }

  /**
   * The agent-facing contact type for one address, or `'unknown'`.
   *
   * A single-column read that the pipeline calls once per email, so it stays
   * out of {@link getByEmail} (which hydrates the whole row and its JSON
   * blobs). It lives here rather than in the pipeline so the directory's
   * schema qualification is applied in exactly one place.
   */
  getContactTypeSync(email: string): string {
    const row = this.db
      .prepare(`SELECT contact_type FROM ${CONTACTS} WHERE email = ?`)
      .get(this.normalizeEmailKey(email)) as { contact_type?: string } | undefined;
    return row?.contact_type || 'unknown';
  }

  /**
   * Get contact by ID
   */
  async get(id: string): Promise<ContactRecord | null> {
    const row = this.db
      .prepare(`SELECT * FROM ${CONTACTS} WHERE id = ?`)
      .get(id) as any;

    return row ? this.rowToContactRecord(row) : null;
  }

  /**
   * Get contacts with pagination, search, and optional contact-type filter.
   *
   * The `contactType` filter narrows to rows where the agent (or the user,
   * via manual edit) set `contact_type = ?`. Pass `"unknown"` to match
   * contacts that are either explicitly 'unknown' or have no type set yet
   * (NULL) — otherwise a freshly-scanned address book returns zero rows
   * because auto-classification hasn't run.
   */
  async getAll(options: PaginationOptions & { search?: string; contactType?: string }): Promise<ContactRecord[]> {
    const sortBy = options.sortBy || 'last_seen';
    const { column: sortColumn, direction: sortDirection } = this.safeOrderBy(
      options.sortBy, options.sortOrder, CONTACT_SORT_COLUMNS, 'last_seen'
    );
    const now = this.now();

    const { where, params: filterParams, nameMatch } = this.buildListWhere(options);

    let sql: string;
    const params: any[] = [];

    if (sortBy === 'relevance') {
      sql = `
        SELECT *,
          ((sent_count * 3 + received_count) * (1.0 / (1.0 + (? - last_seen) / 2592000.0))) as relevance_score
        FROM ${CONTACTS}
      `;
      params.push(now);
      sql += where;
      params.push(...filterParams);
      // Somebody found by their name or address stands before the people who
      // merely work at a company of that name.
      if (nameMatch) params.push(...nameMatch.params);
      sql += ` ORDER BY ${nameMatch ? `CASE WHEN ${nameMatch.sql} THEN 0 ELSE 1 END, ` : ''}relevance_score ${sortDirection}, email`;
    } else {
      sql = `SELECT * FROM ${CONTACTS}`;
      sql += where;
      params.push(...filterParams);
      // By the name on screen: the one the user typed, else the one from mail, else the
      // address; whatever its case and accents ("Łukasz" stands at L). The address second,
      // so that contacts alike in the first key do not change places between two pages.
      const sortKey = sortColumn === 'name' ? "fold_text(COALESCE(NULLIF(display_name, ''), NULLIF(name, ''), email))" : sortColumn;
      sql += ` ORDER BY ${sortKey} ${sortDirection}, email`;
    }

    sql += ' LIMIT ? OFFSET ?';
    params.push(options.limit, options.offset);

    const rows = withFoldText(this.db).prepare(sql).all(...params) as any[];
    return rows.map(row => this.rowToContactRecord(row));
  }

  /**
   * Get contacts count (matches the same filters as getAll).
   */
  async getCount(search?: string, contactType?: string): Promise<number> {
    const { where, params } = this.buildListWhere({ search, contactType });
    const sql = `SELECT COUNT(*) as count FROM ${CONTACTS}` + where;
    const row = withFoldText(this.db).prepare(sql).get(...params) as any;
    return row.count;
  }

  /**
   * Compose WHERE clause + params for list/count queries. Shared so the
   * two queries can't drift on filter semantics.
   *
   * Every word typed must match one of the things the list shows of a contact,
   * in any order, whatever its case and accents ({@link withFoldText}).
   * `nameMatch` is the same search over the name and address only.
   */
  private buildListWhere(opts: { search?: string; contactType?: string }): {
    where: string; params: any[]; nameMatch?: { sql: string; params: string[] };
  } {
    const clauses: string[] = [SQL_LISTED_CONTACT];
    const params: any[] = [];
    const words = [...new Set(foldText(opts.search ?? '').trim().split(/\s+/).filter(Boolean))].slice(0, MAX_SEARCH_WORDS);
    for (const word of words) {
      // "+91-98765" is found however the stored number is punctuated.
      const digits = /^[+\d().-]+$/.test(word) ? word.replace(/\D/g, '') : '';
      clauses.push(digits.length >= 3
        ? `(instr(fold_text(${SEARCHED_TEXT}), ?) > 0 OR ${SEARCHED_DIGITS} LIKE ?)`
        : `instr(fold_text(${SEARCHED_TEXT}), ?) > 0`);
      params.push(word);
      if (digits.length >= 3) params.push(`%${digits}%`);
    }

    if (opts.contactType) {
      if (opts.contactType === 'unknown') {
        // Include NULLs so fresh/unclassified contacts show up when the
        // user picks "Unknown" from the filter.
        clauses.push("COALESCE(NULLIF(contact_type, ''), 'unknown') = 'unknown'");
      } else {
        clauses.push('contact_type = ?');
        params.push(opts.contactType);
      }
    }

    return {
      where: ` WHERE ${clauses.join(' AND ')}`,
      params,
      nameMatch: words.length === 0 ? undefined : {
        sql: words.map(() => `instr(fold_text(${NAME_TEXT}), ?) > 0`).join(' AND '),
        params: words,
      },
    };
  }

  /**
   * Update contact
   */
  async update(id: string, updates: Partial<ContactRecord>): Promise<void> {
    this.updateSync(id, updates);
  }

  /** Synchronous core of {@link update} — callable inside a transaction. */
  updateSync(id: string, updates: Partial<ContactRecord>): void {
    const { setClauses, params } = this.buildUpdateClauses(updates, {
      allowedFields: CONTACT_UPDATE_FIELDS,
      boolFields: ['isFavorite'],
      jsonFields: ['tags', 'metadata'],
    });

    if (setClauses.length === 0) return;

    params.id = id;
    this.db.prepare(`
      UPDATE ${CONTACTS}
      SET ${setClauses.join(', ')}
      WHERE id = @id
    `).run(params);
  }

  /**
   * Delete a contact from the directory — for EVERY account, not just this one.
   *
   * The row is shared now, so this is the user saying "I don't want this person
   * in my address book", not "this mailbox no longer sees them". The provenance
   * rows go with it: leaving them behind would make the next sync from any
   * account resurrect the contact with the old counts fused back in.
   *
   * Sourced from the row itself rather than from the caller's idea of the
   * address, and a no-op when the row is already gone — so a delete can never
   * take provenance with it on a mistaken id.
   */
  async delete(id: string): Promise<void> {
    const row = this.db
      .prepare(`SELECT email FROM ${CONTACTS} WHERE id = ?`)
      .get(id) as { email?: string } | undefined;
    if (!row?.email) return;

    this.db.transaction(() => {
      this.db.prepare(`DELETE FROM ${CONTACTS} WHERE id = ?`).run(id);
      this.db.prepare(`DELETE FROM ${CONTACT_ACCOUNTS} WHERE email = ?`).run(row.email);
      this.db.prepare(`DELETE FROM ${CONTACT_SPAM_ONLY} WHERE email = ?`).run(row.email);
    })();
  }

  /**
   * Check if email should be excluded from contacts
   */
  isExcludedEmail(email: string): boolean {
    return isExcludedContactAddress(email);
  }

  /**
   * Mail in Spam from this address was stored. A contact with other mail stays
   * as it is; one without any is known from Spam only.
   */
  noteSpamSenderSync(address: string | null | undefined): void {
    const contact = address ? this.getByEmailSync(address) : null;
    if (contact && !contact.sentCount && !contact.receivedCount) this.noteSpamOnlySync(contact.email, true);
  }

  /**
   * Extract contacts from email
   */
  async extractFromEmail(email: EmailRecord, direction: MailDirection): Promise<void> {
    this.extractFromEmailSync(email, direction);
  }

  /**
   * Synchronous core of {@link extractFromEmail} — callable inside a
   * transaction so a whole batch's contact extraction commits once.
   *
   * ADDS one message to everyone it counts for (see peopleInMail), so it is for
   * mail counted for the first time. To count mail again, use the absolute
   * {@link writeMailCounts}.
   */
  extractFromEmailSync(email: EmailRecord, direction: MailDirection): void {
    const emailDate = email.date || this.now();
    for (const person of peopleInMail(email, direction)) {
      this.upsertSync({
        ...person,
        firstSeen: emailDate,
        lastSeen: emailDate,
        sentCount: direction === 'sent' ? 1 : 0,
        receivedCount: direction === 'received' ? 1 : 0,
      });
    }
  }

  /**
   * Set what THIS mailbox contributes to each contact to exactly the counts
   * given, and each contact's own numbers to the sum over all mailboxes.
   *
   * Absolute, where {@link upsertSync} adds: running it again changes nothing.
   * Everyone the mailbox was once credited for and that `counts` does not name
   * goes to zero. The rows of every OTHER account are read, never written: an
   * account that is not open keeps what it contributed.
   *
   * `create` also adds people the directory does not have and fills in missing
   * names (the user pressed Scan). Without it only existing contacts are
   * corrected, so a contact the user deleted stays deleted.
   *
   * `formerKeys` are earlier provenance ids of this same mailbox (the database
   * file's name before the account was known, an id from before it was
   * canonicalized). Their shares are this mailbox's own mail counted a second
   * time, so they are folded into the current one.
   *
   * `spamSenders` is everyone the mailbox holds mail from in Spam: whoever is
   * not in `counts` as well is noted as known from Spam only.
   *
   * `only` restates these addresses and leaves all others as they are.
   *
   * In small transactions with a pause between them. Returns how many contacts
   * changed.
   */
  async writeMailCounts(
    counts: ReadonlyMap<string, MailCounts>,
    options: { create: boolean; formerKeys?: readonly string[]; spamSenders?: ReadonlySet<string>; only?: readonly string[] },
  ): Promise<number> {
    const key = this.accountKey();
    const former = (options.formerKeys ?? []).filter((id) => id && id !== key);
    const marks = former.map(() => '?').join(', ');
    const credited = this.db.prepare(
      `SELECT DISTINCT email FROM ${CONTACT_ACCOUNTS}
        WHERE account_id IN (${['?', ...former.map(() => '?')].join(', ')})`,
    ).all(key, ...former) as Array<{ email: string }>;
    const spamSenders = options.spamSenders ?? new Set<string>();
    const addresses = options.only ?? [...new Set([...counts.keys(), ...credited.map((row) => row.email), ...spamSenders])];

    const find = this.db.prepare(`SELECT id, name FROM ${CONTACTS} WHERE email = ?`);
    const forget = former.length
      ? this.db.prepare(`DELETE FROM ${CONTACT_ACCOUNTS} WHERE email = ? AND account_id IN (${marks})`)
      : null;
    const share = this.db.prepare(`
      INSERT INTO ${CONTACT_ACCOUNTS}
        (email, account_id, first_seen, last_seen, email_count, sent_count, received_count, updated_at)
      VALUES (@email, @key, @firstSeen, @lastSeen, @emails, @sent, @received, unixepoch())
      ON CONFLICT(email, account_id) DO UPDATE SET
        first_seen = MIN(COALESCE(first_seen, excluded.first_seen), COALESCE(excluded.first_seen, first_seen)),
        last_seen = MAX(COALESCE(last_seen, excluded.last_seen), COALESCE(excluded.last_seen, last_seen)),
        email_count = excluded.email_count,
        sent_count = excluded.sent_count,
        received_count = excluded.received_count,
        updated_at = unixepoch()
      WHERE email_count IS NOT excluded.email_count
         OR sent_count IS NOT excluded.sent_count
         OR received_count IS NOT excluded.received_count
    `);
    const restateTotal = this.totalsWriter();

    let changed = 0;
    const write = this.db.transaction((chunk: string[]) => {
      for (const email of chunk) {
        const counted = counts.get(email);
        let row = find.get(email) as { id: string; name: string | null } | undefined;
        if (options.create && counted && (!row || (!row.name && counted.name))) {
          // Creates the row or fills in the name, under upsertSync's own rules;
          // the numbers it writes are replaced just below.
          this.upsertSync({ email, name: counted.name, firstSeen: counted.firstSeen, lastSeen: counted.lastSeen });
          row = find.get(email) as { id: string; name: string | null };
        }
        if (!row) continue;
        forget?.run(email, ...former);
        share.run({
          email, key,
          firstSeen: counted?.firstSeen ?? null, lastSeen: counted?.lastSeen ?? null,
          emails: counted ? counted.sent + counted.received : 0,
          sent: counted?.sent ?? 0, received: counted?.received ?? 0,
        });
        if (counted) this.noteSpamOnlySync(email, false);
        else if (spamSenders.has(email)) this.noteSpamOnlySync(email, true);
        changed += restateTotal(email);
      }
    });
    for (let i = 0; i < addresses.length; i += COUNT_WRITE_CHUNK) {
      if (i > 0) await yieldToEventLoop();
      write(addresses.slice(i, i + COUNT_WRITE_CHUNK));
    }
    return changed;
  }

  /**
   * Set how much mail this mailbox received from one address, leaving what it
   * sent there: some of their mail went into Spam or came out of it. `counts` is
   * their mail outside Spam, undefined when there is none; `inSpam` whether they
   * have mail in Spam. Everything else is as in {@link writeMailCounts}.
   */
  async restateReceived(
    email: string, counts: MailCounts | undefined, { create, inSpam }: { create: boolean; inSpam: boolean },
  ): Promise<number> {
    const share = this.db.prepare(`SELECT sent_count, first_seen, last_seen FROM ${CONTACT_ACCOUNTS} WHERE email = ? AND account_id = ?`)
      .get(email, this.accountKey()) as { sent_count: number | null; first_seen: number | null; last_seen: number | null } | undefined;
    const sent = share?.sent_count ?? 0;
    const now = this.now();
    const all = counts || sent > 0
      ? { firstSeen: share?.first_seen ?? now, lastSeen: share?.last_seen ?? now, name: null, received: 0, ...counts, sent }
      : undefined;
    return this.writeMailCounts(new Map(all ? [[email, all]] : []), {
      create, only: [email], spamSenders: new Set(inSpam ? [email] : []),
    });
  }

  /** Sets a contact's own numbers to the sum over all accounts; answers how many rows that changed. */
  private totalsWriter(): (email: string) => number {
    const total = this.db.prepare(`
      SELECT COALESCE(SUM(email_count), 0) AS emails, COALESCE(SUM(sent_count), 0) AS sent,
             COALESCE(SUM(received_count), 0) AS received
        FROM ${CONTACT_ACCOUNTS} WHERE email = ?
    `);
    const store = this.db.prepare(`
      UPDATE ${CONTACTS} SET email_count = @emails, sent_count = @sent, received_count = @received
       WHERE email = @email AND (email_count IS NOT @emails OR sent_count IS NOT @sent OR received_count IS NOT @received)
    `);
    return (email) => store.run({ email, ...(total.get(email) as object) }).changes;
  }

  /**
   * Take off every contact what accounts that are not in `accountIds` had
   * contributed. The contacts stay. `accountIds` must be every account there is,
   * from a read that fails loudly; an empty list changes nothing.
   *
   * Only shares filed under an account id go. One filed under a database's file
   * name is an open mailbox's own, until {@link writeMailCounts} folds it in.
   * Returns how many contacts changed.
   */
  async keepOnlySharesOf(accountIds: readonly string[]): Promise<number> {
    if (accountIds.length === 0) return 0;
    const gone = `account_id LIKE 'acct-%' AND account_id NOT IN (${accountIds.map(() => '?').join(', ')})`;
    const emails = this.db.prepare(`SELECT DISTINCT email FROM ${CONTACT_ACCOUNTS} WHERE ${gone}`)
      .pluck().all(...accountIds) as string[];
    const forget = this.db.prepare(`DELETE FROM ${CONTACT_ACCOUNTS} WHERE email = ? AND ${gone}`);
    const restateTotal = this.totalsWriter();
    let changed = 0;
    const write = this.db.transaction((chunk: string[]) => {
      for (const email of chunk) {
        forget.run(email, ...accountIds);
        changed += restateTotal(email);
      }
    });
    for (let i = 0; i < emails.length; i += COUNT_WRITE_CHUNK) {
      if (i > 0) await yieldToEventLoop();
      write(emails.slice(i, i + COUNT_WRITE_CHUNK));
    }
    return changed;
  }

  /**
   * Give each of the user's own addresses its owner's name, or none, replacing
   * whatever mail once called it. Returns how many contacts changed.
   *
   * `own` maps every configured account's address (lowercased) to the name the
   * user gave themselves, null when they gave none. Rows that already agree are
   * not written, so running it again changes nothing. A name the user typed
   * (`display_name`, or a profile they saved) is never touched, and an address
   * with no contact row does not get one.
   */
  repairOwnNames(own: ReadonlyMap<string, string | null>): number {
    const write = this.db.prepare(
      `UPDATE ${CONTACTS} SET name = ?, enrichment = ?, updated_at = ? WHERE id = ?`
    );
    let repaired = 0;
    this.db.transaction(() => {
      for (const [address, ownName] of own) {
        const contact = this.getByEmailSync(address);
        if (!contact) continue;
        // The profile's full name stands in wherever the name is missing, so a
        // wrong one there would come straight back on screen.
        const profile = contact.enrichment ?? null;
        const profileIsWrong = contact.enrichmentSource !== 'user'
          && !!profile?.fullName && profile.fullName !== ownName;
        if ((contact.name || null) === ownName && !profileIsWrong) continue;
        const enrichment = profileIsWrong ? { ...profile, fullName: ownName } : profile;
        write.run(ownName, enrichment ? JSON.stringify(enrichment) : null, this.now(), contact.id);
        repaired += 1;
      }
    })();
    return repaired;
  }

  /**
   * Correct names that mail once supplied wrongly, from this mailbox's mail as
   * it is stored now; {@link findBetterNames} says which. Returns how many
   * contacts changed. A name the user typed (`display_name`, or in a profile
   * they saved) is never touched, nor is an address of the user's own. Throws
   * when the accounts cannot be read, so the correction is not taken as done.
   */
  async correctNames(repair: NameRepair): Promise<number> {
    const own = this.ownAddresses();
    const typed = (row: { name: string; enrichment: string | null; enrichment_source: string | null }): boolean =>
      row.enrichment_source === 'user' && this.parseJsonField<ContactEnrichment | null>(row.enrichment, null)?.fullName === row.name;
    const contacts = (this.db.prepare(`
      SELECT id, email, name, enrichment_source,
             CASE WHEN enrichment_source = 'user' THEN enrichment END AS enrichment
      FROM ${CONTACTS} WHERE COALESCE(name, '') != '' AND COALESCE(kind, 'individual') != 'company'
    `).all() as Array<NamedContact & { enrichment: string | null; enrichment_source: string | null }>)
      .filter((row) => !own.has(row.email) && !typed(row));
    const better = await findBetterNames(() => this.db, contacts, repair);

    let corrected = 0;
    this.db.transaction(() => {
      const find = this.db.prepare(`SELECT name, enrichment, enrichment_source FROM ${CONTACTS} WHERE id = ?`);
      const write = this.db.prepare(`UPDATE ${CONTACTS} SET name = ?, enrichment = ?, updated_at = ? WHERE id = ?`);
      for (const { id, name: stored } of contacts) {
        const name = better.get(id);
        // Read again: the mail was read in steps, and the contact may have changed or gone since.
        const row = name && find.get(id) as { name: string | null; enrichment: string | null; enrichment_source: string | null } | undefined;
        if (!row || row.name !== stored) continue;
        const profile = this.parseJsonField<ContactEnrichment | null>(row.enrichment, null);
        const follows = row.enrichment_source !== 'user' && profile?.fullName === stored;
        write.run(name, follows ? JSON.stringify({ ...profile, fullName: name }) : row.enrichment, this.now(), id);
        corrected += 1;
      }
    })();
    return corrected;
  }

  /**
   * Take back facts that older versions filed under the wrong person: the
   * user's own company and its numbers on somebody outside it, another
   * company's site or address on a company contact, one person's title and
   * direct line on a shared mailbox. Returns how many contacts changed.
   *
   * Only what breaks those rules goes. A profile the user saved is never
   * changed, and a title, company or phone that differs from what mail supplied
   * was typed by the user, so it stays. Running it again changes nothing.
   *
   * `nameInMail` looks in every account's mail for what an address calls itself;
   * without it, only this account's is read.
   */
  async repairForeignFacts(
    ownDomains: readonly string[],
    nameInMail: NameInMail = (address, accepts) => nameFromSender(this.db, address, accepts),
  ): Promise<number> {
    const repairable = `enrichment IS NOT NULL AND COALESCE(kind, 'individual') != 'company' AND COALESCE(enrichment_source, '') != 'user'`;
    const rows = this.db.prepare(`SELECT * FROM ${CONTACTS} WHERE ${repairable}`).all() as any[];
    const colleagues = this.detailsAt(rows, ownDomains);
    let repaired = 0;
    // Read again: this goes in steps, and the user may have saved the contact since.
    const now = this.db.prepare(`SELECT * FROM ${CONTACTS} WHERE id = ? AND ${repairable}`);
    const repairSome = this.db.transaction((some: any[]) => {
      for (const { id } of some) {
        const row = now.get(id);
        if (row && this.repairFactsOf(row, ownDomains, colleagues, nameInMail)) repaired += 1;
      }
    });
    for (let i = 0; i < rows.length; i += COUNT_WRITE_CHUNK) {
      if (i > 0) await yieldToEventLoop();
      repairSome(rows.slice(i, i + COUNT_WRITE_CHUNK));
    }
    return repaired;
  }

  /** The numbers (with how often each was seen) and personal details of the people at `ownDomains`. */
  private detailsAt(rows: any[], ownDomains: readonly string[]): { phones: Map<string, number>; personal: Set<string> } {
    const phones = new Map<string, number>();
    const personal = new Set<string>();
    for (const row of rows) {
      if (!companyDomainsOf([row.email]).some((domain) => ownDomains.includes(domain))) continue;
      const facts = this.parseJsonField<ContactEnrichment>(row.enrichment, {});
      const mined = this.parseJsonField<Record<string, number>>(row.phones_mined, {});
      for (const phone of [facts.companyPhone, facts.personalPhone, facts.whatsappNumber, row.phone, row.mobile_e164]) {
        const key = phoneKey(phone);
        if (key) phones.set(key, Math.max(phones.get(key) ?? 0, mined[key] ?? 1));
      }
      for (const key of PERSONAL_FACTS) if (facts[key]) personal.add(`${key}:${facts[key]}`);
    }
    return { phones, personal };
  }

  private repairFactsOf(
    row: any, ownDomains: readonly string[], colleagues: ReturnType<ContactRepository['detailsAt']>, nameInMail: NameInMail,
  ): boolean {
    const before = this.parseJsonField<ContactEnrichment | null>(row.enrichment, null);
    if (!before) return false;
    const after = withoutForeignFacts(before, { address: row.email, ownDomains });
    const outside = !companyDomainsOf([row.email]).some((domain) => ownDomains.includes(domain));
    // A colleague who also writes from a private address is one person with two
    // contacts, so what the two share is their own.
    const { fullName } = before;
    const isColleagueThemselves = outside && !!fullName && colleagues.personal.has(`fullName:${fullName}`)
      && (isAddressOfName(row.email, fullName) || nameInMail(row.email, (name) => isSameFullName(name, fullName)) !== null);
    const mined = this.parseJsonField<Record<string, number>>(row.phones_mined, {});
    // The same rule as the scan's (withoutInsideNumbers): a colleague may have
    // quoted this person, so a number seen more often from them is theirs.
    const isColleagues = (phone: string | null | undefined): boolean => {
      const key = phoneKey(phone);
      return outside && !isColleagueThemselves && !!key && colleagues.phones.has(key) && (mined[key] ?? 0) <= colleagues.phones.get(key)!;
    };
    for (const key of ['companyPhone', 'personalPhone', 'whatsappNumber'] as const) if (isColleagues(after[key])) after[key] = null;
    // A profile that showed the user's company was read from a colleague's
    // signature, so whatever it shares with a colleague is the colleague's too.
    if (outside && !isColleagueThemselves && claimsOwnCompany(before, ownDomains)) {
      for (const key of PERSONAL_FACTS) if (after[key] && colleagues.personal.has(`${key}:${after[key]}`)) after[key] = null;
    }

    const mobileIsColleagues = isColleagues(row.mobile_e164);
    if (JSON.stringify(after) === JSON.stringify(before) && !mobileIsColleagues) return false;
    // A column follows its fact only where the two agreed; where they differ the
    // user typed the column.
    const follow = (column: string | null, was: string | null | undefined, is: string | null | undefined): string | null =>
      (column && column === was && !is ? null : column);
    const phonesGone = (['companyPhone', 'personalPhone', 'whatsappNumber'] as const).filter((key) => before[key] && !after[key]);
    const phone = phonesGone.some((key) => phoneKey(before[key]) === phoneKey(row.phone))
      ? after.companyPhone || after.personalPhone || null
      : row.phone;
    const title = follow(row.title, before.designation, after.designation);
    const organization = follow(row.organization, before.companyName, after.companyName);
    const companyLink = before.companyDomain && !after.companyDomain ? null : row.company_contact_id;
    // Without the colleague's name, the contact has the one their own mail gives.
    let name = follow(row.name, before.fullName, after.fullName);
    if (row.name && !name && this.mailMayName(row.email)) name = nameInMail(row.email, (own) => !isSameFullName(own, row.name));
    this.db.prepare(`
      UPDATE ${CONTACTS} SET enrichment = ?, name = ?, title = ?, organization = ?, phone = ?, company_contact_id = ?,
        mobile_e164 = ?, person_id = ?, phones_mined_through = ?, updated_at = ?
      WHERE id = ?
    `).run(
      JSON.stringify(after), name, title, organization, phone, companyLink,
      mobileIsColleagues ? null : row.mobile_e164, mobileIsColleagues ? null : row.person_id,
      // Their own number may be in the same mail: the next Scan reads it again.
      phonesGone.length > 0 ? null : row.phones_mined_through,
      this.now(), row.id,
    );
    // The open history entry describes the same moment. Left as it was, the next
    // review would close it as a job this person once had.
    this.db.prepare(`
      UPDATE ${ENRICHMENT_HISTORY} SET enrichment = ?, designation = ?, organization = ?, company_contact_id = ?
      WHERE contact_id = ? AND effective_to IS NULL AND source != 'user'
    `).run(JSON.stringify(after), title, organization, companyLink, row.id);
    return true;
  }

  /**
   * What contacts have from the signatures in their mail, so that mail can be
   * read again to confirm or refute it. Profiles the user saved are left out.
   */
  getSignatureFacts(): Array<{ id: string; email: string; name: string | null; facts: SignatureFacts }> {
    const rows = this.db.prepare(`
      SELECT id, email, name, enrichment FROM ${CONTACTS}
      WHERE enrichment IS NOT NULL AND COALESCE(kind, 'individual') != 'company' AND COALESCE(enrichment_source, '') != 'user'
    `).all() as Array<{ id: string; email: string; name: string | null; enrichment: string }>;
    return rows.flatMap(({ id, email, name, enrichment }) => {
      const profile = this.parseJsonField<ContactEnrichment | null>(enrichment, null) ?? {};
      const facts: SignatureFacts = {};
      for (const key of SIGNATURE_FACTS) if (profile[key] && typeof profile[key] === 'string') facts[key] = profile[key];
      return Object.keys(facts).length > 0 ? [{ id, email, name, facts }] : [];
    });
  }

  /**
   * Replace facts that were judged wrong: `was` is what was judged, `is` what
   * their mail really gives (null for nothing). A fact that changed since, one
   * the user saved and a column the user typed over stay. Returns whether
   * anything changed.
   */
  correctSignatureFacts(
    id: string, was: SignatureFacts, is: SignatureFacts,
    nameInMail: NameInMail = (address, accepts) => nameFromSender(this.db, address, accepts),
  ): boolean {
    const row = this.db.prepare(`SELECT * FROM ${CONTACTS} WHERE id = ? AND COALESCE(enrichment_source, '') != 'user'`).get(id) as any;
    const before = this.parseJsonField<ContactEnrichment | null>(row?.enrichment, null);
    if (!before) return false;
    const wrong = SIGNATURE_FACTS.filter((key) => key in is && before[key] && before[key] === was[key] && is[key] !== was[key]);
    if (wrong.length === 0) return false;
    const after: ContactEnrichment = { ...before };
    for (const key of wrong) after[key] = is[key] ?? null;
    const employer = wrong.includes('companyName');
    // Without the company, what describes it says nothing about this person.
    if (employer && !after.companyName) {
      Object.assign(after, { companyDomain: null, companyWebsite: null, companyAddress: null, companyLinkedinUrl: null });
    }
    const follow = (column: string | null, key: keyof SignatureFacts): string | null =>
      (column && column === before[key] ? after[key] ?? null : column);
    const phonesGone = wrong.filter((key) => /phone|whatsapp/i.test(key)).map((key) => phoneKey(before[key])).filter(Boolean);
    const phone = phonesGone.includes(phoneKey(row.phone)) ? after.companyPhone || after.personalPhone || null : row.phone;
    const mobileGone = phonesGone.includes(phoneKey(row.mobile_e164));
    const title = follow(row.title, 'designation');
    const organization = follow(row.organization, 'companyName');
    const companyLink = employer && !after.companyName ? null : row.company_contact_id;
    let name = follow(row.name, 'fullName');
    if (row.name && !name && this.mailMayName(row.email)) name = nameInMail(row.email, (own) => !isSameFullName(own, row.name));
    this.db.transaction(() => {
      this.db.prepare(`
        UPDATE ${CONTACTS} SET enrichment = ?, name = ?, title = ?, organization = ?, phone = ?, company_contact_id = ?,
          mobile_e164 = ?, person_id = ?, phones_mined_through = ?, updated_at = ?
        WHERE id = ?
      `).run(
        JSON.stringify(after), name, title, organization, phone, companyLink,
        mobileGone ? null : row.mobile_e164, mobileGone ? null : row.person_id,
        phonesGone.length > 0 ? null : row.phones_mined_through, this.now(), id,
      );
      // The open history entry describes the same moment; see repairFactsOf.
      this.db.prepare(`
        UPDATE ${ENRICHMENT_HISTORY} SET enrichment = ?, designation = ?, organization = ?, company_contact_id = ?
        WHERE contact_id = ? AND effective_to IS NULL AND source != 'user'
      `).run(JSON.stringify(after), title, organization, companyLink, id);
      // The company's own entry took its name from the same reading.
      if (employer && after.companyName && row.company_contact_id) {
        this.db.prepare(`
          UPDATE ${CONTACTS} SET name = CASE WHEN name = @was THEN @is ELSE name END, organization = @is, updated_at = @now
          WHERE id = @company AND kind = 'company' AND organization = @was
        `).run({ was: before.companyName, is: after.companyName, now: this.now(), company: row.company_contact_id });
      }
    })();
    return true;
  }

  /**
   * Have the next Scan read the mail of everybody at a free provider again. The
   * numbers kept from their mail were read before a signature had to name its
   * sender, and Scan would file them again without looking.
   */
  readFreeMailPhonesAgain(): void {
    const rows = this.db.prepare(`SELECT id, email FROM ${CONTACTS} WHERE phones_mined_through IS NOT NULL`).all() as Array<{ id: string; email: string }>;
    const again = this.db.prepare(`UPDATE ${CONTACTS} SET phones_mined_through = NULL WHERE id = ?`);
    this.db.transaction(() => {
      for (const { id, email } of rows) if (companyDomainsOf([email]).length === 0) again.run(id);
    })();
  }

  // ========== Sender Stats Operations ==========

  /**
   * Get sender stats by email
   */
  async getSenderStats(email: string): Promise<SenderStats | null> {
    return this.getSenderStatsSync(email);
  }

  /** Synchronous core of {@link getSenderStats} — callable inside a transaction. */
  getSenderStatsSync(email: string): SenderStats | null {
    const row = this.db
      .prepare('SELECT * FROM sender_stats WHERE email = ?')
      .get(this.normalizeEmailKey(email)) as any;

    return row ? this.rowToSenderStats(row) : null;
  }

  /**
   * Distinct sender domains, most recently heard from first — the queue the
   * sender-identity lookups (BIMI logo, favicon) work through, so the domains
   * the user actually sees get resolved first.
   */
  async getRecentSenderDomains(limit: number): Promise<string[]> {
    const rows = this.db
      .prepare(
        `SELECT domain FROM sender_stats
         WHERE domain IS NOT NULL AND domain != ''
         GROUP BY domain
         ORDER BY MAX(COALESCE(last_received, first_seen)) DESC
         LIMIT ?`,
      )
      .all(Math.max(1, Math.floor(limit))) as Array<{ domain: string }>;
    return rows.map((r) => r.domain.toLowerCase());
  }

  /**
   * Get sender stats by domain
   */
  async getSenderStatsByDomain(domain: string): Promise<SenderStats[]> {
    const rows = this.db
      .prepare('SELECT * FROM sender_stats WHERE domain = ?')
      .all(domain.toLowerCase().trim()) as any[];

    return rows.map(row => this.rowToSenderStats(row));
  }

  /**
   * SET engagement counters to absolute values (as opposed to
   * {@link upsertSenderStats}, which ADDS to them).
   *
   * For a full re-scan, which reads every email and therefore knows the true
   * totals. The additive path made re-scanning cumulative: each press of "Scan"
   * stacked another complete pass onto the stored values, so counters climbed
   * without bound and reached impossible states (read_count above
   * received_count). Writing absolutes makes a scan idempotent — run it twice
   * and the numbers are the same.
   *
   * Only the five scan-derived counters are touched. Reputation, VIP/blocked,
   * auth counts and first_seen are owned by other paths and left alone.
   * Chunked + yielding: a large mailbox can produce thousands of addresses and
   * better-sqlite3 is synchronous.
   */
  async setSenderStatsCounts(
    entries: Array<{
      email: string;
      receivedCount: number; readCount: number; deletedCount: number;
      repliedCount: number; sentToCount: number;
    }>,
  ): Promise<void> {
    if (entries.length === 0) return;
    const CHUNK = 500;
    for (let i = 0; i < entries.length; i += CHUNK) {
      const chunk = entries.slice(i, i + CHUNK);
      this.db.transaction(() => {
        for (const e of chunk) {
          const email = this.normalizeEmailKey(e.email);
          if (!email) continue;
          // Seed the row (and its domain/first_seen) if this sender is new,
          // then state the counters absolutely.
          this.upsertSenderStatsSync({ email });
          this.db.prepare(
            `UPDATE sender_stats
                SET received_count = ?, read_count = ?, deleted_count = ?,
                    replied_count = ?, sent_to_count = ?
              WHERE email = ?`,
          ).run(
            e.receivedCount, e.readCount, e.deletedCount,
            e.repliedCount, e.sentToCount, email,
          );
        }
      })();
      if (i + CHUNK < entries.length) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  }

  /**
   * Correct how many messages each known sender sent and how many of them were
   * read, to the counts given. The rest of the row stays: replies and deletions
   * also hold what the user did with mail that is no longer stored. A sender
   * without a row does not get one.
   */
  async correctReceivedCounts(
    entries: ReadonlyArray<{ email: string; receivedCount: number; readCount: number }>,
  ): Promise<void> {
    const correct = this.db.prepare(`
      UPDATE sender_stats SET received_count = @received, read_count = @read
       WHERE email = @email AND (received_count IS NOT @received OR read_count IS NOT @read)
    `);
    const write = this.db.transaction((chunk: typeof entries) => {
      for (const entry of chunk) {
        correct.run({ email: this.normalizeEmailKey(entry.email), received: entry.receivedCount, read: entry.readCount });
      }
    });
    for (let i = 0; i < entries.length; i += 500) {
      if (i > 0) await yieldToEventLoop();
      write(entries.slice(i, i + 500));
    }
  }

  /**
   * Upsert sender stats. `eventDate` is the email's own date — pass it
   * when backfilling so last_received/last_replied/last_sent_to reflect
   * the mail, not the wall clock. Defaults to now for live actions.
   */
  async upsertSenderStats(stats: {
    email: string;
    receivedCount?: number;
    repliedCount?: number;
    sentToCount?: number;
    readCount?: number;
    deletedCount?: number;
    authPass?: boolean;
    eventDate?: number;
  }): Promise<SenderStats> {
    return this.upsertSenderStatsSync(stats);
  }

  /**
   * Synchronous core of {@link upsertSenderStats} — callable inside a
   * transaction so a batch's sender-stat updates commit once.
   */
  upsertSenderStatsSync(stats: {
    email: string;
    receivedCount?: number;
    repliedCount?: number;
    sentToCount?: number;
    readCount?: number;
    deletedCount?: number;
    authPass?: boolean;
    eventDate?: number;
  }): SenderStats {
    const now = this.now();
    const when = stats.eventDate ?? now;
    const email = this.normalizeEmailKey(stats.email);
    const domain = email.split('@')[1] || '';
    const existing = this.getSenderStatsSync(email);

    if (existing) {
      const updates: any = {};

      if (stats.receivedCount !== undefined) {
        updates.received_count = existing.receivedCount + stats.receivedCount;
        updates.last_received = Math.max(existing.lastReceived || 0, when);
      }
      if (stats.repliedCount !== undefined) {
        updates.replied_count = existing.repliedCount + stats.repliedCount;
        updates.last_replied = Math.max(existing.lastReplied || 0, when);
      }
      if (stats.sentToCount !== undefined) {
        updates.sent_to_count = existing.sentToCount + stats.sentToCount;
        updates.last_sent_to = Math.max(existing.lastSentTo || 0, when);
      }
      if (when < (existing.firstSeen || Infinity)) {
        updates.first_seen = when;
      }
      if (stats.readCount !== undefined) {
        updates.read_count = Math.max(0, existing.readCount + stats.readCount);
      }
      if (stats.deletedCount !== undefined) {
        updates.deleted_count = Math.max(0, existing.deletedCount + stats.deletedCount);
      }
      if (stats.authPass !== undefined) {
        if (stats.authPass) {
          updates.auth_pass_count = existing.authPassCount + 1;
        } else {
          updates.auth_fail_count = existing.authFailCount + 1;
        }
      }

      if (Object.keys(updates).length > 0) {
        const setClauses = Object.keys(updates).map(k => `${k} = ?`).join(', ');
        const values = Object.values(updates);
        this.db.prepare(`UPDATE sender_stats SET ${setClauses} WHERE email = ?`).run(...values, email);
      }

      return { ...existing, ...this.snakeToCamelObject(updates) };
    } else {
      const id = randomUUID();

      this.db.prepare(`
        INSERT INTO sender_stats (
          id, email, domain, received_count, replied_count, sent_to_count, read_count, deleted_count,
          first_seen, last_received, last_replied, last_sent_to,
          auth_pass_count, auth_fail_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, email, domain,
        stats.receivedCount || 0, stats.repliedCount || 0, stats.sentToCount || 0,
        stats.readCount || 0, stats.deletedCount || 0,
        when,
        stats.receivedCount ? when : null,
        stats.repliedCount ? when : null,
        stats.sentToCount ? when : null,
        stats.authPass === true ? 1 : 0,
        stats.authPass === false ? 1 : 0
      );

      return {
        id, email, domain,
        receivedCount: stats.receivedCount || 0,
        repliedCount: stats.repliedCount || 0,
        sentToCount: stats.sentToCount || 0,
        readCount: stats.readCount || 0,
        deletedCount: stats.deletedCount || 0,
        firstSeen: when,
        lastReceived: stats.receivedCount ? when : null,
        lastReplied: stats.repliedCount ? when : null,
        lastSentTo: stats.sentToCount ? when : null,
        reputationScore: 0, isVip: false, isBlocked: false,
        authPassCount: stats.authPass === true ? 1 : 0,
        authFailCount: stats.authPass === false ? 1 : 0,
        createdAt: now, updatedAt: now,
      };
    }
  }

  /**
   * Set sender VIP status
   */
  async setSenderVip(email: string, isVip: boolean): Promise<void> {
    this.db.prepare('UPDATE sender_stats SET is_vip = ? WHERE email = ?')
      .run(isVip ? 1 : 0, this.normalizeEmailKey(email));
  }

  /**
   * Set sender blocked status
   */
  async setSenderBlocked(email: string, isBlocked: boolean): Promise<void> {
    this.db.prepare('UPDATE sender_stats SET is_blocked = ? WHERE email = ?')
      .run(isBlocked ? 1 : 0, this.normalizeEmailKey(email));
  }

  /**
   * Get VIP senders
   */
  async getVipSenders(): Promise<SenderStats[]> {
    const rows = this.db.prepare('SELECT * FROM sender_stats WHERE is_vip = 1').all() as any[];
    return rows.map(row => this.rowToSenderStats(row));
  }

  /**
   * Get blocked senders
   */
  async getBlockedSenders(): Promise<SenderStats[]> {
    const rows = this.db.prepare('SELECT * FROM sender_stats WHERE is_blocked = 1').all() as any[];
    return rows.map(row => this.rowToSenderStats(row));
  }

  // ========== Signature Pattern Operations ==========

  /**
   * Save signature pattern
   */
  async saveSignaturePattern(pattern: {
    email: string;
    htmlSelector: string;
    sampleHtml?: string;
    emailId?: string;
    confidence: 'high' | 'medium' | 'low';
  }): Promise<SignaturePattern> {
    const now = this.now();
    const id = randomUUID();
    const email = this.normalizeEmailKey(pattern.email);

    const existing = await this.getSignaturePatternByEmail(email);
    if (existing) {
      const emailIds = existing.emailIds;
      if (pattern.emailId && !emailIds.includes(pattern.emailId)) {
        emailIds.push(pattern.emailId);
      }

      this.db.prepare(`
        UPDATE signature_patterns
        SET html_selector = ?, sample_html = ?, email_ids = ?, confidence = ?, usage_count = usage_count + 1, last_used = ?
        WHERE email = ?
      `).run(pattern.htmlSelector, pattern.sampleHtml || existing.sampleHtml, JSON.stringify(emailIds), pattern.confidence, now, email);

      return { ...existing, htmlSelector: pattern.htmlSelector, emailIds, lastUsed: now };
    }

    const emailIds = pattern.emailId ? [pattern.emailId] : [];
    this.db.prepare(`
      INSERT INTO signature_patterns (id, email, html_selector, sample_html, email_ids, confidence, usage_count, last_used)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, email, pattern.htmlSelector, pattern.sampleHtml || null, JSON.stringify(emailIds), pattern.confidence, 1, now);

    return {
      id, email, htmlSelector: pattern.htmlSelector, sampleHtml: pattern.sampleHtml || null,
      emailIds, confidence: pattern.confidence, usageCount: 1, lastUsed: now, createdAt: now,
    };
  }

  /**
   * Get signature pattern by email
   */
  async getSignaturePatternByEmail(email: string): Promise<SignaturePattern | null> {
    const row = this.db
      .prepare('SELECT * FROM signature_patterns WHERE email = ?')
      .get(this.normalizeEmailKey(email)) as any;

    return row ? this.rowToSignaturePattern(row) : null;
  }

  /**
   * Get all signature patterns
   */
  async getSignaturePatterns(options?: { limit?: number; offset?: number }): Promise<SignaturePattern[]> {
    let sql = 'SELECT * FROM signature_patterns ORDER BY last_used DESC';
    const params: any[] = [];

    // SQLite rejects OFFSET without LIMIT ("near \"OFFSET\": syntax error"), so
    // `{ offset: 20 }` alone threw instead of paging. -1 is SQLite's "no limit",
    // which is what a caller asking only for an offset means.
    if (options?.limit || options?.offset) {
      sql += ' LIMIT ?';
      params.push(options?.limit ?? -1);
    }
    if (options?.offset) {
      sql += ' OFFSET ?';
      params.push(options.offset);
    }

    const rows = this.db.prepare(sql).all(...params) as any[];
    return rows.map(row => this.rowToSignaturePattern(row));
  }

  /**
   * Delete signature pattern
   */
  async deleteSignaturePattern(id: string): Promise<void> {
    this.db.prepare('DELETE FROM signature_patterns WHERE id = ?').run(id);
  }

  // Snooze operations moved to sqlite-storage.ts (uses tags on emails table directly)

  // ========== Sender Context Batch ==========

  /**
   * Get sender context for a batch of email addresses.
   * Joins contacts and sender_stats tables for a complete picture.
   */
  getSenderContextBatch(emails: string[]): Record<string, SenderContext> {
    if (emails.length === 0) return {};

    const placeholders = emails.map(() => '?').join(', ');
    const lowered = emails.map(e => e.toLowerCase().trim());

    // SQLite doesn't support FULL OUTER JOIN, so use LEFT JOIN + UNION for sender_stats-only rows
    const rows = this.db.prepare(`
      SELECT
        c.email as email,
        COALESCE(c.email_count, 0) as email_count,
        COALESCE(c.sent_count, 0) as c_sent_count,
        COALESCE(c.received_count, 0) as c_received_count,
        COALESCE(c.is_favorite, 0) as is_favorite,
        COALESCE(ss.replied_count, 0) as replied_count,
        COALESCE(ss.sent_to_count, 0) as sent_to_count,
        COALESCE(ss.read_count, 0) as read_count,
        COALESCE(ss.deleted_count, 0) as deleted_count,
        COALESCE(ss.is_vip, 0) as is_vip,
        COALESCE(ss.is_blocked, 0) as is_blocked,
        ss.last_replied as last_replied,
        ss.last_sent_to as last_sent_to
      FROM ${CONTACTS} c
      LEFT JOIN sender_stats ss ON LOWER(ss.email) = LOWER(c.email)
      WHERE LOWER(c.email) IN (${placeholders})
      UNION ALL
      SELECT
        ss2.email as email,
        0 as email_count,
        0 as c_sent_count,
        COALESCE(ss2.received_count, 0) as c_received_count,
        0 as is_favorite,
        COALESCE(ss2.replied_count, 0) as replied_count,
        COALESCE(ss2.sent_to_count, 0) as sent_to_count,
        COALESCE(ss2.read_count, 0) as read_count,
        COALESCE(ss2.deleted_count, 0) as deleted_count,
        COALESCE(ss2.is_vip, 0) as is_vip,
        COALESCE(ss2.is_blocked, 0) as is_blocked,
        ss2.last_replied as last_replied,
        ss2.last_sent_to as last_sent_to
      FROM sender_stats ss2
      WHERE LOWER(ss2.email) IN (${placeholders})
        AND NOT EXISTS (SELECT 1 FROM ${CONTACTS} c2 WHERE LOWER(c2.email) = LOWER(ss2.email))
    `).all(...lowered, ...lowered) as any[];

    const result: Record<string, SenderContext> = {};

    for (const row of rows) {
      const email = (row.email || '').toLowerCase();
      const isFavorite = row.is_favorite === 1;
      const isVip = row.is_vip === 1;
      const isBlocked = row.is_blocked === 1;
      const sentCount = row.c_sent_count || 0;
      const receivedCount = row.c_received_count || 0;

      let tier: SenderContext['tier'];
      if (isBlocked) {
        tier = 'blocked';
      } else if (isVip || isFavorite) {
        tier = 'vip';
      } else if (sentCount >= 5) {
        tier = 'frequent';
      } else if (receivedCount >= 5) {
        tier = 'known';
      } else if (receivedCount >= 2) {
        tier = 'occasional';
      } else {
        tier = 'first-time';
      }

      result[email] = {
        emailCount: row.email_count || 0,
        sentCount,
        receivedCount,
        repliedCount: row.replied_count || 0,
        sentToCount: row.sent_to_count || 0,
        readCount: row.read_count || 0,
        deletedCount: row.deleted_count || 0,
        lastReplied: row.last_replied || undefined,
        lastSentTo: row.last_sent_to || undefined,
        isFavorite,
        isVip,
        isBlocked,
        tier,
      };
    }

    // Fill in missing entries as first-time
    for (const email of lowered) {
      if (!result[email]) {
        result[email] = {
          emailCount: 0, sentCount: 0, receivedCount: 0,
          repliedCount: 0, sentToCount: 0, readCount: 0, deletedCount: 0,
          isFavorite: false, isVip: false, isBlocked: false,
          tier: 'first-time',
        };
      }
    }

    // Windowed (90d) stats — cheap enough to run in one pass over
    // user_action_log + emails with an IN filter on the caller-supplied
    // address list. Aggregated into result[email].recent so the prompt
    // builder can prefer recent behavior over lifetime averages.
    try {
      const WINDOW_DAYS = 90;
      const since = Math.floor(Date.now() / 1000) - WINDOW_DAYS * 86400;

      // Received (from emails table by from_address)
      const recvRows = this.db.prepare(`
        SELECT LOWER(from_address) AS email, COUNT(*) AS received
        FROM emails
        WHERE LOWER(from_address) IN (${placeholders})
          AND date >= ?
        GROUP BY LOWER(from_address)
      `).all(...lowered, since) as { email: string; received: number }[];

      // Actions (from user_action_log by sender_address + action_type)
      const actRows = this.db.prepare(`
        SELECT sender_address AS email, action_type AS action, COUNT(*) AS n
        FROM user_action_log
        WHERE sender_address IN (${placeholders})
          AND timestamp >= ?
        GROUP BY sender_address, action_type
      `).all(...lowered, since) as { email: string; action: string; n: number }[];

      const recvMap = new Map<string, number>();
      for (const r of recvRows) recvMap.set(r.email, r.received || 0);

      const byEmail = new Map<string, { read: number; deleted: number; replied: number }>();
      for (const a of actRows) {
        const e = (a.email || '').toLowerCase();
        const cur = byEmail.get(e) || { read: 0, deleted: 0, replied: 0 };
        if (a.action === 'read') cur.read += a.n;
        else if (a.action === 'delete') cur.deleted += a.n;
        else if (a.action === 'reply') cur.replied += a.n;
        byEmail.set(e, cur);
      }

      for (const email of lowered) {
        const rec = byEmail.get(email);
        const received = recvMap.get(email) || 0;
        // Only attach `recent` when there's at least one windowed signal —
        // avoids noisy "recent: 0/0/0" for every first-time sender.
        if (received > 0 || rec) {
          result[email].recent = {
            windowDays: WINDOW_DAYS,
            receivedCount: received,
            readCount: rec?.read || 0,
            deletedCount: rec?.deleted || 0,
            repliedCount: rec?.replied || 0,
          };
        }
      }
    } catch {
      // Windowed stats are best-effort. Lifetime counters still flow.
    }

    return result;
  }

  // ========== Row Converters ==========

  private rowToContactRecord(row: any): ContactRecord {
    return {
      id: row.id, email: row.email, name: row.name, displayName: row.display_name,
      avatarUrl: row.avatar_url, avatarStatus: row.avatar_status ?? null, avatarCheckedAt: row.avatar_checked_at ?? null,
      organization: row.organization, title: row.title, phone: row.phone,
      firstSeen: row.first_seen, lastSeen: row.last_seen, emailCount: row.email_count,
      sentCount: row.sent_count, receivedCount: row.received_count, isFavorite: row.is_favorite === 1,
      notes: row.notes, tags: this.parseJsonField(row.tags, []), metadata: this.parseJsonField(row.metadata, {}),
      // Agent classification columns (may be null on contacts that haven't been classified yet)
      contactType: row.contact_type || null,
      contactTypeConfidence: typeof row.contact_type_confidence === 'number' ? row.contact_type_confidence : null,
      contactTypeSource: row.contact_type_source || null,
      // Enrichment columns (v39). `kind` is NOT NULL with default 'individual'
      // so older rows read back fine; the rest are nullable on untouched rows.
      kind: (row.kind === 'company' ? 'company' : 'individual'),
      personId: row.person_id || null,
      companyContactId: row.company_contact_id || null,
      mobileE164: row.mobile_e164 || null,
      enrichment: row.enrichment ? (this.parseJsonField(row.enrichment, null) as ContactEnrichment | null) : null,
      enrichedThroughEmailAt: typeof row.enriched_through_email_at === 'number' ? row.enriched_through_email_at : null,
      enrichmentSource: (row.enrichment_source === 'user' || row.enrichment_source === 'llm') ? row.enrichment_source : null,
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }

  // ========== Enrichment Operations ==========

  /**
   * Contacts eligible for automated enrichment. Eligibility is
   * data-driven: a contact qualifies when it has received mail more
   * recently than the last enrichment watermark, OR has never been
   * enriched and has any incoming mail. The 90-day re-enrich cadence
   * in the scheduler is checked against `enriched_through_email_at`,
   * NOT `Date.now()`, so untouched-but-stale contacts aren't re-run.
   *
   * Only `kind = 'individual'` is returned — auto-synthesized company
   * rows don't have signatures to mine.
   */
  async getEnrichmentCandidates(opts: {
    minAgeDays?: number;    // e.g. 90 — only re-enrich if last run is this old
    limit?: number;
    excludeContactIds?: string[];
  } = {}): Promise<EnrichmentCandidate[]> {
    const minAgeSec = (opts.minAgeDays ?? 0) * 86400;
    const limit = opts.limit ?? 1000;

    // The user's own addresses are contacts too, and what they "received" from
    // them is the user's own mail: its words would go to the AI as a signature.
    let own: string[];
    try {
      own = [...this.ownAddresses()];
    } catch {
      return []; // the registry's reader reports it, and the next run asks again
    }
    const excluded = opts.excludeContactIds ?? [];
    const leftOut = [['c.id', excluded], ['LOWER(c.email)', own]] as const;
    const sql = SQL_ENRICHMENT_CANDIDATES.replace('GROUP BY c.id', `${leftOut
      .filter(([, values]) => values.length > 0)
      .map(([field, values]) => `AND ${field} NOT IN (${values.map(() => '?').join(',')})`).join(' ')} GROUP BY c.id`);
    const rows = this.db.prepare(sql).all(...excluded, ...own, minAgeSec, limit) as Array<{
      id: string;
      email: string;
      kind: string;
      enriched_through_email_at: number | null;
      newest_email_at: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      email: r.email,
      kind: (r.kind === 'company' ? 'company' : 'individual'),
      enrichedThroughEmailAt: r.enriched_through_email_at,
      newestEmailAt: r.newest_email_at,
    }));
  }

  /**
   * Find contact rows with a matching normalized mobile number. Used
   * by the identity resolver — if two contact rows share a mobile,
   * they're the same human and should share a `person_id`.
   */
  async findContactsByMobile(mobileE164: string, excludeContactId?: string): Promise<ContactRecord[]> {
    const rows = excludeContactId
      ? this.db.prepare(`SELECT * FROM ${CONTACTS} WHERE mobile_e164 = ? AND id != ?`).all(mobileE164, excludeContactId)
      : this.db.prepare(`SELECT * FROM ${CONTACTS} WHERE mobile_e164 = ?`).all(mobileE164);
    return (rows as any[]).map((row) => this.rowToContactRecord(row));
  }

  /**
   * Find-or-create a company contact for a given domain. Called during
   * enrichment when the LLM identifies the employer — we synthesize a
   * `kind='company'` row keyed on the domain so individuals can link
   * to it via `company_contact_id`. The synthetic email is
   * `company@<domain>`; we don't ever send mail to that address.
   */
  async upsertCompany(params: {
    domain: string;
    name?: string | null;
    website?: string | null;
  }): Promise<ContactRecord> {
    return this.upsertCompanySync(params);
  }

  /**
   * Synchronous core of upsertCompany so applyEnrichment can call it
   * from inside a better-sqlite3 transaction (which must not await).
   */
  private upsertCompanySync(params: {
    domain: string;
    name?: string | null;
    website?: string | null;
  }): ContactRecord {
    const domain = params.domain.toLowerCase().trim();
    const syntheticEmail = `company@${domain}`;

    // Prefer lookup by synthetic email (exact match) — any pre-existing
    // company with that key is the right target.
    const existingRow = this.db.prepare(`SELECT * FROM ${CONTACTS} WHERE email = ?`).get(syntheticEmail) as any;
    if (existingRow) {
      const existing = this.rowToContactRecord(existingRow);
      if (params.name && !existing.organization) {
        this.db.prepare(`UPDATE ${CONTACTS} SET organization = ? WHERE id = ?`).run(params.name, existing.id);
        return { ...existing, organization: params.name };
      }
      return existing;
    }

    const now = this.now();
    const id = randomUUID();
    const enrichment: ContactEnrichment = {
      companyName: params.name || null,
      companyDomain: domain,
      companyWebsite: params.website || null,
    };

    this.db.prepare(`
      INSERT INTO ${CONTACTS} (
        id, email, name, organization, first_seen, last_seen,
        email_count, sent_count, received_count,
        is_favorite, tags, metadata,
        kind, enrichment, enrichment_source, enriched_through_email_at,
        created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, '[]', '{}', 'company', ?, 'llm', ?, ?, ?
      )
    `).run(
      id, syntheticEmail, params.name || domain, params.name || null,
      now, now, JSON.stringify(enrichment), now, now, now,
    );

    const createdRow = this.db.prepare(`SELECT * FROM ${CONTACTS} WHERE id = ?`).get(id) as any;
    if (!createdRow) throw new Error('Failed to create company contact');
    return this.rowToContactRecord(createdRow);
  }

  /**
   * Apply enrichment results to a contact: merges the enrichment blob,
   * resolves identity via mobile, links to or creates a company row,
   * and appends a history record. Runs inside a single transaction so
   * the history row and the current-state update can't drift.
   */
  async applyEnrichment(input: ApplyEnrichmentInput): Promise<ContactRecord> {
    const now = this.now();
    this.db.transaction(() => {
      // Re-read at the authoritative write boundary. A renderer may have waited
      // for an AI response while the user or another account edited this row.
      const row = this.db.prepare(`SELECT * FROM ${CONTACTS} WHERE id = ?`).get(input.contactId);
      if (!row) throw new Error(`Contact not found: ${input.contactId}`);
      const contact = this.rowToContactRecord(row);
      const previousReview = contact.metadata?.contactEnrichmentReview as ContactEnrichmentReview | undefined;
      const previousThrough = previousReview?.throughEmailAt ?? contact.enrichedThroughEmailAt ?? 0;
      const legacyRecovery = (previousReview?.version ?? 0) < CONTACT_ENRICHMENT_REVIEW_VERSION && isIncompleteContactProfile(contact.enrichment);
      if (input.source !== 'user' && previousThrough > input.enrichedThroughEmailAt && !legacyRecovery) return;
      const olderRecovery = input.source !== 'user' && previousThrough > input.enrichedThroughEmailAt && legacyRecovery;
      const preserveUser = input.source !== 'user' && contact.enrichmentSource === 'user';
      const source = preserveUser ? 'user' : (input.source ?? 'llm');
      // The last gate for facts read out of mail: what cannot be this contact's
      // is not written, whoever proposed it. See core's attribution.ts.
      const incomingFacts = input.source === 'user'
        ? input.enrichment
        : withoutForeignFacts(input.enrichment, { address: contact.email, ownDomains: this.ownCompanyDomains() });
      const enrichment: ContactEnrichment = { ...contact.enrichment, ...incomingFacts };
      for (const [key, value] of Object.entries(contact.enrichment ?? {})) {
        const incoming = (enrichment as Record<string, unknown>)[key];
        const knownValue = value != null && (typeof value !== 'string' || value.trim() !== '') && (!Array.isArray(value) || value.length > 0);
        if (preserveUser || (olderRecovery && knownValue) || incoming == null || incoming === '' || (Array.isArray(incoming) && !incoming.length)) {
          (enrichment as Record<string, unknown>)[key] = value;
        }
      }
      if (preserveUser || olderRecovery) {
        if (contact.title) enrichment.designation = contact.title;
        if (contact.organization) enrichment.companyName = contact.organization;
      }
      // Deterministic phone classifications may also have landed during the call.
      if (input.source !== 'user') {
        if (contact.enrichment?.personalPhone) enrichment.personalPhone = contact.enrichment.personalPhone;
        if (contact.enrichment?.companyPhone) enrichment.companyPhone = contact.enrichment.companyPhone;
      }
      // A signature is mail text too: it never names one of the user's own
      // addresses. What the row says already stands (repairOwnNames keeps it).
      const mayName = input.source === 'user' || this.mailMayName(contact.email);
      if (!mayName) enrichment.fullName = contact.enrichment?.fullName ?? null;
      // Human-staffed role mailboxes carry signatures, but never person identity.
      const isRole = isRoleAddress(contact.email);
      const newMobile = isRole ? null : (preserveUser || olderRecovery ? contact.mobileE164 ?? null : input.mobileE164 ?? contact.mobileE164 ?? null);
      const mobileMatches = newMobile ? (this.db.prepare(`SELECT * FROM ${CONTACTS} WHERE mobile_e164 = ? AND id != ?`)
        .all(newMobile, contact.id) as any[]).map(matched => this.rowToContactRecord(matched)) : [];
      // --- Identity resolution: if mobile matches another contact, they
      // share a person_id. Pick whichever non-null id already exists, or
      // mint a fresh one. Role mailboxes never get a person identity.
      let personId: string | null = isRole ? null : (contact.personId ?? null);
      if (newMobile) {
        const existingPersonId = mobileMatches.find((m) => m.personId)?.personId ?? null;
        personId = personId || existingPersonId || randomUUID();

        // Backfill person_id onto any matches missing it so the whole
        // group reconverges on a single id.
        for (const m of mobileMatches) {
          if (!m.personId) {
            this.db.prepare(`UPDATE ${CONTACTS} SET person_id = ?, updated_at = ? WHERE id = ?`)
              .run(personId, now, m.id);
          }
        }
      }

      // --- Company linkage: if LLM gave us a company domain, find-or-create
      // the company contact and link.
      // Guard against a hallucinated free/public provider (e.g. the LLM
      // returning companyDomain: "gmail.com"). Treating a public mail
      // domain as a company would link every Gmail/Outlook/… sender into
      // one synthetic "company" and mark them all as colleagues. Enforced
      // here (server-side, authoritative) — not just in the prompt.
      if (olderRecovery && contact.companyContactId) enrichment.companyDomain = contact.enrichment?.companyDomain ?? null;
      const companyDomain =
        enrichment.companyDomain && isPublicMailDomain(enrichment.companyDomain)
          ? null
          : (enrichment.companyDomain ?? null);
      // Persist the sanitized value so the stored blob/history never keeps a
      // free-provider domain either.
      enrichment.companyDomain = companyDomain;
      let companyContactId: string | null = contact.companyContactId ?? null;
      if (companyDomain && !olderRecovery) {
        const company = this.upsertCompanySync({
          domain: companyDomain,
          name: enrichment.companyName,
          website: enrichment.companyWebsite,
        });
        companyContactId = company.id;
      }

      // --- Close out any open history row if the company or designation
      // changed (job switch).
      const prevOpen = this.db.prepare(`
        SELECT * FROM ${ENRICHMENT_HISTORY}
        WHERE contact_id = ? AND effective_to IS NULL
        ORDER BY effective_from DESC LIMIT 1
      `).get(contact.id) as any;

      const designation = enrichment.designation ?? contact.title ?? null;
      const organization = enrichment.companyName ?? contact.organization ?? null;

      const isJobSwitch =
        prevOpen &&
        (
          prevOpen.company_contact_id !== companyContactId ||
          (prevOpen.designation || null) !== (designation || null) ||
          (prevOpen.organization || null) !== (organization || null)
        );

      if (prevOpen && isJobSwitch) {
        this.db.prepare(`UPDATE ${ENRICHMENT_HISTORY} SET effective_to = ? WHERE id = ?`)
          .run(now, prevOpen.id);
      }

      // --- Insert new history row if this is the first enrichment or a change.
      if (!prevOpen || isJobSwitch) {
        this.db.prepare(`
          INSERT INTO ${ENRICHMENT_HISTORY}
            (id, contact_id, person_id, enrichment, company_contact_id,
             designation, organization, effective_from, source, source_email_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          randomUUID(), contact.id, personId,
          JSON.stringify(enrichment), companyContactId,
          designation, organization,
          input.enrichedThroughEmailAt, source, input.sourceEmailId ?? null,
        );
      } else {
        // Same employer/role — just refresh the snapshot on the open row.
        this.db.prepare(`
          UPDATE ${ENRICHMENT_HISTORY}
          SET enrichment = ?, effective_from = ?
          WHERE id = ?
        `).run(JSON.stringify(enrichment), olderRecovery ? prevOpen.effective_from : input.enrichedThroughEmailAt, prevOpen.id);
      }

      // --- Update current-state columns on the contact row. `title` and
      // `organization` mirror the enrichment so the existing UI surfaces
      // them without knowing about the blob.
      // `name` comes from the From display name, which is often absent — the
      // contact is then stuck showing a capitalised local part ("Pkh") while
      // every mail they send signs off with their real name. Adopt the
      // signature name, but ONLY over a placeholder: an empty name, or one that
      // is just the local part. A genuine display name the sender chose for
      // themselves always wins over the LLM's reading of a signature.
      const localPart = (contact.email.split('@')[0] || '').toLowerCase();
      const currentName = (contact.name || '').trim();
      const nameIsPlaceholder =
        currentName === '' ||
        currentName.toLowerCase() === localPart ||
        currentName.toLowerCase() === this.normalizeEmailKey(contact.email);
      const signatureName = (enrichment.fullName || '').trim();
      const newName = mayName && nameIsPlaceholder && signatureName ? signatureName : null;

      this.db.prepare(`
        UPDATE ${CONTACTS} SET
          kind = COALESCE(?, kind),
          person_id = ?,
          company_contact_id = ?,
          mobile_e164 = ?,
          enrichment = ?,
          enriched_through_email_at = MAX(COALESCE(enriched_through_email_at, 0), ?),
          enrichment_source = ?,
          name = COALESCE(?, name),
          title = COALESCE(?, title),
          organization = COALESCE(?, organization),
          phone = COALESCE(?, phone),
          updated_at = ?
        WHERE id = ?
      `).run(
        input.kind ?? null,
        personId,
        companyContactId,
        newMobile,
        JSON.stringify(enrichment),
        input.enrichedThroughEmailAt,
        source,
        newName,
        designation,
        organization,
        olderRecovery && contact.phone ? contact.phone : enrichment.companyPhone || (isRole ? null : enrichment.personalPhone) || null,
        now,
        contact.id,
      );
      if (input.review) this.recordReview(input.contactId, input.review, input.enrichedThroughEmailAt);
    })();

    const updated = await this.get(input.contactId);
    if (!updated) throw new Error('Contact vanished during enrichment');
    return updated;
  }

  /**
   * Record an enrichment attempt that produced no change. Bumps the
   * watermark so the scheduler doesn't re-scan the same emails next
   * tick. Written as an UPDATE only — no history row.
   */
  async recordEnrichmentWatermark(contactId: string, throughEmailAt: number, review: ContactEnrichmentReview = { version: CONTACT_ENRICHMENT_REVIEW_VERSION }): Promise<void> {
    const now = this.now();
    this.db.transaction(() => {
      this.db.prepare(`UPDATE ${CONTACTS} SET enriched_through_email_at = MAX(COALESCE(enriched_through_email_at, 0), ?), updated_at = ? WHERE id = ?`)
        .run(throughEmailAt, now, contactId);
      this.recordReview(contactId, review, throughEmailAt);
    })();
  }

  private recordReview(contactId: string, review: ContactEnrichmentReview, sourceThrough: number): void {
    const row = this.db.prepare(`SELECT metadata, enriched_through_email_at FROM ${CONTACTS} WHERE id = ?`).get(contactId) as { metadata: string | null; enriched_through_email_at: number | null } | undefined;
    const metadata = this.parseJsonField<Record<string, unknown>>(row?.metadata, {});
    const previous = metadata.contactEnrichmentReview as ContactEnrichmentReview | undefined;
    const throughEmailAt = review.throughEmailAt ?? sourceThrough;
    if (previous && previous.version >= review.version && (previous.throughEmailAt ?? row?.enriched_through_email_at ?? 0) > throughEmailAt) return;
    this.db.prepare(`UPDATE ${CONTACTS}
      SET metadata = json_set(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.contactEnrichmentReview', json(?))
      WHERE id = ?`).run(JSON.stringify({ ...review, throughEmailAt }), contactId);
  }

  // ========== Confirm-gated avatars ==========

  /** Store a discovered candidate photo (a data: URI) awaiting user review. */
  async setAvatarCandidate(contactId: string, dataUri: string): Promise<void> {
    const now = this.now();
    this.db.prepare(`
      UPDATE ${CONTACTS} SET avatar_url = ?, avatar_status = 'pending', avatar_checked_at = ?, updated_at = ?
      WHERE id = ?
    `).run(dataUri, now, now, contactId);
  }

  /** User approved the candidate — show it everywhere. */
  async confirmAvatar(contactId: string): Promise<void> {
    const now = this.now();
    this.db.prepare(`
      UPDATE ${CONTACTS} SET avatar_status = 'confirmed', updated_at = ?
      WHERE id = ?
    `).run(now, contactId);
  }

  /**
   * Record that discovery checked this contact but found NO photo — stamps
   * avatar_checked_at (status stays NULL) so it's skipped until it goes stale
   * and gets one more chance later.
   */
  async markAvatarChecked(contactId: string): Promise<void> {
    const now = this.now();
    this.db.prepare(`UPDATE ${CONTACTS} SET avatar_checked_at = ?, updated_at = ? WHERE id = ?`)
      .run(now, now, contactId);
  }

  /** User declined — drop the photo, keep initials, and don't re-suggest it. */
  async rejectAvatar(contactId: string): Promise<void> {
    const now = this.now();
    this.db.prepare(`
      UPDATE ${CONTACTS} SET avatar_url = NULL, avatar_status = 'rejected', avatar_checked_at = ?, updated_at = ?
      WHERE id = ?
    `).run(now, now, contactId);
  }

  /**
   * Contacts that still need a background avatar lookup: never checked
   * (avatar_status IS NULL) and either never probed or probed before
   * `staleBefore`. Excludes confirmed/rejected/pending. (Used by Phase-2 discovery.)
   */
  async getContactsNeedingAvatar(limit: number, staleBefore: number): Promise<ContactRecord[]> {
    const rows = this.db.prepare(`
      SELECT * FROM ${CONTACTS}
      WHERE avatar_status IS NULL AND ${SQL_LISTED_CONTACT}
        AND email IS NOT NULL AND email != ''
        AND (avatar_checked_at IS NULL OR avatar_checked_at < ?)
      ORDER BY last_seen DESC
      LIMIT ?
    `).all(staleBefore, limit) as any[];
    return rows.map((r) => this.rowToContactRecord(r));
  }

  /**
   * History for a contact — newest first. Includes closed rows so the
   * UI can render a "previously at …" timeline.
   */
  async getEnrichmentHistory(contactId: string): Promise<ContactEnrichmentHistoryRecord[]> {
    const rows = this.db.prepare(`
      SELECT * FROM ${ENRICHMENT_HISTORY}
      WHERE contact_id = ?
      ORDER BY effective_from DESC
    `).all(contactId) as any[];

    return rows.map((r) => ({
      id: r.id,
      contactId: r.contact_id,
      personId: r.person_id || null,
      enrichment: this.parseJsonField(r.enrichment, {}) as ContactEnrichment,
      companyContactId: r.company_contact_id || null,
      designation: r.designation || null,
      organization: r.organization || null,
      effectiveFrom: r.effective_from,
      effectiveTo: r.effective_to || null,
      source: (r.source === 'user' ? 'user' : 'llm'),
      sourceEmailId: r.source_email_id || null,
      createdAt: r.created_at,
    }));
  }

  /**
   * Contact rows that share a `person_id` with the given contact.
   * Excludes the contact itself. Used to show the "also known as" /
   * "previous emails" section on the detail view when someone has
   * changed jobs.
   */
  async getRelatedByPerson(contactId: string): Promise<ContactRecord[]> {
    const row = this.db.prepare(`SELECT person_id FROM ${CONTACTS} WHERE id = ?`).get(contactId) as any;
    if (!row?.person_id) return [];
    const rows = this.db.prepare(`
      SELECT * FROM ${CONTACTS} WHERE person_id = ? AND id != ?
    `).all(row.person_id, contactId) as any[];
    return rows.map((r) => this.rowToContactRecord(r));
  }

  /**
   * Recent received emails from a contact, used as the LLM enrichment
   * source. Returns raw EmailRecord shape so the caller can feed
   * subject/body/html into signature regexing.
   *
   * Mail that FAILED sender authentication is left out: it may be someone else
   * writing as this address, and its signature would put their name and phone
   * numbers on the contact.
   */
  async getRecentInboundEmails(email: string, limit = 20, bodyReadyOnly = false): Promise<EmailRecord[]> {
    const page = this.db.prepare(`
      SELECT ${this.emailSelect()} FROM emails
      WHERE LOWER(from_address) = LOWER(?)
      ${bodyReadyOnly ? `AND ${hasBodyClause('emails', this.bodyLengthsReady())}` : ''}
      ORDER BY date DESC
      LIMIT ? OFFSET ?
    `);
    const usable: any[] = [];
    // One page is all it takes unless some of it failed authentication.
    for (let read = 0; read < MAX_INBOUND_PAGES && usable.length < limit; read += 1) {
      const rows = page.all(email, limit, read * limit) as any[];
      usable.push(...rows.filter((row) => !failedAuthentication(row.auth_status)));
      if (rows.length < limit) break;
    }
    // Delegate row→record conversion to storage-level helper by returning
    // the shape the AgentRepository already consumes. Callers accept the
    // raw row via an "as EmailRecord" when they only need a few fields.
    return usable.slice(0, limit) as unknown as EmailRecord[];
  }

  /**
   * How much mail there is from this address, and how much of it has its text:
   * a change says that there is something new to read.
   */
  countInboundTexts(email: string): { mails: number; texts: number } {
    return this.db.prepare(`
      SELECT COUNT(*) AS mails, COALESCE(SUM(${hasBodyClause('emails', this.bodyLengthsReady())}), 0) AS texts
        FROM emails WHERE LOWER(from_address) = LOWER(?)
    `).get(email) as { mails: number; texts: number };
  }

  /**
   * Newest inbound email date already mined for each contact, plus the numbers
   * that mining produced. Lets a scan skip contacts with no newer mail while
   * still feeding their numbers into the domain-wide frequency test. `through`
   * is 0 for numbers found in mail that has to be read again.
   */
  getPhoneMiningState(): Map<string, { through: number; phones: Record<string, number> }> {
    const rows = this.db.prepare(
      `SELECT LOWER(email) AS email, phones_mined_through, phones_mined
         FROM ${CONTACTS}
        WHERE phones_mined_through IS NOT NULL OR COALESCE(phones_mined, '{}') != '{}'`,
    ).all() as Array<{ email: string; phones_mined_through: number | null; phones_mined: string | null }>;
    const out = new Map<string, { through: number; phones: Record<string, number> }>();
    for (const r of rows) {
      let phones: Record<string, number> = {};
      try { if (r.phones_mined) phones = JSON.parse(r.phones_mined); } catch { phones = {}; }
      out.set(r.email, { through: r.phones_mined_through ?? 0, phones });
    }
    return out;
  }

  /** Newest email date per sender address — drives the incremental skip. */
  getNewestEmailDateBySender(): Map<string, number> {
    const rows = this.db.prepare(
      'SELECT LOWER(from_address) AS email, MAX(date) AS newest FROM emails WHERE from_address IS NOT NULL GROUP BY LOWER(from_address)',
    ).all() as Array<{ email: string; newest: number }>;
    return new Map(rows.map((r) => [r.email, r.newest || 0]));
  }

  /**
   * Record what mining saw for a contact, so the next scan can skip them. No
   * `through` when some of their mail could not be read: then it does not.
   * What `phones` holds besides the contact's own numbers is the miner's
   * business (contact-phone-mining.ts); look a number up in it, never list it.
   */
  setPhoneMiningState(email: string, through: number | null, phones: Record<string, number>): void {
    this.db.prepare(
      `UPDATE ${CONTACTS} SET phones_mined_through = ?, phones_mined = ? WHERE LOWER(email) = LOWER(?)`,
    ).run(through, JSON.stringify(phones), email);
  }

  /**
   * Merge deterministically-classified phones into a contact's enrichment blob
   * (companyPhone = shared office line, personalPhone = the person's own
   * number). Written by the cross-domain phone classifier during a scan; these
   * fields are authoritative, so the LLM enricher preserves them rather than
   * overwriting with its own guess. Answers whether the contact has a number now
   * that it did not have; a result that is already there is not written again.
   */
  applyPhoneClassification(
    email: string,
    officePhone: string | null,
    directPhone: string | null,
    linkedinUrl: string | null = null,
  ): boolean {
    const row = this.db
      .prepare(`SELECT id, enrichment, phone FROM ${CONTACTS} WHERE LOWER(email) = LOWER(?)`)
      .get(email) as { id: string; enrichment: string | null; phone: string | null } | undefined;
    if (!row) return false;
    let enrichment: Record<string, unknown> = {};
    try { if (row.enrichment) enrichment = JSON.parse(row.enrichment); } catch { enrichment = {}; }
    // The classifier is authoritative for phones — fully OWN both fields,
    // writing null when it found nothing. Otherwise a stale value (an old
    // LLM guess, a wrong number) would linger when the new result is null.
    // A shared mailbox (support@) is signed by whoever answered: no direct line.
    const direct = isRoleAddress(email) ? null : directPhone || null;
    const had = [row.phone, enrichment.companyPhone, enrichment.personalPhone];
    const added = [direct, officePhone].some((number) => !!number && !had.includes(number));
    enrichment.companyPhone = officePhone || null;
    enrichment.personalPhone = direct;
    // LinkedIn is ADDITIVE — only set when the scan found a profile, so we
    // never clobber an existing (LLM-found) URL with null.
    if (linkedinUrl) enrichment.linkedinUrl = linkedinUrl;
    const phone = direct || officePhone || null;
    const written = JSON.stringify(enrichment);
    if (written !== row.enrichment || phone !== row.phone) {
      this.db
        .prepare(`UPDATE ${CONTACTS} SET enrichment = ?, phone = ?, updated_at = ? WHERE id = ?`)
        .run(written, phone, Math.floor(Date.now() / 1000), row.id);
    }
    return added;
  }

  /**
   * Set a contact's LinkedIn profile URL WITHOUT touching phone fields — for a
   * contact the scan found a LinkedIn for but no phone (applyPhoneClassification
   * would otherwise null out their phones).
   */
  applyLinkedInUrl(email: string, url: string): void {
    if (!url) return;
    const row = this.db
      .prepare(`SELECT id, enrichment FROM ${CONTACTS} WHERE LOWER(email) = LOWER(?)`)
      .get(email) as { id: string; enrichment: string | null } | undefined;
    if (!row) return;
    let enrichment: Record<string, unknown> = {};
    try { if (row.enrichment) enrichment = JSON.parse(row.enrichment); } catch { enrichment = {}; }
    enrichment.linkedinUrl = url;
    this.db
      .prepare(`UPDATE ${CONTACTS} SET enrichment = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(enrichment), Math.floor(Date.now() / 1000), row.id);
  }

  /** Merge PERSONAL (sender-unique) Twitter/website/social URLs into a contact's
   *  enrichment. Additive — only sets a field when a value was found. Written by
   *  the cross-domain URL classifier (classifyDomainUrls). */
  applyPersonalUrls(email: string, urls: { twitter?: string | null; website?: string | null; socials?: string[] }): void {
    this.mergeUrlsIntoEnrichment('LOWER(email) = LOWER(?)', [email], urls);
  }

  /** Merge ORG (domain-shared) URLs onto the per-domain company record — the one
   *  place org-level social/web links live (each member's card inherits them).
   *  Creates the company row if it doesn't exist yet. */
  applyCompanyUrls(domain: string, urls: { twitter?: string | null; website?: string | null; socials?: string[] }): void {
    const d = (domain || '').toLowerCase().trim();
    if (!d) return;
    if (!urls.twitter && !urls.website && !(urls.socials && urls.socials.length)) return;
    const company = this.upsertCompanySync({ domain: d, website: urls.website ?? null });
    this.mergeUrlsIntoEnrichment('id = ?', [company.id], urls);
  }

  private mergeUrlsIntoEnrichment(
    whereClause: string,
    params: unknown[],
    urls: { twitter?: string | null; website?: string | null; socials?: string[] },
  ): void {
    const row = this.db
      .prepare(`SELECT id, enrichment FROM ${CONTACTS} WHERE ${whereClause}`)
      .get(...params) as { id: string; enrichment: string | null } | undefined;
    if (!row) return;
    let e: Record<string, any> = {};
    try { if (row.enrichment) e = JSON.parse(row.enrichment); } catch { e = {}; }
    if (urls.twitter) e.twitterUrl = urls.twitter;
    if (urls.website) e.companyWebsite = urls.website;
    if (urls.socials && urls.socials.length) {
      const existing: Array<{ platform: string; url: string }> = Array.isArray(e.otherSocials) ? e.otherSocials : [];
      const seen = new Set(existing.map((s) => s.url));
      for (const url of urls.socials) {
        if (seen.has(url)) continue;
        seen.add(url);
        existing.push({ platform: socialPlatformOf(url), url });
      }
      e.otherSocials = existing;
    }
    this.db
      .prepare(`UPDATE ${CONTACTS} SET enrichment = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(e), Math.floor(Date.now() / 1000), row.id);
  }

  private rowToSenderStats(row: any): SenderStats {
    return {
      id: row.id, email: row.email, domain: row.domain, receivedCount: row.received_count,
      repliedCount: row.replied_count, sentToCount: row.sent_to_count,
      readCount: row.read_count || 0, deletedCount: row.deleted_count || 0,
      firstSeen: row.first_seen,
      lastReceived: row.last_received, lastReplied: row.last_replied, lastSentTo: row.last_sent_to,
      reputationScore: row.reputation_score, isVip: row.is_vip === 1, isBlocked: row.is_blocked === 1,
      authPassCount: row.auth_pass_count, authFailCount: row.auth_fail_count,
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }

  private rowToSignaturePattern(row: any): SignaturePattern {
    return {
      id: row.id, email: row.email, htmlSelector: row.html_selector, sampleHtml: row.sample_html,
      emailIds: this.parseJsonField(row.email_ids, []), confidence: row.confidence,
      usageCount: row.usage_count, lastUsed: row.last_used, createdAt: row.created_at,
    };
  }

}
