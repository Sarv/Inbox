/**
 * The user's answer to a meeting, from the click to the mail server and what
 * the window is told on the way (audit CAL-D3, live x-calendar-2). Real calendar
 * and invitation services, a real Outbox (SQLite) for each of two accounts, the
 * real send queue and the real `sendEmailFromMain`; only the mail server is a
 * script.
 *
 * What breaks if this file fails: an answer nobody received counts as given, so
 * the organizer waits for a user who believes they accepted, or an answer that
 * was sent hours later is never on the calendar.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getLogLevel, setLogLevel, setLogSink, SendQueue } from '@sarvinbox/core';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, value?: unknown) => Promise<unknown>>(),
  db: null as unknown,
  sender: { mainFrame: {} as unknown, send: vi.fn() },
  accounts: new Map<string, { storage: unknown; client: unknown; queue: unknown }>(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (event: unknown, value?: unknown) => Promise<unknown>) => h.handlers.set(channel, handler) },
  dialog: {}, shell: {}, app: { getPath: () => '/tmp' },
}));
vi.mock('../../../../electron/services/core-db', () => ({ getCoreDb: () => h.db }));
vi.mock('../../../../electron/shared', () => ({
  getMainWindow: () => ({ webContents: h.sender }),
  getStorage: () => null, getSyncEngine: () => null, getSyncEngineFor: () => null, getSmtpClient: () => null,
  setSmtpClient: vi.fn(), setSmtpClientFor: vi.fn(), getCurrentAccountId: () => 'another-account', getAccountIdForStorage: () => null, getAllAccountRuntimes: () => [], findStorageForEmail: () => null,
  getStorageFor: (id: string) => h.accounts.get(id)?.storage, getSmtpClientFor: (id: string) => h.accounts.get(id)?.client,
}));
vi.mock('../../../../electron/services/outbox-service', () => ({ getOutboxQueueForAccount: (id: string) => h.accounts.get(id)!.queue, notifyOutboxChanged: vi.fn(), drainOutbox: vi.fn(), drainOutboxForAccount: vi.fn() }));
vi.mock('../../../../electron/services/oauth-service', () => ({ getAccessTokenForMailHost: vi.fn() }));
vi.mock('../../../../electron/services/unified-pipeline-service', () => ({ getPipelineUserName: () => 'Me' }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn() }));
vi.mock('../../../../electron/services/account-target', () => ({ resolveNamedOrActiveAccountTarget: vi.fn() }));
vi.mock('../../../../electron/services/pgp-service', () => ({ sendTransformFor: vi.fn() }));
vi.mock('../../../../electron/ipc/follow-up-handlers', () => ({ recordFollowUpForSend: vi.fn() }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ registryAccountEmail: (id: string) => `${id}@example.com`, readRegistryAccounts: () => [], readSenderName: () => null }));

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerCalendarHandlers, RESPONSE_NOT_CONFIRMED, RESPONSE_NOT_SENT } from '../../../../electron/ipc/calendar-handlers';
import { sendEmailFromMain } from '../../../../electron/ipc/smtp-handlers';
import { getLocalCalendarInvitationService } from '../../../../electron/services/local-calendar-invitations';
import type { LocalCalendarInvitation, LocalCalendarInvitationResponse } from '../../../../src/types/calendar-invitations';
import type { LocalCalendarSnapshot } from '../../../../src/types/local-calendar';
import { openTestAccount, type TestAccount } from '../../../helpers/account-storage';
import { invitationIcs } from '../../../helpers/invitation-ics';

type SendResult = { success: boolean; messageId?: string; error?: string; transient?: boolean; maybeSent?: true };
const SENT: SendResult = { success: true, messageId: '<answer@example.com>' };
const REFUSED: SendResult = { success: false, transient: false, error: '550 5.1.1 sentinel refused' };
const NOW = Date.now();
const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
/** Tomorrow at this time, an hour long. */
const times = [`DTSTART:${stamp(NOW + 86_400_000)}`, `DTEND:${stamp(NOW + 90_000_000)}`];
const range = { startMs: NOW, endMs: NOW + 7 * 86_400_000 };

let dir: string;
let mailboxes: TestAccount[];
const servers = new Map<string, { connected: boolean; answers: SendResult[]; sent: Array<{ subject: string }> }>();

