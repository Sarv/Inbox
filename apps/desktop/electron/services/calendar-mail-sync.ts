import { authenticationFailed } from '@sarv-in/mailguard';
import { accountLogLabel, atSameCompany, classifyFolder, createLogger, errorDiagnostic, failureCause, getEventBus, hasTag, sanitizeIcsText, UserFacingError, type EmailRecord } from '@sarvinbox/core';
import type Database from 'better-sqlite3';

import { findStorageForEmail, getAccountIdForStorage, getAllAccountRuntimes, getSyncEngineFor } from '../shared';

import { registryAccountEmail } from './accounts-registry';
import { notifyCalendarChanged } from './calendar-response-delivery';
import { getCoreDb } from './core-db';
import { CalendarInvitationValidationError, getLocalCalendarInvitationService } from './local-calendar-invitations';
import { calendarRefusal } from './local-calendar-refusals';

const log = createLogger('calendar-mail-sync');
/**
 * Raise when the app learns to read invitations it used to refuse. A refusal is
 * final for the reader that made it, so mail refused by an older one is tried
 * once more. 2: base64 calendar parts labelled 7bit. 3: Outlook's Windows
 * time zone names. 4: rules that name the first day of the week (WKST), as
 * every Google and Outlook series does for a user whose week starts on Sunday.
 * 5: a change to one meeting of a series, sent alone or together with it.
 * 6: time zones with a name of their own, by the rules sent with them; titles,
 * places and notes that were too long.
 */
const READER_VERSION = 6;
interface Candidate { accountId: string; emailId: string; attempts: number }
export interface CalendarMailTarget {
  accountEmail: string;
  email: EmailRecord;
  folder: { path: string; type?: string } | null;
  fetchIcs: () => Promise<string | null>;
  storeIcs: (ics: string) => Promise<void>;
  /** Whether the sender is a colleague or someone the user has written to from this account. */
  isKnownSender?: () => Promise<boolean>;
}
interface Dependencies {
  database: () => Database.Database;
  resolve: (accountId: string, emailId: string) => Promise<CalendarMailTarget | null>;
  ingest: (input: { accountId: string; accountEmail: string; emailId: string; fromAddress: string; ics: string; organizerKnown?: boolean; reread?: boolean }) => { status: string };
  changed: () => void;
  clock?: () => number;
}

/** Durable, bounded mail work queue. Calendar sync never depends on AI being on. */
export class CalendarMailSync {
  private initialized?: Database.Database;
  private draining = false;
  private stopped = false;
  private readonly clock: () => number;
  constructor(private readonly deps: Dependencies) { this.clock = deps.clock ?? Date.now; }

  private database(): Database.Database {
    const db = this.deps.database();
    if (this.initialized !== db) {
      db.exec(`CREATE TABLE IF NOT EXISTS local_calendar_mail_work (
        account_id TEXT NOT NULL, email_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(account_id, email_id));`);
      const columns = db.prepare('PRAGMA table_info(local_calendar_mail_work)').all() as Array<{ name: string }>;
      if (!columns.some(column => column.name === 'reader_version')) db.exec('ALTER TABLE local_calendar_mail_work ADD COLUMN reader_version INTEGER NOT NULL DEFAULT 1');
      if (!columns.some(column => column.name === 'reread')) db.exec('ALTER TABLE local_calendar_mail_work ADD COLUMN reread INTEGER NOT NULL DEFAULT 0');
      db.prepare("UPDATE local_calendar_mail_work SET state='pending',reread=1,attempts=0,next_attempt=0,reader_version=@version WHERE state='ignored' AND reader_version<@version").run({ version: READER_VERSION });
      this.initialized = db;
    }
    return db;
  }

  enqueue(accountId: string, emailId: string): void {
    if (!accountId || !emailId) return;
    this.database().prepare(`INSERT INTO local_calendar_mail_work(account_id,email_id,reader_version) VALUES (?,?,?)
      ON CONFLICT(account_id,email_id) DO UPDATE SET state='pending',next_attempt=0 WHERE state='blocked'`).run(accountId, emailId, READER_VERSION);
  }

