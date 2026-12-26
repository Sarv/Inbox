import { createEvent, getEventBus, getLogLevel, setLogLevel, setLogSink } from '@sarvinbox/core';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../electron/services/core-db', () => ({ getCoreDb: vi.fn() }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ registryAccountEmail: vi.fn() }));
vi.mock('../../../../electron/services/local-calendar-invitations', () => ({ getLocalCalendarInvitationService: vi.fn(), CalendarInvitationValidationError: class extends Error { constructor(message: string, readonly code?: string) { super(message); } } }));
vi.mock('../../../../electron/shared', () => ({ findStorageForEmail: vi.fn(), getAccountIdForStorage: vi.fn(), getAllAccountRuntimes: vi.fn(() => []), getMainWindow: vi.fn(), getSyncEngineFor: vi.fn() }));

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registryAccountEmail } from '../../../../electron/services/accounts-registry';
import { CalendarMailSync, getCalendarMailSync, isKnownSender, startCalendarMailSync, stopCalendarMailSync, type CalendarMailTarget } from '../../../../electron/services/calendar-mail-sync';
import { getCoreDb } from '../../../../electron/services/core-db';
import { CalendarInvitationValidationError, getLocalCalendarInvitationService } from '../../../../electron/services/local-calendar-invitations';
import { findStorageForEmail, getAccountIdForStorage, getAllAccountRuntimes, getMainWindow, getSyncEngineFor } from '../../../../electron/shared';

const ICS = 'BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nEND:VCALENDAR';
let db: Database.Database;
const ingest = vi.fn(() => ({ status: 'added' }));
const changed = vi.fn();
let target: CalendarMailTarget;
let now = 1_000_000;
const resolve = vi.fn(async () => target);
let service: CalendarMailSync;

beforeEach(() => {
  vi.clearAllMocks();
  db = new Database(':memory:'); now = 1_000_000;
  target = {
    accountEmail: 'other@sarv.com',
    email: { id: 'm1', folderId: 'inbox', fromAddress: 'organizer@example.com', calendarIcs: ICS, tags: '||', uid: 1 } as CalendarMailTarget['email'],
    folder: { path: 'INBOX' }, fetchIcs: vi.fn(async () => ICS), storeIcs: vi.fn(async () => {}),
  };
  resolve.mockImplementation(async () => target);
  ingest.mockImplementation(() => ({ status: 'added' }));
  service = new CalendarMailSync({ database: () => db, resolve, ingest, changed, clock: () => now });
});
afterEach(() => { service.stop(); db.close(); });
const pending = () => db.prepare('SELECT state,attempts FROM local_calendar_mail_work').all();