const call = async <T>(channel: string, value: unknown): Promise<{ success: boolean; data: T; error?: string }> => await h.handlers.get(channel)!({ sender: h.sender, senderFrame: h.sender.mainFrame }, value) as never;
const meeting = async (accountId = 'me') => (await call<LocalCalendarInvitation>('calendar:invitation', { accountId, emailId: 'invite' })).data;
const answer = (response: LocalCalendarInvitationResponse, accountId = 'me') => call<{ invitation: LocalCalendarInvitation; delivery: string }>('calendar:respondToInvitation', { accountId, emailId: 'invite', response });
const calendarPage = async () => (await call<LocalCalendarSnapshot>('calendar:snapshot', range)).data;
const outboxOf = (accountId = 'me') => mailboxes[accountId === 'me' ? 0 : 1]!.storage;
const ingest = (accountId = 'me', extra: Parameters<typeof invitationIcs>[0] = {}, emailId = 'invite') => getLocalCalendarInvitationService().ingest({ accountId, accountEmail: `${accountId}@example.com`, emailId, fromAddress: 'organizer@example.com', ics: invitationIcs({ attendee: `${accountId}@example.com`, stamp: stamp(NOW - 60_000), times, ...extra }) });
/** The Outbox tries again, as Retry, a reconnect or a restart makes it. */
async function sendWaiting(accountId = 'me') {
  for (const row of await outboxOf(accountId).getAllSends()) await outboxOf(accountId).resetPendingSend(row.id);
  await (h.accounts.get(accountId)!.queue as SendQueue).processQueue();
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'calendar-answers-'));
  h.db = new Database(':memory:'); h.handlers.clear(); h.accounts.clear(); servers.clear(); h.sender.send.mockReset(); mailboxes = [];
  for (const id of ['me', 'other']) {
    const account = await openTestAccount(dir, id); mailboxes.push(account);
    const server = { connected: true, answers: [] as SendResult[], sent: [] as Array<{ subject: string }> }; servers.set(id, server);
    const client = { isConnected: () => server.connected, getConfig: () => ({}), sendEmail: async (options: { subject: string }) => { server.sent.push(options); return server.answers.shift() ?? SENT; } };
    const queue = new SendQueue(); queue.initialize({ storage: account.storage, sendFn: sendEmailFromMain, isConnected: () => server.connected });
    h.accounts.set(id, { storage: account.storage, client, queue });
  }
  registerCalendarHandlers();
  ingest();
});
afterEach(async () => { for (const account of mailboxes) await account.close(); (h.db as Database.Database).close(); rmSync(dir, { recursive: true, force: true }); });

describe('an answer that is sent at once', () => {
  // Breaks: Accept is sent, and the meeting still asks for an answer and never reminds.
  it('counts as soon as the mail server has it', async () => {
    expect(await answer('accepted')).toMatchObject({ success: true, data: { delivery: 'sent', invitation: { response: 'accepted' } } });
    expect(await meeting()).toMatchObject({ response: 'accepted' });
    expect(await meeting()).not.toHaveProperty('unsentResponse');
    expect((await calendarPage()).occurrences[0]!.event).toMatchObject({ status: 'confirmed', reminderMinutes: 10 });
    expect(servers.get('me')!.sent.map(mail => mail.subject)).toEqual(['Accepted: Team planning']);
  });
});