  async process(accountId: string, emailId: string, fetchIfNeeded = false): Promise<void> {
    const target = await this.deps.resolve(accountId, emailId);
    if (!target) throw calendarRefusal('NOT_READY', 'The invitation account is not available yet.');
    const { email, folder } = target;
    if (!folder) throw calendarRefusal('NOT_READY', 'The invitation folder is not available yet.');
    const kind = classifyFolder(folder);
    if (kind === 'spam' || kind === 'trash' || kind === 'sent' || kind === 'drafts' || hasTag(email.tags || '', 'spam')) {
      throw new BlockedCalendarMail('FOLDER_NOT_READ', 'Invitations in Spam, Trash, Sent or Drafts do not update your calendar.');
    }
    if (email.authStatus) {
      let auth: Parameters<typeof authenticationFailed>[0];
      try { auth = JSON.parse(email.authStatus); } catch { throw new InvalidCalendarMail('AUTH_RECORD_UNREADABLE', 'The invitation authentication record could not be checked.'); }
      if (authenticationFailed(auth)) throw new BlockedCalendarMail('AUTHENTICATION_FAILED', 'This invitation failed email authentication.');
    }
    let ics = sanitizeIcsText(email.calendarIcs);
    if (!ics && fetchIfNeeded) {
      ics = sanitizeIcsText(await target.fetchIcs());
      if (ics) await target.storeIcs(ics);
    }
    if (!ics) throw new InvalidCalendarMail('NO_INVITATION', 'No supported meeting invitation was found in this email.');
    // Parser/version errors are terminal for these immutable message bytes.
    let result: { status: string };
    // A failed lookup is not knowing the sender: the meeting is added, without a reminder of its own.
    const organizerKnown = await (target.isKnownSender?.() ?? Promise.resolve(false)).catch(() => false);
    try { result = this.deps.ingest({ accountId, accountEmail: target.accountEmail, emailId, fromAddress: email.fromAddress, ics, ...(organizerKnown ? { organizerKnown } : {}), ...(this.isReread(accountId, emailId) ? { reread: true } : {}) }); }
    catch (error) {
      if (error instanceof CalendarInvitationValidationError) {
        // Not usable, but the saved meeting now says it may be out of date.
        if (error.marked) this.deps.changed();
        throw new InvalidCalendarMail(error.code, error.message);
      }
      throw error;
    }
    this.database().prepare("UPDATE local_calendar_mail_work SET state='done' WHERE account_id=? AND email_id=?").run(accountId, emailId);
    if (result.status === 'added' || result.status === 'updated' || result.status === 'cancelled') this.deps.changed();
  }

  private isReread(accountId: string, emailId: string): boolean {
    return !!this.database().prepare('SELECT 1 FROM local_calendar_mail_work WHERE account_id=? AND email_id=? AND reread=1').get(accountId, emailId);
  }

  async drain(): Promise<void> {
    if (this.draining || this.stopped) return;
    this.draining = true;
    try {
      const rows = this.database().prepare("SELECT account_id AS accountId,email_id AS emailId,attempts FROM local_calendar_mail_work WHERE state='pending' AND next_attempt<=? ORDER BY next_attempt,rowid LIMIT 20").all(this.clock()) as Candidate[];
      // One line for the whole run: which rule left invitations out, and how many.
      const notRead: Record<string, number> = {};
      for (const row of rows) {
        // Reading one can take a while, and nothing below waits for anything: let the app answer the user between two of them.
        await new Promise(resolve => setImmediate(resolve));
        if (this.stopped) break;
        try { await this.process(row.accountId, row.emailId, true); }
        catch (error) {
          const state = error instanceof BlockedCalendarMail ? 'blocked' : error instanceof InvalidCalendarMail ? 'ignored' : 'pending';
          this.database().prepare('UPDATE local_calendar_mail_work SET state=?,attempts=attempts+1,next_attempt=? WHERE account_id=? AND email_id=?')
            .run(state, this.clock() + Math.min(30 * 60_000, 30_000 * 2 ** Math.min(row.attempts, 6)), row.accountId, row.emailId);
          // Without the email's id: one the app sent itself is made from its Message-ID, which names the user's mail domain.
          log.debug('Calendar invitation deferred or ignored', accountLogLabel(row.accountId), errorDiagnostic(error));
          if (state !== 'pending') { const reason = failureCause(error); notRead[reason] = (notRead[reason] ?? 0) + 1; }
        }
      }
      if (Object.keys(notRead).length) log.info('Emails not used for the calendar', notRead);
    } finally { this.draining = false; }
  }