describe('calendar mail sync', () => {
  it('routes captured invitations to their owning account without fetching or AI', async () => {
    service.enqueue('other-account', 'm1'); await service.drain();
    expect(resolve).toHaveBeenCalledWith('other-account', 'm1');
    expect(ingest).toHaveBeenCalledWith({ accountId: 'other-account', accountEmail: 'other@sarv.com', emailId: 'm1', fromAddress: 'organizer@example.com', ics: ICS });
    expect(target.fetchIcs).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledOnce();
    expect(pending()).toEqual([{ state: 'done', attempts: 0 }]);
  });

  it('fetches an identified invite once when its body is not downloaded and survives restart', async () => {
    target.email.calendarIcs = null;
    service.enqueue('a', 'm1'); service.stop();
    service = new CalendarMailSync({ database: () => db, resolve, ingest, changed });
    await service.drain();
    expect(target.fetchIcs).toHaveBeenCalledOnce(); expect(target.storeIcs).toHaveBeenCalledWith(ICS);
    service.enqueue('a', 'm1'); await service.drain();
    expect(ingest).toHaveBeenCalledOnce();
  });

  it('retries a disconnected account without dropping its invitation', async () => {
    target.email.calendarIcs = null;
    vi.mocked(target.fetchIcs).mockRejectedValueOnce(new Error('Disconnected'));
    service.enqueue('a', 'm1'); await service.drain();
    expect(pending()).toEqual([{ state: 'pending', attempts: 1 }]); expect(ingest).not.toHaveBeenCalled();
    now += 30_000; await service.drain(); expect(ingest).toHaveBeenCalledOnce();
  });

  // THE regression (LT-089): an invitation the app sent itself is stored under an id made from its
  // Message-ID, and the debug line about it carried the user's own mail domain.
  it('names no email in the line about one it could not use', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      target.folder = { path: 'Sent' };
      service.enqueue('a', 'sent-1f2e@sentinel-company.example'); await service.drain();
      expect(logs.containing('Calendar invitation deferred or ignored')).toHaveLength(1);
      expect(logs.containing('sentinel')).toEqual([]);
    } finally { logs.stop(); }
  });

  it.each(['Spam', 'Trash', 'Sent', 'Drafts'])('does not let %s change calendar availability', async path => {
    target.folder = { path }; service.enqueue('a', 'm1'); await service.drain();
    expect(ingest).not.toHaveBeenCalled(); expect(pending()[0]).toEqual({ state: 'blocked', attempts: 1 });
  });

  it('retries a blocked invitation when its email is restored to Inbox', async () => {
    target.folder = { path: 'Trash' }; service.enqueue('a', 'm1'); await service.drain();
    target.folder = { path: 'INBOX' }; service.enqueue('a', 'm1'); await service.drain();
    expect(ingest).toHaveBeenCalledOnce(); expect(pending()[0]).toEqual({ state: 'done', attempts: 1 });
  });

  it('does not fetch unidentified ordinary mail when resolving the invite banner', async () => {
    target.email.calendarIcs = null;
    await expect(service.process('a', 'm1')).rejects.toThrow('No supported meeting');
    expect(target.fetchIcs).not.toHaveBeenCalled();
  });

  // Breaks: an invitation an older version could not read stays "ignored" for
  // good, so fixing the reader never brings the meeting to the calendar.
  it('tries mail refused by an older reader once more, and only once', async () => {
    db.exec(`CREATE TABLE local_calendar_mail_work (account_id TEXT NOT NULL, email_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(account_id, email_id));
      INSERT INTO local_calendar_mail_work VALUES ('a','m1','ignored',1,9999999999999),('a','m2','done',0,0),('a','m3','blocked',1,9999999999999);`);
    const states = () => db.prepare('SELECT email_id AS id,state FROM local_calendar_mail_work ORDER BY email_id').all();
    target.email.calendarIcs = null;
    await service.drain();
    expect(resolve.mock.calls).toEqual([['a', 'm1']]);
    expect(target.storeIcs).toHaveBeenCalledWith(ICS);
    expect(states()).toEqual([{ id: 'm1', state: 'done' }, { id: 'm2', state: 'done' }, { id: 'm3', state: 'blocked' }]);
    // Refused by this reader too: final, also after a restart.
    vi.mocked(target.fetchIcs).mockResolvedValue(null);
    service.enqueue('a', 'm4'); await service.drain();
    service = new CalendarMailSync({ database: () => db, resolve, ingest, changed, clock: () => now + 86_400_000 });
    resolve.mockClear(); await service.drain();
    expect(resolve).not.toHaveBeenCalled();
    expect(states().at(-1)).toEqual({ id: 'm4', state: 'ignored' });
  });

  // Breaks: "7 invitations ignored" in app.log and no way to tell why (live note 12), or the log quotes the meeting.
  it('logs which rule left invitations out, once for the run and in fixed codes', async () => {
    const refuse = (code: string) => { throw new (CalendarInvitationValidationError as unknown as new (message: string, code: string) => Error)('The Sentinel meeting is refused.', code); };
    const byId: Record<string, () => { status: string }> = {
      m1: () => refuse('RULE_UNSUPPORTED'), m2: () => refuse('RULE_UNSUPPORTED'), m3: () => refuse('ORGANIZER_NOT_SENDER'),
      m4: () => { throw Object.assign(new Error('SUMMARY:Sentinel'), { code: 'SQLITE_BUSY' }); }, m5: () => ({ status: 'added' }),
    };
    ingest.mockImplementation((...args: unknown[]) => byId[(args[0] as { emailId: string }).emailId]!());
    resolve.mockImplementation((async (_account: string, emailId: string) => emailId === 'm6' ? { ...target, folder: { path: 'Trash' } } : emailId === 'm7' ? null : target) as never);
    for (let id = 1; id <= 7; id++) service.enqueue('a', `m${id}`);
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      await service.drain();
      expect(logs.containing('Emails not used for the calendar')).toHaveLength(1);
      expect(logs.containing('Emails not used for the calendar')[0]).toContain('{ RULE_UNSUPPORTED: 2, ORGANIZER_NOT_SENDER: 1, FOLDER_NOT_READ: 1 }');
      expect(logs.containing('Sentinel')).toEqual([]); expect(logs.containing('organizer@example.com')).toEqual([]);
      expect(logs.containing('NOT_READY')).toHaveLength(1);
      // Tried again later, nothing newly refused: no second line.
      now += 3_600_000; await service.drain();
      expect(logs.containing('Emails not used for the calendar')).toHaveLength(1);
    } finally { logs.stop(); }
  });

  // Breaks: mail that failed authentication, or whose record is damaged, plans meetings; or the reason is missing.
  it.each([
    ['AUTHENTICATION_FAILED', () => { target.email.authStatus = JSON.stringify({ spf: 'fail', dkim: 'fail', dmarc: 'fail' }); }],
    ['AUTH_RECORD_UNREADABLE', () => { target.email.authStatus = '{'; }],
    ['NO_INVITATION', () => { target.email.calendarIcs = ''; vi.mocked(target.fetchIcs).mockResolvedValue(''); }],
    ['NOT_READY', () => { target.folder = null; }],
  ])('refuses with %s', async (code, arrange) => {
    arrange();
    await expect(service.process('a', 'm1', true)).rejects.toMatchObject({ code });
    expect(ingest).not.toHaveBeenCalled(); expect(changed).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent drain requests and stops between messages', async () => {
    service.enqueue('a', 'm1'); service.enqueue('a', 'm2');
    ingest.mockImplementation(() => { service.stop(); return { status: 'added' }; });
    await Promise.all([service.drain(), service.drain()]);
    expect(ingest).toHaveBeenCalledOnce(); expect(pending()).toEqual([{ state: 'done', attempts: 0 }, { state: 'pending', attempts: 0 }]);
  });
});