describe('an answer given offline', () => {
  beforeEach(() => { servers.get('me')!.connected = false; });

  // Breaks: the card and the calendar say "Accepted" for an answer that is still on this computer.
  it('is shown as waiting, on the email and on the calendar, and changes nothing yet', async () => {
    expect(await answer('accepted')).toMatchObject({ success: true, data: { delivery: 'queued', invitation: { response: 'needs-action', unsentResponse: { response: 'accepted', state: 'waiting' } } } });
    const page = await calendarPage();
    expect(page.occurrences[0]!.event.status).toBe('tentative');
    expect(Object.values(page.sources!)).toEqual([expect.objectContaining({ response: 'needs-action', unsentResponse: { response: 'accepted', state: 'waiting' } })]);
    // The email's own delivery token is nobody's business but main's.
    expect(JSON.stringify([page, await meeting()])).not.toContain('deliveryToken');
  });

  // Breaks: the Outbox sends the answer when the network is back, and the meeting asks for one for ever.
  it('counts once the Outbox has sent it, and the window hears of it', async () => {
    await answer('declined'); h.sender.send.mockClear();
    servers.get('me')!.connected = true; await sendWaiting();
    expect(await meeting()).toMatchObject({ response: 'declined' });
    expect(await meeting()).not.toHaveProperty('unsentResponse');
    expect((await calendarPage()).occurrences[0]!.event).toMatchObject({ status: 'cancelled', busy: false });
    expect(h.sender.send).toHaveBeenCalledWith('calendar:changed');
  });

  // Breaks: a discarded answer goes on counting, and nobody ever tells the organizer.
  it('asks again when the user discards it in the Outbox', async () => {
    await answer('accepted');
    const [row] = await outboxOf().getAllSends(); await outboxOf().deletePendingSend(row!.id);
    expect(await meeting()).toMatchObject({ response: 'needs-action' });
    expect(await meeting()).not.toHaveProperty('unsentResponse');
    expect(Object.values((await calendarPage()).sources!)[0]).not.toHaveProperty('unsentResponse');
  });

  // Breaks: the answer the organizer already has is forgotten while a new one waits.
  it('keeps the answer the organizer has until the new one is sent', async () => {
    servers.get('me')!.connected = true; await answer('accepted');
    servers.get('me')!.connected = false; await answer('declined');
    expect(await meeting()).toMatchObject({ response: 'accepted', unsentResponse: { response: 'declined', state: 'waiting' } });
    expect((await calendarPage()).occurrences[0]!.event.status).toBe('confirmed');
  });

  // Breaks: the Outbox sends an old "Accept" after the user changed their mind, or records it over "Decline".
  it('sends and records only the last of two choices', async () => {
    await answer('accepted'); await answer('declined');
    servers.get('me')!.connected = true; await sendWaiting();
    expect(servers.get('me')!.sent.map(mail => mail.subject)).toEqual(['Declined: Team planning']);
    expect(await meeting()).toMatchObject({ response: 'declined' });
  });

  // Breaks: the organizer moves the meeting, and the card says to send an answer that can only be refused.
  it('forgets a waiting answer to a version the organizer has replaced', async () => {
    await answer('accepted');
    ingest('me', { sequence: 1, times: [`DTSTART:${stamp(NOW + 172_800_000)}`, `DTEND:${stamp(NOW + 176_400_000)}`] }, 'moved');
    expect(await meeting()).toMatchObject({ response: 'needs-action' });
    expect(await meeting()).not.toHaveProperty('unsentResponse');
    servers.get('me')!.connected = true; await sendWaiting();
    expect(servers.get('me')!.sent).toEqual([]);
    expect(await meeting()).toMatchObject({ response: 'needs-action' });
  });

  describe('and then the organizer moves the meeting', () => {
    const move = (sequence = 1) => ingest('me', { sequence, times: [`DTSTART:${stamp(NOW + sequence * 172_800_000)}`, `DTEND:${stamp(NOW + sequence * 172_800_000 + 3_600_000)}`] }, `moved-${sequence}`);
    const discard = async () => { for (const row of await outboxOf().getAllSends()) await outboxOf().deletePendingSend(row.id); };
    /** What the email's card and the calendar's page say was answered before: the two must agree. */
    const before = async () => {
      const [card, page] = [await meeting(), Object.values((await calendarPage()).sources!)[0]!];
      expect(card).toMatchObject({ response: 'needs-action' });
      expect(page.answerBeforeChange).toBe(card.answerBeforeChange);
      expect(JSON.stringify([card, page])).not.toMatch(/deliveryToken|unsentBeforeChange/);
      return card.answerBeforeChange;
    };

    // Breaks: "The time changed after you accepted" for an answer the user took back and nobody ever got.
    it.each([['before', async () => { await discard(); move(); }], ['after', async () => { move(); await discard(); }]])('says nothing of an answer discarded %s that', async (_when, both) => {
      await answer('accepted'); await both();
      expect(await before()).toBeUndefined();
    });

    // Breaks: the organizer has "accepted" from the user, who reads "after you declined".
    it('goes back to the answer the organizer has when a later one was discarded', async () => {
      servers.get('me')!.connected = true; await answer('accepted');
      servers.get('me')!.connected = false; await answer('declined'); await discard(); move();
      expect(await before()).toBe('accepted');
      // Moved once more before they answer, and after a restart too.
      move(2);
      expect(await before()).toBe('accepted');
    });

    // Breaks: the user accepted offline, the new time makes that answer void, and nothing says so.
    it('tells of the answer that was still in the Outbox, sent or refused, until the next one', async () => {
      await answer('accepted'); move();
      expect(await before()).toBe('accepted');
      // The Outbox tries it again and refuses it: it was for the old time.
      servers.get('me')!.connected = true; await sendWaiting();
      expect(servers.get('me')!.sent).toEqual([]);
      expect(await before()).toBe('accepted');
      await answer('tentative');
      expect(await meeting()).toMatchObject({ response: 'tentative' });
      expect(await meeting()).not.toHaveProperty('answerBeforeChange');
    });

    // Breaks: the new time arrives while the mail server is taking the answer, and the user hears nothing of it.
    it('tells of an answer that went out in the same moment', async () => {
      servers.get('me')!.connected = true;
      h.accounts.get('me')!.client = { isConnected: () => true, getConfig: () => ({}), sendEmail: async () => { move(); return SENT; } };
      h.sender.send.mockClear(); await answer('accepted');
      expect(await outboxOf().getAllSends()).toEqual([]);
      expect(await before()).toBe('accepted');
      expect(h.sender.send).toHaveBeenCalledWith('calendar:changed');
    });

    // Breaks: an Outbox that cannot be read takes the note away, as if the answer had been discarded.
    it('still tells of it while the Outbox cannot be read', async () => {
      await answer('accepted'); move(); h.accounts.delete('me');
      expect(await before()).toBe('accepted');
    });
  });

  // Breaks: an answer that waits in one mailbox is recorded, or shown, for the same meeting in the other.
  it('keeps two accounts invited to one meeting apart', async () => {
    ingest('other');
    await answer('accepted'); await answer('declined', 'other');
    expect(await meeting()).toMatchObject({ response: 'needs-action', unsentResponse: { response: 'accepted', state: 'waiting' } });
    expect(await meeting('other')).toMatchObject({ response: 'declined' });
    await sendWaiting('other');
    expect(await meeting()).toMatchObject({ response: 'needs-action', unsentResponse: { state: 'waiting' } });
  });

  // Breaks: an Outbox that cannot be read reads as "discarded", and the user answers twice.
  it.each([['locked', () => vi.spyOn(outboxOf(), 'getAllSends').mockRejectedValue(Object.assign(new Error('sentinel /Users/sentinel'), { code: 'SQLITE_BUSY' }))], ['not open', () => { h.accounts.delete('me'); }]])('says it does not know while the Outbox is %s', async (_name, breakOutbox) => {
    await answer('accepted'); breakOutbox();
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      expect(await meeting()).toMatchObject({ response: 'needs-action', unsentResponse: { response: 'accepted', state: 'unknown' } });
      expect(logs.containing('entinel')).toEqual([]);
    } finally { logs.stop(); }
  });
});