  stop(): void { this.stopped = true; }
}

// Fixed sentences for the user (the invitation card shows them, CASA 6.2.1).
class RefusedCalendarMail extends UserFacingError { constructor(code: string | undefined, message: string) { super(message, { code }); } }
class InvalidCalendarMail extends RefusedCalendarMail {}
class BlockedCalendarMail extends RefusedCalendarMail {}

/**
 * Whether the user knows this sender: a colleague (the account's own company
 * domain, never a public mail provider's) or someone this account has written
 * to. `sentToCount` counts mail that went out; a reply the AI only drafted does
 * not make somebody known.
 */
export async function isKnownSender(storage: { getSenderStats(email: string): Promise<{ sentToCount?: number } | null> }, address: string, accountEmail: string): Promise<boolean> {
  if (atSameCompany(address, accountEmail)) return true;
  return ((await storage.getSenderStats(address))?.sentToCount ?? 0) > 0;
}
let singleton: CalendarMailSync | undefined;
export function getCalendarMailSync(): CalendarMailSync {
  if (!singleton) singleton = new CalendarMailSync({
    database: getCoreDb,
    resolve: async (accountId, emailId) => {
      const storage = findStorageForEmail(emailId, accountId);
      // Never fall back to the active account for a mutation.
      if (!storage || getAccountIdForStorage(storage) !== accountId) return null;
      const accountEmail = registryAccountEmail(accountId);
      if (!accountEmail) return null;
      const email = await storage.getEmail(emailId);
      if (!email) return null;
      const folder = await storage.getFolder(email.folderId);
      return { accountEmail, email, folder,
        fetchIcs: async () => {
          const engine = getSyncEngineFor(accountId);
          if (!engine?.isConnected() || !folder || !email.uid) throw calendarRefusal('NOT_READY', 'Waiting for the invitation account to connect.');
          return engine.getCalendarIcs(emailId, folder.path, email.uid);
        },
        storeIcs: async ics => { await storage.updateEmail(emailId, { calendarIcs: ics }); },
        isKnownSender: () => isKnownSender(storage, email.fromAddress, accountEmail),
      };
    },
    ingest: input => getLocalCalendarInvitationService().ingest(input),
    changed: notifyCalendarChanged,
  });
  return singleton;
}

let timer: ReturnType<typeof setInterval> | undefined;
let unsubscribes: Array<() => void> = [];
const scanned = new Set<string>();
let datesLeftOut = false;
let remindersSettled = false;
/**
 * How often the organizers nobody knew are still looked up. Mail that comes may
 * be the user's own, to one of them; the second time is for mail that was not
 * counted yet the first time.
 */
const ORGANIZER_LOOKUPS = 2;
let organizerLookups = ORGANIZER_LOOKUPS;
let catchupRunning = false;
function applyLeftOutDates(): void {
  try {
    const { changed, done } = getLocalCalendarInvitationService().applyLeftOutDates();
    datesLeftOut = done;
    if (changed) { log.info('Repeating meetings without the dates their organizer left out', { count: changed }); notifyCalendarChanged(); }
  } catch (error) { log.warn('Dates left out of repeating meetings are looked at again later', errorDiagnostic(error)); }
}
function settleReminders(): void {
  // Its own catch: a calendar that cannot be read must not hold up new invitations.
  try {
    const settled = getLocalCalendarInvitationService().settleAcceptedReminders();
    remindersSettled = true;
    if (settled) log.info('Accepted meetings given the default reminder', { count: settled });
  } catch (error) { log.warn('Accepted meetings keep their reminders for now', errorDiagnostic(error)); }
}
/**
 * An invitation is read as it arrives, on a first sync often before the mail
 * the user sent to its organizer, who then counted as a stranger.
 */