describe('whether the user knows an organizer', () => {
  const storage = (sentToCount?: number) => ({ getSenderStats: vi.fn(async () => sentToCount === undefined ? null : { sentToCount }) });
  // Breaks: a colleague's or a customer's meeting never reminds, or a stranger's does.
  it.each([
    { who: 'a colleague', address: 'boss@sarv.com', sent: undefined, known: true },
    { who: 'someone the user wrote to', address: 'customer@example.com', sent: 2, known: true },
    { who: 'someone who only ever wrote here', address: 'customer@example.com', sent: 0, known: false },
    { who: 'a stranger', address: 'stranger@example.com', sent: undefined, known: false },
  ])('says $known for $who', async ({ address, sent, known }) => {
    expect(await isKnownSender(storage(sent), address, 'me@sarv.com')).toBe(known);
  });
  // Breaks: every stranger with a Gmail address counts as a colleague of a Gmail user.
  it('does not call two users of a public mail provider colleagues', async () => {
    expect(await isKnownSender(storage(), 'stranger@gmail.com', 'me@gmail.com')).toBe(false);
  });

  it('passes the answer on, and takes a failed lookup as not known', async () => {
    target.isKnownSender = async () => true; await service.process('a', 'm1');
    target.isKnownSender = async () => { throw new Error('database is locked'); }; await service.process('a', 'm1');
    delete target.isKnownSender; await service.process('a', 'm1');
    expect(ingest.mock.calls.map(call => !!(call as unknown as [{ organizerKnown?: boolean }])[0].organizerKnown)).toEqual([true, false, false]);
  });
});

describe('a full queue', () => {
  // Breaks: twenty invitations are read in one go, and no window answers until the last one is done.
  it('lets the app do something else between two emails, and stops there when it closes', async () => {
    const order: string[] = [];
    ingest.mockImplementation(() => { const n = ingest.mock.calls.length; order.push(`email ${n}`); setImmediate(() => { order.push(`window ${n}`); if (n === 3) service.stop(); }); return { status: 'unchanged' }; });
    for (const id of ['m1', 'm2', 'm3', 'm4']) service.enqueue('a', id);
    await service.drain();
    expect(order).toEqual(['email 1', 'window 1', 'email 2', 'window 2', 'email 3', 'window 3']);
    expect(pending().map(row => (row as { state: string }).state)).toEqual(['done', 'done', 'done', 'pending']);
  });
});