describe('an answer the mail server refuses', () => {
  // Breaks: "Accepted" for an answer the organizer's server turned away, with no word on where it went.
  it('says so, says where it is, and counts once a retry goes through', async () => {
    servers.get('me')!.answers = [REFUSED];
    const refused = await answer('accepted');
    expect(refused).toEqual({ success: false, error: RESPONSE_NOT_SENT });
    expect(RESPONSE_NOT_SENT).toContain('It is in the Outbox. Try again there.');
    expect(await meeting()).toMatchObject({ response: 'needs-action', unsentResponse: { response: 'accepted', state: 'failed' } });
    await sendWaiting();
    expect(await meeting()).toMatchObject({ response: 'accepted' });
  });

  // Breaks: "could not be sent" for an answer the organizer's server has: the user answers
  // again, and the organizer gets two.
  it('says that it may have been sent when the server never confirmed it, and does not send it again', async () => {
    servers.get('me')!.answers = [{ success: false, maybeSent: true, transient: false, error: 'ECONNRESET sentinel' }];
    expect(await answer('accepted')).toEqual({ success: false, error: RESPONSE_NOT_CONFIRMED });
    await (h.accounts.get('me')!.queue as SendQueue).processQueue();
    expect(servers.get('me')!.sent).toHaveLength(1);
    // Retry in the Outbox sends it, and only then it counts.
    await sendWaiting();
    expect(await meeting()).toMatchObject({ response: 'accepted' });
  });

  // Breaks: a passing failure reads as final, or as sent.
  it('is still waiting after a passing failure', async () => {
    servers.get('me')!.answers = [{ success: false, transient: true, error: 'timeout' }];
    expect(await answer('tentative')).toMatchObject({ success: true, data: { delivery: 'queued', invitation: { response: 'needs-action', unsentResponse: { response: 'tentative', state: 'waiting' } } } });
  });
});