async function settleKnownOrganizers(): Promise<void> {
  organizerLookups--;
  try {
    const service = getLocalCalendarInvitationService();
    const known: Array<{ accountId: string; organizer: string }> = [];
    const runtimes = new Map(getAllAccountRuntimes());
    for (const { accountId, organizer } of service.unknownOrganizers()) {
      const accountEmail = registryAccountEmail(accountId);
      if (!accountEmail) continue;
      const storage = runtimes.get(accountId)?.storage;
      if (!storage) organizerLookups = ORGANIZER_LOOKUPS; // not opened yet
      else if (await isKnownSender(storage, organizer, accountEmail)) known.push({ accountId, organizer });
    }
    const settled = known.length ? service.settleKnownOrganizers(known) : 0;
    if (settled) { log.info('Meetings of people the user knows given the default reminder', { count: settled }); notifyCalendarChanged(); }
  } catch (error) { organizerLookups = ORGANIZER_LOOKUPS; log.warn('Meetings keep their reminders for now', errorDiagnostic(error)); }
}
async function catchUp(): Promise<void> {
  if (catchupRunning) return;
  catchupRunning = true;
  try {
    if (!datesLeftOut) applyLeftOutDates();
    // A date the organizer left out must not get a reminder, so those come first.
    if (datesLeftOut && !remindersSettled) settleReminders();
    if (datesLeftOut && organizerLookups > 0) await settleKnownOrganizers();
    for (const [accountId, runtime] of getAllAccountRuntimes()) {
      if (scanned.has(accountId)) continue;
      const db = (runtime.storage as unknown as { db?: Database.Database })?.db;
      if (!db) continue;
      // Existing cached invitations work offline too. No broad body downloads.
      const rows = db.prepare("SELECT id FROM emails WHERE calendar_ics IS NOT NULL AND calendar_ics != '' ORDER BY date DESC LIMIT 5000").all() as Array<{ id: string }>;
      for (const row of rows) getCalendarMailSync().enqueue(accountId, row.id);
      scanned.add(accountId);
    }
    await getCalendarMailSync().drain();
  } catch (error) { log.warn('Calendar mail catch-up will retry', errorDiagnostic(error)); }
  finally { catchupRunning = false; }
}

export function startCalendarMailSync(): void {
  if (timer) return;
  const enqueue = (emailId: string) => {
    const storage = findStorageForEmail(emailId);
    const accountId = getAccountIdForStorage(storage);
    if (!accountId) return;
    getCalendarMailSync().enqueue(accountId, emailId);
    void getCalendarMailSync().drain().catch(error => log.warn('Calendar sync will retry', errorDiagnostic(error)));
  };
  const bus = getEventBus();
  const mailCame = () => { organizerLookups = ORGANIZER_LOOKUPS; };
  unsubscribes = [
    bus.on('email:synced', mailCame),
    bus.on('email:sent-copy', mailCame),
    bus.on('email:calendar-candidate', event => { if (event.type === 'email:calendar-candidate') enqueue(event.emailId); }),
    bus.on('email:body-ready', async event => {
      if (event.type !== 'email:body-ready') return;
      const storage = findStorageForEmail(event.emailId);
      const email = await storage?.getEmail(event.emailId);
      if (email?.calendarIcs) enqueue(event.emailId);
    }),
  ];
  timer = setInterval(() => { void catchUp(); }, 30_000);
  timer.unref?.();
  void catchUp();
}

export function stopCalendarMailSync(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
  for (const unsubscribe of unsubscribes) unsubscribe();
  unsubscribes = [];
  singleton?.stop(); singleton = undefined;
  scanned.clear();
  datesLeftOut = false;
  remindersSettled = false;
  organizerLookups = ORGANIZER_LOOKUPS;
}