describe('the queue as the app runs it', () => {
  const work = () => db.prepare('SELECT account_id AS account,email_id AS email,state FROM local_calendar_mail_work ORDER BY email_id').all();
  const email = { id: 'm1', folderId: 'f', fromAddress: 'boss@example.com', calendarIcs: null as string | null, tags: '||', uid: 7 };
  const storage = { getEmail: vi.fn(async () => ({ ...email })), getFolder: vi.fn(async () => ({ path: 'INBOX' })), updateEmail: vi.fn(async () => {}), getSenderStats: vi.fn(async () => ({ sentToCount: 1 })) };
  const engine = { isConnected: vi.fn(() => true), getCalendarIcs: vi.fn(async () => ICS) };
  const real = vi.fn(() => ({ status: 'added' })); const send = vi.fn();
  beforeEach(() => {
    vi.mocked(getCoreDb).mockReturnValue(db);
    vi.mocked(getLocalCalendarInvitationService).mockReturnValue({ ingest: real, settleAcceptedReminders: () => 0 } as never);
    vi.mocked(findStorageForEmail).mockReturnValue(storage as never); vi.mocked(getAccountIdForStorage).mockReturnValue('a');
    vi.mocked(registryAccountEmail).mockReturnValue('me@example.com'); vi.mocked(getSyncEngineFor).mockReturnValue(engine as never);
    vi.mocked(getMainWindow).mockReturnValue({ webContents: { send } } as never); engine.isConnected.mockReturnValue(true);
  });
  afterEach(() => { stopCalendarMailSync(); });

  // Breaks: a meeting from somebody the user has written to gets no reminder, or the open calendar does not show it.
  it('reads an invitation for its own account and knows the organizer', async () => {
    await getCalendarMailSync().process('a', 'm1', true);
    expect(engine.getCalendarIcs).toHaveBeenCalledWith('m1', 'INBOX', 7);
    expect(storage.updateEmail).toHaveBeenCalledWith('m1', { calendarIcs: ICS });
    expect(real).toHaveBeenCalledWith({ accountId: 'a', accountEmail: 'me@example.com', emailId: 'm1', fromAddress: 'boss@example.com', ics: ICS, organizerKnown: true });
    expect(send).toHaveBeenCalledWith('calendar:changed');
  });
  // Breaks: mail of a removed account, or another account's copy, plans meetings in this one; or being offline ends the invitation for good.
  it('waits, rather than give up, for an account that is not there or not connected', async () => {
    const wait = async () => { await expect(getCalendarMailSync().process('a', 'm1', true)).rejects.toMatchObject({ code: 'NOT_READY' }); };
    vi.mocked(getAccountIdForStorage).mockReturnValueOnce('another'); await wait();
    vi.mocked(registryAccountEmail).mockReturnValueOnce(undefined as never); await wait();
    storage.getEmail.mockResolvedValueOnce(null as never); await wait();
    engine.isConnected.mockReturnValue(false); await wait();
    getCalendarMailSync().enqueue('a', 'm1'); await getCalendarMailSync().drain();
    expect(work()).toEqual([{ account: 'a', email: 'm1', state: 'pending' }]); expect(real).not.toHaveBeenCalled();
  });
});

describe('reminders for meetings accepted before', () => {
  // Breaks: meetings accepted in an older version stay silent, or a calendar that
  // cannot be read once is never tried again, or stops new invitations.
  it('adds them once per run and tries again after a failure', async () => {
    vi.useFakeTimers();
    vi.mocked(getCoreDb).mockReturnValue(db);
    const settleAcceptedReminders = vi.fn<() => number>().mockImplementationOnce(() => { throw Object.assign(new Error('SUMMARY:Sentinel'), { code: 'SQLITE_BUSY' }); }).mockReturnValue(3);
    vi.mocked(getLocalCalendarInvitationService).mockReturnValue({ applyLeftOutDates: () => ({ changed: 0, done: true }), settleAcceptedReminders } as never);
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      startCalendarMailSync(); await vi.advanceTimersByTimeAsync(0);
      expect(logs.containing('SQLITE_BUSY')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(settleAcceptedReminders).toHaveBeenCalledTimes(2);
      expect(logs.containing('Accepted meetings given the default reminder')).toHaveLength(1);
      expect(logs.containing('Sentinel')).toEqual([]);
    } finally { stopCalendarMailSync(); logs.stop(); vi.useRealTimers(); }
  });
  // Breaks: after an update of the app a reminder rings for a date the organizer had left out, because the reminders were
  // added before those dates were taken off, or while that had failed.
  it('waits until the dates the organizers left out are off the calendar', async () => {
    vi.useFakeTimers();
    vi.mocked(getCoreDb).mockReturnValue(db);
    const send = vi.fn(); vi.mocked(getMainWindow).mockReturnValue({ webContents: { send } } as never);
    const settleAcceptedReminders = vi.fn(() => 0);
    const applyLeftOutDates = vi.fn<() => { changed: number; done: boolean }>().mockImplementationOnce(() => { throw Object.assign(new Error('SUMMARY:Sentinel'), { code: 'SQLITE_BUSY' }); })
      .mockReturnValueOnce({ changed: 2, done: false }).mockReturnValue({ changed: 0, done: true });
    vi.mocked(getLocalCalendarInvitationService).mockReturnValue({ applyLeftOutDates, settleAcceptedReminders } as never);
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      startCalendarMailSync(); await vi.advanceTimersByTimeAsync(30_000);
      expect(applyLeftOutDates).toHaveBeenCalledTimes(2); expect(settleAcceptedReminders).not.toHaveBeenCalled();
      expect(send.mock.calls).toEqual([['calendar:changed']]);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(applyLeftOutDates).toHaveBeenCalledTimes(3); expect(settleAcceptedReminders).toHaveBeenCalledOnce();
      expect(logs.containing('Dates left out of repeating meetings')).toHaveLength(1); expect(logs.containing('Sentinel')).toEqual([]);
    } finally { stopCalendarMailSync(); logs.stop(); vi.useRealTimers(); }
  });
});