describe('recording the answer', () => {
  // Breaks: the calendar is locked for a moment, the send is reported as failed, and the organizer gets the answer twice.
  it('never turns a sent answer into a failed send', async () => {
    const service = getLocalCalendarInvitationService();
    const record = vi.spyOn(service, 'recordDeliveredResponse').mockImplementation(() => { throw Object.assign(new Error('sentinel SUMMARY:Board'), { code: 'SQLITE_BUSY' }); });
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      expect(await answer('accepted')).toMatchObject({ success: true, data: { delivery: 'sent' } });
      expect(logs.containing('SQLITE_BUSY')).toHaveLength(1);
      expect([...logs.containing('entinel'), ...logs.containing('me@example.com')]).toEqual([]);
    } finally { logs.stop(); record.mockRestore(); }
    expect(await outboxOf().getAllSends()).toEqual([]);
    expect(servers.get('me')!.sent).toHaveLength(1);
  });

  // Breaks: a second report of the same send puts back "busy" the user has since switched off.
  it('records one delivery once, and only the one that was chosen', () => {
    const service = getLocalCalendarInvitationService();
    const prepared = service.prepareResponse({ accountId: 'me', emailId: 'invite', response: 'accepted' });
    const deliveryToken = service.reserveResponseDelivery(prepared);
    const delivered = { accountId: 'me', invitationId: prepared.invitationId, deliveryToken };
    expect(service.recordDeliveredResponse({ ...delivered, deliveryToken: 'older-choice' })).toBeUndefined();
    expect(service.recordDeliveredResponse({ ...delivered, accountId: 'other' })).toBeUndefined();
    expect(service.recordDeliveredResponse({ ...delivered, invitationId: 'gone' })).toBeUndefined();
    expect(service.recordDeliveredResponse(delivered)).toMatchObject({ response: 'accepted' });
    expect(service.recordDeliveredResponse(delivered)).toBeUndefined();
  });

  // Breaks: an answer recorded for a meeting that was cancelled while the email was on its way brings it back.
  it('records nothing for a meeting cancelled or deleted meanwhile', async () => {
    const service = getLocalCalendarInvitationService();
    const prepared = service.prepareResponse({ accountId: 'me', emailId: 'invite', response: 'accepted' });
    const deliveryToken = service.reserveResponseDelivery(prepared);
    await call('calendar:deleteEvent', { id: prepared.invitation.eventId });
    expect(service.recordDeliveredResponse({ accountId: 'me', invitationId: prepared.invitationId, deliveryToken })).toBeUndefined();
    expect(() => service.reserveResponseDelivery({ ...prepared, response: 'perhaps' as never })).toThrow('Choose Accept, Tentative or Decline.');
  });

  // Breaks: a record whose saved answer was damaged shows an answer nobody chose.
  it('refuses a damaged saved answer', () => {
    const service = getLocalCalendarInvitationService();
    service.reserveResponseDelivery(service.prepareResponse({ accountId: 'me', emailId: 'invite', response: 'accepted' }));
    (h.db as Database.Database).prepare("UPDATE local_calendar_invitations SET data=json_set(data,'$.unsentAnswer.response','perhaps')").run();
    expect(() => service.lookup({ accountId: 'me', emailId: 'invite' })).toThrow('Saved invitation identity is invalid.');
  });
});