describe('invitations read before the user\'s own sent mail', () => {
  const asked = [{ accountId: 'a', organizer: 'boss@partner.example' }, { accountId: 'b', organizer: 'boss@partner.example' }, { accountId: 'removed', organizer: 'x@y.example' }];
  const counts = new Map<string, number>();
  const runtime = (account: string) => ({ storage: { getSenderStats: vi.fn(async (address: string) => ({ sentToCount: counts.get(`${account} ${address}`) ?? 0 })) } });
  const unknownOrganizers = vi.fn(() => asked); const settleKnownOrganizers = vi.fn(() => 2); const send = vi.fn();
  let runtimes: Array<[string, unknown]>;
  beforeEach(() => {
    vi.useFakeTimers(); counts.clear(); runtimes = [['a', runtime('a')], ['b', runtime('b')]];
    unknownOrganizers.mockReset().mockReturnValue(asked); settleKnownOrganizers.mockClear();
    vi.mocked(getCoreDb).mockReturnValue(db);
    vi.mocked(getAllAccountRuntimes).mockImplementation(() => runtimes as never);
    vi.mocked(registryAccountEmail).mockImplementation(id => id === 'removed' ? undefined as never : `me@${id}.example`);
    vi.mocked(getMainWindow).mockReturnValue({ webContents: { send } } as never);
    vi.mocked(getLocalCalendarInvitationService).mockReturnValue({ applyLeftOutDates: () => ({ changed: 0, done: true }), settleAcceptedReminders: () => 0, unknownOrganizers, settleKnownOrganizers } as never);
  });
  afterEach(() => { stopCalendarMailSync(); vi.mocked(getAllAccountRuntimes).mockReturnValue([]); vi.useRealTimers(); });
  const sentCopy = () => getEventBus().emit(createEvent.emailSentCopy({ id: 'sent' } as never, 'Sent'));
  const later = (seconds = 30) => vi.advanceTimersByTimeAsync(seconds * 1000);

  // Breaks: on a new account every invitation of the first sync stays without a reminder, whoever sent it (LT-123).
  it('asks again when more mail has come, each account for itself', async () => {
    startCalendarMailSync(); await later(0);
    expect(settleKnownOrganizers).not.toHaveBeenCalled();
    counts.set('a boss@partner.example', 1); sentCopy(); await later();
    expect(settleKnownOrganizers.mock.calls).toEqual([[[{ accountId: 'a', organizer: 'boss@partner.example' }]]]);
    expect(send).toHaveBeenCalledWith('calendar:changed');
  });
  // Breaks: a first sync counts a sent mail a moment after it announced it, and the meeting stays silent; or the lookup never rests.
  it('looks once more after the last mail, and then rests until mail comes', async () => {
    startCalendarMailSync(); await later(0); await later(); await later(300);
    expect(unknownOrganizers).toHaveBeenCalledTimes(2);
    getEventBus().emit(createEvent.emailSynced({ id: 'm' }, 'INBOX', true)); await later(300);
    expect(unknownOrganizers).toHaveBeenCalledTimes(4);
  });
  // Breaks: an account that opens late, or one busy database, leaves the meetings without a reminder until the next start.
  it('asks again after a failure and for an account that was not open yet', async () => {
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      unknownOrganizers.mockImplementationOnce(() => { throw Object.assign(new Error('Sentinel organizer'), { code: 'SQLITE_BUSY' }); });
      runtimes = []; startCalendarMailSync(); await later(0); await later(120);
      expect(logs.containing('Meetings keep their reminders for now')).toHaveLength(1); expect(logs.containing('Sentinel')).toEqual([]); expect(logs.containing('partner.example')).toEqual([]);
      expect(settleKnownOrganizers).not.toHaveBeenCalled();
      counts.set('b boss@partner.example', 3); runtimes = [['a', runtime('a')], ['b', runtime('b')]]; await later();
      expect(settleKnownOrganizers.mock.calls).toEqual([[[{ accountId: 'b', organizer: 'boss@partner.example' }]]]);
    } finally { logs.stop(); }
  });
});