describe('a meeting the user deleted from the calendar', () => {
  const weekly = { extra: ['RRULE:FREQ=WEEKLY;COUNT=5'] };
  const deleteIt = async () => {
    const { eventId } = await meeting();
    expect(await call('calendar:deleteEvent', { id: eventId, scope: 'series' })).toMatchObject({ success: true });
    expect((await calendarPage()).occurrences).toEqual([]);
  };
  const subjects = () => servers.get('me')!.sent.map(mail => mail.subject);

  // Breaks: the email of a deleted meeting says nothing about when it is, or offers to show it in the calendar.
  it('is known without its event, with the times its organizer gave it last', async () => {
    const before = await meeting();
    await deleteIt();
    const { eventId, calendarId, ...rest } = before;
    expect([eventId, calendarId].every(Boolean)).toBe(true);
    expect(await meeting()).toEqual(rest);
    // Nothing went out, and nothing came back, by looking at it.
    expect(subjects()).toEqual([]);
    expect((await calendarPage()).occurrences).toEqual([]);
  });

  // THE regression: every answer was refused ("cancelled or unavailable"), so the user could neither come back nor decline.
  it.each([['accepted', 'Accepted', 'confirmed'], ['tentative', 'Tentative', 'tentative']] as const)('is put back by "%s", which the organizer gets once', async (response, word, status) => {
    await deleteIt();
    expect(await answer(response)).toMatchObject({ success: true, data: { delivery: 'sent', invitation: { response, eventId: expect.any(String) } } });
    expect(subjects()).toEqual([`${word}: Team planning`]);
    expect((await calendarPage()).occurrences.map(item => item.event)).toEqual([expect.objectContaining({ title: 'Team planning', status, busy: true })]);
  });

  // Breaks: declining a meeting one has tidied away is impossible, or brings it back.
  it('is declined without coming back, and can still be accepted after that', async () => {
    await deleteIt();
    expect(await answer('declined')).toMatchObject({ success: true, data: { delivery: 'sent', invitation: { response: 'declined' } } });
    expect(await meeting()).not.toHaveProperty('eventId');
    expect((await calendarPage()).occurrences).toEqual([]);
    expect(await answer('accepted')).toMatchObject({ success: true, data: { invitation: { response: 'accepted' } } });
    expect(subjects()).toEqual(['Declined: Team planning', 'Accepted: Team planning']);
    expect((await calendarPage()).occurrences[0]!.event).toMatchObject({ status: 'confirmed', busy: true, reminderMinutes: 10 });
  });

  // Breaks: a decline chosen offline fails in the Outbox for ever because the meeting was deleted; an "I am coming" to a meeting that is gone is sent.
  it('sends a waiting Decline although the meeting is deleted meanwhile, and no waiting Accept', async () => {
    servers.get('me')!.connected = false;
    await answer('declined'); await deleteIt();
    servers.get('me')!.connected = true; await sendWaiting();
    expect(subjects()).toEqual(['Declined: Team planning']);
    expect(await meeting()).toMatchObject({ response: 'declined' });
    expect(await meeting()).not.toHaveProperty('unsentResponse');

    ingest('other');
    servers.get('other')!.connected = false; await answer('accepted', 'other');
    const { eventId } = await meeting('other');
    await call('calendar:deleteEvent', { id: eventId, scope: 'series' });
    servers.get('other')!.connected = true; await sendWaiting('other');
    expect(servers.get('other')!.sent).toEqual([]);
    expect(await meeting('other')).toMatchObject({ response: 'needs-action', unsentResponse: { response: 'accepted', state: 'failed' } });
  });

  // Breaks: the meeting is lost again when the mail server refuses the answer that was to bring it back.
  it('stays on the calendar, unanswered, when the answer could not be sent', async () => {
    await deleteIt();
    servers.get('me')!.answers = [REFUSED];
    expect(await answer('accepted')).toEqual(expect.objectContaining({ success: false, error: RESPONSE_NOT_SENT }));
    expect(await meeting()).toMatchObject({ response: 'needs-action', eventId: expect.any(String), unsentResponse: { response: 'accepted', state: 'failed' } });
    expect((await calendarPage()).occurrences[0]!.event.status).toBe('tentative');
  });

  // Breaks: a series comes back with the times of the email that is open, not the organizer's latest, or without the meeting they moved.
  it('comes back as its organizer has it now, moved and cancelled meetings included, and what the user had taken out', async () => {
    const day = 86_400_000;
    const at = (days: number, hours = 0) => stamp(NOW + days * day + hours * 3_600_000);
    const daily = { ...weekly, extra: ['RRULE:FREQ=DAILY;COUNT=5'] };
    ingest('me', { ...daily, uid: 'series' }, 'first');
    const moved = [`DTSTART:${at(2, 3)}`, `DTEND:${at(2, 4)}`];
    ingest('me', { uid: 'series', sequence: 0, stamp: stamp(NOW - 50_000), times: moved, extra: [`RECURRENCE-ID:${at(2)}`] }, 'moved');
    ingest('me', { uid: 'series', method: 'CANCEL', stamp: stamp(NOW - 40_000), times: [`DTSTART:${at(3)}`, `DTEND:${at(3, 1)}`], extra: [`RECURRENCE-ID:${at(3)}`] }, 'cancelled');
    const service = getLocalCalendarInvitationService();
    const first = { accountId: 'me', emailId: 'first' };
    const { eventId } = service.lookup(first)!;
    const starts = async () => (await calendarPage()).occurrences.filter(item => item.event.title === 'Team planning' && (item.eventId === eventId || item.event.parentEventId === eventId)).map(item => item.startMs).sort((a, b) => a - b);
    const all = await starts();
    expect(all).toHaveLength(4);
    // The user takes one meeting and the moved one out, then deletes the rest.
    for (const [index, start] of [all[0], Math.floor((NOW + 2 * day) / 1000) * 1000].entries()) {
      expect(await call('calendar:deleteEvent', { id: eventId, scope: 'occurrence', occurrenceStartMs: start })).toMatchObject({ success: true });
      expect(await starts()).toHaveLength(3 - index);
    }
    // Their organizer sends the moved one once more: the app notes that the user had taken it out.
    ingest('me', { uid: 'series', sequence: 0, stamp: stamp(NOW - 20_000), times: moved, extra: [`RECURRENCE-ID:${at(2)}`] }, 'moved-again');
    expect(await starts()).toHaveLength(2);
    await call('calendar:deleteEvent', { id: eventId, scope: 'series' });
    expect(await starts()).toEqual([]);
    expect(service.lookup(first)).toMatchObject({ repeats: { frequency: 'daily', interval: 1, count: 5 }, recurrence: true });
    expect(await call('calendar:respondToInvitation', { ...first, response: 'accepted' })).toMatchObject({ success: true, data: { invitation: { response: 'accepted', eventId } } });
    expect(await starts()).toEqual(all);
  });

  // Breaks: a meeting whose calendar was removed cannot be accepted, because the app looks for a calendar that is gone.
  it('goes to the default calendar when its own was removed', async () => {
    const service = getLocalCalendarInvitationService();
    const other = (await call<{ id: string }>('calendar:saveCalendar', { name: 'Work', color: '#2563eb', visible: true, blocksAvailability: true, isDefault: false })).data;
    const { eventId } = await meeting();
    const [occurrence] = (await calendarPage()).occurrences;
    await call('calendar:saveEvent', { ...occurrence!.event, id: eventId, scope: 'series', calendarId: other.id });
    expect(await meeting()).toMatchObject({ calendarId: other.id });
    await call('calendar:deleteEvent', { id: eventId, scope: 'series' });
    expect(await call('calendar:deleteCalendar', other.id)).toMatchObject({ success: true });
    await answer('accepted');
    const back = service.lookup({ accountId: 'me', emailId: 'invite' })!;
    expect(back.calendarId).toBeTruthy();
    expect(back.calendarId).not.toBe(other.id);
  });

  // Breaks: a meeting its organizer cancelled can be answered again once it is deleted.
  it('is not answerable when the organizer cancelled it', async () => {
    ingest('me', { method: 'CANCEL', sequence: 1, stamp: stamp(NOW - 30_000) }, 'cancel');
    await call('calendar:deleteEvent', { id: (await meeting()).eventId, scope: 'series' });
    for (const response of ['accepted', 'declined'] as const) expect(await answer(response)).toMatchObject({ success: false, error: expect.stringContaining('cancelled') });
    expect(subjects()).toEqual([]);
  });
});
